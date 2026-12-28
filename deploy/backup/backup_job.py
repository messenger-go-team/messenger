"""Orchestrate one backup or retry without adding a live execution entry point.

A caller wires the independently verified capture, packaging, encryption,
pinned SSH transport and private freshness journal. All hooks are required.
Capture must return only after writer recovery/readiness; metadata must use the
immutable release/runtime identity pinned by that capture, not reread mutable
production state after the deployment lock is released. Release verification
must prove the named manifest and its assets are currently retained externally.
This module owns only its private outbox replay journal and packaging temporaries.
"""

from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
from tempfile import TemporaryDirectory
from typing import BinaryIO, Callable, ContextManager, Literal, Protocol


PENDING_FILE = "backup-pending.json"
JOB_LOCK = ".backup-job.lock"
PENDING_LIMIT = 4096
PENDING_RETRY_MAX_AGE_SECONDS = 6 * 3600
STAGE_NAME = re.compile(r"backup-job-[a-z0-9_]{8}")
STATE_PART = re.compile(r"[.]backup-job-[0-9a-f]{32}[.]part")
CIPHER_PART = re.compile(r"[.]delivery-[0-9a-f]{32}[.]part")
RETIRED_LOG_LIMIT = 32
ID = re.compile(r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}")
DIGEST = re.compile(r"[0-9a-f]{64}")
RELEASE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
CIPHER_NAME = re.compile(r"(" + ID.pattern + r")[.]tar[.]age")
RETIRED_NAME = re.compile(r"backup-retired-(" + ID.pattern + r")-[0-9a-f]{64}[.]json")


class JobError(RuntimeError):
    """The job must not be advertised as accepted; a retry may be possible."""


class PendingUnshippable(JobError):
    """The saved ciphertext is absent locally and cannot be replayed."""


class Pair(Protocol):
    dump: Path
    attachments: Path
    backup_id: str | None
    snapshot_at: str | None


class Sealed(Protocol):
    path: Path
    backup_id: str
    size_bytes: int
    sha256: str

    def confirm(self, receipt: bytes) -> None: ...


@dataclass(frozen=True)
class JobPaths:
    state: Path
    staging: Path
    outbox: Path


@dataclass(frozen=True)
class JobHooks:
    capture: Callable[[], Pair]
    metadata: Callable[[Pair], dict]
    verify_release: Callable[[str, str], bool]
    prepare: Callable[[Path, Path, Path], ContextManager[Callable[[BinaryIO], dict]]]
    encrypt: Callable[[Callable[[BinaryIO], None], Path, str], Sealed]
    reopen: Callable[[Path, str, int, str], Sealed]
    transmit: Callable[[Sealed], bytes]
    publish_usable: Callable[..., bool]
    is_superseded: Callable[..., bool]
    record_attempt: Callable[..., bool]
    cleanup_capture: Callable[[Pair], None] = lambda _pair: None


@dataclass(frozen=True)
class Pending:
    backup_id: str
    snapshot_at: str
    size_bytes: int
    sha256: str
    release_id: str
    release_manifest_sha256: str
    accepted_at: str | None = None
    pre_migration: bool = False

    def fields(self) -> dict:
        return {
            "backup_id": self.backup_id,
            "snapshot_at": self.snapshot_at,
            "size_bytes": self.size_bytes,
            "sha256": self.sha256,
            "release_id": self.release_id,
            "release_manifest_sha256": self.release_manifest_sha256,
            "accepted_at": self.accepted_at,
        }


@dataclass(frozen=True)
class JobResult:
    disposition: Literal["accepted", "superseded"]
    point: Pending
    retired_backup_id: str | None = None


def require(condition, message):
    if not condition:
        raise JobError(message)


def matches(regex, value):
    return isinstance(value, str) and regex.fullmatch(value) is not None


def parse_time(value):
    require(matches(TIME, value), "invalid UTC backup timestamp")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError as exc:
        raise JobError("invalid UTC backup timestamp") from exc


