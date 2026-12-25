#!/usr/bin/env python3
"""Fail-closed coordination for a paired local capture; no live adapter is built in.

Production callers must share the flock with deploy/migrate/rollback. The supplied
watchdog must actually run independently, bound/fence/reap late operations, and
take over on crash, lost lease or missed deadline. A mock proves state ordering,
not those production properties. No bundle is published by this module.
"""

from contextlib import ExitStack, contextmanager
from dataclasses import asdict, dataclass
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat
import time
from typing import Callable, Protocol

MAX_BUDGET_NS = 120 * 1_000_000_000
ID = re.compile(r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}")
CONTAINER_ID = re.compile(r"[0-9a-f]{64}")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
BOOT_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")

JOURNAL_LIMIT = 16_384
RECOVERY_PROOF_FIELDS = frozenset({"capture_ok", "ready_ns"})
PHASE_EXTRAS = {
    "armed": frozenset(),
    "stopping": frozenset(),
    "capturing": frozenset({"snapshot_at"}),
    "recovering": frozenset(),
    "recovered": RECOVERY_PROOF_FIELDS,
    "confirmed": RECOVERY_PROOF_FIELDS,
    "watchdog_restored": RECOVERY_PROOF_FIELDS,
    "watchdog_restored_late": RECOVERY_PROOF_FIELDS,
    "watchdog_untouched": frozenset(),
}
TERMINAL_PHASES = frozenset({
    "confirmed", "watchdog_restored", "watchdog_restored_late", "watchdog_untouched",
})


class CaptureError(RuntimeError):
    """No staged pair has been authorized for subsequent packaging."""


@dataclass(frozen=True)
class Container:
    id: str
    service: str


@dataclass(frozen=True)
class CapturePlan:
    # Recovery transaction ID; the packaging ID uses the actual snapshot UTC.
    backup_id: str
    boot_id: str
    project: str
    database: str
    attachment_volume: str
    state_dir: Path
    shared_lock: Path
    staging_dir: Path
    expected_chat_replicas: int
    budget_ns: int
    restart_reserve_ns: int


@dataclass(frozen=True)
class PreflightReport:
    project: str
    database: str
    attachment_volume: str
    containers: tuple[Container, ...]
    migrations_clean: bool
    no_external_writers: bool
    ready: bool
    space_sufficient: bool
    pinned_release_verified: bool


@dataclass(frozen=True)
class StagedPair:
    dump: Path
    attachments: Path
    backup_id: str | None = None
    snapshot_at: str | None = None


@dataclass(frozen=True)
class ArmedAck:
    backup_id: str
    boot_id: str
    capture_deadline_ns: int
    recovery_deadline_ns: int


@dataclass(frozen=True)
class RecoveryRecord:
    backup_id: str
    boot_id: str
    project: str
    containers: tuple[Container, ...]
    state_file: Path
    shared_lock: Path
    staging_dir: Path
    armed_at_ns: int
    capture_deadline_ns: int
    recovery_deadline_ns: int

    def acknowledgement(self) -> ArmedAck:
        return ArmedAck(self.backup_id, self.boot_id, self.capture_deadline_ns, self.recovery_deadline_ns)


class CaptureAdapter(Protocol):
    """All active operations must be bounded by the monotonic deadline passed in."""

    def preflight(self, plan: CapturePlan) -> PreflightReport: ...
    def stop(self, containers: tuple[Container, ...], deadline_ns: int) -> None: ...
    def active_container_ids(self, plan: CapturePlan, deadline_ns: int) -> tuple[str, ...]: ...
    def capture_pair(self, plan: CapturePlan, deadline_ns: int) -> StagedPair: ...
    # True only after outstanding stop, dump and archive operations are demonstrably settled.
    def cancel_pending(self, plan: CapturePlan, deadline_ns: int) -> bool: ...
    def start(self, containers: tuple[Container, ...], deadline_ns: int) -> None: ...
    def ready(self, container: Container, deadline_ns: int) -> bool: ...


class Watchdog(Protocol):
    """External independent contract, not implemented by a coordinator callback.

    Arm requires a verified durable record, same boot ID, and an independent
    fallback able to detect parent death and missed deadline. A local recovery
    claim is exclusive; the fallback must fence/reap a stalled owner before
    acquiring it, not wait indefinitely on its flock. Confirm clears the arm
    only after independently proving readiness and replacing the durable
    recovered marker with a fsynced confirmed terminal record before ACK. A
    failed confirmation or orphaned claim is still owned by the fallback.
    """

    def arm(self, record: RecoveryRecord) -> ArmedAck: ...
    def claim_recovery(self, record: RecoveryRecord) -> bool: ...
    def confirm_recovered(self, record: RecoveryRecord) -> bool: ...


