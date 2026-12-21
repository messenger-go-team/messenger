"""Local #287 recovery gate; no Docker, systemd or network calls.

The observer is invoked by a persistent host controller. The controller must
fence the snapshot caller independently, keep polling on peer loss/cutoff, and
provide a trusted durable Docker request/receipt store. An upload or backup is
never authorized here. Missed receipts remain unresolved, not proof Docker
settled. This is not a production runner.
"""

from contextlib import contextmanager
from dataclasses import dataclass, replace
import fcntl
import os
from pathlib import Path
import re
import stat
import time
from typing import Protocol

from capture_coordinator import (
    CONTAINER_ID,
    MAX_BUDGET_NS,
    TERMINAL_PHASES,
    CaptureError,
    RecoveryRecord,
    private_directory,
    read_journal_entry,
    record_fields,
)

MACHINE_ID = re.compile(r"[0-9a-f]{32}")


class RecoveryContractError(RuntimeError):
    """Unsafe, inconsistent, or untrusted recovery evidence."""


class LeaseBusy(RecoveryContractError):
    pass


class Request(Protocol):
    job_id: str
    operation_id: str
    machine_id: str
    boot_id: str
    operation: str
    targets: tuple[str, ...]
    issued_ns: int
    deadline_ns: int
    stop_operation_id: str | None


class Receipt(Protocol):
    request: Request
    completed_ns: int


@dataclass(frozen=True)
class NeverIssuedSeal:
    """Proof produced by the worker's durable store, never inferred from absence.

    The controller may return this ONLY if its worker has atomically and
    permanently sealed this exact STOP against dispatch under the same target
    lease used to begin a daemon attempt. A bridge without a seal primitive
    must omit the optional hook or return None.
    """

    request: Request
    sealed_ns: int


@dataclass(frozen=True)
class Schedule:
    record: RecoveryRecord
    machine_id: str
    # Workers take exactly one full ID; ALL stops must settle before ANY start.
    stops: tuple[Request, ...]
    start_ids: tuple[str, ...]
    readiness_reserve_ns: int
    emergency_deadline_ns: int

    @property
    def latest_normal_start_ns(self):
        return self.record.recovery_deadline_ns - self.readiness_reserve_ns


@dataclass(frozen=True)
class Decision:
    status: str
    incident: bool = False
    ready_ns: int | None = None


class Broker(Protocol):
    """Trusted durable locally authenticated worker store. Bounded operations.

    Requests are immutable/no-clobber by operation ID. submit either persists
    exactly the request or fails; it cannot start an inline Docker command.
    success returns only matching positive terminal daemon completion, never
    a client timeout/nonzero/unknown. Every writer follows the same lock.
    """

    def current_host(self) -> tuple[str, str]: ...
    def caller_fenced(self, schedule: Schedule) -> bool:
        """True only once this caller and its non-daemon workers cannot act again."""
        ...
    def request(self, operation_id: str) -> Request | None: ...
    def success(self, request: Request) -> Receipt | None: ...
    def submit(self, request: Request) -> None: ...
    def active_ids(self, schedule: Schedule, deadline_ns: int) -> tuple[str, ...]: ...
    def ready(self, container, deadline_ns: int) -> bool: ...


def require(condition, reason):
    if not condition:
        raise RecoveryContractError(reason)


@contextmanager
def _exclusive(path: Path):
    # Same path as capture/deploy/rollback, so no recovery races a deployment.
    require(isinstance(path, Path) and path.is_absolute(), "invalid recovery lease path")
    with private_directory(path.parent) as directory:
        fd = os.open(path.name, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=directory)
        try:
            st = os.fstat(fd)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and not st.st_mode & 0o077, "recovery lease is not private")
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise LeaseBusy("recovery lease is already held") from None
            yield
        finally:
            os.close(fd)


def _identity(request):
    return (request.job_id, request.operation_id, request.machine_id, request.boot_id,
            request.operation, request.targets, request.issued_ns, request.deadline_ns,
            request.stop_operation_id)


