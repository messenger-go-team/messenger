#!/usr/bin/env python3
"""Independent recovery protocol rehearsal for #287 (Linux, no live entrypoint).

The socket peer and an independently persistent host controller are different
trust boundaries. This module tests process separation and fail-closed state
ordering, not daemon-side cancellation or systemd supervision. Do not bind a
live adapter: the production service still needs a persistent controller to
positively fence the coordinator AND settle all external operations.
"""

from dataclasses import dataclass
import json
import os
from pathlib import Path
import socket
import stat
import time
from typing import Protocol

from capture_coordinator import (
    ArmedAck,
    CONTAINER_ID,
    Container,
    MAX_BUDGET_NS,
    RecoveryRecord,
    mark_phase,
    private_directory,
    shared_lock,
    validate_plan,
)


_RECORD_BYTES = 16_384
_PACKET_BYTES = 512
_TERMINAL = frozenset({"confirmed", "watchdog_untouched", "watchdog_restored",
                       "watchdog_restored_late"})
_PHASES = frozenset({"armed", "stopping", "capturing", "recovering", "recovered"}) | _TERMINAL
_WITH_READY = frozenset({"recovered", "confirmed", "watchdog_restored", "watchdog_restored_late"})
_RECORD_KEYS = frozenset({
    "version", "phase", "backup_id", "boot_id", "project", "containers",
    "state_file", "shared_lock", "staging_dir", "armed_at_ns",
    "capture_deadline_ns", "recovery_deadline_ns",
})


class WatchdogError(RuntimeError):
    """No safe recovery decision is proven."""


class RehearsalBackend(Protocol):
    """Trusted fake backend only. Deadlines are same-boot monotonic ns."""

    rehearsal_only: bool

    def fence_and_settle(self, plan, deadline_ns: int) -> bool:
        """True only once the coordinator and every external action are settled."""
        ...

    def active_container_ids(self, plan, deadline_ns: int) -> tuple[str, ...]: ...
    def start(self, containers: tuple[Container, ...], deadline_ns: int) -> None: ...
    def ready(self, container: Container, deadline_ns: int) -> bool: ...


@dataclass(frozen=True)
class Outcome:
    status: str
    ready_ns: int | None = None
    notification_failed: bool = False


def _notify(outcome, alert, message):
    # The durable recovery decision is already recorded (or its nonterminal
    # intent retained on failure). Notification transport must not alter it.
    try:
        alert(message)
    except Exception:
        return Outcome(outcome.status, outcome.ready_ns, notification_failed=True)
    return outcome


def _check(condition, reason):
    if not condition:
        raise WatchdogError(reason)


def _unique(items):
    result = {}
    for key, value in items:
        _check(key not in result, "duplicate JSON field")
        result[key] = value
    return result


def _json(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)


def _state_path(plan):
    return plan.state_dir / f"{plan.backup_id}.json"


def _read_record(plan):
    path = _state_path(plan)
    with private_directory(path.parent) as directory:
        fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            st = os.fstat(stream.fileno())
            _check(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                   and not st.st_mode & 0o077, "untrusted recovery record")
            raw = stream.read(_RECORD_BYTES + 1)
    _check(len(raw) <= _RECORD_BYTES and raw.endswith(b"\n"), "invalid durable record size")
    info = _json(raw)
    _check(type(info) is dict and type(info.get("version")) is int and info["version"] == 1
           and isinstance(info.get("phase"), str) and info["phase"] in _PHASES,
           "invalid durable record")
    phase = info["phase"]
    extras = {"snapshot_at"} if phase == "capturing" else (
        {"capture_ok", "ready_ns"} if phase in _WITH_READY else set()
    )
    _check(set(info) == _RECORD_KEYS | extras, "unexpected durable record fields")
    _check(
        (info["backup_id"], info["boot_id"], info["project"], info["state_file"],
         info["shared_lock"], info["staging_dir"])
        == (plan.backup_id, plan.boot_id, plan.project, str(path),
            str(plan.shared_lock), str(plan.staging_dir)),
        "record belongs to another backup, boot, or path",
    )
    values = tuple(info[key] for key in ("armed_at_ns", "capture_deadline_ns", "recovery_deadline_ns"))
    _check(all(type(value) is int for value in values), "invalid monotonic timestamps")
    armed, capture, recovery = values
    _check(0 <= armed < capture < recovery and recovery - armed == plan.budget_ns
           and recovery - capture == plan.restart_reserve_ns, "unsafe deadlines")
    inventory = info["containers"]
    _check(type(inventory) is list and all(
        type(row) is dict and set(row) == {"id", "service"}
        and all(type(value) is str for value in row.values()) for row in inventory
    ), "malformed writer inventory")
    containers = tuple(Container(**row) for row in inventory)
    expected = {"auth": 1, "history": 1, "chat": plan.expected_chat_replicas}
    _check(
        len(containers) == sum(expected.values())
        and all(sum(container.service == name for container in containers) == count
                for name, count in expected.items())
        and all(CONTAINER_ID.fullmatch(container.id) for container in containers)
        and len({container.id for container in containers}) == len(containers),
        "unexpected writer inventory",
    )
    if phase in _WITH_READY:
        ready_ns = info["ready_ns"]
        _check(type(info["capture_ok"]) is bool and type(ready_ns) is int
               and armed <= ready_ns, "invalid recovery proof")
        if phase.startswith("watchdog_restored"):
            _check(not info["capture_ok"], "fallback cannot authorize staged data")
        if phase == "watchdog_restored_late":
            _check(ready_ns >= recovery, "late recovery lacks a missed deadline")
        else:
            _check(ready_ns < recovery, "timely recovery exceeds deadline")
    return RecoveryRecord(plan.backup_id, plan.boot_id, plan.project, containers, path,
                          plan.shared_lock, plan.staging_dir, armed, capture, recovery), info