def require(condition, message):
    if not condition:
        raise CaptureError(message)


@contextmanager
def private_directory(path):
    # Ancestors belong to a trusted workspace; pin the immediate directory.
    require(".." not in Path(path).parts, "parent directory traversal is not allowed")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        require(st.st_uid == os.geteuid() and not (st.st_mode & 0o077),
                "capture directories must be private and user-owned")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def regular_file(path):
    with private_directory(path.parent) as directory:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            st = os.fstat(fd)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and not (st.st_mode & 0o077), "capture output is not a private regular file")
            yield fd
        finally:
            os.close(fd)


def valid_backup_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        return False
    try:
        timestamp = value.split("-")[0]
        return datetime.datetime.strptime(timestamp, "%Y%m%dT%H%M%SZ").strftime(
            "%Y%m%dT%H%M%SZ"
        ) == timestamp
    except ValueError:
        return False


def validate_plan(plan):
    require(valid_backup_id(plan.backup_id), "invalid recovery transaction ID")
    require(BOOT_ID.fullmatch(plan.boot_id), "invalid host boot ID")
    require(all(NAME.fullmatch(value) for value in (plan.project, plan.database, plan.attachment_volume)),
            "invalid capture target name")
    require(all(Path(path).is_absolute() for path in (plan.state_dir, plan.shared_lock, plan.staging_dir))
            and plan.state_dir != plan.staging_dir, "capture needs distinct absolute state/stage paths")
    require(type(plan.expected_chat_replicas) is int and 1 <= plan.expected_chat_replicas <= 16,
            "invalid expected Chat replica count")
    require(type(plan.budget_ns) is int and type(plan.restart_reserve_ns) is int
            and 0 < plan.restart_reserve_ns < plan.budget_ns <= MAX_BUDGET_NS,
            "capture budget must leave a positive restart reserve within 120s")


def verify_preflight(plan, report):
    require((report.project, report.database, report.attachment_volume)
            == (plan.project, plan.database, plan.attachment_volume),
            "preflight target differs from requested project/database/volume")
    require(all(flag is True for flag in (
        report.migrations_clean, report.no_external_writers, report.ready,
        report.space_sufficient, report.pinned_release_verified,
    )), "preflight did not prove all required safety checks")
    expected = {"auth": 1, "history": 1, "chat": plan.expected_chat_replicas}
    require(len(report.containers) == sum(expected.values()), "unexpected writer replica inventory")
    for service, count in expected.items():
        require(sum(c.service == service for c in report.containers) == count,
                "unexpected writer service inventory")
    require(all(CONTAINER_ID.fullmatch(c.id) for c in report.containers)
            and len({c.id for c in report.containers}) == len(report.containers),
            "writer identities must be unique full container IDs")
    return tuple(report.containers)


@contextmanager
def shared_lock(path):
    with private_directory(path.parent) as parent:
        fd = os.open(path.name, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=parent)
        try:
            st = os.fstat(fd)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and not (st.st_mode & 0o077), "shared lock is not private")
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise CaptureError("capture conflicts with deploy, rollback or migration lock") from None
            yield fd
        finally:
            os.close(fd)


def record_fields(record):
    info = asdict(record)
    info["containers"] = list(info["containers"])
    for key in ("state_file", "shared_lock", "staging_dir"):
        info[key] = str(info[key])
    return info


def mark_phase(directory, record, phase, *, initial=False, prepare=None, sync_directory=None, **extra):
    name = record.state_file.name
    temporary = "." + name + "." + secrets.token_hex(8)
    payload = (json.dumps({"version": 1, "phase": phase, **record_fields(record), **extra},
                          sort_keys=True, separators=(",", ":")) + "\n").encode()
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as target:
            if prepare is None:
                target.write(payload)
                target.flush()
                os.fsync(target.fileno())
            else:
                prepare(target.fileno(), payload)
        if initial:
            os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        else:
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        if sync_directory is None:
            os.fsync(directory)
        else:
            sync_directory(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def unique_journal_fields(items):
    result = {}
    for key, value in items:
        require(key not in result, "invalid recovery journal: duplicate field")
        result[key] = value
    return result


@contextmanager
def open_journal_entry(directory, path):
    """Read an exact private journal and keep its validated fd pinned."""
    with ExitStack() as cleanup:
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            file = cleanup.enter_context(os.fdopen(fd, "rb"))
            st = os.fstat(fd)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and not (st.st_mode & 0o077), "invalid recovery journal permissions")
            raw = file.read(JOURNAL_LIMIT + 1)
            require(len(raw) <= JOURNAL_LIMIT and raw.endswith(b"\n"), "invalid recovery journal size")
            info = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_journal_fields)
        except (OSError, ValueError, RecursionError):
            raise CaptureError("invalid recovery journal; explicit reconciliation required") from None
        yield _validate_journal_entry(info, path), fd