def _validate(schedule):
    r = schedule.record
    times = (r.armed_at_ns, r.capture_deadline_ns, r.recovery_deadline_ns,
             schedule.emergency_deadline_ns, schedule.readiness_reserve_ns)
    require(all(type(value) is int for value in times), "deadlines must be monotonic integer ns")
    require(0 <= r.armed_at_ns < r.capture_deadline_ns < r.recovery_deadline_ns
            <= r.armed_at_ns + MAX_BUDGET_NS, "invalid availability budget")
    require(r.recovery_deadline_ns <= schedule.emergency_deadline_ns
            <= r.recovery_deadline_ns + MAX_BUDGET_NS, "invalid finite emergency window")
    require(0 < schedule.readiness_reserve_ns <= r.recovery_deadline_ns - r.capture_deadline_ns,
            "measured readiness reserve is missing or larger than the total reserve")
    require(isinstance(schedule.machine_id, str) and MACHINE_ID.fullmatch(schedule.machine_id),
            "invalid daemon machine identity")
    ids = tuple(container.id for container in r.containers)
    require(ids and len(set(ids)) == len(ids)
            and all(isinstance(item, str) and CONTAINER_ID.fullmatch(item) for item in ids),
            "writers must be unique full IDs")
    require(len(schedule.stops) == len(ids) == len(schedule.start_ids),
            "need one stop and one reserved start operation per writer")
    operation_ids = tuple(req.operation_id for req in schedule.stops) + schedule.start_ids
    require(all(isinstance(item, str) and item for item in operation_ids)
            and len(set(operation_ids)) == len(operation_ids), "operation IDs must be unique")
    for stop, container_id in zip(schedule.stops, ids):
        require((stop.job_id, stop.machine_id, stop.boot_id, stop.operation, stop.targets,
                 stop.stop_operation_id)
                == (r.backup_id, schedule.machine_id, r.boot_id, "stop", (container_id,), None),
                "stop is not pinned to the original writer")
        require(type(stop.issued_ns) is int and type(stop.deadline_ns) is int
                and r.armed_at_ns <= stop.issued_ns < r.capture_deadline_ns
                and stop.issued_ns < stop.deadline_ns <= schedule.emergency_deadline_ns,
                "stop is not pinned to this recovery budget")
    return ids


def _authoritative_journal(schedule, now_ns):
    """Match the current, unresolved durable operation under the shared lock."""
    record = schedule.record
    try:
        with private_directory(record.state_file.parent) as directory:
            current = read_journal_entry(directory, record.state_file)
            require(all(current.get(key) == value for key, value in record_fields(record).items()),
                    "authoritative journal does not match planned recovery identity")
            require(current.get("ready_ns", current["armed_at_ns"]) <= now_ns,
                    "authoritative journal contains future monotonic proof")
            phase = current["phase"]
            if phase in TERMINAL_PHASES or phase == "armed":
                return phase
            for name in os.listdir(directory):
                if not name.endswith(".json") or name == record.state_file.name:
                    continue
                other = read_journal_entry(directory, record.state_file.parent / name)
                if other["project"] != record.project:
                    continue
                require(other["shared_lock"] == str(record.shared_lock),
                        "project journal has another shared lock")
                require(other["phase"] in TERMINAL_PHASES,
                        "another project recovery is still unresolved")
                if other["boot_id"] == record.boot_id:
                    require(other["armed_at_ns"] < record.armed_at_ns
                            and other.get("ready_ns", other["armed_at_ns"]) <= now_ns,
                            "authoritative recovery has been superseded or is inconsistent")
            return phase
    except CaptureError as exc:
        raise RecoveryContractError("authoritative recovery journal cannot be trusted") from exc


def _positive(broker, request, clock_ns, *, late_before_ns=None):
    proof = broker.success(request)
    if proof is None:
        return None
    now_ns = clock_ns()
    finish_by = request.deadline_ns if late_before_ns is None else late_before_ns
    require(_identity(proof.request) == _identity(request)
            and type(proof.request.deadline_ns) is int and type(proof.request.issued_ns) is int
            and type(proof.completed_ns) is int
            and request.issued_ns <= proof.completed_ns <= now_ns
            and proof.completed_ns < finish_by,
            "terminal daemon receipt does not match exact operation/time")
    return proof.completed_ns


