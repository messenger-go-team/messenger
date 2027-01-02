"""One bounded recovery attempt; never packages, encrypts or publishes a point."""

import os
from pathlib import Path
import subprocess
import time

from archive_reader import ArchiveReader
from backup_job import private_lock
from capture_coordinator import (
    CaptureError, Container, PHASE_EXTRAS, RecoveryRecord, TERMINAL_PHASES, mark_phase, open_journal_entry, private_directory,
    read_journal_entry, shared_lock, validate_plan,
)
from docker_stop_authority import ReceiptWriter, STOP_RECEIPT_WAIT_NS
from production_adapter import AdapterError
from recovery_evidence import Evidence, PinnedContainer
from runtime_capture import (
    CaptureRuntimeError, NS, PG_GATE, RecoveryStartAdmission, RecoveryStartWaves, bounded_local, bounded_reader_receipt,
    exact_original, require,
)

MANUAL_BUDGET_NS = 30 * NS

WRITER_FENCES = (
    ("conflicting-evidence", "writer START evidence contradicts its STOP evidence"),
    ("unknown-stop", "one or more daemon STOP requests are unresolved; recovery remains fenced"),
    ("unknown-start", "one or more daemon START requests are unresolved; recovery remains fenced"),
    ("denied-start", "writer START authority was revoked; recovery remains fenced"),
    ("not-running", "writer not running despite prior recovery proof; recovery remains fenced"),
    ("unexpected-state", "unexpected original writer state during recovery; recovery remains fenced"),
)
STOP_UNRESOLVED = dict(WRITER_FENCES)["unknown-stop"]
START_UNRESOLVED = dict(WRITER_FENCES)["unknown-start"]
START_FAILED = "writer START result did not settle or START did not dispatch; inspect evidence and retry"
PROOF_ERRORS = (AdapterError, CaptureError, OSError, ValueError, subprocess.SubprocessError)
READINESS_UNCONFIRMED = "read-only readiness unconfirmed"


def load_record(plan, journal, now):
    path = plan.state_dir / f"{plan.backup_id}.json"
    with open_journal_entry(journal, path) as (entry, verified_fd):
        require((entry["project"], entry["boot_id"], entry["shared_lock"], entry["staging_dir"]) ==
                (plan.project, plan.boot_id, str(plan.shared_lock), str(plan.staging_dir))
                and entry.get("ready_ns", entry["armed_at_ns"]) <= now,
                "recovery journal does not match the current project, boot, paths or clock")
        for candidate in sorted(plan.state_dir.iterdir()):
            if not candidate.name.endswith(".json") or candidate == path:
                continue
            other = read_journal_entry(journal, candidate)
            if other["project"] != plan.project:
                continue
            require(other["shared_lock"] == str(plan.shared_lock)
                    and other["phase"] in TERMINAL_PHASES, "another project recovery is unresolved")
            if other["boot_id"] == plan.boot_id:
                require(other["armed_at_ns"] < entry["armed_at_ns"]
                        and other.get("ready_ns", other["armed_at_ns"]) <= now,
                        "recovery attempt was superseded or its clock is inconsistent")
        if entry["phase"] in TERMINAL_PHASES:
            # A previous owner may have replaced the path but failed to sync
            # the directory. Re-establish durability before claiming success,
            # on the very inode verified above, while both locks are still held.
            try:
                os.fsync(verified_fd)
                os.fsync(journal)
            except OSError as exc:
                raise CaptureRuntimeError("visible terminal journal could not be synced; repair storage and retry") from exc
        record = RecoveryRecord(
            entry["backup_id"], entry["boot_id"], entry["project"],
            tuple(Container(**row) for row in entry["containers"]), path, Path(entry["shared_lock"]),
            Path(entry["staging_dir"]), entry["armed_at_ns"], entry["capture_deadline_ns"], entry["recovery_deadline_ns"],
        )
        return record, entry["phase"]


def check_inventory(docker, record, originals, ingress, postgres, deadline, *, writers_running=False):
    rows = docker.inventory(deadline)
    wanted = {row.id: row for row in (*originals, ingress, postgres)}
    seen = {row.id: PinnedContainer.from_row(row) for service in ("auth", "history", "chat", "ingress", "postgres")
            for row in rows[service] if row.project == record.project}
    require(seen == wanted, "recovery inventory changed since capture was armed")
    require(rows["postgres"][0].status == rows["ingress"][0].status == "running",
            "the original ingress and PostgreSQL are not running")
    if writers_running:
        require(all(row.status == "running" for service in ("auth", "history", "chat") for row in rows[service]),
                "an original writer is not running after readiness")