def read_journal_entry(directory, path):
    with open_journal_entry(directory, path) as (info, _):
        return info


def _validate_journal_entry(info, path):
    require(type(info) is dict and type(info.get("version")) is int and info["version"] == 1
            and isinstance(info.get("phase"), str) and info["phase"] in PHASE_EXTRAS,
            "invalid recovery journal version or phase")
    phase = info["phase"]
    expected = frozenset(RecoveryRecord.__dataclass_fields__) | {"version", "phase"} | PHASE_EXTRAS[phase]
    require(set(info) == expected, "invalid recovery journal field set")
    backup_id, project, boot = info["backup_id"], info["project"], info["boot_id"]
    require(valid_backup_id(backup_id) and path.name == f"{backup_id}.json"
            and isinstance(project, str) and NAME.fullmatch(project)
            and isinstance(boot, str) and BOOT_ID.fullmatch(boot),
            "invalid recovery journal identity")
    require(info["state_file"] == str(path)
            and all(isinstance(info[key], str) and Path(info[key]).is_absolute()
                    and ".." not in Path(info[key]).parts for key in ("shared_lock", "staging_dir")),
            "invalid recovery journal paths")
    armed, cap, end = (info[key] for key in ("armed_at_ns", "capture_deadline_ns",
                                            "recovery_deadline_ns"))
    require(all(type(value) is int for value in (armed, cap, end))
            and 0 <= armed < cap < end <= armed + MAX_BUDGET_NS, "invalid recovery journal budget")
    entries = info["containers"]
    require(type(entries) is list and 3 <= len(entries) <= 18
            and all(type(row) is dict and set(row) == {"id", "service"}
                    and isinstance(row["id"], str) and CONTAINER_ID.fullmatch(row["id"])
                    and row["service"] in ("auth", "history", "chat") for row in entries),
            "invalid recovery journal container entries")
    require(len({row["id"] for row in entries}) == len(entries)
            and all(sum(row["service"] == service for row in entries) == 1
                    for service in ("auth", "history")), "invalid recovery journal writer inventory")
    if phase == "capturing":
        try:
            require(isinstance(info["snapshot_at"], str), "invalid recovery journal snapshot time")
            value = datetime.datetime.strptime(info["snapshot_at"], "%Y-%m-%dT%H:%M:%SZ")
            require(value.strftime("%Y-%m-%dT%H:%M:%SZ") == info["snapshot_at"],
                    "invalid recovery journal snapshot time")
        except ValueError:
            raise CaptureError("invalid recovery journal snapshot time") from None
    if PHASE_EXTRAS[phase] == RECOVERY_PROOF_FIELDS:
        ready_ns = info["ready_ns"]
        require(type(info["capture_ok"]) is bool and type(ready_ns) is int and armed <= ready_ns,
                "invalid recovery journal readiness proof")
        if phase in ("watchdog_restored", "watchdog_restored_late"):
            require(info["capture_ok"] is False, "invalid fallback journal capture authorization")
        require((ready_ns >= end) == (phase == "watchdog_restored_late"),
                "invalid recovery journal readiness deadline proof")
    return info


def reject_unresolved_journals(plan, directory, clock_ns):
    # This runs with the shared project lock held: no fresh preflight/stop
    # until any earlier dwell in maintenance has been explicitly reconciled.
    for name in sorted(os.listdir(directory)):
        if not name.endswith(".json"):
            continue  # interrupted private staging temp cannot have permitted a stop
        info = read_journal_entry(directory, plan.state_dir / name)
        if info["project"] != plan.project:
            continue
        require(info["shared_lock"] == str(plan.shared_lock),
                "project recovery journal belongs to another shared lock; reconcile explicitly")
        if info["boot_id"] == plan.boot_id:
            require(info.get("ready_ns", info["armed_at_ns"]) <= clock_ns(),
                    "project recovery journal has a future monotonic time; reconcile explicitly")
        if info["phase"] not in TERMINAL_PHASES:
            if info["boot_id"] != plan.boot_id:
                raise CaptureError("unresolved recovery from another boot; reconcile explicitly")
            raise CaptureError("earlier project recovery is unconfirmed; reconcile explicitly")


def before(clock_ns, deadline_ns, message):
    require(clock_ns() < deadline_ns, message)


def inspect_staged_pair(plan, pair):
    expected = (plan.staging_dir / "postgres.dump", plan.staging_dir / "attachments.tar.gz")
    require((pair.dump, pair.attachments) == expected, "capture pair paths differ from the private stage")
    for path in expected:
        with regular_file(path) as source:
            require(os.fstat(source).st_size > 0, "capture returned an empty payload")