def _stop_state(schedule, broker, request, active, clock_ns):
    intent = broker.request(request.operation_id)
    if intent is not None:
        require(_identity(intent) == _identity(request), "durable STOP intent changed identity")
    # Verified STOP settlement remains evidence after the worker's nominal
    # deadline, but only within this schedule's fixed emergency window.
    settled = _positive(broker, request, clock_ns, late_before_ns=schedule.emergency_deadline_ns)
    read_seal = getattr(broker, "sealed_never_issued", None)
    seal = None if read_seal is None else read_seal(request)
    if settled is not None:
        require(intent is not None and seal is None, "inconsistent durable STOP evidence")
        return "settled", settled
    if seal is None:
        return "unresolved", None
    require(isinstance(seal, NeverIssuedSeal) and _identity(seal.request) == _identity(request)
            and type(seal.sealed_ns) is int
            and request.issued_ns <= seal.sealed_ns <= clock_ns()
            and seal.sealed_ns < schedule.emergency_deadline_ns,
            "never-issued STOP seal does not match this operation/time")
    require(request.targets[0] in active, "sealed never-issued writer is not positively running")
    return "sealed_running", seal.sealed_ns


def _start_for(schedule, broker, stop, start_id, settled_ns, now_ns):
    existing = broker.request(start_id)
    if existing is None:
        require(now_ns < schedule.emergency_deadline_ns, "start is past the emergency deadline")
        return replace(stop, operation="start", operation_id=start_id,
                       issued_ns=now_ns, deadline_ns=schedule.emergency_deadline_ns,
                       stop_operation_id=stop.operation_id), True

    require((existing.job_id, existing.operation_id, existing.machine_id, existing.boot_id,
             existing.operation, existing.targets, existing.stop_operation_id)
            == (stop.job_id, start_id, stop.machine_id, stop.boot_id, "start",
                stop.targets, stop.operation_id)
            and type(existing.issued_ns) is int and type(existing.deadline_ns) is int
            and settled_ns <= existing.issued_ns <= now_ns
            and existing.issued_ns < existing.deadline_ns == schedule.emergency_deadline_ns,
            "existing start intent does not match this settled stop")
    return existing, False