def settle_readers(docker, plan, postgres, gate, evidence, *, deadline, states=None):
    if states is None:
        states = tuple(evidence.reader_state(reader) for reader in ("postgres", "archive"))
    (postgres_state, postgres_exec), (archive_state, archive) = states
    durable = True
    if postgres_state == "unknown":
        # No PID/status guess: the exact wrapper either finished or its
        # single-use admission was positively revoked before pg_dump launch.
        # The trusted wrapper's marker is not linked to archive contents.
        postgres_until = min(deadline, time.monotonic_ns() + 5 * NS)
        writer = ReceiptWriter.arm(postgres_until)
        if writer is None:
            # Read-only settlement OR a pre-existing, exact revocation
            # witness can still permit safe writer recovery. Do not
            # revoke a new gate without a ready receipt writer; either
            # witness alone leaves durable host proof missing.
            if (docker.postgres_reader_settled(postgres, gate, postgres_until)
                    or docker.postgres_gate_revoked(postgres, gate, postgres_until)):
                postgres_state, durable = "settled", False
        else:
            with writer:
                while time.monotonic_ns() < postgres_until:
                    if (docker.postgres_reader_settled(postgres, gate, postgres_until)
                            or docker.revoke_postgres_gate(postgres, gate, postgres_until) is True):
                        durable &= bounded_reader_receipt(evidence, "postgres", postgres_exec, deadline,
                                                          writer=writer)
                        postgres_state = "settled"
                        break
                    time.sleep(min(.1, max(0, postgres_until - time.monotonic_ns()) / NS))
    if archive_state == "unknown":
        # Never START the helper. Full ID was captured before original START.
        # A terminal 204, not a 404 or timeout, fences a late daemon START.
        authority = ArchiveReader(docker.socket_path, plan.state_dir, plan.project, plan.attachment_volume)
        label = "tiding-backup-" + plan.backup_id.lower()
        # A later 404 cannot reproduce the only positive DELETE receipt.
        # Reserve its bounded local writer before issuing this request.
        remove_until = min(deadline, time.monotonic_ns() + 5 * NS)
        writer = ReceiptWriter.arm(remove_until)
        if writer is not None:
            with writer:
                if authority.remove(archive, remove_until, name=label, retire=False):
                    saved = bounded_reader_receipt(evidence, "archive", archive, deadline, writer=writer)
                    durable &= saved
                    if saved:
                        bounded_local(lambda: authority._retire(label), deadline)
                    archive_state = "settled"
    require(postgres_state != "unknown" and archive_state != "unknown",
            "backup readers did not both settle; no writer START is allowed")
    return durable


def writer_permission(stop, start):
    """Distinguish scoped uncertainty from a logically contradictory receipt."""
    if stop == "unsent" and start != "unsent":
        return "conflicting-evidence"
    if stop == "unknown":
        # A live owner may have seen a terminal STOP but failed to save its
        # receipt, then initiated START. Neither proves STOP for this owner.
        return "unknown-stop"
    if start == "unknown":
        return "unknown-start"
    if start == "denied":
        return "denied-start"
    # First durable STOP event can precede a later terminal refusal.
    # A new owner cannot inspect the old owner's live veto. Without a
    # positive HTTP receipt authorize observation, never a new START.
    if stop in {"unsent", "rejected", "event-only"} or start == "settled":
        return "observe-only"
    return "start-if-stopped"  # settled STOP and positively unsent START


def decide_writer(permission, status):
    # Denied proves this owner never launched START. The operator may have
    # independently restored this exact writer; observe readiness without
    # renewing permission or replacing the original generation pin.
    if permission == "denied-start":
        return "running" if status == "running" else permission
    if permission not in {"observe-only", "start-if-stopped"}:
        return permission
    if status == "running":
        return "running"
    if permission == "observe-only":
        return "not-running"
    if status in {"exited", "created"}:
        return "start"
    return "unexpected-state"


def writer_fence(states):
    return next((reason for state, reason in WRITER_FENCES if state in states), None)