def validate_snapshot(backup_id, snapshot_at):
    stamp = parse_time(snapshot_at)
    require(matches(ID, backup_id) and backup_id[:16] == stamp.strftime("%Y%m%dT%H%M%SZ"),
            "backup ID does not match snapshot time")
    return stamp


def validate_release(release_id, manifest):
    require(matches(RELEASE, release_id) and matches(DIGEST, manifest), "invalid release reference")


def validate_pending(item):
    snapshot = validate_snapshot(item.backup_id, item.snapshot_at)
    require(type(item.size_bytes) is int and item.size_bytes > 0 and matches(DIGEST, item.sha256),
            "invalid retained ciphertext metadata")
    validate_release(item.release_id, item.release_manifest_sha256)
    require(type(item.pre_migration) is bool, "invalid pre-migration retention intent")
    if item.accepted_at is not None:
        require(parse_time(item.accepted_at) >= snapshot, "acceptance predates snapshot")
    return item


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@contextmanager
def private_directory(path):
    path = Path(path)
    require(path.is_absolute() and ".." not in path.parts, "job directories must be absolute")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "job directories must be private and user-owned")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def private_lock(directory):
    fd = os.open(JOB_LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                 0o600, dir_fd=directory)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "untrusted backup job lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise JobError("another backup job is running") from exc
        yield
    finally:
        os.close(fd)


def unique_object(items):
    result = {}
    for key, value in items:
        require(key not in result, "duplicate pending field")
        result[key] = value
    return result


def read_pending(directory):
    try:
        fd = os.open(PENDING_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "untrusted pending journal")
        raw = stream.read(PENDING_LIMIT + 1)
    require(len(raw) <= PENDING_LIMIT, "pending journal is oversized")
    try:
        data = json.loads(raw.decode("ascii"), object_pairs_hook=unique_object)
        require(type(data) is dict and type(data.get("version")) is int and data["version"] in (1, 2),
                "invalid pending journal version")
        version = data.pop("version")
        require(("pre_migration" in data) == (version == 2), "invalid pending retention intent field")
        item = Pending(**data)
        require("accepted_at" in data, "missing acceptance field")
        return validate_pending(item)
    except (UnicodeError, ValueError, TypeError, RecursionError) as exc:
        raise JobError("invalid pending journal") from exc


def write_pending(directory, item):
    validate_pending(item)
    raw = json.dumps({"version": 2, **item.fields(), "pre_migration": item.pre_migration},
                     sort_keys=True).encode("ascii") + b"\n"
    require(len(raw) <= PENDING_LIMIT, "pending journal is oversized")
    temp = ".backup-job-" + secrets.token_hex(16) + ".part"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, PENDING_FILE, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temp, dir_fd=directory)
        except FileNotFoundError:
            pass


def output_path(outbox, backup_id):
    require(matches(ID, backup_id), "invalid output archive ID")
    return outbox / (backup_id + ".tar.age")


def verify_sealed(item, path, ciphertext):
    require(ciphertext.path == path and ciphertext.backup_id == item.backup_id
            and type(ciphertext.size_bytes) is int and ciphertext.size_bytes == item.size_bytes
            and ciphertext.sha256 == item.sha256, "retained ciphertext changed")


def new_pending(paths, hooks, *, after=None, pre_migration=False):
    pair = hooks.capture()
    try:
        result = _package_capture(paths, hooks, pair, after=after, pre_migration=pre_migration)
    except BaseException as exc:
        try:
            hooks.cleanup_capture(pair)
        except Exception:
            exc.add_note("temporary capture cleanup failed; inspect private scratch storage")
        raise
    else:
        hooks.cleanup_capture(pair)
        return result


