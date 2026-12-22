"""Independent, bounded capture owner for the Tiding backup source.

Only this process may issue writer STOP/START. The source job talks to it over
a private Unix socket; loss of that caller cannot kill Docker CLI work or
release the deployment lock. No start is issued after an ambiguous STOP.
"""
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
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
from capture_staging import StageChannel
from docker_stop_authority import StopAuthority, StopAuthorityError, dispatch_when_ready
from postgres_generation import (
    INSIDE_FUNCTION, INSIDE_ID, INSIDE_PROBE, INSPECT_FORMAT as PG_INSPECT_FORMAT,
    PostgresGeneration, certifies_restart, parse_host as parse_postgres_host,
)
from postgres_reader import PostgresReader, SETTLED
from production_adapter import CONTAINER_FORMAT, VOLUME_FORMAT, FULL_ID, IMAGE_ID, parse_container_inspect, parse_volume_inspect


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
    "printf 'tiding-capture-command-completed\\n' >&2; "
    'case "$status" in 0|78) exit "$status";; *) exit 79;; esac'
)
# Only the winner of one atomic removal can admit pg_dump. The PostgreSQL
# reader never creates this exact private path; a later start therefore
# cannot enter after revocation, including after a container restart.
PG_GATE = re.compile(r"/tmp/\.tiding-backup-pg-[0-9a-f]{32}")
PG_CREATE_GATE = 'command -v rmdir >/dev/null; umask 077; mkdir -- "$1"; printf "opened:%s\\n" "$1"'
PG_REVOKE_GATE = (
    'if rmdir -- "$1" 2>/dev/null; then printf "revoked:%s\\n" "$1"; '
    'else printf "not-revoked:%s\\n" "$1"; fi'
)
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


