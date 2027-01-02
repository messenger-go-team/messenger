"""Independent, bounded capture owner for the Tiding backup source.

Only this process may issue writer STOP/START. The source job talks to it over
a private Unix socket; loss of that caller cannot kill Docker CLI work or
release the deployment lock. No start is issued after an ambiguous STOP.
"""
from collections import Counter
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import NamedTuple
import errno
import ipaddress
import json
import os
import re
import secrets
import select
import selectors
import stat
import subprocess
import time
import threading

from archive_reader import ArchiveReader
from capture_coordinator import (
    CaptureError, CapturePlan, Container, RecoveryRecord, TERMINAL_PHASES,
    mark_phase, private_directory, read_journal_entry, reject_unresolved_journals,
    shared_lock, validate_plan, valid_backup_id,
)
from capture_staging import StageChannel, require_protected_storage
from docker_stop_authority import (
    ReceiptWriter, STOP_RECEIPT_WAIT_NS, StopAuthority, StopAuthorityError, dispatch_when_ready,
)
from postgres_generation import (
    INSIDE_FUNCTION, INSIDE_ID, INSIDE_PROBE, INSPECT_FORMAT as PG_INSPECT_FORMAT,
    PostgresGeneration, certifies_restart, parse_host as parse_postgres_host,
)
from postgres_reader import PostgresReader, SETTLED
from recovery_evidence import Evidence, RECOVERY_SLOTS, valid_writer_starts
from source_delivery import archive_limits
from production_adapter import (
    AdapterError, CONTAINER_FORMAT, VOLUME_FORMAT, FULL_ID, IMAGE_ID,
    parse_container_inspect, parse_volume_inspect,
)


NS = 1_000_000_000
EMERGENCY_RECOVERY_NS = 30 * NS
WRITER_RETURN_RESERVE_NS = 10 * NS
WRITERS = {"auth": 1, "history": 1, "chat": 2}
INVENTORY = WRITERS | {"postgres": 1, "redis": 1, "ingress": 1}
ATTACHMENTS_PATH = "/var/lib/messenger/attachments"
POSTGRES_INFO = (
    "SELECT current_database(),split_part(current_setting('server_version'),' ',1),"
    "a.version,a.dirty,h.version,h.dirty FROM public.auth_schema_migrations a "
    "CROSS JOIN public.history_schema_migrations h"
)
POSTGRES_CONNECTIONS = (
    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() "
    "AND backend_type='client backend' AND pid<>pg_backend_pid()"
)
# Trusted BusyBox's timeout execs its target (the deadline monitor is a
# separate process). Require the inner shell to prove exact PID continuity
# before execing pg_dump. A GNU-style supervisor cannot admit a reader.
# https://github.com/mirror/busybox/blob/master/coreutils/timeout.c
PG_RUNNER = (
    "pg_run() { limit=$1; shift; "
    "/bin/sh -ec 'limit=$1; shift; exec /bin/busybox timeout -k 2 \"$limit\" "
    "/bin/sh -ec \"$0\" tiding-target \"$$\" \"$@\"' "
    "'test \"$$\" = \"$1\" || exit 78; shift; exec \"$@\"' \"$limit\" \"$@\"; }; "
)
PG_TIMEOUT_RECEIPT = "tiding-direct-pg-timeout"
PG_TIMEOUT_PROBE = PG_RUNNER + "pg_run 3 /bin/sh -ec 'printf \"tiding-direct-pg-timeout\\n\"'"
# The live outer shell has awaited the direct reader even when its status
# reflects a signal. If the outer shell itself dies, no marker is emitted
# and exec_die with a signal status still cannot prove settlement.
PG_TERMINAL = (
    # Preserve settlement when the owner dies after START. Publish only after
    # awaiting the direct reader, or proving that admission did not happen.
    'umask 077; mkdir -- "$3.settled" 2>/dev/null || :; '
    "printf 'tiding-capture-command-completed\\n' >&2; "
    'case "$status" in 0|78) exit "$status";; *) exit 79;; esac'
)
# Admission atomically removes the exact private path; revocation
# atomically renames it to a witness in the same directory. Only one wins.
# The same-container witness survives a lost receipt or capture owner.
PG_VERIFY_SETTLED = ('test -d "$1.settled" && test ! -L "$1.settled" && test -O "$1.settled" && '
                     'printf "settled:%s\\n" "$1"')
PG_GATE = re.compile(r"/tmp/\.tiding-backup-pg-[0-9a-f]{32}")
PG_CREATE_GATE = (
    'command -v rmdir >/dev/null; command -v mv >/dev/null; '
    'test ! -e "$1.settled"; test ! -L "$1.settled"; '
    'test ! -e "$1.revoked"; test ! -L "$1.revoked"; '
    'umask 077; mkdir -- "$1"; printf "opened:%s\\n" "$1"'
)
PG_REVOKED_PREDICATE = (
    'test ! -e "$1" && test ! -L "$1" && test -d "$1.revoked" '
    '&& test ! -L "$1.revoked" && test -O "$1.revoked"'
)
PG_VERIFY_REVOKED = PG_REVOKED_PREDICATE + ' && printf "revoked:%s\\n" "$1"'
PG_REVOKE_GATE = (
    'revoked() { ' + PG_REVOKED_PREDICATE + '; }; '
    'if ! revoked "$1" && test -d "$1" && test ! -L "$1" && test -O "$1" '
    '&& test ! -e "$1.revoked" && test ! -L "$1.revoked"; then '
    'mv -T -- "$1" "$1.revoked" 2>/dev/null || :; fi; '
    'if revoked "$1"; then printf "revoked:%s\\n" "$1"; '
    'else printf "not-revoked:%s\\n" "$1"; fi'
)
PG_CLEAR_GATE_WITNESSES = 'rmdir -- "$1.settled" "$1.revoked" 2>/dev/null || :'
PG_ADMIT = (
    INSIDE_FUNCTION
    + 'status=78; if generation=$(pg_generation 2>/dev/null) && test "$generation" = "$4" '
    '&& rmdir -- "$3" 2>/dev/null; then '
)
DUMP_SCRIPT = (
    PG_RUNNER + PG_ADMIT
    + 'if test "$POSTGRES_DB" = "$1" && test "$POSTGRES_USER" = postgres; then '
    'status=0; pg_run "$2" pg_dump -Fc -U postgres -d "$1" 2>/dev/null || status=$?; fi; fi; '
    + PG_TERMINAL
)
ARCHIVE_SCRIPT = (
    'status=0; timeout -k 2 "$1" tar -C /files -czf - . 2>/dev/null || status=$?; '
    "printf 'tiding-capture-command-completed\\n' >&2; exit \"$status\""
)
LAB_HANG_SCRIPT = (
    PG_RUNNER + PG_ADMIT + 'status=0; pg_run "$2" sleep 3600 2>/dev/null || status=$?; fi; '
    + PG_TERMINAL
)
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "LANG": "C", "DOCKER_CONFIG": "/dev/null"}
LOCALLY_UNDISPATCHED_ERRNOS = frozenset((errno.EAGAIN, errno.EMFILE, errno.ENFILE, errno.ENOMEM))
# CPython reports these from the local executable setup / execve path
# without returning any launched CLI. Retain the proof, but don't retry
# a missing, inaccessible, invalid or text-busy executable in this run.
LOCALLY_UNDISPATCHED_EXEC_ERRNOS = frozenset((errno.ENOENT, errno.EACCES, errno.ENOEXEC, errno.ETXTBSY))


class CaptureRuntimeError(CaptureError):
    pass


class DockerReadUnavailable(CaptureRuntimeError):
    """A read-only CLI command failed without returning a verifiable result."""


class RecoveryScopeMismatch(CaptureRuntimeError):
    def __init__(self):
        super().__init__("Docker recovery scope differs from the exact original writers")


RETRYABLE_DOCKER_READ_ERRORS = (DockerReadUnavailable, subprocess.TimeoutExpired, ConnectionError)


class RecoveryStartAdmission:
    """Share a permanent scope rejection across the START waves of one capture."""

    def __init__(self):
        self.launch_lock = threading.Lock()
        self._rejected = threading.Event()
        self.stop_authority = None
        self.check_generation = None

    def pin_generations(self, docker, rows, expected):
        require(valid_writer_starts(expected, tuple(row.id for row in rows)),
                "invalid pinned writer generations")
        originals = {row.id: row for row in rows}
        self.check_generation = lambda target, deadline: (
            docker.writer_start_times((originals[target],), deadline) == {target: expected[target]})

    @property
    def rejected(self):
        return self._rejected.is_set()

    @contextmanager
    def launch(self, target, deadline):
        # Lock order: whole-scope rejection, then live per-ID evidence.
        # Neither inspection nor intent/receipt fsync holds either lock.
        with self.launch_lock:
            gate = (self.stop_authority.start_admission(target)
                    if self.stop_authority is not None else nullcontext((True, False)))
            with gate as (valid, vetoed):
                yield valid and not self.rejected and time.monotonic_ns() < deadline, vetoed

    def reject(self):
        with self.launch_lock:
            self._rejected.set()


def require(condition, message):
    if not condition:
        raise CaptureRuntimeError(message)


def left(deadline):
    remaining = (deadline - time.monotonic_ns()) / NS
    require(remaining > 0, "capture operation deadline expired")
    return remaining


def utc():
    return datetime.now(timezone.utc)


def peer_lost(peer):
    if peer is None:
        return False
    return bool(select.select([peer], [], [], 0)[0])


def checked_count(rows, expected, message):
    require(Counter(row.service for row in rows) == expected
            and len({row.id for row in rows}) == len(rows), message)


def new_output(path):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    return os.fdopen(fd, "wb", buffering=0)