def _package_capture(paths, hooks, pair, *, after, pre_migration):
    snapshot = validate_snapshot(pair.backup_id, pair.snapshot_at)
    if after is not None:
        require(snapshot > parse_time(after.snapshot_at), "replacement snapshot is not newer")
    data = hooks.metadata(pair)
    require(type(data) is dict and data.get("backup_id") == pair.backup_id
            and data.get("snapshot_at") == pair.snapshot_at, "metadata does not match capture")
    release = data.get("release")
    require(type(release) is dict and set(release) == {"id", "manifest_sha256"}, "missing release reference")
    release_id, manifest = release["id"], release["manifest_sha256"]
    validate_release(release_id, manifest)
    require(hooks.verify_release(release_id, manifest) is True, "release is not externally retained")
    with TemporaryDirectory(prefix="backup-job-", dir=paths.staging) as stage:
        root = Path(stage)
        metadata_path = root / "metadata.json"
        fd = os.open(metadata_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, allow_nan=False)
        with hooks.prepare(metadata_path, pair.dump, pair.attachments) as build:
            def write(target):
                built = build(target)
                require(type(built) is dict and built.get("backup_id") == pair.backup_id
                        and built.get("snapshot_at") == pair.snapshot_at
                        and built.get("release") == release, "packaged manifest does not match capture metadata")

            # The encryptor must finish this callback before publishing the
            # ciphertext. A failed manifest check leaves only an unlinked part.
            ciphertext = hooks.encrypt(write, paths.outbox, pair.backup_id)
    item = validate_pending(Pending(pair.backup_id, pair.snapshot_at, ciphertext.size_bytes,
                                    ciphertext.sha256, release_id, manifest, pre_migration=pre_migration))
    verify_sealed(item, output_path(paths.outbox, item.backup_id), ciphertext)
    return item, ciphertext


def _clean_staging(directory):
    # The lock covers all source-bundle staging jobs. Only remove the exact
    # TemporaryDirectory namespace we own; the capture owner cleans its pair.
    with os.scandir(directory) as scan:
        abandoned = [entry.name for entry in scan if STAGE_NAME.fullmatch(entry.name)]
    for name in abandoned:
        entry = os.stat(name, dir_fd=directory, follow_symlinks=False)
        require(stat.S_ISDIR(entry.st_mode) and entry.st_uid == os.geteuid()
                and not entry.st_mode & 0o077, "untrusted abandoned plaintext staging directory")
        shutil.rmtree(name, dir_fd=directory)
    if abandoned:
        os.fsync(directory)


def _unlink_owned(directory, name):
    item = os.stat(name, dir_fd=directory, follow_symlinks=False)
    require(stat.S_ISREG(item.st_mode) and item.st_uid == os.geteuid()
            and not item.st_mode & 0o077, "unexpected file in private backup namespace")
    os.unlink(name, dir_fd=directory)


def _clean_local_cache(directory, outbox, *, pending=None, retain_fallback=True, preferred=None):
    """Bound this job's private cache without an unprotected retry window."""
    with os.scandir(directory) as scan:
        state_names = [entry.name for entry in scan]
    with os.scandir(outbox) as scan:
        cipher_names = [entry.name for entry in scan]

    matches = [(parsed[1], name) for name in state_names
               if (parsed := RETIRED_NAME.fullmatch(name))]
    matches.sort(reverse=True)
    by_cipher = {parsed[1]: name for name in cipher_names
                 if (parsed := CIPHER_NAME.fullmatch(name))}
    protected = {pending.backup_id} if pending is not None else set()
    if retain_fallback:
        candidate = preferred if preferred in by_cipher and preferred not in protected else next(
            (backup_id for backup_id, _ in matches if backup_id in by_cipher and backup_id not in protected),
            None,
        )
        if candidate is not None:
            protected.add(candidate)

    # Keep one fallback's journal even if operator timestamps jumped. Preserve
    # every journal of the active backup only for a crash mid-retirement.
    keep_logs = {name for _, name in matches[:RETIRED_LOG_LIMIT]}
    keep_logs.update(name for backup_id, name in matches if backup_id in protected)
    state_changed = False
    for name in state_names:
        if STATE_PART.fullmatch(name) or (RETIRED_NAME.fullmatch(name) and name not in keep_logs):
            _unlink_owned(directory, name)
            state_changed = True
    if state_changed:
        os.fsync(directory)

    cipher_changed = False
    for name in cipher_names:
        parsed = CIPHER_NAME.fullmatch(name)
        if CIPHER_PART.fullmatch(name) or (parsed and parsed[1] not in protected):
            _unlink_owned(outbox, name)
            cipher_changed = True
    if cipher_changed:
        os.fsync(outbox)