def clean_stop_supplements(evidence, ids, deadline):
    """Independently sync optional STOP receipts within one shared cutoff.

    The workers never dispatch Docker. Even a late read retains its own
    maintenance lease until completion, but its result cannot grant START
    after the bounded collector returns.
    """
    until = min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
    pending = {}
    for id_ in ids:
        writer = ReceiptWriter.arm(until)
        if writer is None:
            continue
        with writer:
            try:
                fd = evidence.pin_owner()
            except OSError:
                continue

            def check(target=id_, owner_fd=fd):
                try:
                    require(evidence.has_clean_stop(target) and time.monotonic_ns() < until,
                            "missing or late optional clean STOP receipt")
                finally:
                    os.close(owner_fd)

            if writer.submit(check):
                pending[id_] = writer
            else:
                os.close(fd)
    return {id_ for id_, writer in pending.items() if writer.wait(until)}


def restore_writers(docker, plan, writers, permissions, evidence, deadline, *, writer_starts=None,
                    optional_stops=()):
    """Return the blocking reason, or None after successful restoration."""
    # Reinspect all original IDs once, after the reader boundary. A bad
    # status blocks that exact writer and terminalization, not independent
    # STARTs for peers whose own STOP and START are known.
    observed = exact_original(docker, writers, plan.project, deadline)
    actions = {row.id: decide_writer(permissions[row.id], observed[row.id].status) for row in writers}
    missing = tuple(row for row in writers if actions[row.id] == "start")
    candidates = tuple(row for row in writers if row.id in optional_stops
                       and observed[row.id].status in {"exited", "created"})
    if missing and candidates:
        # The complete scope was verified above, after settling readers.
        # A later read-only outage for one ID must not delay peers' exact
        # reinspection or START. Reserve disjoint one-ID waves, sharing
        # the same permanent scope veto, generation pins and deadline.
        # Optional receipt I/O is still off the direct peers' path.
        waves = RecoveryStartWaves(docker, plan.project, deadline, set(), evidence,
                                   retry_unattempted=False)
        if waves.prepare(len(missing) + len(candidates), min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)):
            try:
                waves.admission.pin_generations(docker, writers, writer_starts)
                for row in missing:
                    waves.launch((row,))
                proven = clean_stop_supplements(evidence, (row.id for row in candidates), deadline)
                for row in candidates:
                    if row.id in proven:
                        actions[row.id] = "start"
                        waves.launch((row,))
            finally:
                started = waves.finish()
            return writer_fence(actions.values()) if started else START_FAILED
        # Positive local non-dispatch of the coordinators. Abandon the
        # optional group, not the ordinary direct START of known peers.
    elif candidates:
        proven = clean_stop_supplements(evidence, (row.id for row in candidates), deadline)
        missing = tuple(row for row in candidates if row.id in proven)
        for row in missing:
            actions[row.id] = "start"
    if missing:
        require(time.monotonic_ns() < deadline, "manual recovery budget expired before writer START")
        # Docker.start records each intent before dispatch and does not
        # retry an admitted request. Leave the journal nonterminal if any
        # new request or any previously fenced writer lacks positive proof.
        options = {}
        if writer_starts is not None:
            admission = RecoveryStartAdmission()
            admission.pin_generations(docker, writers, writer_starts)
            options["admission"] = admission
        started = docker.start(missing, deadline=deadline, evidence=evidence, **options)
        # A true result means all exact, token-bound START receipts were
        # already durably written by their completed workers. Do not
        # synchronously read/fsync them again before readiness: the same
        # owner still holds the lock, and that redundant I/O could consume
        # the remaining proof budget. False includes pending/failed writes.
        # A later owner independently verifies the slots at preflight.
        if not started:
            return START_FAILED
    return writer_fence(actions.values())


def observe_readiness(docker, record, originals, ingress, postgres, docker_started, deadline):
    ids = (*originals, ingress)
    generation = docker.readiness_generations(ids, deadline)
    ready = docker.prove_ready(originals, ingress, deadline)
    check_inventory(docker, record, originals, ingress, postgres, deadline, writers_running=True)
    require(generation == docker.readiness_generations(ids, deadline), "writer generation changed during readiness")
    require(docker_started <= ready <= time.monotonic_ns() < deadline,
            "manual recovery readiness is outside its proof budget")
    return ready