def _unchanged(plan, first):
    record, info = _read_record(plan)
    _check(record == first, "recovery record changed identity")
    return info


def _send(sock, packet):
    raw = json.dumps(packet, separators=(",", ":"), sort_keys=True).encode("ascii")
    _check(len(raw) < _PACKET_BYTES and sock.send(raw) == len(raw), "incomplete control packet")


def _recv(sock, deadline_ns, clock_ns):
    remaining = (deadline_ns - clock_ns()) / 1e9
    if remaining <= 0:
        raise TimeoutError("control deadline elapsed")
    sock.settimeout(remaining)
    raw = sock.recv(_PACKET_BYTES)
    if not raw:
        raise EOFError("control peer closed")
    if clock_ns() >= deadline_ns:
        raise TimeoutError("control packet arrived after deadline")
    _check(len(raw) < _PACKET_BYTES, "oversized control packet")
    return _json(raw)


def control_socket_pair():
    """Each process must close its copy of the other endpoint after fork."""
    return socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)


class WatchdogClient:
    """Coordinator-side protocol. Failure never grants a recovery claim."""

    def __init__(self, sock, *, clock_ns=time.monotonic_ns):
        self.sock = sock
        self.clock_ns = clock_ns

    def _exchange(self, op, record, deadline):
        remaining = (deadline - self.clock_ns()) / 1e9
        if remaining <= 0:
            raise TimeoutError("control deadline elapsed")
        self.sock.settimeout(remaining)
        _send(self.sock, {"op": op, "backup_id": record.backup_id})
        reply = _recv(self.sock, deadline, self.clock_ns)
        _check(type(reply) is dict and reply.get("backup_id") == record.backup_id,
               "unbound watchdog response")
        return reply

    def arm(self, record):
        reply = self._exchange("arm", record, record.capture_deadline_ns)
        expected = record.acknowledgement()
        fields = {"op": "armed", "backup_id": expected.backup_id, "boot_id": expected.boot_id,
                  "capture_deadline_ns": expected.capture_deadline_ns,
                  "recovery_deadline_ns": expected.recovery_deadline_ns}
        _check(reply == fields and all(type(reply[k]) is type(v) for k, v in fields.items()),
               "watchdog acknowledged different intent")
        return ArmedAck(reply["backup_id"], reply["boot_id"],
                        reply["capture_deadline_ns"], reply["recovery_deadline_ns"])

    def claim_recovery(self, record):
        return self._exchange("claim", record, record.recovery_deadline_ns) == {
            "op": "claimed", "backup_id": record.backup_id,
        }

    def confirm_recovered(self, record):
        return self._exchange("confirm", record, record.recovery_deadline_ns) == {
            "op": "confirmed", "backup_id": record.backup_id,
        }


def _active(plan, record, backend, deadline):
    active = tuple(backend.active_container_ids(plan, deadline))
    wanted = {container.id for container in record.containers}
    _check(len(set(active)) == len(active) and set(active) <= wanted,
           "unexpected active writer identity")
    return set(active)


def _prove_ready(plan, record, backend, deadline, clock_ns):
    wanted = {container.id for container in record.containers}
    _check(_active(plan, record, backend, deadline) == wanted, "writer set not restored")
    for container in record.containers:
        _check(clock_ns() < deadline and backend.ready(container, deadline) is True,
               "one or more original writers are not ready")
    _check(_active(plan, record, backend, deadline) == wanted, "writer set changed during readiness")
    ready_ns = clock_ns()
    _check(ready_ns < deadline, "verification deadline elapsed")
    return ready_ns