def _clear_pending(directory):
    os.unlink(PENDING_FILE, dir_fd=directory)
    os.fsync(directory)


def _retire_pending(directory, previous):
    # A failed publication may have already persisted accepted_at. Preserve
    # exactly the most recent on-disk journal together with its ciphertext;
    # neither deleting the ciphertext nor promoting it is implied.
    saved = read_pending(directory)
    require(saved is not None and saved.backup_id == previous.backup_id,
            "pending identity changed during retirement")
    fields = {**saved.fields(), "pre_migration": saved.pre_migration}
    digest = hashlib.sha256(json.dumps(fields, sort_keys=True).encode("ascii")).hexdigest()
    archive = f"backup-retired-{saved.backup_id}-{digest}.json"
    try:
        os.link(PENDING_FILE, archive, src_dir_fd=directory, dst_dir_fd=directory,
                follow_symlinks=False)
    except FileExistsError:
        # A previous retirement may have crashed after linking but before
        # removing the active name. Never overwrite or trust a different file.
        original = os.stat(PENDING_FILE, dir_fd=directory, follow_symlinks=False)
        retired = os.stat(archive, dir_fd=directory, follow_symlinks=False)
        require(os.path.samestat(original, retired), "conflicting retired pending journal")
    os.fsync(directory)
    _clear_pending(directory)


def _reopen(paths, hooks, item):
    path = output_path(paths.outbox, item.backup_id)
    try:
        ciphertext = hooks.reopen(path, item.backup_id, item.size_bytes, item.sha256)
    except FileNotFoundError as exc:
        # Missing ciphertext is immediately unshippable. A missing directory
        # or tool elsewhere is not evidence that the actual file is gone.
        try:
            path.lstat()
        except FileNotFoundError:
            if path.parent.is_dir():
                raise PendingUnshippable("saved ciphertext is missing") from exc
        raise
    verify_sealed(item, path, ciphertext)
    return ciphertext


def _complete_pending(directory, hooks, item, ciphertext, *, now):
    require(hooks.verify_release(item.release_id, item.release_manifest_sha256) is True,
            "release is not externally retained")
    receipt = hooks.transmit(ciphertext)
    require(type(receipt) is bytes and receipt, "missing validated receiver receipt")
    ciphertext.confirm(receipt)
    require(hooks.verify_release(item.release_id, item.release_manifest_sha256) is True,
            "release became unavailable before acceptance")
    if item.accepted_at is None:
        item = replace(item, accepted_at=now())
        write_pending(directory, item)
    # The receiver must see the original retention intent, not the current
    # invocation's flag (a regular timer can retry a pre-migration point).
    retention = {"pre_migration": True} if item.pre_migration else {}
    published = hooks.publish_usable(**item.fields(), **retention)
    if published is True:
        return JobResult("accepted", item), "succeeded"
    require(published is False and hooks.is_superseded(
        backup_id=item.backup_id, snapshot_at=item.snapshot_at,
    ) is True, "usable snapshot was not published; exact replay retained")
    return JobResult("superseded", item), "superseded"