def recover(plan, adapter, watchdog, record, directory, clock_ns, capture_ok):
    deadline = record.recovery_deadline_ns
    require(watchdog.claim_recovery(record) is True, "external watchdog owns recovery")
    mark_phase(directory, record, "recovering")
    require(adapter.cancel_pending(plan, deadline) is True,
            "capture or stop operation did not settle; independent recovery remains armed")
    # Keep attempts bounded. If the total deadline is already gone, the
    # external watchdog must continue fallback recovery and alert regardless.
    before(clock_ns, deadline, "exhausted total recovery budget before start")
    adapter.start(record.containers, deadline)
    exact = tuple(sorted(c.id for c in record.containers))
    require(tuple(sorted(adapter.active_container_ids(plan, deadline))) == exact,
            "recovered writer set differs from original container IDs")
    statuses = [adapter.ready(container, deadline) for container in record.containers]
    require(all(ready is True for ready in statuses), "one or more original writers are not ready")
    ready_ns = clock_ns()
    require(ready_ns < deadline, "stop-to-ready budget exhausted")
    mark_phase(directory, record, "recovered", capture_ok=capture_ok, ready_ns=ready_ns)
    require(watchdog.confirm_recovered(record) is True, "independent recovery confirmation failed")
    terminal = read_journal_entry(directory, record.state_file)
    require(terminal["phase"] == "confirmed" and terminal["capture_ok"] is capture_ok
            and terminal["ready_ns"] >= ready_ns
            and all(terminal[key] == value for key, value in record_fields(record).items()),
            "independent watchdog did not durably confirm this recovery")


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc)


def run_capture(
    plan: CapturePlan,
    adapter: CaptureAdapter,
    watchdog: Watchdog,
    *,
    clock_ns: Callable[[], int] = time.monotonic_ns,
    wall_clock: Callable[[], datetime.datetime] = now_utc,
) -> StagedPair:
    validate_plan(plan)
    with ExitStack() as stack:
        stack.enter_context(shared_lock(plan.shared_lock))
        directory = stack.enter_context(private_directory(plan.state_dir))
        reject_unresolved_journals(plan, directory, clock_ns)
        staged = stack.enter_context(private_directory(plan.staging_dir))
        require(not os.listdir(staged), "stage must be empty")
        containers = verify_preflight(plan, adapter.preflight(plan))
        # Count conservatively from arm preparation, before any stop attempt.
        armed_at = clock_ns()
        deadline = armed_at + plan.budget_ns
        capture_deadline = deadline - plan.restart_reserve_ns
        record = RecoveryRecord(plan.backup_id, plan.boot_id, plan.project, containers,
                                plan.state_dir / f"{plan.backup_id}.json", plan.shared_lock,
                                plan.staging_dir, armed_at, capture_deadline, deadline)
        mark_phase(directory, record, "armed", initial=True)
        require(watchdog.arm(record) == record.acknowledgement(),
                "independent watchdog did not acknowledge the exact recovery state")
        before(clock_ns, capture_deadline, "no capture budget remains after arming")

        pair = None
        capture_error = None
        mark_phase(directory, record, "stopping")
        try:
            before(clock_ns, capture_deadline, "capture deadline passed before stop")
            adapter.stop(containers, capture_deadline)
            require(not adapter.active_container_ids(plan, capture_deadline), "writers still active")
            before(clock_ns, capture_deadline, "capture budget exhausted while stopping writers")
            snapshot = wall_clock()
            require(snapshot.tzinfo is not None, "snapshot time lacks timezone")
            snapshot = snapshot.astimezone(datetime.timezone.utc)
            snapshot_at = snapshot.strftime("%Y-%m-%dT%H:%M:%SZ")
            backup_id = f"{snapshot:%Y%m%dT%H%M%SZ}-{plan.backup_id.split('-')[-1]}"
            mark_phase(directory, record, "capturing", snapshot_at=snapshot_at)
            before(clock_ns, capture_deadline, "capture deadline passed before dumping")
            candidate = adapter.capture_pair(plan, capture_deadline)
            inspect_staged_pair(plan, candidate)
            before(clock_ns, capture_deadline, "paired snapshot missed capture deadline")
            pair = StagedPair(candidate.dump, candidate.attachments, backup_id, snapshot_at)
        except BaseException as exc:
            # SIGKILL and process/host death are the external watchdog's job.
            capture_error = exc
        try:
            recover(plan, adapter, watchdog, record, directory, clock_ns, pair is not None)
        except BaseException as exc:
            if not isinstance(exc, Exception):
                raise
            raise CaptureError("capture not released; independent recovery remains armed") from exc
        if capture_error is not None:
            if not isinstance(capture_error, Exception):
                raise capture_error
            raise CaptureError("capture not released; original writers recovered") from capture_error
        require(pair is not None, "no complete pair")
        return pair
