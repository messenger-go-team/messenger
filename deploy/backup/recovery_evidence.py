"""Private, immutable, attempt-bound evidence for manual backup recovery."""

from dataclasses import dataclass
import hashlib
import hmac
import json
import os
import re
import secrets
import stat

from capture_coordinator import (
    CaptureError, CONTAINER_ID, RecoveryRecord, TERMINAL_PHASES,
    private_directory, require, unique_journal_fields, valid_backup_id,
)
from production_adapter import IMAGE_ID

# Separate preallocated slots prevent a full inode table between STOP and
# START from making the latter impossible. A slot never grows or allocates
# a new directory entry when it is committed. Filesystem I/O errors still
# fail closed before dispatch.
SCOPE_SIZE = 16_384
RECORD_SIZE = 4096
RECOVERY_SLOTS = 26  # scope, STOP batch, 5 slots per writer, 2 per reader
HEAD_SIZE = 65
TOKEN = re.compile(r"[0-9a-f]{32}")
KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,95}")
WRITER_TYPES = ("auth", "history", "chat", "chat")
READERS = {"postgres", "archive"}
STOP_RESPONSES = {204, 304, 400, 401, 403, 404, 409, 500}
STARTED_AT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z")


def valid_writer_starts(values, ids):
    return (type(values) is dict and set(values) == set(ids)
            and all(type(value) is str and STARTED_AT.fullmatch(value)
                    and not value.startswith("0001-") for value in values.values()))


@dataclass(frozen=True)
class PinnedContainer:
    id: str
    service: str
    image: str

    @classmethod
    def from_row(cls, row):
        return cls(row.id, row.service, row.image)


def pinned(rows, roles):
    require(type(rows) is list and len(rows) == len(roles), "invalid recovery scope")
    for row, role in zip(rows, roles):
        require(type(row) is dict and set(row) == {"id", "service", "image"}
                and row["service"] == role and isinstance(row["id"], str)
                and CONTAINER_ID.fullmatch(row["id"]) and isinstance(row["image"], str)
                and IMAGE_ID.fullmatch(row["image"]), "invalid recovery scope container")
    require(len({row["id"] for row in rows}) == len(rows), "duplicate recovery scope container")
    return tuple(PinnedContainer(**row) for row in rows)