def observe_recovery(schedule: Schedule, broker: Broker, *, caller_lost: bool,
                     clock_ns=time.monotonic_ns) -> Decision:
    """One bounded polling step, never a loop or inline daemon call.

    Peer loss can trigger recovery immediately. Otherwise the capture cutoff
    takes over, leaving the measured readiness reserve before the SLA.
    `incident` signals missing reserve or deadline; a positive stop arriving
    after the reserve can only start bounded emergency recovery. The lock
    spans the authoritative proof, immutable start dispatch, and readiness
    probes in this step; the durable request store prevents duplicate starts
    across steps, crashes and owners. Partial STOP enqueue stays unresolved
    unless the broker supplies an independently sealed-never-issued proof
    and that original writer is still positively running.
    """
    ids = _validate(schedule)
    record = schedule.record
    now = clock_ns()
    require(type(now) is int and now >= record.armed_at_ns, "invalid same-boot clock")
    require(type(caller_lost) is bool, "caller observation must be boolean")
    require(broker.current_host() == (schedule.machine_id, record.boot_id), "host or boot changed")
    if now >= schedule.emergency_deadline_ns:
        return Decision("emergency_deadline_elapsed", True)
    if not caller_lost and now < record.capture_deadline_ns:
        return Decision("not_due")
    # Prove coordinator/capture cannot act again before acquiring its lock;
    # the independently running Docker STOP worker is allowed to finish.
    if broker.caller_fenced(schedule) is not True:
        return Decision("waiting_for_fence", clock_ns() >= schedule.latest_normal_start_ns)
    try:
        with _exclusive(record.shared_lock):
            require(broker.current_host() == (schedule.machine_id, record.boot_id),
                    "host or boot changed under recovery lease")
            now = clock_ns()
            if now >= schedule.emergency_deadline_ns:
                return Decision("emergency_deadline_elapsed", True)
            phase = _authoritative_journal(schedule, now)
            if phase in TERMINAL_PHASES:
                return Decision("journal_already_terminal")
            if phase == "armed":
                return Decision("journal_has_no_stop_attempt")
            wanted = set(ids)

            def checked_active():
                actual = tuple(broker.active_ids(schedule, schedule.emergency_deadline_ns))
                require(set(actual) <= wanted and len(actual) == len(set(actual)),
                        "unexpected active writer identity")
                return set(actual)

            # Do not even query START intent before the exact authoritative
            # journal and active inventory agree with this fenced plan.
            if clock_ns() >= schedule.emergency_deadline_ns:
                return Decision("emergency_deadline_elapsed", True)
            active = checked_active()
            stop_states = tuple(
                _stop_state(schedule, broker, req, active, clock_ns) for req in schedule.stops
            )
            if any(state == "unresolved" for state, _ in stop_states):
                return Decision("waiting_for_terminal_stops", clock_ns() >= schedule.latest_normal_start_ns)
            if clock_ns() >= schedule.emergency_deadline_ns:
                return Decision("emergency_deadline_elapsed", True)
            all_safe_ns = max(at for _, at in stop_states)
            reserve_missed_by_stop = any(
                state == "settled" and at >= req.deadline_ns
                for req, (state, at) in zip(schedule.stops, stop_states)
            )
            pending = []
            for stop, start_id, (state, _) in zip(schedule.stops, schedule.start_ids, stop_states):
                if state == "sealed_running":
                    require(broker.request(start_id) is None,
                            "unexpected durable START for a sealed running writer")
                else:
                    pending.append(_start_for(schedule, broker, stop, start_id, all_safe_ns, clock_ns()))
            # Validate every existing operation and recheck inventory before
            # submitting any new one. Do not lose a sealed/running proof while
            # resolving worker intents.
            require(phase != "recovered" or not any(needed for _, needed in pending),
                    "locally recovered journal cannot create a fresh START intent")
            if any(needed for _, needed in pending):
                running = checked_active()
                require(all(req.targets[0] in running
                            for req, (state, _) in zip(schedule.stops, stop_states)
                            if state == "sealed_running"),
                        "sealed never-issued writer stopped before dispatch")
            for request, needed in pending:
                if needed:
                    require(clock_ns() < schedule.emergency_deadline_ns,
                            "emergency deadline passed before durable start dispatch")
                    broker.submit(request)
            ordinary_window_missed = reserve_missed_by_stop or any(
                request.issued_ns >= schedule.latest_normal_start_ns for request, _ in pending
            )
            starts_completed = tuple(_positive(broker, request, clock_ns) for request, _ in pending)
            if any(proof is None for proof in starts_completed):
                return Decision("waiting_for_terminal_starts",
                                ordinary_window_missed or clock_ns() >= schedule.latest_normal_start_ns)
            if clock_ns() >= schedule.emergency_deadline_ns:
                return Decision("emergency_deadline_elapsed", True)
            if checked_active() != wanted:
                return Decision("waiting_for_exact_writer_set",
                                ordinary_window_missed or clock_ns() >= record.recovery_deadline_ns)
            for container in record.containers:
                if clock_ns() >= schedule.emergency_deadline_ns:
                    return Decision("emergency_deadline_elapsed", True)
                if broker.ready(container, schedule.emergency_deadline_ns) is not True:
                    return Decision("waiting_for_writer_readiness",
                                    ordinary_window_missed or clock_ns() >= record.recovery_deadline_ns)
            if checked_active() != wanted:
                return Decision("waiting_for_exact_writer_set",
                                ordinary_window_missed or clock_ns() >= record.recovery_deadline_ns)
            ready_ns = clock_ns()
            if ready_ns >= schedule.emergency_deadline_ns:
                return Decision("emergency_deadline_elapsed", True)
            late = ready_ns >= record.recovery_deadline_ns
            return Decision("restored_late" if late else "restored",
                            ordinary_window_missed or late, ready_ns)
    except LeaseBusy:
        return Decision("waiting_for_exclusive_lease", clock_ns() >= schedule.latest_normal_start_ns)