@dataclass(frozen=True)
class Snapshot:
    stage_id: str
    backup_id: str
    snapshot_at: str
    metadata: dict

    def wire(self):
        return vars(self)


class CaptureOutcome(NamedTuple):
    settled: bool
    valid: bool
    durable: bool = True


class ReaderAdmission:
    """An incomplete worker may not issue START after the owner has closed."""

    def __init__(self):
        self._lock = threading.Lock()
        self._admitted = False
        self._settled = False
        self._closed = False

    def begin(self, deadline):
        with self._lock:
            if self._closed or time.monotonic_ns() >= deadline:
                return False
            self._admitted = True
            return True

    def settle(self):
        with self._lock:
            self._settled = True

    def positively_settled(self):
        with self._lock:
            return self._settled

    def close(self):
        with self._lock:
            self._closed = True
            return self._settled or not self._admitted


def bounded_local(action, deadline, *, release=None):
    """Wait briefly for private disk work that itself cannot invoke Docker."""
    until = min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
    gate = threading.Event()
    allowed = False
    saved = False

    def write():
        nonlocal saved
        gate.wait()
        if not allowed:
            return
        try:
            action()
            saved = True
        except (OSError, CaptureError):
            pass
        finally:
            if release is not None:
                release()

    try:
        if time.monotonic_ns() >= until:
            return False
        worker = threading.Thread(target=write, daemon=True)
        worker.start()
        allowed = True
    except (OSError, RuntimeError):
        return False
    finally:
        gate.set()
        if not allowed and release is not None:
            release()
    worker.join(max(0, until - time.monotonic_ns()) / NS)
    return not worker.is_alive() and saved


class StartIntent:
    """One prearmed local worker owns the replaceable token and its receipt.

    The caller alone can invoke Docker, only after this worker durably
    prepares the exact token. If preparation overruns the bounded wait,
    the caller cancels BEFORE any Popen; the worker may eventually save
    positive non-dispatch but can never perform the daemon operation.
    Its duplicate maintenance-lock FD prevents a later owner racing the
    token even if the caller returns before local I/O completes.
    """

    def __init__(self, evidence, target, owner_fd, writer):
        self.evidence, self.target, self.owner_fd, self.writer = evidence, target, owner_fd, writer
        self._prepared = threading.Event()
        self._decided = threading.Event()
        self._ok = False
        self._outcome = None

    def write(self):
        try:
            if self._decided.is_set():
                return  # cancelled before this worker even began
            token = self.evidence.start_intent(self.target)
            self._ok = True
            self._prepared.set()
            self._decided.wait()
            if self._outcome == "denied":
                self.evidence.start_denied(self.target, token)
            elif self._outcome is not None:
                self.evidence.start_done(self.target, token, dispatched=self._outcome)
        finally:
            os.close(self.owner_fd)
            self._prepared.set()

    def prepare(self, deadline):
        until = min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
        if self._prepared.wait(max(0, until - time.monotonic_ns()) / NS) and self._ok:
            return True
        self.close(False)  # caller has not and will not admit a START
        return False

    def finish(self, dispatched, deadline):
        self.close(dispatched)
        return self.writer.wait(deadline)

    def close(self, dispatched=None):
        # A single caller provides the cancellation or actual result. An
        # ambiguous reply deliberately has no positive terminal receipt.
        if not self._decided.is_set():
            self._outcome = dispatched
            self._decided.set()

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        self.close()


def bounded_reader_receipt(evidence, kind, target, deadline, *, writer):
    if evidence is None:
        return True
    return writer is not None and writer.persist(lambda: evidence.reader_done(kind, target), deadline)


def bounded_payload_sync(output, deadline):
    # Local outputs are unbuffered. Give the worker its own exact fd so
    # closing the capture stream cannot retarget or invalidate its sync.
    try:
        output.flush()
        fd = os.dup(output.fileno())
    except OSError:
        return False
    return bounded_local(lambda: os.fsync(fd), deadline, release=lambda: os.close(fd))


def mark_capture_admission(directory, record, snapshot_at, deadline):
    """Bound preparation/fsync; only the lock owner may publish the phase."""
    def run(fd, action):
        pinned = os.dup(fd)
        if not bounded_local(lambda: action(pinned), deadline, release=lambda: os.close(pinned)):
            raise CaptureRuntimeError("capturing phase could not be durably recorded; no reader START")

    def prepare(fd, payload):
        def write(pinned):
            require(os.write(pinned, payload) == len(payload), "short capture journal write")
            os.fsync(pinned)
        run(fd, write)

    mark_phase(directory, record, "capturing", snapshot_at=snapshot_at,
               prepare=prepare, sync_directory=lambda fd: run(fd, os.fsync))