class Evidence:
    def __init__(self, path, attempt, *, owner_lock_fd=None):
        require(valid_backup_id(attempt), "invalid recovery evidence attempt")
        self.path, self.attempt = path, attempt
        self.owner_lock_fd = owner_lock_fd
        self._own_allocation = None

    def pin_owner(self):
        # The caller owns shared_lock's flock. Its open-file description
        # remains locked until the LAST duplicate is closed; do not unlock
        # explicitly while a replaceable START token can still be written.
        require(self.owner_lock_fd is not None, "START evidence requires the shared maintenance lock")
        return os.dup(self.owner_lock_fd)

    def _name(self, key):
        require(isinstance(key, str) and KEY.fullmatch(key), "invalid recovery evidence key")
        return f"{self.attempt}.{key}.evidence"

    @staticmethod
    def _size(key):
        return SCOPE_SIZE if key == "scope" else RECORD_SIZE

    @staticmethod
    def _keys(targets):
        require(len(targets) == 4 and len(set(targets)) == 4
                and all(isinstance(t, str) and CONTAINER_ID.fullmatch(t) for t in targets),
                "invalid evidence reservation scope")
        keys = [kind + "-" + target for target in targets
                for kind in ("stop", "stopped", "clean-stop", "start", "started")]
        keys += [kind + "-reader" + suffix for kind in sorted(READERS) for suffix in ("", "-done")]
        return ["scope", "stop-batch", *keys]

    def reserve(self, targets):
        """Allocate and fsync all operation slots before any writer STOP.

        This is not a free-space estimate: the checked blocks and inodes
        belong to this attempt and the existing files are reused in-place.
        The inode cannot be erased by cleanup while the attempt is unresolved.
        """
        require(self._own_allocation is None, "recovery bank already allocated by this owner")
        keys = self._keys(targets)
        require(len(keys) == RECOVERY_SLOTS, "incorrect recovery slot budget")
        with private_directory(self.path) as directory:
            created, identities = [], {}
            try:
                for key in keys:
                    name = self._name(key)
                    fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)
                    created.append(name)
                    try:
                        inode = os.fstat(fd)
                        identities[name] = (inode.st_dev, inode.st_ino)
                        os.posix_fallocate(fd, 0, self._size(key))
                        os.fsync(fd)
                    finally:
                        os.close(fd)
                os.fsync(directory)
            except BaseException:
                # The caller has not emitted the armed journal or submitted
                # any mutation. Clean only entries we just created.
                for name in created:
                    os.unlink(name, dir_fd=directory)
                os.fsync(directory)
                raise
            self._own_allocation = identities

    def discard_unarmed(self):
        """Undo only this live owner's reservation after a pre-STOP failure.

        Caller holds the project lock and knows STOP dispatch was never
        entered. A future owner cannot use this to erase unjournalled slots.
        """
        if self._own_allocation is None:
            return
        with private_directory(self.path) as directory:
            try:
                os.stat(self.attempt + ".json", dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                return  # even a visible journal without fsync belongs to normal recovery
            for name, identity in self._own_allocation.items():
                inode = os.stat(name, dir_fd=directory, follow_symlinks=False)
                require((inode.st_dev, inode.st_ino) == identity
                        and stat.S_ISREG(inode.st_mode) and inode.st_nlink == 1,
                        "unarmed recovery bank no longer belongs to this owner")
            for name in self._own_allocation:
                os.unlink(name, dir_fd=directory)
            os.fsync(directory)
            self._own_allocation = None

    def prune_terminal(self, record):
        """Release only this terminal attempt's bank; leave scope until last.

        The caller verified and synced the terminal journal under its lock.
        After a crash partway through pruning, the scope is still available
        to authorize deletion of the remaining exact slots. Removing scope
        last, after directory fsync, avoids orphaned slots on power loss.
        """
        require(record["phase"] in TERMINAL_PHASES and record["backup_id"] == self.attempt,
                "cannot prune unresolved recovery evidence")
        scope = self.get("scope")
        if scope is None:
            return False
        require(scope.get("record") == {key: record[key] for key in RecoveryRecord.__dataclass_fields__},
                "cannot prune recovery evidence of a different scope")
        keys = self._keys(tuple(row["id"] for row in record["containers"]))
        with private_directory(self.path) as directory:
            disposable = []
            for key in keys[1:]:
                name = self._name(key)
                try:
                    st = os.stat(name, dir_fd=directory, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                        and not st.st_mode & 0o077 and st.st_size == self._size(key),
                        "unsafe terminal recovery evidence object")
                disposable.append(name)
            for name in disposable:
                os.unlink(name, dir_fd=directory)
            os.fsync(directory)
            os.unlink(self._name("scope"), dir_fd=directory)
            os.fsync(directory)
        return True

    def _open(self, directory, key, *, write=False, scope_optional=False):
        try:
            fd = os.open(self._name(key), (os.O_RDWR if write else os.O_RDONLY)
                         | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        except FileNotFoundError:
            require(scope_optional and key == "scope", "reserved recovery evidence slot is missing")
            return None
        try:
            st = os.fstat(fd)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and not st.st_mode & 0o077 and st.st_size == self._size(key),
                    "unsafe recovery evidence permissions or size")
        except BaseException:
            os.close(fd)
            raise
        return fd

    def _read_slot(self, fd, key):
        raw = os.pread(fd, self._size(key), 0)
        require(len(raw) == self._size(key), "truncated recovery evidence slot")
        if not raw.strip(b"\0"):
            return None
        digest, raw = raw[:HEAD_SIZE], raw[HEAD_SIZE:].rstrip(b"\0")
        require(hmac.compare_digest(digest, hashlib.sha256(raw).hexdigest().encode("ascii") + b"\n"),
                "uncommitted or damaged recovery evidence")
        try:
            entry = json.loads(raw.decode("ascii"), object_pairs_hook=unique_journal_fields)
        except (ValueError, RecursionError):
            raise CaptureError("malformed recovery evidence") from None
        require(type(entry) is dict and set(entry) == {"version", "attempt", "key", "value"}
                and type(entry["version"]) is int and entry["version"] == 2
                and entry["attempt"] == self.attempt and entry["key"] == key
                and type(entry["value"]) is dict, "unbound recovery evidence")
        return entry["value"]

    def get(self, key):
        with private_directory(self.path) as directory:
            fd = self._open(directory, key, scope_optional=True)
            if fd is None:
                return None
            try:
                value = self._read_slot(fd, key)
                # Re-establish durability before relying on a record observed
                # after a prior writer crashed between write and fsync.
                os.fsync(fd)
                return value
            finally:
                os.close(fd)

    def put(self, key, value, *, create_only=False, replace=False):
        require(type(value) is dict and not (create_only and replace), "invalid recovery evidence")
        data = (json.dumps({"version": 2, "attempt": self.attempt, "key": key, "value": value},
                           sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode("ascii")
        frame = hashlib.sha256(data).hexdigest().encode("ascii") + b"\n" + data
        size = self._size(key)
        require(len(frame) <= size, "oversized recovery evidence")
        with private_directory(self.path) as directory:
            fd = self._open(directory, key, write=True)
            try:
                previous = self._read_slot(fd, key)
                if previous is not None:
                    require(not create_only, "already admitted recovery operation cannot be dispatched again")
                    require(replace or previous == value, "recovery evidence cannot be replaced")
                if previous != value:
                    require(os.pwrite(fd, frame.ljust(size, b"\0"), 0) == size,
                            "short write of recovery evidence")
                os.fsync(fd)
            finally:
                os.close(fd)

    def scope(self, record, plan, authors, ingress, postgres, gate, *, writer_starts=None):
        from capture_coordinator import record_fields
        ids = tuple(row.id for row in authors)
        require(writer_starts is None or valid_writer_starts(writer_starts, ids),
                "invalid original writer generations")
        self.reserve(ids)
        data = {
            "record": record_fields(record), "database": plan.database, "volume": plan.attachment_volume,
            "containers": [vars(PinnedContainer.from_row(row)) for row in (*authors, ingress, postgres)],
            "postgres_gate": gate,
        }
        if writer_starts is not None:
            data["writer_starts"] = writer_starts
        self.put("scope", data)

    def verify_scope(self, record, plan, *, with_writer_starts=False):
        from capture_coordinator import record_fields
        scope = self.get("scope")
        legacy = {"record", "database", "volume", "containers", "postgres_gate"}
        require(type(scope) is dict and set(scope) in (legacy, legacy | {"writer_starts"})
                and scope["record"] == record_fields(record)
                and (scope["database"], scope["volume"]) == (plan.database, plan.attachment_volume),
                "recovery scope missing or inconsistent; legacy journals remain fenced")
        rows = pinned(scope["containers"], (*WRITER_TYPES, "ingress", "postgres"))
        require(tuple((r.id, r.service) for r in rows[:4]) ==
                tuple((r.id, r.service) for r in record.containers), "recovery scope differs from writer journal")
        starts = scope.get("writer_starts")
        require("writer_starts" not in scope or valid_writer_starts(starts, tuple(row.id for row in rows[:4])),
                "invalid original writer generations")
        original = (rows[:4], rows[4], rows[5], scope["postgres_gate"])
        return (*original, starts) if with_writer_starts else original

    def record_clean_stop(self, proof):
        """Supplement an event-first slot with this target's terminal HTTP 204."""
        require(proof.clean_stop, "nonclean STOP cannot establish START authority")
        self.put("clean-stop-" + proof.target, {"id": proof.target, "status": 204}, create_only=True)

    def has_clean_stop(self, target):
        receipt = self.get("clean-stop-" + target)
        require(receipt in (None, {"id": target, "status": 204}), "invalid clean STOP receipt scope")
        return receipt is not None

    def stop_intent(self, target):
        self.put("stop-" + target, {"id": target}, create_only=True)

    def seal_stops(self, targets):
        """One irreversible permission for the entire exact STOP batch."""
        self._keys(targets)  # validate all four distinct exact IDs
        require(all(self.get("stop-" + target) == {"id": target} for target in targets),
                "cannot seal a STOP batch with missing intents")
        self.put("stop-batch", {"ids": list(targets)}, create_only=True)

    def stops_admitted(self, targets):
        """Only a verified reserved blank slot proves batch non-dispatch."""
        receipt = self.get("stop-batch")
        if receipt is None:
            return False
        require(receipt == {"ids": list(targets)}
                and all(self.get("stop-" + target) == {"id": target} for target in targets),
                "invalid STOP batch admission evidence")
        return True

    def stop_done(self, proof):
        if proof.settled:
            self.put("stopped-" + proof.target, {"id": proof.target, "via": proof.via, "status": proof.status})

    def stop_state(self, target, *, retain_authority=False):
        intent = self.get("stop-" + target)
        done = self.get("stopped-" + target)
        require(intent in (None, {"id": target}), "invalid STOP intent")
        if done is None:
            return "unsent" if intent is None else "unknown"
        require(set(done) == {"id", "via", "status"} and done["id"] == target
                and (
                    intent is not None and (
                        done["via"] == "http" and type(done["status"]) is int and done["status"] in STOP_RESPONSES
                        or done["via"] == "event" and done["status"] is None
                    )
                    or done["via"] == "not-sent" and done["status"] is None
                ), "invalid STOP terminal evidence")
        # A local expiry AFTER the durable intent can still prove that no
        # HTTP request was ever admitted. Timeout after admission cannot.
        if done["via"] == "not-sent":
            return "unsent"
        if retain_authority:
            if done["via"] == "event":
                return "event-only"
            if done["status"] != 204:
                return "rejected"
        return "settled"

    def start_intent(self, target):
        require(self.start_state(target) == "unsent", "already admitted START cannot be dispatched again")
        token = secrets.token_hex(16)
        self.put("start-" + target, {"id": target, "token": token}, replace=True)
        return token

    def start_done(self, target, token, *, dispatched=True):
        require(type(dispatched) is bool, "invalid START dispatch status")
        self._start_outcome(target, token, "settled" if dispatched else "not-sent")

    def start_denied(self, target, token):
        self._start_outcome(target, token, "denied")

    def _start_outcome(self, target, token, decision):
        intent = self.get("start-" + target)
        require(isinstance(token, str) and TOKEN.fullmatch(token)
                and intent == {"id": target, "token": token}, "START outcome has no matching attempt")
        key = "started-" + target
        outcome = {"id": target, "token": token, "outcome": decision}
        previous = self.get(key)
        require(previous is None or previous == outcome
                or previous.get("token") != token and previous.get("outcome") == "not-sent",
                "conflicting START outcome")
        self.put(key, outcome, replace=True)

    def start_state(self, target):
        intent = self.get("start-" + target)
        done = self.get("started-" + target)
        if intent is None:
            require(done is None, "invalid START evidence")
            return "unsent"
        require(set(intent) == {"id", "token"} and intent["id"] == target
                and isinstance(intent["token"], str) and TOKEN.fullmatch(intent["token"]), "invalid START intent")
        if done is None:
            return "unknown"
        require(set(done) == {"id", "token", "outcome"} and done["id"] == target
                and isinstance(done["token"], str) and TOKEN.fullmatch(done["token"])
                and done["outcome"] in ("settled", "not-sent", "denied"), "invalid START outcome")
        if done["token"] != intent["token"]:
            # An old non-dispatch receipt can coexist with a new in-flight
            # attempt. It can never fence or settle the new request.
            require(done["outcome"] == "not-sent", "positive START outcome was superseded")
            return "unknown"
        return "unsent" if done["outcome"] == "not-sent" else done["outcome"]

    def reader_intent(self, kind, target):
        require(kind in READERS and isinstance(target, str) and CONTAINER_ID.fullmatch(target),
                "invalid backup reader identity")
        self.put(kind + "-reader", {"id": target}, create_only=True)

    def reader_done(self, kind, target):
        require(self.reader_state(kind) in (("unknown", target), ("settled", target)),
                "backup reader settlement has no matching intent")
        self.put(kind + "-reader-done", {"id": target})

    def reader_state(self, kind):
        require(kind in READERS, "invalid backup reader kind")
        intent = self.get(kind + "-reader")
        done = self.get(kind + "-reader-done")
        require((intent is None or (set(intent) == {"id"} and isinstance(intent["id"], str)
                                    and CONTAINER_ID.fullmatch(intent["id"])))
                and (done is None or done == intent), "invalid backup reader evidence")
        if intent is None:
            return "unsent", None
        return ("unknown" if done is None else "settled"), intent["id"]