class CaptureRuntimeError(CaptureError):
    pass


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
            require(result.returncode == 0 and len(result.stdout) <= 128 * 1024,
                    "pinned Docker read could not be verified")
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
        # image without rmdir (or a filesystem that denies it) must fail
        # before STOP, not during recovery from another fault.
        probe = open_once()
        require(self.revoke_postgres_gate(postgres, probe, deadline) is True,
                "PostgreSQL backup admission could not be positively revoked")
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
        return None  # includes a revoked gate whose positive receipt was lost

    def discard_postgres_gate(self, postgres, gate):
        self.revoke_postgres_gate(postgres, gate, time.monotonic_ns() + 2 * NS)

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

                probes = dispatch_when_ready(original, safe_probe, on_worker_error=lambda _old: False)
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

    def transition(self, argv_rows, deadline):
        """One process per exact target. On timeout, report ambiguous, never retry."""
        def run(argv):
            # Leave time for the caller's independent readiness probes after
            # spending part of the window on positively unsent local retries.
            budget = max(0, deadline - time.monotonic_ns())
            retry_until = deadline - min(5 * NS, budget // 3)
            backoff = .05
            while time.monotonic_ns() < retry_until:
                try:
                    proc = subprocess.Popen(
                        (*self.tool, *argv), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    )
                except OSError as exc:
                    # Only retry a transient local fork/pipe failure. Once
                    # the CLI starts, a failed/late reply may hide a daemon
                    # mutation; never dispatch another command for that ID.
                    if exc.errno not in LOCALLY_UNDISPATCHED_ERRNOS:
                        return False
                    remaining = (retry_until - time.monotonic_ns()) / NS
                    if remaining <= 0:
                        return False
                    time.sleep(min(backoff, remaining))
                    backoff = min(.5, backoff * 2)
                    continue
                with proc:
                    try:
                        return proc.wait(timeout=left(retry_until)) == 0
                    except (CaptureRuntimeError, subprocess.SubprocessError):
                        proc.kill()
                        proc.wait()
                        return False
            return False
        results = dispatch_when_ready(argv_rows, run, on_worker_error=lambda _argv: False)
        if results is None:
            # Positive group non-dispatch: try each already fenced START
            # once, serially, without risking a duplicate daemon request.
            results = tuple(run(argv) for argv in argv_rows)
        return all(results)

    def arm_stops(self, rows, ingress, deadline, *, postgres):
        owner = StopAuthority(self.socket_path, tuple(row.id for row in rows), ingress.id, postgres.id)
        try:
            owner.arm(deadline)
        except (StopAuthorityError, OSError, ValueError) as exc:
            owner.close()
            raise CaptureRuntimeError("Docker STOP proof channel failed preflight") from exc
        return owner

    def start(self, rows, *, deadline):
        return self.transition([("start", row.id) for row in rows], deadline)

    def capture(self, postgres, stage, plan, cutoff, settle_deadline, peer, fault=None, *, remote=False, stop_authority=None,
                postgres_gate, postgres_generation):
        """Run bounded readers and settle them before resuming the writers.

        An archive reader without its wrapper receipt can be fenced by the
        daemon removing its exact helper. A disconnect alone proves nothing.
        """
        # Fsync or scheduling can spend the final capture budget before the
        # first reader dispatch. That path is positive nondispatch, never an
        # ambiguous reader that prevents recovering the writers.
        remaining = (cutoff - time.monotonic_ns()) // NS - 3
        if remaining < 1:
            return (True, False)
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
                return (True, False)  # no reader was launched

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
                        if settled and code == 0 and saved and count > 0:
                            try:
                                if channel is None:
                                    output.flush()
                                    os.fsync(output.fileno())
                            except OSError:
                                return (True, False)
                            return (True, True)
                        # Do not let a buffered output close after ENOSPC
                        # override a previously obtained positive daemon receipt.
                        return (settled, False)
            except (CaptureRuntimeError, OSError, subprocess.SubprocessError):
                # Popen failure (fork/pipe/exec) is distinct from losing an
                # already launched Docker client's terminal reader proof.
                return (not launched or settled, False)

        def read_postgres(path, argv):
            if time.monotonic_ns() >= cutoff or peer_lost(peer):
                return True, False
            try:
                output = (channel.output(path.name) if channel is not None else
                          open("/dev/full", "wb", buffering=0) if fault == "write-failure" else new_output(path))
            except OSError:
                return True, False
            settled, attempted = False, False
            try:
                with output:
                    reader = PostgresReader(self.socket_path, postgres.id)
                    target = reader.prepare(argv, min(cutoff, time.monotonic_ns() + 5 * NS))
                    if target is None or time.monotonic_ns() >= cutoff or peer_lost(peer):
                        return True, False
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

                    # Read only within the capture window (plus a short
                    # drain for the wrapper receipt), but keep waiting for
                    # independent recovery proof in the emergency window.
                    # Leave a tail for exact writer START and readiness.
                    drain_until = min(cutoff + 3 * NS, settle_deadline)
                    writer_reserve = min(WRITER_RETURN_RESERVE_NS, (settle_deadline - drain_until) // 2)
                    proof_until = settle_deadline - writer_reserve
                    attempted = True
                    settled, valid = reader.stream(target, drain_until, proof_until, consume, reconcile)
                    if settled and valid and saved and count > 0:
                        if channel is None:
                            output.flush()
                            os.fsync(output.fileno())
                        return True, True
                    return settled, False
            except (OSError, CaptureError, StopAuthorityError):
                return not attempted or settled, False

        def read_payload(spec):
            path, argv = spec
            if argv is not None:
                return read_postgres(path, argv)
            # Do not let the CLI combine a lost CREATE/START into one opaque
            # outcome. CREATE cannot launch a reader; only this worker can
            # issue one attached START for the newly issued full ID.
            now = time.monotonic_ns()
            if now >= cutoff or peer_lost(peer):
                return (True, False)
            authority = ArchiveReader(self.socket_path, plan.state_dir, self.project, self.volume)
            target = authority.prepare(label, postgres.image, ARCHIVE_SCRIPT, remaining,
                                       min(cutoff, now + 5 * NS))
            if target is None:
                return (True, False)  # CREATE alone cannot start the archive
            settled, valid = False, False
            try:
                # Reserve time for positive Engine removal if the attached
                # START lost its reply, instead of waiting away that budget.
                settled, valid = read_stream(path, ("start", "--attach", target),
                                             min(cutoff + 3 * NS, settle_deadline - 2 * NS))
            except Exception:
                # An unexpected error after CREATE may hide an issued START.
                # Preserve the opportunity to prove settlement by removal.
                pass
            finally:
                removed = authority.remove(target, min(settle_deadline, time.monotonic_ns() + 5 * NS),
                                           name=label)
            return (settled or removed, valid and removed)

        outcomes = dispatch_when_ready(corpus, read_payload, on_worker_error=lambda _spec: (False, False))
        if outcomes is None:
            return (True, False)  # worker startup failed before either dispatch
        settled = all(state for state, _ in outcomes)
        valid = all(ok for _, ok in outcomes)
        if channel is not None and settled and valid:
            try:
                valid = channel.finish()
            except (CaptureError, OSError):
                valid = False
        if corrupt and settled and valid:
            with (stage / "postgres.dump").open("r+b") as output:
                output.truncate(20)
        return (settled, valid)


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


def exact_original(docker, authors, project, deadline):
    original = {row.id: row for row in authors}
    rows = {row.id: row for row in docker.inspect(tuple(original), deadline)}
    require(set(rows) == set(original) and all(
        (row.project, row.service, row.image) == (project, original[id_].service, original[id_].image)
        for id_, row in rows.items()
    ), "Docker recovery scope differs from the exact original writers")
    return rows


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


def start_missing(docker, authors, project, deadline, attempted):
    if not authors:
        return True
    current = exact_original(docker, authors, project, deadline)
    require(all(row.status in {"running", "exited", "created"} for row in current.values()),
            "unexpected original writer state during recovery")
    missing = tuple(row for row in authors if current[row.id].status != "running" and row.id not in attempted)
    if not missing:
        return True
    # Do not retry an admitted START on a later pass if it is still
    # applying in Docker, even if an inspect still reports it as stopped.
    attempted.update(row.id for row in missing)
    return docker.start(missing, deadline=deadline)


def take_snapshot(docker, plan: CapturePlan, load_metadata, pinned_images, *, min_free, grace, peer,
                  preflight_release, deadline_notice, restore_tool, fault=None, stage_remote=False):
    """Run in the independent capture service, which owns mutations and the lock."""
    validate_plan(plan)
    from contextlib import ExitStack
    with shared_lock(plan.shared_lock), private_directory(plan.state_dir) as journal, ExitStack() as cleanup:
        reject_unresolved_journals(plan, journal, time.monotonic_ns)
        require(plan.staging_dir.parent.is_dir(), "capture stage root is missing")
        prune_recovered_stages(plan.staging_dir.parent, plan.state_dir)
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
        disk = os.statvfs(plan.staging_dir.parent)
        require(disk.f_bavail * disk.f_frsize >= min_free + 6 * docker.max_capture_bytes + 2 * 1024 * 1024
                and disk.f_favail >= 8, "capture free-space check failed")
        docker.prove_ready(authors, ingress, prepared_by)
        require(not peer_lost(peer), "backup source disconnected before stop")
        authority = docker.arm_stops(authors, ingress, prepared_by, postgres=postgres)
        cleanup.callback(authority.close)
        authority.watch_postgres_generation()
        postgres_generation = docker.postgres_generation(postgres, prepared_by)
        docker.verify_postgres_timeout(postgres, prepared_by)
        postgres_gate = docker.open_postgres_gate(postgres, prepared_by)
        cleanup.callback(docker.discard_postgres_gate, postgres, postgres_gate)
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
        attempted_starts = set()
        stop_settled = False
        readers_settled = True
        pair_ok = False
        authorized = False
        alarm = None
        try:
            # Fsync the scope before the first daemon mutation.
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
            observed_proofs = authority.stop(grace, min(request_until, proof_until), proof_until)
            require(tuple(proof.target for proof in observed_proofs) == tuple(row.id for row in authors),
                    "Docker STOP proof scope differs from the original writers")
            proofs = observed_proofs
            stop_settled = all(proof.settled for proof in proofs)
            try:
                record_stop_proofs(journal, plan.backup_id, proofs)
            except OSError:
                durable_stop_proof = False
            require(durable_stop_proof, "Docker STOP proof could not be persisted; recovery only")
            require(stop_settled, "unconfirmed daemon STOP; no automatic START")
            require(all(proof.clean_stop for proof in proofs),
                    "Docker STOP failed or lost its response; recovery only")
            observed = exact_original(docker, authors, plan.project, budget)
            require(all(row.status == "exited" for row in observed.values()),
                    "original writers not proven stopped")
            require(time.monotonic_ns() < cutoff and not peer_lost(peer), "source lost during STOP")
            require(docker.pg(postgres, POSTGRES_CONNECTIONS, cutoff) == "0",
                    "unexpected live PostgreSQL client after writer stop")
            point = utc()
            snapshot_at = point.strftime("%Y-%m-%dT%H:%M:%SZ")
            backup_id = f"{point:%Y%m%dT%H%M%SZ}-{plan.backup_id.split('-')[-1]}"
            mark_phase(journal, record, "capturing", snapshot_at=snapshot_at)
            readers_settled = False  # an unexpected exception is not proof of reader exit
            readers_settled, pair_ok = docker.capture(postgres, plan.staging_dir, plan, cutoff,
                                                      settle_deadline, peer, fault, remote=stage_remote,
                                                      stop_authority=authority, postgres_gate=postgres_gate,
                                                      postgres_generation=postgres_generation)
            pair_ok = pair_ok and time.monotonic_ns() < cutoff and not peer_lost(peer)
        finally:
            # The independent owner continues even after losing its caller.
            try:
                if not stop_settled and proofs and readers_settled:
                    # No capture reader could have launched with an unknown
                    # STOP. Restore only settled peers; never issue START for
                    # the unknown ID merely because inspect calls it exited.
                    proven = {proof.target for proof in proofs if proof.settled}
                    start_replies_ok &= start_missing(
                        docker, tuple(row for row in authors if row.id in proven),
                        plan.project, settle_deadline, attempted_starts,
                    )
                    late = authority.reconcile(proofs, max(proof_until, settle_deadline - 5 * NS))
                    require(tuple(proof.target for proof in late) == tuple(row.id for row in authors),
                            "late Docker STOP proof scope differs")
                    late_proven = {proof.target for proof in late if proof.settled}
                    require(proven.issubset(late_proven), "late Docker STOP proof regressed")
                    if late_proven != proven:
                        try:
                            record_stop_proofs(journal, plan.backup_id, late, late=True)
                        except OSError:
                            durable_stop_proof = False
                        start_replies_ok &= start_missing(
                            docker, tuple(row for row in authors if row.id in late_proven - proven),
                            plan.project, settle_deadline, attempted_starts,
                        )
                    stop_settled = len(late_proven) == len(authors)
                    # Preserve the nonterminal phase if any ID remains fenced.
                if stop_settled and readers_settled:
                    journal_ok = True
                    try:
                        mark_phase(journal, record, "recovering")
                    except OSError:
                        journal_ok = False  # failure to record must not prevent a safe START
                    start_replies_ok &= start_missing(
                        docker, authors, plan.project, settle_deadline, attempted_starts,
                    )
                    # START may have succeeded even if its reply was lost.
                    # Always establish readiness independently; never replay
                    # ambiguous START or authorize that attempt's snapshot.
                    ready = docker.prove_ready(authors, ingress, settle_deadline)
                    require(durable_stop_proof, "writers are ready but durable Docker STOP proof is missing")
                    authorized = (journal_ok and start_replies_ok and pair_ok
                                  and ready < budget and not peer_lost(peer))
                    if alarm is not None and ready < budget:
                        alarm.cancel()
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
                if not authorized:
                    # Only a quiescent stage is safe to remove. A durable nonterminal
                    # journal deliberately fences subsequent maintenance and capture.
                    terminal = None
                    if record.state_file.exists():
                        terminal = read_journal_entry(journal, record.state_file)["phase"]
                    if terminal == "armed":
                        mark_phase(journal, record, "watchdog_untouched")
                        terminal = "watchdog_untouched"
                    if terminal in TERMINAL_PHASES or terminal is None:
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