class Docker:
    """Fixed local Docker CLI. A positive CLI reply is required for mutations."""

    def __init__(self, path, sock, project, database, network, volume, target_subnet, max_capture_bytes):
        self.socket_path = sock
        self.tool = (str(path), "--host", "unix://" + str(sock))
        self.project, self.database, self.network, self.volume = project, database, network, volume
        self.subnet = ipaddress.IPv4Network(target_subnet)
        self.max_capture_bytes = max_capture_bytes

    def read(self, *args, deadline):
        backoff = .05
        while True:
            try:
                result = subprocess.run(
                    (*self.tool, *args), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    timeout=min(left(deadline), 5), check=False,
                )
            except OSError as exc:
                # A pressure spike also affects the read-only exact-ID
                # inspect before START. Retry non-dispatch, not a received
                # invalid result, within the caller's monotonic deadline.
                if exc.errno not in LOCALLY_UNDISPATCHED_ERRNOS:
                    raise
                time.sleep(min(backoff, left(deadline)))
                backoff = min(.5, backoff * 2)
                continue
            require(len(result.stdout) <= 128 * 1024, "pinned Docker read could not be verified")
            if result.returncode:
                raise DockerReadUnavailable("pinned Docker read could not be verified")
            return result.stdout.decode("utf-8").strip()

    def inspect(self, ids, deadline):
        require(bool(ids) and all(FULL_ID.fullmatch(item) for item in ids), "invalid scoped container IDs")
        template = CONTAINER_FORMAT.replace('"messenger-production_default"', json.dumps(self.network))
        return parse_container_inspect(
            self.read("container", "inspect", "--format", template, *ids, deadline=deadline), ids,
        )

    def inventory(self, deadline):
        ids = tuple(self.read("container", "ls", "--all", "--quiet", "--no-trunc", "--filter",
                              f"label=com.docker.compose.project={self.project}", deadline=deadline).split())
        require(len(ids) == sum(INVENTORY.values()), "unexpected project container count")
        rows = self.inspect(ids, deadline)
        checked_count(rows, INVENTORY, "unexpected project compose inventory")
        require(all(row.project == self.project and IMAGE_ID.fullmatch(row.image) for row in rows),
                "container is not pinned to the target project")
        return {s: tuple(row for row in rows if row.service == s) for s in INVENTORY}

    def address(self, row):
        ip = ipaddress.IPv4Address(row.default_ip)
        require(ip in self.subnet and ip not in (self.subnet.network_address, self.subnet.broadcast_address),
                "readiness target does not belong to the pinned network")
        return str(ip)

    def verify_resources(self, rows, deadline, *, state_dir=None):
        if state_dir is not None:
            ArchiveReader(self.socket_path, state_dir, self.project, self.volume).cleanup(deadline)
        volume = parse_volume_inspect(self.read("volume", "inspect", "--format", VOLUME_FORMAT,
                                                self.volume, deadline=deadline))
        require((volume.name, volume.project, volume.compose_volume) ==
                (self.volume, self.project, "attachments_data"), "unexpected attachments volume identity")
        history = rows["history"][0]
        matches = [m for m in history.mounts if m.name == self.volume or m.destination == ATTACHMENTS_PATH]
        require(len(matches) == 1 and (matches[0].type, matches[0].name, matches[0].destination,
                                       matches[0].read_write) ==
                ("volume", self.volume, ATTACHMENTS_PATH, True), "unexpected History attachment mount")
        mounts = self.read("container", "ls", "--all", "--no-trunc", "--quiet", "--filter",
                           f"volume={self.volume}", deadline=deadline).split()
        require(mounts == [history.id], "attachments volume is not exclusively attached to History")
        private = self.read("container", "inspect", "--format", "{{json .HostConfig.PortBindings}}",
                            rows["postgres"][0].id, deadline=deadline)
        require(json.loads(private) in ({}, None), "PostgreSQL must not publish host ports")
        wanted_network_ids = {row.id for name, items in rows.items() if name != "redis" for row in items}
        network_peers = self.read("network", "inspect", "--format", "{{json .Containers}}",
                                  self.network, deadline=deadline)
        require(set(json.loads(network_peers)) == wanted_network_ids,
                "unknown client is currently attached to the database network")

    def pg(self, postgres, query, deadline):
        return self.read("exec", postgres.id, "psql", "-XAt", "-F", "|", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", self.database, "-c", query, deadline=deadline)

    def postgres_generation(self, postgres, deadline):
        def host():
            return parse_postgres_host(
                self.read("container", "inspect", "--format", PG_INSPECT_FORMAT, postgres.id, deadline=deadline),
                target=postgres.id, image=postgres.image, project=self.project,
            )

        before = host()
        inside = self.read("exec", postgres.id, "/bin/sh", "-ec", INSIDE_PROBE, "identity", deadline=deadline)
        require(INSIDE_ID.fullmatch(inside) and before == host(), "PostgreSQL changed while attesting its generation")
        return PostgresGeneration(before, inside)

    def postgres_restart_ready(self, postgres, previous, pair, deadline):
        try:
            current = self.postgres_generation(postgres, deadline)
            if not certifies_restart(previous, current, pair):
                return False
            if self.pg(postgres, "SELECT 1", deadline) != "1":
                return False
            return self.postgres_generation(postgres, deadline) == current
        except (ValueError, OSError, CaptureError, subprocess.SubprocessError):
            return False

    def verify_postgres_timeout(self, postgres, deadline):
        result = self.read("exec", postgres.id, "/bin/sh", "-ec", PG_TIMEOUT_PROBE, "tiding-timeout-probe",
                           deadline=deadline)
        require(result == PG_TIMEOUT_RECEIPT, "pinned PostgreSQL timeout cannot exec the direct reader")

    def open_postgres_gate(self, postgres, deadline):
        def open_once():
            gate = "/tmp/.tiding-backup-pg-" + secrets.token_hex(16)
            opened = self.read("exec", postgres.id, "/bin/sh", "-ec", PG_CREATE_GATE, "gate", gate,
                               deadline=deadline)
            require(opened == "opened:" + gate, "PostgreSQL backup admission could not be established")
            return gate

        # Probe both real helper operations on an independent, single-use
        # path while all writers are still ready. A minimized PostgreSQL
        # image without rmdir or atomic gate rename must fail before STOP,
        # not during recovery from another fault.
        probe = open_once()
        require(self.revoke_postgres_gate(postgres, probe, deadline) is True,
                "PostgreSQL backup admission could not be positively revoked")
        self.clear_postgres_gate_witnesses(postgres, probe, deadline)
        return open_once()

    def revoke_postgres_gate(self, postgres, gate, deadline):
        require(PG_GATE.fullmatch(gate), "invalid PostgreSQL backup admission path")
        try:
            outcome = self.read("exec", postgres.id, "/bin/sh", "-ec", PG_REVOKE_GATE, "gate", gate,
                                deadline=deadline)
            if outcome == "revoked:" + gate:
                return True
            if outcome == "not-revoked:" + gate:
                return False  # absence is not evidence that we won admission
        except (OSError, ValueError, CaptureError, subprocess.SubprocessError):
            pass
        return None  # a subsequent call can retrieve a lost revocation receipt

    def postgres_reader_settled(self, postgres, gate, deadline):
        require(isinstance(gate, str) and PG_GATE.fullmatch(gate), "invalid PostgreSQL backup admission path")
        try:
            return self.read("exec", postgres.id, "/bin/sh", "-ec", PG_VERIFY_SETTLED, "gate", gate,
                             deadline=deadline) == "settled:" + gate
        except (OSError, ValueError, CaptureError, subprocess.SubprocessError):
            return False

    def postgres_gate_revoked(self, postgres, gate, deadline):
        """Read an existing exact revocation witness, never change the gate."""
        require(isinstance(gate, str) and PG_GATE.fullmatch(gate), "invalid PostgreSQL backup admission path")
        try:
            return self.read("exec", postgres.id, "/bin/sh", "-ec", PG_VERIFY_REVOKED, "gate", gate,
                             deadline=deadline) == "revoked:" + gate
        except (OSError, ValueError, CaptureError, subprocess.SubprocessError):
            return False

    def clear_postgres_gate_witnesses(self, postgres, gate, deadline):
        require(isinstance(gate, str) and PG_GATE.fullmatch(gate), "invalid PostgreSQL backup admission path")
        try:
            self.read("exec", postgres.id, "/bin/sh", "-ec", PG_CLEAR_GATE_WITNESSES,
                      "gate", gate, deadline=deadline)
        except (OSError, ValueError, CaptureError, subprocess.SubprocessError):
            pass

    def discard_postgres_gate(self, postgres, gate):
        deadline = time.monotonic_ns() + 2 * NS
        self.revoke_postgres_gate(postgres, gate, deadline)
        self.clear_postgres_gate_witnesses(postgres, gate, deadline)

    def prove_ready(self, original, ingress, deadline):
        exact = (*original, ingress)
        ids = tuple(item.id for item in exact)
        while time.monotonic_ns() < deadline:
            try:
                current = {row.id: row for row in self.inspect(ids, deadline)}
                require(len({self.address(row) for row in current.values()}) == len(exact),
                        "readiness IPs are not unique")
                require(all(
                    current[old.id].project == self.project
                    and current[old.id].image == old.image
                    and current[old.id].service == old.service
                    and current[old.id].status == "running" for old in exact
                ), "original writers are not running")

                def probe(old):
                    target = self.address(current[old.id])
                    self.read("exec", ingress.id, "wget", "-q", "-T", "2", "-O", "/dev/null",
                              f"http://{target}:8080/readyz", deadline=deadline)

                def safe_probe(old):
                    try:
                        probe(old)
                    except (CaptureRuntimeError, ValueError, subprocess.SubprocessError, OSError):
                        return False
                    return True

                probes = dispatch_when_ready(original, safe_probe, on_worker_error=lambda _old: False, deadline=deadline)
                if probes is None:
                    # No probes were dispatched, and reads are also safe serially.
                    probes = tuple(safe_probe(old) for old in original)
                require(all(probes), "not all original writers passed readiness")
                after = {row.id: row for row in self.inspect(ids, deadline)}
                if after == current:
                    return time.monotonic_ns()
            except (CaptureRuntimeError, ValueError, subprocess.SubprocessError, OSError):
                pass
            remaining = (deadline - time.monotonic_ns()) / NS
            if remaining > 0:
                time.sleep(min(0.15, remaining))
        raise CaptureRuntimeError("not all original writers returned to readiness")

    def readiness_generations(self, rows, deadline):
        """Detect exact IDs restarting even without an IP or status change."""
        ids = tuple(row.id for row in rows)
        require(ids and len(ids) == len(set(ids)) and all(FULL_ID.fullmatch(t) for t in ids),
                "invalid readiness generation scope")
        raw = self.read("container", "inspect", "--format", "{{.Id}} {{.State.StartedAt}} {{.State.Pid}}",
                        *ids, deadline=deadline)
        by_id = {}
        for line in raw.splitlines():
            fields = line.split()
            require(len(fields) == 3 and fields[0] in ids and fields[0] not in by_id
                    and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z", fields[1])
                    and re.fullmatch(r"[1-9][0-9]{0,9}", fields[2]), "writer generation is not running")
            by_id[fields[0]] = tuple(fields[1:])
        require(set(by_id) == set(ids), "incomplete writer generation proof")
        return by_id

    def writer_start_times(self, rows, deadline):
        """Observe StartedAt on exact Docker IDs, even while they are exited."""
        ids = tuple(row.id for row in rows)
        require(ids and len(ids) == len(set(ids)) and all(FULL_ID.fullmatch(t) for t in ids),
                "invalid writer generation query")
        raw = self.read("container", "inspect", "--format", "{{.Id}} {{.State.StartedAt}}",
                        *ids, deadline=deadline)
        by_id = {}
        for line in raw.splitlines():
            fields = line.split()
            require(len(fields) == 2 and fields[0] not in by_id, "malformed writer generation")
            by_id[fields[0]] = fields[1]
        require(valid_writer_starts(by_id, ids), "unverified writer generations")
        return by_id

    def transition(self, argv_rows, deadline, *, evidence=None, admission=None):
        """One process per exact target. On timeout, report ambiguous, never retry."""
        # Duplicate the existing maintenance lock while the calling
        # owner is still live. The group collector may return while a
        # worker is paused, so a late worker must never dup a recycled FD.
        leases, lease_lock = {}, threading.Lock()
        if evidence is not None:
            targets = [argv[-1] for argv in argv_rows]
            require(len(targets) == len(set(targets)), "duplicate START targets")
            for target in targets:
                try:
                    leases[target] = evidence.pin_owner()
                except OSError:
                    pass  # unpinned target cannot admit a START

        def run(argv):
            # Leave time for the caller's independent readiness probes after
            # spending part of the window on positively unsent local retries.
            budget = max(0, deadline - time.monotonic_ns())
            retry_until = deadline - min(5 * NS, budget // 3)
            if time.monotonic_ns() >= retry_until:
                return False  # no writer request admitted
            if evidence is None:
                return attempt(argv, retry_until, None)
            with lease_lock:
                owner_fd = leases.pop(argv[-1], None)
            if owner_fd is None:
                return False
            try:
                writer = ReceiptWriter.arm(retry_until)
                if writer is None:
                    return False  # no intent or daemon request admitted
                with writer:
                    intent = StartIntent(evidence, argv[-1], owner_fd, writer)
                    # Transfer ownership before waking the worker; it may
                    # complete immediately. Never close its FD from the
                    # caller's finally after a successful submission.
                    owner_fd = None
                    if not writer.submit(intent.write):
                        os.close(intent.owner_fd)
                        return False
                    with intent:
                        if not intent.prepare(retry_until):
                            return False
                        return attempt(argv, retry_until, intent)
            finally:
                if owner_fd is not None:
                    os.close(owner_fd)

        def attempt(argv, retry_until, intent):
            backoff = .05
            denied = False
            while time.monotonic_ns() < retry_until:
                if admission is not None and admission.check_generation is not None:
                    # Do not do Docker reads under either launch lock. The
                    # exact live veto is checked again after the read.
                    try:
                        if not admission.check_generation(argv[-1], retry_until):
                            denied = True
                            break
                    except RETRYABLE_DOCKER_READ_ERRORS:
                        remaining = (retry_until - time.monotonic_ns()) / NS
                        if remaining <= 0:
                            break
                        time.sleep(min(backoff, remaining))
                        backoff = min(.5, backoff * 2)
                        continue
                    except (CaptureError, AdapterError, OSError, ValueError, subprocess.SubprocessError):
                        break  # unknown generation, no local dispatch
                try:
                    # Serialise the final check and CLI launch with scope rejection.
                    # Intents are already durable, and receipt I/O and process waits
                    # stay outside the lock so other waves can still make progress.
                    gate = (admission.launch(argv[-1], retry_until) if admission is not None
                            else nullcontext((time.monotonic_ns() < retry_until, False)))
                    with gate as (permitted, denied):
                        if not permitted:
                            break
                        proc = subprocess.Popen(
                            (*self.tool, *argv), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        )
                except OSError as exc:
                    # Only retry a transient local fork/pipe failure. A
                    # recognised execve failure also proves non-dispatch,
                    # but requires a fresh run after fixing the executable.
                    if exc.errno in LOCALLY_UNDISPATCHED_EXEC_ERRNOS:
                        break
                    if exc.errno not in LOCALLY_UNDISPATCHED_ERRNOS:
                        return False
                    remaining = (retry_until - time.monotonic_ns()) / NS
                    if remaining <= 0:
                        break
                    time.sleep(min(backoff, remaining))
                    backoff = min(.5, backoff * 2)
                    continue
                with proc:
                    try:
                        done = proc.wait(timeout=left(retry_until)) == 0
                        if done and intent is not None:
                            return intent.finish(True, deadline)
                        return done
                    except (CaptureRuntimeError, subprocess.SubprocessError):
                        proc.kill()
                        proc.wait()
                        return False
            # Only proven local non-dispatch paths reach here: retry
            # exhaustion, recognised execve failure, expiry or scope rejection
            # before Popen. A revoked per-ID grant is different from a
            # retryable local failure: do not let the next owner regrant
            # authority using a stale STOP receipt.
            if intent is not None:
                intent.finish("denied" if denied else False, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
            return False
        try:
            results = dispatch_when_ready(argv_rows, run, on_worker_error=lambda _argv: False, deadline=deadline)
            if results is None:
                # Positive group non-dispatch: try each already fenced START
                # once, serially, without risking a duplicate daemon request.
                # Intent preparation and receipt waits are bounded per ID;
                # a stalled or failed local write cannot starve safe peers.
                results = []
                for argv in argv_rows:
                    try:
                        results.append(run(argv))
                    except Exception:
                        results.append(False)
            return all(results)
        finally:
            with lease_lock:
                for fd in leases.values():
                    os.close(fd)
                leases.clear()  # a late, unclaimed worker may not dispatch

    def arm_stops(self, rows, ingress, deadline, *, postgres):
        owner = StopAuthority(self.socket_path, tuple(row.id for row in rows), ingress.id, postgres.id)
        try:
            owner.arm(deadline)
        except (StopAuthorityError, OSError, ValueError) as exc:
            owner.close()
            raise CaptureRuntimeError("Docker STOP proof channel failed preflight") from exc
        return owner

    def start(self, rows, *, deadline, evidence=None, admission=None):
        """True only if every exact START succeeds and, with evidence, its
        token-bound positive receipt was synced by the completed worker.
        No inference from observed running state or pending writes.
        """
        return self.transition([("start", row.id) for row in rows], deadline, evidence=evidence, admission=admission)

    def capture(self, postgres, stage, plan, cutoff, settle_deadline, peer, fault=None, *, remote=False, stop_authority=None,
                postgres_gate, postgres_generation, evidence=None):
        """Run bounded readers and settle them before resuming the writers.

        An archive reader without its wrapper receipt can be fenced by the
        daemon removing its exact helper. A disconnect alone proves nothing.
        """
        # Fsync or scheduling can spend the final capture budget before the
        # first reader dispatch. That path is positive nondispatch, never an
        # ambiguous reader that prevents recovering the writers.
        remaining = (cutoff - time.monotonic_ns()) // NS - 3
        if remaining < 1:
            return CaptureOutcome(True, False)
        drain_until = min(cutoff + 3 * NS, settle_deadline)
        writer_reserve = min(WRITER_RETURN_RESERVE_NS, (settle_deadline - drain_until) // 2)
        proof_until = settle_deadline - writer_reserve
        pg_admission, archive_admission = ReaderAdmission(), ReaderAdmission()
        require(PG_GATE.fullmatch(postgres_gate) and INSIDE_ID.fullmatch(postgres_generation.inside),
                "invalid PostgreSQL backup admission scope")
        label = "tiding-backup-" + plan.backup_id.lower()
        corpus = (
            (stage / "postgres.dump", ("/bin/sh", "-ec", DUMP_SCRIPT,
                                      "dump", self.database, str(remaining), postgres_gate, postgres_generation.inside)),
            (stage / "attachments.tar.gz", None),
        )
        if fault == "hang":
            # A real in-container reader hangs until its independent process
            # deadline. A synthetic delayed return cannot verify that path.
            corpus = ((corpus[0][0], ("/bin/sh", "-ec",
                                     LAB_HANG_SCRIPT, "hang", self.database, str(remaining), postgres_gate,
                                     postgres_generation.inside)), corpus[1])
        corrupt = fault == "capture-corrupt"
        channel = None
        if remote:
            try:
                channel = StageChannel(peer, plan.backup_id, cutoff)
            except (CaptureError, OSError):
                return CaptureOutcome(True, False)  # no reader was launched

        def read_stream(path, argv, stream_deadline):
            if time.monotonic_ns() >= cutoff or peer_lost(peer):
                return (True, False)  # command positively never issued by this worker
            try:
                if channel is not None:
                    output = channel.output(path.name)
                else:
                    output = (open("/dev/full", "wb", buffering=0)
                              if fault == "write-failure" and path.name == "postgres.dump" else new_output(path))
            except OSError:
                return (True, False)  # positive nondispatch: Docker was never launched
            settled, launched = False, False
            try:
                # The CLI consumes the engine response independently of the
                # capture filesystem. On ENOSPC, EIO or size limit, drain and
                # verify terminal settlement rather than killing the reader.
                with output:
                    if peer_lost(peer) or not archive_admission.begin(cutoff):
                        return True, False  # output setup may have consumed the admission window
                    proc = subprocess.Popen(
                        (*self.tool, *argv), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    )
                    launched = True
                    with proc:
                        hard_timeout = False
                        saved = True
                        count = 0
                        status_tail = b""
                        with selectors.DefaultSelector() as selector:
                            selector.register(proc.stdout, selectors.EVENT_READ, "data")
                            selector.register(proc.stderr, selectors.EVENT_READ, "status")
                            while selector.get_map():
                                remaining = (stream_deadline - time.monotonic_ns()) / NS
                                if remaining <= 0:
                                    proc.kill()
                                    hard_timeout = True
                                    break
                                for key, _ in selector.select(min(remaining, 0.1)):
                                    chunk = os.read(key.fileobj.fileno(), 65536)
                                    if not chunk:
                                        selector.unregister(key.fileobj)
                                    elif key.data == "status":
                                        status_tail = (status_tail + chunk)[-len(SETTLED):]
                                    elif saved:
                                        count += len(chunk)
                                        saved = (count <= self.max_capture_bytes
                                                 and time.monotonic_ns() < cutoff and not peer_lost(peer))
                                        if saved:
                                            try:
                                                saved = output.write(chunk) == len(chunk)
                                            except (OSError, CaptureError):
                                                saved = False
                        wait_left = max(0.01, (stream_deadline - time.monotonic_ns()) / NS)
                        try:
                            code = proc.wait(timeout=wait_left)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait()
                            return (False, False)
                        settled = not hard_timeout and status_tail == SETTLED
                        if settled:
                            archive_admission.settle()
                        if settled and code == 0 and saved and count > 0:
                            return True, channel is not None or bounded_payload_sync(output, proof_until)
                        # Do not let a buffered output close after ENOSPC
                        # override a previously obtained positive daemon receipt.
                        return (settled, False)
            except (CaptureRuntimeError, OSError, subprocess.SubprocessError):
                # Popen failure (fork/pipe/exec) is distinct from losing an
                # already launched Docker client's terminal reader proof.
                return (not launched or settled, False)

        def read_postgres(path, argv, writer):
            if time.monotonic_ns() >= cutoff or peer_lost(peer):
                return CaptureOutcome(True, False)
            try:
                output = (channel.output(path.name) if channel is not None else
                          open("/dev/full", "wb", buffering=0) if fault == "write-failure" else new_output(path))
            except OSError:
                return CaptureOutcome(True, False)
            settled, attempted = False, False
            try:
                with output:
                    reader = PostgresReader(self.socket_path, postgres.id)
                    target = reader.prepare(argv, min(cutoff, time.monotonic_ns() + 5 * NS))
                    if target is None or time.monotonic_ns() >= cutoff or peer_lost(peer):
                        return CaptureOutcome(True, False)
                    if stop_authority is not None:
                        stop_authority.watch_exec(postgres.id, target)
                    saved, count = True, 0

                    def consume(block):
                        nonlocal count, saved
                        count += len(block)
                        if count > self.max_capture_bytes or time.monotonic_ns() >= cutoff or peer_lost(peer):
                            saved = False
                        if saved:
                            try:
                                if output.write(block) != len(block):
                                    saved = False
                            except (OSError, CaptureError):
                                saved = False

                    def reconcile(target, deadline):
                        completed = (stop_authority.completed_exec if stop_authority is not None
                                     else lambda *_: False)
                        revoked = None
                        while time.monotonic_ns() < deadline:
                            if completed(target, time.monotonic_ns()):
                                return True
                            if revoked is not False:
                                revoked = self.revoke_postgres_gate(
                                    postgres, postgres_gate, min(deadline, time.monotonic_ns() + 2 * NS),
                                )
                                if revoked is True:
                                    return True
                            # The exact wrapper can finish even if both the
                            # attached response and its live event were lost.
                            # Like a positive revoke, this only permits writer
                            # recovery, never authorization of the dump.
                            if self.postgres_reader_settled(
                                postgres, postgres_gate, min(deadline, time.monotonic_ns() + 2 * NS),
                            ):
                                return True
                            pair = stop_authority.postgres_restart() if stop_authority is not None else None
                            if pair is not None and self.postgres_restart_ready(
                                    postgres, postgres_generation, pair, min(deadline, time.monotonic_ns() + 2 * NS)):
                                # A delayed reader in the new generation cannot
                                # consume its old, generation-bound gate either.
                                return True
                            remaining = (deadline - time.monotonic_ns()) / NS
                            if remaining > 0:
                                time.sleep(min(.1, remaining))
                        return completed(target, deadline)

                    if evidence is not None:
                        evidence.reader_intent("postgres", target)
                    if peer_lost(peer) or not pg_admission.begin(cutoff):
                        durable = bounded_reader_receipt(evidence, "postgres", target, proof_until, writer=writer)
                        return CaptureOutcome(True, False, durable)
                    attempted = True
                    settled, valid = reader.stream(target, drain_until, proof_until, consume, reconcile,
                                                   admission_deadline=cutoff)
                    if not settled:
                        return CaptureOutcome(False, False, False)
                    pg_admission.settle()
                    durable = bounded_reader_receipt(evidence, "postgres", target, proof_until, writer=writer)
                    valid = (durable and valid and saved and count > 0
                             and (channel is not None or bounded_payload_sync(output, proof_until)))
                    return CaptureOutcome(True, valid, durable)
            except (OSError, CaptureError, StopAuthorityError):
                return CaptureOutcome(not attempted or settled, False, False)

        def read_payload(spec):
            path, argv = spec
            writer = ReceiptWriter.arm(cutoff) if evidence is not None else None
            if evidence is not None and writer is None:
                # The worker has not created or admitted a reader; its
                # peer can settle independently. This capture is invalid.
                return CaptureOutcome(True, False)
            with writer if writer is not None else nullcontext():
                if argv is not None:
                    return read_postgres(path, argv, writer)
                return read_archive(path, writer)

        def read_archive(path, writer):
            # Do not let the CLI combine a lost CREATE/START into one opaque
            # outcome. CREATE cannot launch a reader; only this worker can
            # issue one attached START for the newly issued full ID.
            now = time.monotonic_ns()
            if now >= cutoff or peer_lost(peer):
                return CaptureOutcome(True, False)
            authority = ArchiveReader(self.socket_path, plan.state_dir, self.project, self.volume)
            target = authority.prepare(label, postgres.image, ARCHIVE_SCRIPT, remaining,
                                       min(cutoff, now + 5 * NS))
            if target is None:
                return CaptureOutcome(True, False)  # CREATE alone cannot start the archive
            settled, valid = False, False
            intended = False
            if evidence is not None:
                try:
                    evidence.reader_intent("archive", target)
                    intended = True
                except (OSError, CaptureError):
                    # An intent write may have happened. No START was
                    # admitted, but keep the exact helper for a subsequent
                    # owner to reconcile if that intent became visible.
                    return CaptureOutcome(True, False, False)
            try:
                # Reserve time for positive Engine removal if the attached
                # START lost its reply, instead of waiting away that budget.
                settled, valid = read_stream(path, ("start", "--attach", target),
                                             min(cutoff + 3 * NS, settle_deadline - 2 * NS))
            except Exception:
                # An unexpected error after CREATE may hide an issued START.
                # Preserve the opportunity to prove settlement by removal.
                pass
            if settled:
                archive_admission.settle()
                # Preserve the wrapper's positive proof before DELETE. If
                # storage stalls, leave the helper for independent recovery.
                if intended and not bounded_reader_receipt(evidence, "archive", target, proof_until, writer=writer):
                    return CaptureOutcome(True, False, False)
            remove_by = min(proof_until, time.monotonic_ns() + 5 * NS)
            if settled:
                removed = authority.remove(target, remove_by, name=label)
            else:
                removed = authority.remove(target, remove_by, name=label, retire=False)
            if removed and not settled:
                # For an uncertain START only a positive DELETE settles it.
                # Capture this result before optional local ledger cleanup.
                archive_admission.settle()
                durable = intended and bounded_reader_receipt(evidence, "archive", target, proof_until, writer=writer)
                if durable or evidence is None:
                    bounded_local(lambda: authority._retire(label), proof_until)
                return CaptureOutcome(True, False, durable or evidence is None)
            return CaptureOutcome(settled, valid and removed, settled)

        admissions = (pg_admission, archive_admission)

        def await_readers(results):
            wait = threading.Event()
            finish_by = proof_until
            while any(outcome is None for outcome in results):
                now = time.monotonic_ns()
                if now >= cutoff:
                    # An intent, output open or CREATE stuck before START
                    # must not consume the writer return reserve. Freeze
                    # both gates; admitted readers still need proof.
                    quiet = tuple(admission.close() for admission in admissions)
                else:
                    quiet = tuple(admission.positively_settled() for admission in admissions)
                if all(done is not None or safe for done, safe in zip(results, quiet)):
                    finish_by = min(finish_by, now + STOP_RECEIPT_WAIT_NS)
                if now >= finish_by:
                    return
                wait.wait(min(.05, (finish_by - now) / NS))

        # Workers may still flush local evidence after the collector exits,
        # but neither may be admitted after its gate is closed.
        outcomes = dispatch_when_ready(
            corpus, read_payload, on_worker_error=lambda _spec: CaptureOutcome(False, False, False),
            deadline=proof_until, await_results=await_readers,
        )
        postgres_safe, archive_safe = pg_admission.close(), archive_admission.close()
        if outcomes is None:
            return CaptureOutcome(True, False)  # neither worker was admitted by the group
        confirmed = tuple(
            result if result is not None and result.settled else CaptureOutcome(safe, False, False)
            for result, safe in zip(outcomes, (postgres_safe, archive_safe))
        )
        settled = all(outcome.settled for outcome in confirmed)
        durable = all(outcome.durable for outcome in confirmed)
        valid = durable and all(outcome.valid for outcome in confirmed)
        if channel is not None and settled and valid:
            try:
                valid = channel.finish()
            except (CaptureError, OSError):
                valid = False
        if corrupt and settled and valid:
            with (stage / "postgres.dump").open("r+b") as output:
                output.truncate(20)
        return CaptureOutcome(settled, valid, durable)


def remove_stage(stage):
    """Only direct children of the owned stage, never traverse links."""
    with private_directory(stage) as directory:
        for name in os.listdir(directory):
            require(name in {"postgres.dump", "attachments.tar.gz"}, "unexpected capture stage entry")
            st = os.stat(name, dir_fd=directory, follow_symlinks=False)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid(), "unexpected capture stage object")
            os.unlink(name, dir_fd=directory)
        os.fsync(directory)
    stage.rmdir()


def clear_recovered_stage(root, state_dir, stage_id):
    require(valid_backup_id(stage_id), "invalid capture stage identity")
    stage = root / stage_id
    with private_directory(state_dir) as directory:
        record = read_journal_entry(directory, state_dir / f"{stage_id}.json")
    require(record["phase"] in TERMINAL_PHASES and record["staging_dir"] == str(stage),
            "capture stage is not known to be quiescent")
    if stage.exists():
        remove_stage(stage)


def prune_recovered_stages(root, state_dir):
    with private_directory(root) as directory:
        due = tuple(name for name in os.listdir(directory) if valid_backup_id(name))
    for stage_id in due:
        try:
            clear_recovered_stage(root, state_dir, stage_id)
        except CaptureError:
            require(not (state_dir / f"{stage_id}.json").exists(), "stage has unconfirmed journal")
            # mkdir can succeed just before the process dies and before its
            # first journal fsync. No mutating operation can precede that.
            with private_directory(root / stage_id) as stage:
                require(not os.listdir(stage), "nonempty capture has no durable journal")
            (root / stage_id).rmdir()


def prune_terminal_evidence(plan):
    """Bound slot retention only for quiescent, exact project attempts.

    Normal source delivery can remove the stage's private plaintext before
    the next capture, so the scan is driven by evidence scopes, not stages.
    Caller holds the common maintenance lock.
    """
    suffix = ".scope.evidence"
    with private_directory(plan.state_dir) as journal:
        for name in sorted(os.listdir(journal)):
            if not name.endswith(suffix):
                continue
            stage_id = name[:-len(suffix)]
            if not valid_backup_id(stage_id):
                continue
            path = plan.state_dir / f"{stage_id}.json"
            try:
                fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=journal)
            except FileNotFoundError:
                continue  # no authority to discard an orphan proof
            try:
                record = read_journal_entry(journal, path)
                if (record["phase"] not in TERMINAL_PHASES or record["project"] != plan.project
                        or record["shared_lock"] != str(plan.shared_lock)
                        or record["staging_dir"] != str(plan.staging_dir.parent / stage_id)):
                    continue
                # Preserve terminal authority if its owner died just before
                # the original lifetime/journal directory fsync finished.
                os.fsync(fd)
                os.fsync(journal)
                Evidence(plan.state_dir, stage_id).prune_terminal(record)
            finally:
                os.close(fd)


def exact_original(docker, authors, project, deadline):
    original = {row.id: row for row in authors}
    try:
        inspected = docker.inspect(tuple(original), deadline)
    except AdapterError as exc:
        # Docker.inspect rejects unexpected IDs and malformed identity evidence.
        raise RecoveryScopeMismatch() from exc
    rows = {row.id: row for row in inspected}
    if set(rows) != set(original) or any(
        (row.project, row.service, row.image) != (project, original[id_].service, original[id_].image)
        for id_, row in rows.items()
    ):
        raise RecoveryScopeMismatch()
    return rows


def mark_untouched_when_ready(docker, journal, record, authors, ingress):
    """Positive STOP non-dispatch still needs fresh readiness before unlocking."""
    # No writer was stopped by us, so do not re-use an already expired
    # interruption budget or classify an independent outage as backup downtime.
    started = time.monotonic_ns()
    finish_by = started + EMERGENCY_RECOVERY_NS
    original = (*authors, ingress)
    generation = docker.readiness_generations(original, finish_by)
    ready = docker.prove_ready(authors, ingress, finish_by)
    rows = exact_original(docker, original, record.project, finish_by)
    require(all(row.status == "running" for row in rows.values()),
            "an original container is not running after untouched readiness")
    require(generation == docker.readiness_generations(original, finish_by),
            "an original container generation changed during untouched readiness")
    require(started <= ready <= time.monotonic_ns() < finish_by,
            "untouched readiness is outside its proof budget")
    mark_phase(journal, record, "watchdog_untouched")


def record_stop_proofs(directory, identifier, proofs, *, late=False):
    """Fsync exact proof before every recovery START; never a source archive."""
    filename = identifier + (".late.stops" if late else ".stops")
    temp = "." + filename + "." + secrets.token_hex(8)
    payload = (json.dumps({"version": 1, "targets": [
        {"id": proof.target, "via": proof.via, "status": proof.status} for proof in proofs
    ]}, sort_keys=True) + "\n").encode("ascii")
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temp, filename, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        os.fsync(directory)
    finally:
        os.unlink(temp, dir_fd=directory)


def bounded_stop_audit(directory, identifier, proofs, deadline, *, late=False):
    """Retain the aggregate diagnostic without waiting indefinitely for disk."""
    until = min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
    if time.monotonic_ns() >= until:
        return False
    try:
        # The worker may finish after the caller; never use its recycled FD.
        fd = os.dup(directory)
    except OSError:
        return False
    return bounded_local(lambda: record_stop_proofs(fd, identifier, proofs, late=late),
                         until, release=lambda: os.close(fd))


def start_missing(docker, authors, project, deadline, attempted, *,
                  evidence=None, inspect_scope=None, admission=None):
    if not authors:
        return True
    # Broaden only the *read* when every STOP is proven. This lets a wave
    # retry independently of slow STARTs for other IDs; mutation scope below
    # stays exactly its own. Never retry a scope mismatch or an admitted START.
    probe, backoff = authors, .05
    while True:
        if admission is not None and admission.rejected:
            return False
        try:
            current = exact_original(docker, probe, project, deadline)
            break
        except RecoveryScopeMismatch:
            if admission is not None:
                admission.reject()
            raise
        except RETRYABLE_DOCKER_READ_ERRORS:
            # Even without a broader wave scope, a temporary read failure
            # after settled STOP must not strand the exact original writers.
            # Only repeat inspection, before any admission to START.
            alternate = inspect_scope() if inspect_scope is not None and probe is authors else ()
            if alternate and alternate != authors:
                probe = alternate
            else:
                if deadline - time.monotonic_ns() <= backoff * NS:
                    raise
                time.sleep(backoff)
                backoff = min(.5, backoff * 2)
                probe = authors
            if time.monotonic_ns() >= deadline:
                raise
    require(all(current[row.id].status in {"running", "exited", "created"} for row in authors),
            "unexpected original writer state during recovery")
    missing = tuple(row for row in authors if current[row.id].status != "running" and row.id not in attempted)
    if not missing:
        return True
    if admission is not None and admission.rejected:
        return False
    # Do not retry an admitted START on a later pass if it is still
    # applying in Docker, even if an inspect still reports it as stopped.
    attempted.update(row.id for row in missing)
    return docker.start(missing, deadline=deadline, evidence=evidence, admission=admission)


class RecoveryStartWaves:
    """Recover disjoint proven STOP targets without joining earlier STARTs.

    A slow CLI reply (or intent/receipt sync) for one wave must not consume
    the dispatch budget of a later settled STOP. Reserve one coordinator per
    possible distinct wave before admitting any STOP; a resource failure at
    recovery time must not force the owner into a synchronous START wait.
    Only the owner schedules IDs; submitted workers retain their independent
    maintenance lock until their bounded work and nested receipt work conclude.
    """

    def __init__(self, docker, project, deadline, attempted, evidence, *, retry_unattempted=True):
        self.docker, self.project, self.deadline = docker, project, deadline
        self.attempted, self.evidence = attempted, evidence
        self.retry_unattempted = retry_unattempted
        self.scheduled = set(attempted)
        self.full_scope_ready = threading.Event()
        self.full_scope = ()
        self.admission = RecoveryStartAdmission()
        self.spares = []
        self.prepared = False
        self.workers = []
        self.launch_ok = True

    def prepare(self, capacity, preflight_deadline):
        # At most four nonempty, disjoint waves can exist. Allow two
        # positively local failures across the entire reservation, *before*
        # stopping any writer. A depleted reserve refuses capture safely.
        require(not self.prepared and not self.spares
                and 0 < capacity <= sum(WRITERS.values()), "invalid START coordinator reserve")
        try:
            for _ in range(capacity + 2):
                if time.monotonic_ns() >= preflight_deadline:
                    break
                spare = self._prepare_worker()
                if spare is None:
                    continue
                try:
                    self.spares.append(spare)
                except BaseException:
                    self._cancel_spare(spare)
                    raise
                if len(self.spares) == capacity:
                    self.prepared = time.monotonic_ns() < preflight_deadline
                    break
            return self.prepared
        finally:
            if not self.prepared:
                self.cancel_unused()

    def bind_deadline(self, deadline):
        require(self.prepared and self.deadline is None, "invalid START coordinator deadline")
        self.deadline = deadline

    def launch(self, rows):
        if self.admission.rejected:
            return
        rows = tuple(row for row in rows if row.id not in self.scheduled)
        if not rows:
            return
        require(self.prepared and self.deadline is not None, "START coordinator reserve not prepared")
        # Reserve all IDs before scheduling. Even an ambiguous START must
        # never be retried by a subsequent wave or the final recovery pass.
        targets = tuple(row.id for row in rows)
        self.scheduled.update(targets)
        if time.monotonic_ns() >= self.deadline or not self.spares:
            self.launch_ok = False
            return
        spare = self.spares.pop()
        thread, gate, task, result, attempted, _fd = spare
        assigned = False
        try:
            self.workers.append((thread, result, attempted, targets))
            # The worker does not own the FD or access the evidence until
            # this task is published through its one-use gate.
            task[0] = rows
            assigned = True
        finally:
            if assigned:
                gate.set()
            else:
                self._cancel_spare(spare)

    def _prepare_worker(self):
        gate = threading.Event()
        task = [None]
        result = [False]
        attempted = set()
        try:
            fd = self.evidence.pin_owner()
        except OSError:
            return None

        def run():
            gate.wait()
            rows = task[0]
            if rows is None:
                return  # the owner closed the unused FD
            try:
                # The original owner FD may have been closed after a
                # bounded join. Nested START workers can pin only this
                # wave's still-live duplicate, never a recycled owner FD.
                pinned = Evidence(self.evidence.path, self.evidence.attempt, owner_lock_fd=fd)
                if time.monotonic_ns() < self.deadline:
                    result[0] = start_missing(
                        self.docker, rows, self.project, self.deadline, attempted, evidence=pinned,
                        inspect_scope=self.inspect_scope, admission=self.admission,
                    )
            except RETRYABLE_DOCKER_READ_ERRORS:
                # Only capture has a final exact-scope pass for unsent IDs.
                # Manual recovery must report an unresolved read as failure.
                result[0] = self.retry_unattempted and not attempted
            except Exception:
                # Preserve the failed result and any admitted STARTs for the owner.
                result[0] = False
            finally:
                os.close(fd)

        armed = False
        try:
            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            spare = (thread, gate, task, result, attempted, fd)
            armed = True
            return spare
        except (RuntimeError, OSError):
            return None
        finally:
            # Even a start() that spawned a thread and then raised cannot
            # launch Docker, write a token, or use a closed lock FD.
            if not armed:
                try:
                    os.close(fd)
                finally:
                    gate.set()

    @staticmethod
    def _cancel_spare(spare):
        _thread, gate, task, _result, _attempted, fd = spare
        task[0] = None
        try:
            os.close(fd)
        finally:
            gate.set()

    def cancel_unused(self):
        # No worker owns an idle FD. Close it synchronously before opening
        # its cancellation gate; no leaked maintenance lease or later task.
        error = None
        while self.spares:
            try:
                self._cancel_spare(self.spares.pop())
            except OSError as exc:
                # Do not retry close on a potentially recycled descriptor
                # or leave a different idle worker's gate unopened.
                error = exc
        if error is not None:
            raise error

    def active(self):
        # Ignore idle reserve threads. Only submitted waves can make
        # progress that justifies extending the bounded receipt sub-wait.
        return any(thread.is_alive() for thread, *_ in self.workers)

    def inspect_scope(self):
        return self.full_scope if self.full_scope_ready.is_set() else ()

    def finish(self, *, full_scope=()):
        if full_scope:
            self.full_scope = full_scope
            self.full_scope_ready.set()
        self.cancel_unused()
        ok = self.launch_ok
        for thread, result, attempted, targets in self.workers:
            thread.join(max(0, self.deadline - time.monotonic_ns()) / NS)
            if thread.is_alive():
                # Do not read a live worker's mutable attempt set. Fence
                # every scheduled target against a subsequent START.
                self.attempted.update(targets)
                ok = False
            else:
                self.attempted.update(attempted)
                ok &= result[0]
        if self.admission.rejected:
            raise RecoveryScopeMismatch()
        return ok


CAPTURE_MIN_INODES = 8
JOURNAL_MIN_INODES = RECOVERY_SLOTS + 4  # phase replacement and parallel STOP receipts
JOURNAL_MIN_BYTES = 2 * 1024 * 1024
# Small metadata files and temporary journal replacements still need space
# after streaming removes the full plaintext bundle. Leave independent room
# for a job/attempt journal, and for the private metadata.json stage.
JOB_METADATA_MIN_BYTES = 128 * 1024
JOB_STATE_MIN_INODES = 4
JOB_STAGE_MIN_INODES = 2
FRESHNESS_MIN_INODES = 4
OUTBOX_MIN_INODES = 1  # the temporary and final ciphertext share one inode


def filesystem_space(path, *, protected_uuid=None):
    # Measure capacity and device from the same private directory descriptor,
    # including the real outbox mount, not the parent's backing filesystem.
    with private_directory(path) as directory:
        if protected_uuid is not None:
            require_protected_storage(directory, protected_uuid)
        space = os.fstatvfs(directory)
        # Read-only bind mounts may share st_dev with a writable mount. Check
        # every opened directory before grouping by filesystem for capacity.
        require(not space.f_flag & os.ST_RDONLY,
                f"backup storage is read-only: {path.name}")
        require(os.access(".", os.W_OK | os.X_OK, dir_fd=directory, effective_ids=True),
                f"backup storage is not writable by the source: {path.name}")
        return os.fstat(directory).st_dev, space


def capture_storage_needs(capture_root, state_dir, max_capture_bytes, job_paths, attempts_dir):
    needs = [
        ("capture", capture_root, (max_capture_bytes, max_capture_bytes), CAPTURE_MIN_INODES),
        ("recovery journal", state_dir, (JOURNAL_MIN_BYTES,), JOURNAL_MIN_INODES),
    ]
    if job_paths is not None:
        _, max_ciphertext = archive_limits(max_capture_bytes)
        needs.extend((
            ("outbox", job_paths.outbox, (max_ciphertext,), OUTBOX_MIN_INODES),
            ("packaging", job_paths.staging, (JOB_METADATA_MIN_BYTES,), JOB_STAGE_MIN_INODES),
            ("job state", job_paths.state, (JOB_METADATA_MIN_BYTES,), JOB_STATE_MIN_INODES),
        ))
    if attempts_dir is not None:
        needs.append(("freshness", attempts_dir, (JOB_METADATA_MIN_BYTES,), FRESHNESS_MIN_INODES))
    return needs


def verify_capture_space(capture_root, state_dir, min_free, max_capture_bytes, *,
                         job_paths=None, attempts_dir=None, protected_stage_uuid=None):
    """Check all simultaneous new writes; apply the reserve once per filesystem."""
    groups = {}
    for name, path, files, inodes in capture_storage_needs(
            capture_root, state_dir, max_capture_bytes, job_paths, attempts_dir):
        device, space = filesystem_space(
            path, protected_uuid=protected_stage_uuid if name == "capture" else None,
        )
        # Account for block rounding of independent files. Current retained
        # archives already consume free space, so don't add their sizes again.
        block = space.f_frsize
        available = space.f_bavail * block
        demand = sum((size + block - 1) // block * block for size in files)
        names, by, nod, free, free_nodes = groups.get(device, ([], 0, 0, available, space.f_favail))
        groups[device] = (names + [name], by + demand, nod + inodes,
                          min(free, available), min(free_nodes, space.f_favail))
    for names, by, nod, free, free_nodes in groups.values():
        require(free >= min_free + by and free_nodes >= nod,
                "free-space check failed for " + ", ".join(names))


def take_snapshot(docker, plan: CapturePlan, load_metadata, pinned_images, *, min_free, grace, peer,
                  preflight_release, deadline_notice, restore_tool, fault=None, stage_remote=False,
                  job_paths=None, attempts_dir=None, protected_stage_uuid=None):
    """Run in the independent capture service, which owns mutations and the lock."""
    validate_plan(plan)
    require(not stage_remote or (job_paths is not None and attempts_dir is not None),
            "source job capacity paths are missing")
    from contextlib import ExitStack
    with shared_lock(plan.shared_lock) as owner_lock_fd, private_directory(plan.state_dir) as journal, ExitStack() as cleanup:
        reject_unresolved_journals(plan, journal, time.monotonic_ns)
        require(plan.staging_dir.parent.is_dir(), "capture stage root is missing")
        # Refuse a missing or wrong encrypted mount before any cleanup.
        # Check mount flags and effective UID access for all required paths;
        # repeat these checks with capacity after release verification.
        for name, path, _files, _inodes in capture_storage_needs(
                plan.staging_dir.parent, plan.state_dir, docker.max_capture_bytes, job_paths, attempts_dir):
            filesystem_space(path, protected_uuid=protected_stage_uuid if name == "capture" else None)
        prune_recovered_stages(plan.staging_dir.parent, plan.state_dir)
        prune_terminal_evidence(plan)
        require(not peer_lost(peer), "backup source disconnected before preflight")
        require(preflight_release() is True, "verified release is not available on receiver")
        require(not peer_lost(peer), "backup source disconnected during release verification")
        prepared_by = time.monotonic_ns() + 30 * NS
        rows = docker.inventory(prepared_by)
        metadata, expected_schemas = load_metadata(rows, prepared_by)
        require(all(row.status == "running" and row.image == pinned_images[name]
                    for name, items in rows.items() for row in items), "running images differ from the approved release")
        docker.verify_resources(rows, prepared_by, state_dir=plan.state_dir)
        for service in WRITERS:
            revision = docker.read("image", "inspect", "--format",
                                   '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                                   pinned_images[service], deadline=prepared_by)
            require(revision == metadata["app_sha"], "running image revision does not match app release")
        postgres, ingress = rows["postgres"][0], rows["ingress"][0]
        authors = tuple(row for name in WRITERS for row in rows[name])
        db = docker.pg(postgres, POSTGRES_INFO, prepared_by).split("|")
        require(len(db) == 6 and db[0] == plan.database and db[3] == db[5] == "f"
                and re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,3}", db[1])
                and all(part.isdecimal() and 0 < int(part) <= 999999 for part in (db[2], db[4])),
                "database name, version or migration state is unverified")
        require(expected_schemas == {"auth": int(db[2]), "history": int(db[4])},
                "running migration versions differ from archived release and grants")
        version = subprocess.run((str(restore_tool), "--version"), stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 timeout=min(5, left(prepared_by)), check=True, env=ENV).stdout.decode("ascii")
        match = re.search(r"pg_restore \(PostgreSQL\) ([0-9]+)", version)
        require(match is not None and match[1] == db[1].split(".")[0],
                "pg_restore is not the pinned PostgreSQL major version")
        verify_capture_space(plan.staging_dir.parent, plan.state_dir, min_free, docker.max_capture_bytes,
                             job_paths=job_paths, attempts_dir=attempts_dir, protected_stage_uuid=protected_stage_uuid)
        docker.prove_ready(authors, ingress, prepared_by)
        require(not peer_lost(peer), "backup source disconnected before stop")
        # Reserve recovery coordinator capacity while every writer still
        # runs, even if the eventual snapshot would need no late waves.
        # Fail before stage/journal creation or daemon STOP on exhaustion.
        evidence = Evidence(plan.state_dir, plan.backup_id, owner_lock_fd=owner_lock_fd)
        attempted_starts = set()
        starts = RecoveryStartWaves(docker, plan.project, None, attempted_starts, evidence)
        cleanup.callback(starts.cancel_unused)
        require(starts.prepare(len(authors), prepared_by), "START coordinator reserve unavailable before STOP")
        require(not peer_lost(peer), "backup source disconnected while reserving recovery capacity")
        authority = docker.arm_stops(authors, ingress, prepared_by, postgres=postgres)
        cleanup.callback(authority.close)
        starts.admission.stop_authority = authority
        original_starts = docker.writer_start_times(authors, prepared_by)
        starts.admission.pin_generations(docker, authors, original_starts)
        if peer is not None:
            authority.capture_cancelled = lambda: peer_lost(peer)
        authority.watch_postgres_generation()
        postgres_generation = docker.postgres_generation(postgres, prepared_by)
        docker.verify_postgres_timeout(postgres, prepared_by)
        postgres_gate = docker.open_postgres_gate(postgres, prepared_by)
        gate_can_discard = True

        def discard_if_safe():
            if gate_can_discard:
                docker.discard_postgres_gate(postgres, postgres_gate)

        cleanup.callback(discard_if_safe)
        require(not peer_lost(peer), "capture caller disconnected while arming STOP proof")
        plan.staging_dir.mkdir(mode=0o700)
        started = time.monotonic_ns()
        record = RecoveryRecord(plan.backup_id, plan.boot_id, plan.project,
                                tuple(Container(row.id, row.service) for row in authors),
                                plan.state_dir / f"{plan.backup_id}.json", plan.shared_lock,
                                plan.staging_dir, started, started + plan.budget_ns - plan.restart_reserve_ns,
                                started + plan.budget_ns)
        cutoff, budget = record.capture_deadline_ns, record.recovery_deadline_ns
        settle_deadline = budget + EMERGENCY_RECOVERY_NS
        proofs = ()
        durable_stop_proof = True
        start_replies_ok = True
        stop_settled = False
        entered_stop_dispatch = False
        readers_settled = True
        durable_reader_proof = True
        pair_ok = False
        authorized = False
        alarm = None
        try:
            starts.bind_deadline(settle_deadline)
            # Fsync both the exact scope and phase before the first daemon mutation.
            evidence.scope(record, plan, authors, ingress, postgres, postgres_gate, writer_starts=original_starts)
            authority.evidence = evidence
            mark_phase(journal, record, "armed", initial=True)
            require(time.monotonic_ns() < cutoff and not peer_lost(peer), "source lost before STOP")
            alarm = threading.Timer(max(0, (budget - time.monotonic_ns()) / NS), deadline_notice)
            alarm.daemon = True
            alarm.start()
            require(time.monotonic_ns() < cutoff and not peer_lost(peer), "source lost before STOP dispatch")
            request_until = min(cutoff, time.monotonic_ns() + (grace + 9) * NS)
            proof_until = max(cutoff, budget - plan.restart_reserve_ns // 2)
            # If watchdog thread startup failed, the durable armed phase
            # already proves the service never reached mutation dispatch.
            mark_phase(journal, record, "stopping")
            entered_stop_dispatch = True
            # The capture cannot start after cutoff. Preserve the longer
            # proof/recovery budget for late settlement, but do not spend
            # it delaying the first safe writer returns for an impossible
            # snapshot.
            observed_proofs = authority.stop(grace, min(request_until, proof_until),
                                             min(cutoff, proof_until))
            require(tuple(proof.target for proof in observed_proofs) == tuple(row.id for row in authors),
                    "Docker STOP proof scope differs from the original writers")
            proofs = observed_proofs
            stop_settled = all(proof.settled for proof in proofs)
            if stop_settled:
                # No late STOP can grant another wave. Release all idle
                # coordinator capacity before readers or ordinary START.
                starts.cancel_unused()
                audit_by = (max(budget, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
                            if all(proof.via == "not-sent" for proof in proofs) else budget)
                durable_stop_proof = bounded_stop_audit(journal, plan.backup_id, proofs, audit_by)
            require(durable_stop_proof and not getattr(authority, "evidence_fault", False),
                    "Docker STOP proof could not be persisted; recovery only")
            require(stop_settled, "unconfirmed daemon STOP; capture refused")
            require(all(proof.clean_stop for proof in proofs),
                    "Docker STOP failed or lost its response; recovery only")
            try:
                observed = exact_original(docker, authors, plan.project, budget)
            except RecoveryScopeMismatch:
                starts.admission.reject()
                raise
            require(all(row.status == "exited" for row in observed.values()),
                    "original writers not proven stopped")
            require(docker.writer_start_times(authors, cutoff) == original_starts,
                    "writer generation changed before capture")
            require(authority.confirm_clean_stops(cutoff),
                    "clean HTTP STOP authority could not be persisted before readers")
            require(time.monotonic_ns() < cutoff and not peer_lost(peer), "source lost during STOP")
            require(docker.pg(postgres, POSTGRES_CONNECTIONS, cutoff) == "0",
                    "unexpected live PostgreSQL client after writer stop")
            point = utc()
            snapshot_at = point.strftime("%Y-%m-%dT%H:%M:%SZ")
            backup_id = f"{point:%Y%m%dT%H%M%SZ}-{plan.backup_id.split('-')[-1]}"
            mark_capture_admission(journal, record, snapshot_at, cutoff)
            require(authority.capture_not_vetoed(), "writer generation or STOP authority changed before capture")
            readers_settled = False  # an unexpected exception is not proof of reader exit
            gate_can_discard = False
            readers_settled, pair_ok, durable_reader_proof = docker.capture(
                postgres, plan.staging_dir, plan, cutoff, settle_deadline, peer, fault, remote=stage_remote,
                stop_authority=authority, postgres_gate=postgres_gate,
                postgres_generation=postgres_generation, evidence=evidence,
            )
            pair_ok = (pair_ok and time.monotonic_ns() < cutoff and not peer_lost(peer)
                       and authority.capture_not_vetoed())
            if pair_ok:
                try:
                    # A lost event stream is not evidence that the writers
                    # stayed stopped. Compare before any recovery START.
                    pair_ok = (docker.writer_start_times(authors, cutoff) == original_starts
                               and authority.capture_not_vetoed())
                except (CaptureError, AdapterError, OSError, ValueError, subprocess.SubprocessError):
                    pair_ok = False  # reject the point but recover the safe peers
        finally:
            # The independent owner continues even after losing its caller.
            try:
                if not stop_settled and proofs and readers_settled:
                    # No capture reader could have launched with an unknown
                    # STOP. Restore only settled peers; never issue START for
                    # the unknown ID merely because inspect calls it exited.
                    proven = {proof.target for proof in proofs if proof.settled}
                    returnable = {proof.target for proof in proofs if proof.permits_start}
                    try:
                        starts.launch(row for row in authors if row.id in returnable)
                        # No duplicate aggregate write can gate the first wave
                        # of safe returns when an individual receipt is pending.
                        durable_stop_proof = bounded_stop_audit(journal, plan.backup_id, proofs, settle_deadline)
                        late_by = max(proof_until, settle_deadline - 5 * NS)
                        progressed = False
                        while len(proven) < len(authors):
                            late = authority.reconcile(proofs, late_by,
                                                       pending_receipts_while=starts.active)
                            require(tuple(proof.target for proof in late) == tuple(row.id for row in authors),
                                    "late Docker STOP proof scope differs")
                            late_proven = {proof.target for proof in late if proof.settled}
                            require(proven.issubset(late_proven), "late Docker STOP proof regressed")
                            newly_proven = late_proven - proven
                            proofs = late
                            if not newly_proven:
                                break  # no new bounded proof, retain the unresolved fence
                            returnable = {proof.target for proof in late if proof.permits_start}
                            starts.launch(row for row in authors if row.id in newly_proven & returnable)
                            proven = late_proven
                            progressed = True
                        if progressed:
                            # Per-ID STOP/START receipts are independently durable
                            # between waves. Write the immutable aggregate audit
                            # once, after all bounded recovery progress.
                            durable_stop_proof &= bounded_stop_audit(
                                journal, plan.backup_id, proofs, settle_deadline, late=True,
                            )
                        stop_settled = len(proven) == len(authors)
                    finally:
                        # Only after all possible STOP grants were scheduled
                        # may the owner join START work, within the original
                        # absolute deadline. An unresolved START never
                        # authorizes a terminal journal or later capture.
                        start_replies_ok &= starts.finish(full_scope=authors if stop_settled else ())
                    # Preserve the nonterminal phase if any ID remains fenced.
                if stop_settled and all(proof.via == "not-sent" for proof in proofs):
                    # An intent can overrun the nominal budget before any
                    # wire attempt. Never START a writer we did not STOP.
                    mark_untouched_when_ready(docker, journal, record, authors, ingress)
                    gate_can_discard = True
                elif stop_settled and readers_settled and not starts.admission.rejected:
                    returnable = {proof.target for proof in proofs if proof.permits_start}
                    # This inspection only authorizes START for previously unattempted IDs.
                    # Readiness below still verifies the full original scope.
                    if returnable - attempted_starts:
                        start_replies_ok &= start_missing(
                            docker, tuple(row for row in authors if row.id in returnable),
                            plan.project, settle_deadline, attempted_starts, evidence=evidence,
                            inspect_scope=starts.inspect_scope if starts.workers else None,
                            admission=starts.admission,
                        )
                    # Readiness is still useful for an incident, but it does
                    # not settle a lost START. A delayed START could otherwise
                    # affect a later capture after our lock was released.
                    ready = docker.prove_ready(authors, ingress, settle_deadline)
                    if alarm is not None and ready < budget:
                        alarm.cancel()
                    # The prior stopping/capturing phase and exact START
                    # slots remain sufficient to fence a crashing owner.
                    # Additional phase fsync must not delay safe START or
                    # observing actual readiness.
                    journal_ok = True
                    try:
                        mark_phase(journal, record, "recovering")
                    except OSError:
                        journal_ok = False
                    require(durable_stop_proof, "writers are ready but durable Docker STOP proof is missing")
                    require(durable_reader_proof, "writers are ready but durable reader proof is missing")
                    require(start_replies_ok, "writers are ready but a daemon START is unresolved")
                    authorized = (journal_ok and start_replies_ok and pair_ok
                                  and ready < budget and not peer_lost(peer))
                    if authorized:
                        # Re-attest after all original writers are ready. A
                        # privileged external reload outside our common lock
                        # must not authorize this point even though recovery
                        # succeeded; the availability measurement is already
                        # complete and never includes this read-only check.
                        try:
                            post = time.monotonic_ns() + 30 * NS
                            actual = load_metadata(docker.inventory(post), post)
                            authorized = (actual == (metadata, expected_schemas)
                                          and docker.postgres_generation(postgres, post) == postgres_generation
                                          and not peer_lost(peer))
                        except Exception:
                            authorized = False
                    phase = "confirmed" if authorized else (
                        "watchdog_restored" if ready < budget else "watchdog_restored_late"
                    )
                    mark_phase(journal, record, phase, capture_ok=authorized, ready_ns=ready)
                    gate_can_discard = True
                if not authorized:
                    # Only a quiescent stage is safe to remove. A durable nonterminal
                    # journal deliberately fences subsequent maintenance and capture.
                    terminal = None
                    if record.state_file.exists():
                        terminal = read_journal_entry(journal, record.state_file)["phase"]
                    if terminal == "armed":
                        mark_untouched_when_ready(docker, journal, record, authors, ingress)
                        terminal = "watchdog_untouched"
                    if terminal is None and not entered_stop_dispatch:
                        evidence.discard_unarmed()
                        remove_stage(plan.staging_dir)
                    elif terminal in TERMINAL_PHASES:
                        remove_stage(plan.staging_dir)
            finally:
                # Uncertain or late recovery is also reported by the socket
                # service even when scheduling jitter prevented alarm dispatch.
                if alarm is not None:
                    alarm.cancel()
        require(authorized, "capture did not produce an authorized point")
        return Snapshot(plan.backup_id, backup_id, snapshot_at, metadata | {
            "backup_id": backup_id, "snapshot_at": snapshot_at,
            "runtime": {"postgres_version": db[1], "auth_schema": int(db[2]), "history_schema": int(db[4]),
                        "component_shas": {name: metadata["app_sha"] for name in ("auth", "history", "web")}
                        | {"chat": [metadata["app_sha"]] * 2}},
        })