def _fallback(plan, record, backend, clock_ns, alert, emergency_ns):
    # Crossing the ordinary 120s deadline is an incident. Still attempt a
    # bounded emergency recovery, but it does not authorize a backup or a
    # timely recovered marker.
    deadline = max(record.recovery_deadline_ns, clock_ns() + emergency_ns)
    try:
        _check(backend.fence_and_settle(plan, deadline) is True,
               "could not positively settle external operations")
        _check(clock_ns() < deadline, "settlement exceeded emergency deadline")
        with shared_lock(plan.shared_lock), private_directory(plan.state_dir) as directory:
            current = _unchanged(plan, record)
            if current["phase"] in _TERMINAL:
                outcome = Outcome(current["phase"], current.get("ready_ns"))
                message = "backup control interrupted after verified recovery"
            elif current["phase"] == "armed":
                mark_phase(directory, record, "watchdog_untouched")
                outcome = Outcome("untouched")
                message = "backup interrupted before any writer was stopped"
            else:
                active = _active(plan, record, backend, deadline)
                missing = tuple(container for container in record.containers if container.id not in active)
                if missing:
                    _check(clock_ns() < deadline, "start deadline elapsed")
                    backend.start(missing, deadline)
                ready_ns = _prove_ready(plan, record, backend, deadline, clock_ns)
                # Fallback never authorizes the coordinator's staged pair.
                late = ready_ns >= record.recovery_deadline_ns
                phase = "watchdog_restored_late" if late else "watchdog_restored"
                mark_phase(directory, record, phase, capture_ok=False, ready_ns=ready_ns)
                outcome = Outcome("restored_late" if late else "restored", ready_ns)
                message = ("backup recovery exceeded the availability budget" if late
                           else "backup interrupted; original writers recovered within budget")
    except Exception:
        return _notify(Outcome("failed"), alert,
                       "backup recovery remains unconfirmed; original intent retained")
    # Notify only after the terminal marker is durable and the lock released.
    return _notify(outcome, alert, message)


def _boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()


def serve_rehearsal(sock, plan, fake_backend, *, alert, clock_ns=time.monotonic_ns,
                    boot_id=_boot_id, initial_timeout_ns=5_000_000_000,
                    emergency_ns=10_000_000_000):
    """Run in the independent process; intentionally no live adapter/CLI.

    The caller owns its lifetime and cleanup. All external work in this
    entrypoint must be fake. On peer loss or missed budget the fake backend
    MUST prove fencing and settlement before any start. This is a protocol
    rehearsal, not proof Docker, a host reboot, or systemd can meet the SLA.
    The alert callback must enqueue promptly or bound its own transport time.
    No alert exception can change an already-durable recovery decision.
    """
    validate_plan(plan)
    _check(0 < initial_timeout_ns <= MAX_BUDGET_NS and 0 < emergency_ns <= MAX_BUDGET_NS,
           "unsafe watchdog configuration")
    if getattr(fake_backend, "rehearsal_only", False) is not True:
        sock.close()
        return _notify(Outcome("refused"), alert,
                       "live recovery backend cannot be armed by the rehearsal watchdog")
    if boot_id() != plan.boot_id:
        sock.close()
        return _notify(Outcome("refused"), alert,
                       "watchdog and recorded service target are on different boots")
    record = None
    local_claimed = False
    initial = clock_ns() + initial_timeout_ns
    with sock:
        try:
            while True:
                cutoff = initial if record is None else (
                    record.recovery_deadline_ns if local_claimed else record.capture_deadline_ns
                )
                req = _recv(sock, cutoff, clock_ns)
                _check(type(req) is dict and set(req) == {"op", "backup_id"}
                       and req["backup_id"] == plan.backup_id, "unbound watchdog control request")
                op = req["op"]
                if op == "arm" and record is None:
                    candidate, info = _read_record(plan)
                    _check(info["phase"] == "armed" and candidate.armed_at_ns <= clock_ns()
                           < candidate.capture_deadline_ns, "intent is not currently armable")
                    record = candidate
                    _send(sock, {"op": "armed", "backup_id": record.backup_id,
                                 "boot_id": record.boot_id,
                                 "capture_deadline_ns": record.capture_deadline_ns,
                                 "recovery_deadline_ns": record.recovery_deadline_ns})
                elif op == "claim" and record is not None and not local_claimed:
                    info = _unchanged(plan, record)
                    _check(info["phase"] in {"stopping", "capturing"}, "invalid claim phase")
                    local_claimed = True
                    _send(sock, {"op": "claimed", "backup_id": record.backup_id})
                elif op == "confirm" and record is not None and local_claimed:
                    marker = _unchanged(plan, record)
                    _check(marker["phase"] == "recovered", "no durable recovery proof")
                    ready_ns = _prove_ready(plan, record, fake_backend,
                                            record.recovery_deadline_ns, clock_ns)
                    with private_directory(plan.state_dir) as directory:
                        mark_phase(directory, record, "confirmed",
                                   capture_ok=marker["capture_ok"], ready_ns=ready_ns)
                    try:
                        _send(sock, {"op": "confirmed", "backup_id": record.backup_id})
                    except OSError:
                        # The writers were independently verified and the final
                        # marker was persisted. A lost ACK prevents publication
                        # by the coordinator, but must not restart services.
                        return _notify(Outcome("confirmed_unacknowledged", ready_ns), alert,
                                       "backup confirmation was durable but acknowledgement was lost")
                    return Outcome("confirmed", ready_ns)
                else:
                    raise WatchdogError("invalid or duplicate control operation")
        except Exception:
            if record is None:
                return _notify(Outcome("refused"), alert,
                               "watchdog has no validated durable intent; no action taken")
    return _fallback(plan, record, fake_backend, clock_ns, alert, emergency_ns)
