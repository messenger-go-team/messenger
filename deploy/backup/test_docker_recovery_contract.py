"""Synthetic only: no Docker socket, processes, VPS or systemd."""

from dataclasses import dataclass, replace
from pathlib import Path
import tempfile
import unittest

from capture_coordinator import Container, RecoveryRecord, mark_phase, private_directory, shared_lock
from docker_recovery_contract import NeverIssuedSeal, RecoveryContractError, Schedule, observe_recovery

NS = 1_000_000_000
JOB = "20261221T150000Z-0123456789abcdef"
BOOT = "4c3aa018-e68b-4bdb-8f72-5dc25fde0001"
MACHINE = "e" * 32
WRITERS = tuple(Container(letter * 64, role) for letter, role in
                zip("abcd", ("auth", "history", "chat", "chat")))
IDS = tuple(writer.id for writer in WRITERS)


@dataclass(frozen=True)
class Request:
    job_id: str
    operation_id: str
    machine_id: str
    boot_id: str
    operation: str
    targets: tuple[str, ...]
    issued_ns: int
    deadline_ns: int
    stop_operation_id: str | None = None


@dataclass(frozen=True)
class Receipt:
    request: Request
    completed_ns: int


class FakeClock:
    def __init__(self):
        self.now_ns = 0

    def __call__(self):
        return self.now_ns

    def seconds(self, value):
        self.now_ns = value * NS


class FakeBroker:
    def __init__(self):
        self.receipts = {}
        self.persisted = {}
        self.seals = {}
        self.lookups = []
        self.inventory_reads = 0
        self.starts = []
        self.probes = []
        self.ids = IDS
        self.no_ready = None
        self.fenced = True
        self.host = (MACHINE, BOOT)
        self.raise_after_accept = False

    def current_host(self):
        return self.host

    def caller_fenced(self, schedule):
        return self.fenced

    def request(self, operation_id):
        self.lookups.append(operation_id)
        return self.persisted.get(operation_id)

    def sealed_never_issued(self, request):
        return self.seals.get(request.operation_id)

    def success(self, request):
        return self.receipts.get(request.operation_id)

    def submit(self, request):
        old = self.persisted.get(request.operation_id)
        if old is not None:
            raise AssertionError("duplicate or replacement dispatch")
        self.starts.append(request)
        self.persisted[request.operation_id] = request
        if self.raise_after_accept:
            self.raise_after_accept = False
            raise OSError("fake receipt lost after durable enqueue")

    def active_ids(self, schedule, deadline_ns):
        self.inventory_reads += 1
        return self.ids

    def ready(self, container, deadline_ns):
        self.probes.append(container.id)
        return container.id != self.no_ready

    def settle(self, request, seconds):
        self.receipts[request.operation_id] = Receipt(request, seconds * NS)


class RecoveryGateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        journal = root / "journal"
        journal.mkdir(mode=0o700)
        record = RecoveryRecord(JOB, BOOT, "fixture", WRITERS,
                                journal / f"{JOB}.json", root / "control.lock", root / "stage",
                                0, 85 * NS, 120 * NS)
        with private_directory(journal) as directory:
            mark_phase(directory, record, "stopping", initial=True)
        stops = tuple(Request(JOB, f"stop-{i}", MACHINE, BOOT, "stop", (writer.id,),
                              5 * NS, 85 * NS)
                      for i, writer in enumerate(WRITERS))
        self.schedule = Schedule(record, MACHINE, stops, tuple(f"start-{i}" for i in range(len(stops))),
                                 20 * NS, 165 * NS)
        self.broker = FakeBroker()
        self.broker.persisted.update((stop.operation_id, stop) for stop in stops)
        self.clock = FakeClock()

    def observe(self, seconds, *, lost=True):
        self.clock.seconds(seconds)
        return observe_recovery(self.schedule, self.broker, caller_lost=lost, clock_ns=self.clock)

    def stop_receipts(self, seconds=10, *, excluding=None):
        for stop in self.schedule.stops:
            if stop.operation_id != excluding:
                self.broker.settle(stop, seconds)

    def settle_starts(self, seconds):
        for start in self.broker.starts:
            self.broker.settle(start, seconds)

    def test_loss_before_capture_cutoff_starts_early_with_positive_receipts(self):
        self.stop_receipts()
        first = self.observe(12)
        self.assertEqual(first.status, "waiting_for_terminal_starts")
        self.assertFalse(first.incident)
        self.assertEqual(tuple(req.targets[0] for req in self.broker.starts), IDS)
        self.assertEqual(tuple(req.stop_operation_id for req in self.broker.starts),
                         tuple(req.operation_id for req in self.schedule.stops))
        self.assertLess(self.broker.starts[0].issued_ns, self.schedule.record.capture_deadline_ns)
        self.assertEqual(self.observe(13).status, "waiting_for_terminal_starts")
        self.assertEqual(len(self.broker.starts), len(IDS))
        self.settle_starts(15)
        result = self.observe(20)
        self.assertEqual((result.status, result.ready_ns, result.incident),
                         ("restored", 20 * NS, False))
        self.assertEqual(tuple(self.broker.probes), IDS)

    def test_still_connected_takeover_at_capture_cutoff_not_at_120s(self):
        self.stop_receipts()
        self.assertEqual(self.observe(84, lost=False).status, "not_due")
        self.assertEqual(self.observe(85, lost=False).status, "waiting_for_terminal_starts")
        self.assertEqual(self.broker.starts[0].issued_ns, 85 * NS)
        self.assertEqual(self.schedule.record.recovery_deadline_ns
                         - self.broker.starts[0].issued_ns, 35 * NS)

    def test_no_start_before_all_daemon_stops_positively_settle(self):
        self.stop_receipts(excluding="stop-3")
        self.assertEqual(self.observe(90).status, "waiting_for_terminal_stops")
        self.assertFalse(self.broker.starts)
        self.assertTrue(self.observe(102).incident)
        self.assertFalse(self.broker.starts)

    def test_receipt_from_previous_boot_operation_or_future_fails_closed(self):
        self.stop_receipts()
        stop = self.schedule.stops[-1]
        bad = (
            Receipt(replace(stop, boot_id="4c3aa018-e68b-4bdb-8f72-5dc25fde0042"), 10 * NS),
            Receipt(replace(stop, operation_id="old-stop"), 10 * NS),
            Receipt(replace(stop, targets=(IDS[0],)), 10 * NS),
            Receipt(stop, 13 * NS),
        )
        for proof in bad:
            with self.subTest(proof=proof):
                self.broker.receipts[stop.operation_id] = proof
                with self.assertRaisesRegex(RecoveryContractError, "terminal daemon receipt"):
                    self.observe(12)
                self.assertFalse(self.broker.starts)

    def test_same_boot_terminal_journal_never_inspects_or_dispatches_old_start(self):
        self.stop_receipts()
        record = self.schedule.record
        with private_directory(record.state_file.parent) as directory:
            mark_phase(directory, record, "confirmed", capture_ok=True, ready_ns=20 * NS)
        self.assertEqual(self.observe(22).status, "journal_already_terminal")
        self.assertFalse(self.broker.lookups)
        self.assertEqual(self.broker.inventory_reads, 0)
        self.assertFalse(self.broker.starts)

    def test_old_nonterminal_schedule_cannot_overrun_newer_same_boot_job(self):
        self.stop_receipts()
        old = self.schedule.record
        other_id = JOB[:-1] + "0"
        new = replace(old, backup_id=other_id, state_file=old.state_file.with_name(f"{other_id}.json"),
                      armed_at_ns=5 * NS)
        with private_directory(new.state_file.parent) as directory:
            mark_phase(directory, new, "confirmed", initial=True, capture_ok=True, ready_ns=20 * NS)
        with self.assertRaisesRegex(RecoveryContractError, "superseded"):
            self.observe(22)
        self.assertFalse(self.broker.lookups)
        self.assertFalse(self.broker.starts)

    def test_unexpected_active_writer_blocks_before_any_start_query(self):
        self.stop_receipts()
        self.broker.ids = IDS + ("f" * 64,)
        with self.assertRaisesRegex(RecoveryContractError, "unexpected active writer"):
            self.observe(17)
        self.assertFalse(self.broker.lookups)
        self.assertFalse(self.broker.starts)

    def test_partial_absent_stop_is_not_sealed_even_while_writer_is_running(self):
        self.stop_receipts(excluding="stop-3")
        self.broker.persisted.pop("stop-3")
        self.assertEqual(self.observe(17).status, "waiting_for_terminal_stops")
        self.assertFalse(self.broker.starts)

    def test_partial_sealed_stop_can_leave_running_replica_untouched(self):
        self.stop_receipts(excluding="stop-3")
        stop = self.schedule.stops[-1]
        self.broker.seals[stop.operation_id] = NeverIssuedSeal(stop, 13 * NS)
        self.assertEqual(self.observe(17).status, "waiting_for_terminal_starts")
        self.assertEqual(tuple(req.targets[0] for req in self.broker.starts), IDS[:-1])
        self.assertTrue(all(req.targets != stop.targets for req in self.broker.starts))
        self.settle_starts(20)
        self.assertEqual(self.observe(21).status, "restored")
        self.assertEqual(tuple(self.broker.probes), IDS)

    def test_partial_seal_does_not_authorize_missing_or_impostor_writer(self):
        self.stop_receipts(excluding="stop-3")
        stop = self.schedule.stops[-1]
        self.broker.seals[stop.operation_id] = NeverIssuedSeal(stop, 13 * NS)
        self.broker.ids = IDS[:-1]
        with self.assertRaisesRegex(RecoveryContractError, "not positively running"):
            self.observe(17)
        self.assertFalse(self.broker.starts)

    def test_exact_stop_receipt_just_after_capture_stop_deadline_can_only_recover_with_incident(self):
        self.stop_receipts(excluding="stop-3")
        self.broker.settle(self.schedule.stops[-1], 86)
        dispatched = self.observe(87)
        self.assertEqual((dispatched.status, dispatched.incident),
                         ("waiting_for_terminal_starts", True))
        self.settle_starts(90)
        result = self.observe(93)
        self.assertEqual((result.status, result.incident), ("restored", True))

    def test_positive_stop_after_global_emergency_deadline_does_not_dispatch(self):
        self.stop_receipts(excluding="stop-3")
        self.broker.settle(self.schedule.stops[-1], 166)
        self.assertEqual(self.observe(166).status, "emergency_deadline_elapsed")
        self.assertFalse(self.broker.starts)

    def test_waits_for_both_real_exclusive_lease_and_positive_caller_fence(self):
        self.stop_receipts()
        self.broker.fenced = False
        self.assertEqual(self.observe(17).status, "waiting_for_fence")
        self.broker.fenced = True
        with shared_lock(self.schedule.record.shared_lock):
            self.assertEqual(self.observe(18).status, "waiting_for_exclusive_lease")
        self.assertFalse(self.broker.starts)
        self.assertEqual(self.observe(19).status, "waiting_for_terminal_starts")

    def test_delayed_positive_receipt_is_best_effort_but_unknown_is_never_permission(self):
        self.stop_receipts(excluding="stop-3")
        self.assertEqual(self.observe(125).status, "waiting_for_terminal_stops")
        self.assertFalse(self.broker.starts)
        self.broker.settle(self.schedule.stops[-1], 127)
        dispatched = self.observe(130)
        self.assertEqual((dispatched.status, dispatched.incident),
                         ("waiting_for_terminal_starts", True))
        self.settle_starts(135)
        restored = self.observe(141)
        self.assertEqual((restored.status, restored.incident, restored.ready_ns),
                         ("restored_late", True, 141 * NS))

    def test_no_start_after_emergency_deadline_even_with_positive_receipts(self):
        self.stop_receipts()
        self.assertEqual(self.observe(165).status, "emergency_deadline_elapsed")
        self.assertFalse(self.broker.starts)

    def test_no_readiness_claim_on_missing_or_stale_replica(self):
        self.stop_receipts()
        self.observe(17)
        self.settle_starts(19)
        self.broker.ids = IDS[:-1]
        self.assertEqual(self.observe(21).status, "waiting_for_exact_writer_set")
        self.broker.ids = IDS
        self.broker.no_ready = IDS[-1]
        self.assertEqual(self.observe(22).status, "waiting_for_writer_readiness")
        self.assertEqual(tuple(self.broker.probes), IDS)
        self.broker.ids = IDS[:-1] + ("f" * 64,)
        with self.assertRaisesRegex(RecoveryContractError, "unexpected active writer"):
            self.observe(23)

    def test_reconciles_exact_intent_after_durable_enqueue_response_lost(self):
        self.stop_receipts()
        self.broker.raise_after_accept = True
        with self.assertRaisesRegex(OSError, "response|receipt"):
            self.observe(17)
        first = self.broker.starts[0]
        self.assertEqual(self.observe(18).status, "waiting_for_terminal_starts")
        self.assertEqual(self.broker.starts[0], first)
        self.assertEqual(len(self.broker.starts), len(IDS))

    def test_rejects_conflicting_durable_start_before_dispatching_any_new_one(self):
        self.stop_receipts()
        last = replace(self.schedule.stops[-1], operation="start", operation_id="start-3",
                       issued_ns=11 * NS, deadline_ns=165 * NS, stop_operation_id="stop-0")
        self.broker.persisted[last.operation_id] = last
        with self.assertRaisesRegex(RecoveryContractError, "existing start intent"):
            self.observe(12)
        self.assertFalse(self.broker.starts)


if __name__ == "__main__":
    unittest.main()