def run_job(paths: JobPaths, hooks: JobHooks, *, now=utc_now,
            retry_max_age_seconds=PENDING_RETRY_MAX_AGE_SECONDS, pre_migration=False) -> JobResult:
    """Prefer exact pending replay, but let a new point replace failed stale work.

    Try a retained archive before capturing. If its bytes are missing, or a
    retry fails after the configured age (default 6h), preserve the journal
    under a retired name and capture a newer point. A failed replacement
    cannot accidentally publish either point or discard the retired evidence.
    Only the same verified external receipt and release gates advance freshness.
    The private cache retains the active ciphertext and at most one retired
    fallback until a point passes the receiver and release gates; other local
    ciphertext and orphaned partial files are then reclaimable. Retired
    metadata is a bounded diagnostic history, not remote retention policy.
    A successful stale retry is followed by a fresh capture in the same run
    so an infrequent timer cannot fall behind by a full cycle.
    Caller-owned capture outputs must be cleaned by their owner.
    Root-controlled trusted directory ancestors are a deployment prerequisite.
    """
    require(type(pre_migration) is bool, "invalid requested pre-migration retention")
    require(type(retry_max_age_seconds) is int and 0 < retry_max_age_seconds <= 12 * 3600,
            "pending retry age must be between 1 second and 12 hours")
    require(len({paths.state, paths.staging, paths.outbox}) == 3, "job directories must be distinct")
    require(all(callable(value) for value in vars(hooks).values()), "all safe job hooks are required")
    with (private_directory(paths.state) as directory, private_directory(paths.staging) as stage_dir,
          private_directory(paths.outbox) as outbox_dir, private_lock(directory)):
        pinned = [os.fstat(fd) for fd in (directory, stage_dir, outbox_dir)]
        require(len({(st.st_dev, st.st_ino) for st in pinned}) == 3, "job directories alias")
        started = now()
        started_at = parse_time(started)
        require(hooks.record_attempt(state="started", started_at=started, updated_at=started) is True,
                "backup attempt could not be recorded")
        try:
            _clean_staging(stage_dir)
            item = read_pending(directory)
            _clean_local_cache(directory, outbox_dir, pending=item)
            retired = None
            previous = None
            if item is not None:
                age = (started_at - parse_time(item.snapshot_at)).total_seconds()
                try:
                    ciphertext = _reopen(paths, hooks, item)
                    result, state = _complete_pending(directory, hooks, item, ciphertext, now=now)
                except Exception as exc:
                    if not isinstance(exc, PendingUnshippable) and age < retry_max_age_seconds:
                        raise
                    _retire_pending(directory, item)
                    retired, previous, item = item, item, None
                    _clean_local_cache(directory, outbox_dir, preferred=retired.backup_id)
                else:
                    if age >= retry_max_age_seconds or (pre_migration and not item.pre_migration):
                        # A stale successful replay improves external safety but
                        # is no substitute for the current scheduled capture.
                        previous, item = item, None
                        _clear_pending(directory)
                        _clean_local_cache(directory, outbox_dir, retain_fallback=False)
            if item is None:
                item, ciphertext = new_pending(paths, hooks, after=previous, pre_migration=pre_migration)
                # Record authoritative ciphertext metadata before sending any bytes.
                write_pending(directory, item)
                result, state = _complete_pending(directory, hooks, item, ciphertext, now=now)
            require(hooks.record_attempt(state=state, started_at=started, updated_at=now()) is True,
                    "backup attempt result could not be recorded")
            # First durably clear the replay journal, then remove its local
            # ciphertext. A crash between these operations leaves an orphan
            # that the next lock holder removes, never a broken active retry.
            _clear_pending(directory)
            _clean_local_cache(directory, outbox_dir, retain_fallback=False)
            return JobResult(result.disposition, result.point, retired.backup_id if retired else None)
        except Exception as exc:
            try:
                require(hooks.record_attempt(state="failed", started_at=started, updated_at=now()) is True,
                        "backup attempt failure could not be recorded")
            except Exception:
                exc.add_note("could not persist job failure; inspect freshness and pending journal")
            raise