def failed_start_diagnostic(docker, record, originals, ingress, postgres, docker_started, deadline):
    # A failed receipt can coexist with a running process. Observation is
    # useful to the operator, but never substitutes for the missing proof.
    # Do not retry START, reset the budget, mutate readers or journal phase.
    try:
        require(time.monotonic_ns() < deadline, "manual diagnostic budget expired")
        check_inventory(docker, record, originals, ingress, postgres, deadline, writers_running=True)
        ready = observe_readiness(docker, record, originals, ingress, postgres, docker_started, deadline)
    except PROOF_ERRORS:
        return READINESS_UNCONFIRMED
    elapsed = (ready - record.armed_at_ns) // 1_000_000
    late = str(ready >= record.recovery_deadline_ns).lower()
    return f"read-only readiness 4/4 observed, ready_ms={elapsed}, sla_exceeded={late}"


def reconcile_locked(docker, plan, journal, *, owner_lock_fd):
    validate_plan(plan)
    now = time.monotonic_ns()
    record, phase = load_record(plan, journal, now)
    if phase in TERMINAL_PHASES:
        return {"outcome": "already-terminal", "stage_id": plan.backup_id, "phase": phase}
    require(phase in PHASE_EXTRAS, "unexpected recovery phase")
    evidence = Evidence(plan.state_dir, plan.backup_id, owner_lock_fd=owner_lock_fd)
    originals, ingress, postgres, gate, writer_starts = evidence.verify_scope(record, plan, with_writer_starts=True)
    require(isinstance(gate, str) and PG_GATE.fullmatch(gate), "invalid recovery scope PostgreSQL gate")
    stop = {row.id: evidence.stop_state(row.id, retain_authority=True) for row in originals}
    start = {row.id: evidence.start_state(row.id) for row in originals}
    # From here all original START slots are verified. Preserve their known
    # uncertainty even if a later preflight or peer recovery refuses to run.
    # Do not retry those checks or launch a diagnostic on invalid evidence.
    prior_unknown_start = "unknown" in start.values()
    try:
        readers = tuple(evidence.reader_state(reader) for reader in ("postgres", "archive"))
        readers_unsent = all(state == "unsent" for state, _ in readers)
        admitted = evidence.stops_admitted(tuple(stop))
        if not admitted:
            # Both locks are held. Neither completed STOPs nor any later
            # operation can coexist with a genuinely unsealed dispatch batch.
            require(phase in {"armed", "stopping", "recovering"} and readers_unsent
                    and all(state in {"unsent", "unknown"} for state in stop.values())
                    and all(evidence.get("start-" + id_) is None for id_ in start),
                    "STOP batch non-dispatch contradicts the recovery evidence")
            stop = dict.fromkeys(stop, "unsent")
        optional_stops = tuple(id_ for id_, state in stop.items()
                               if admitted and writer_starts is not None
                               and state == "event-only" and start[id_] == "unsent")
        permissions = {id_: writer_permission(stop[id_], state) for id_, state in start.items()}
        require("conflicting-evidence" not in permissions.values(), WRITER_FENCES[0][1])
        if phase in {"armed", "stopping"}:
            require(readers_unsent, "reader evidence contradicts the recovery phase")
        stops_unsent = all(value == "unsent" for value in stop.values())
        if phase == "armed":
            require(not admitted and stops_unsent, "armed phase has a dispatched STOP")
        # Capture cannot have admitted a reader before *all* STOP receipts were
        # durable. A live recovery that failed earlier can carry an unresolved
        # STOP in stopping/recovering, but only with neither reader dispatched.
        if "unknown-stop" in permissions.values():
            require(phase in {"stopping", "recovering"} and readers_unsent, STOP_UNRESOLVED)
        if not readers_unsent or phase in {"capturing", "recovered"}:
            # A legacy attempt could reach capturing with HTTP 304. It
            # proves the STOP response settled, not permission to START.
            # Settle the readers and recover only independently safe IDs.
            require(all(state in {"settled", "event-only", "rejected"} for state in stop.values()),
                    "reader phase contradicts writer STOP evidence")
        # Optional receipt I/O uses the same independent Docker/readiness
        # budget, never shifts its start or the original outage clock.
        docker_started = time.monotonic_ns()
        deadline = docker_started + MANUAL_BUDGET_NS
        if optional_stops and "start-if-stopped" not in permissions.values():
            # No independently proven peer START needs priority. Establish
            # authority before choosing the reader-settlement path.
            for id_ in clean_stop_supplements(evidence, optional_stops, deadline):
                permissions[id_] = "start-if-stopped"
            optional_stops = ()
        failure = None
        denied = "denied-start" in permissions.values()
        peers_can_start = "start-if-stopped" in permissions.values()
        if not peers_can_start:
            # Positive denial allows read-only terminal proof, unlike an
            # uncertain STOP or START. It still cannot authorize a launch.
            failure = writer_fence(set(permissions.values()) - {"denied-start"})
            require(failure in (None, START_UNRESOLVED), failure)
        durable_readers = False
        if failure is None:
            check_inventory(docker, record, originals, ingress, postgres, deadline)
            if denied and not peers_can_start:
                require(all(state in {"unsent", "settled"} for state, _ in readers),
                        "backup readers did not both settle; read-only recovery remains fenced")
                durable_readers = True
            else:
                durable_readers = settle_readers(docker, plan, postgres, gate, evidence, deadline=deadline, states=readers)
            failure = restore_writers(docker, plan, originals, permissions, evidence, deadline,
                                      writer_starts=writer_starts, optional_stops=optional_stops)
        require(failure in (None, START_UNRESOLVED, START_FAILED), failure)
    except PROOF_ERRORS as exc:
        if not prior_unknown_start:
            raise
        # Same redaction as backup_runtime.error_kind: only exact, internally
        # authored CaptureRuntimeError messages are safe for the operator.
        reason = (str(exc) if type(exc) is CaptureRuntimeError
                  else f"recovery proof could not be verified ({type(exc).__name__})")
        reason = reason.removesuffix("; recovery remains fenced")
        raise CaptureRuntimeError(f"{reason}; {START_UNRESOLVED}; {READINESS_UNCONFIRMED}") from exc
    # Without a legal peer START, skip reader settlement for this diagnostic
    # only path. With peers, their recovery still required both reader proofs.
    if failure in (START_UNRESOLVED, START_FAILED):
        diagnostic = failed_start_diagnostic(docker, record, originals, ingress, postgres, docker_started, deadline)
        if failure == START_FAILED and prior_unknown_start:
            failure = f"{failure}; {START_UNRESOLVED}"
        fence = "; recovery remains fenced" if failure == START_FAILED else ""
        raise CaptureRuntimeError(f"{failure}; {diagnostic}{fence}")
    require(failure is None, failure)
    ready = observe_readiness(docker, record, originals, ingress, postgres, docker_started, deadline)
    require(durable_readers, "writers are ready but durable reader proof is missing")
    late = ready >= record.recovery_deadline_ns
    untouched = phase in {"armed", "stopping", "recovering"} and stops_unsent and readers_unsent
    if untouched:
        terminal, extra = "watchdog_untouched", {}
    else:
        terminal = "watchdog_restored_late" if late else "watchdog_restored"
        extra = {"capture_ok": False, "ready_ns": ready}
    try:
        mark_phase(journal, record, terminal, **extra)
    except OSError as exc:
        # A failed directory sync does not undo a visible rename.
        raise CaptureRuntimeError("terminal recovery journal could not be durably written; repair storage and retry") from exc
    # Do not publish or edit the freshness record. Keep the discarded stage
    # private; the next capture can prune it using the terminal journal.
    if not denied or peers_can_start:
        docker.discard_postgres_gate(postgres, gate)
    return {
        "outcome": "restored", "stage_id": plan.backup_id, "phase": terminal,
        "ready_ms": (ready - record.armed_at_ns) // 1_000_000 if not untouched else None,
        "sla_exceeded": not untouched and late,
    }


def reconcile(source, stage_id):
    """Same lock order as source run: job first, then its maintenance lock."""
    plan = source.plan(stage_id)
    validate_plan(plan)
    with (private_directory(source.paths.job.state) as job, private_lock(job),
          shared_lock(plan.shared_lock) as owner_lock_fd, private_directory(plan.state_dir) as journal):
        return reconcile_locked(source.docker, plan, journal, owner_lock_fd=owner_lock_fd)
