from dataclasses import replace
import datetime
import json
import os
from pathlib import Path
import tempfile
import unittest

from capture_coordinator import (
    CaptureError, CapturePlan, Container, PreflightReport, StagedPair, mark_phase, private_directory, run_capture, shared_lock,
)

S = 1_000_000_000
WRITERS = tuple(Container(letter * 64, role) for letter, role in
                zip("abcd", ("auth", "history", "chat", "chat")))


class FakeClock:
    def __init__(self):
        self.now = 0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds * S


class Adapter:
    def __init__(self, clock, events):
        self.clock, self.events = clock, events
        self.ids = tuple(c.id for c in WRITERS)
        self.ready_success = True
        self.cancel_success = True
        self.restore_different_id = False
        self.remaining_writer = False
        self.preflight_ok = True
        self.capture_error = False
        self.bad_paths = False
        self.capture_seconds = 25
        self.ready_seconds = 1

    def preflight(self, plan):
        self.events.append("preflight")
        return PreflightReport(plan.project, plan.database, plan.attachment_volume,
                               WRITERS, True, True, True, True, self.preflight_ok)

    def stop(self, containers, deadline_ns):
        self.events.append(("stop", containers, deadline_ns))
        self.clock.advance(15)
        self.ids = self.ids[:1] if self.remaining_writer else ()

    def active_container_ids(self, plan, deadline_ns):
        return self.ids

    def capture_pair(self, plan, deadline_ns):
        self.events.append(("capture", deadline_ns))
        self.clock.advance(self.capture_seconds)
        dump = plan.staging_dir / "postgres.dump"
        attachments = plan.staging_dir / "attachments.tar.gz"
        fd = os.open(dump, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as target:
            target.write(b"synthetic fixture")
        if self.capture_error:
            raise OSError("test capture interruption")
        fd = os.open(attachments, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as target:
            target.write(b"synthetic fixture")
        return StagedPair(dump, attachments if not self.bad_paths else dump)

    def cancel_pending(self, plan, deadline_ns):
        self.events.append(("cancel", deadline_ns))
        return self.cancel_success

    def start(self, containers, deadline_ns):
        self.events.append(("start", containers, deadline_ns))
        self.clock.advance(6)
        self.ids = tuple(c.id for c in containers)
        if self.restore_different_id:
            self.ids = (*self.ids[:-1], "e" * 64)

    def ready(self, container, deadline_ns):
        self.events.append(("ready", container.id, deadline_ns))
        self.clock.advance(self.ready_seconds)
        return self.ready_success or container.service != "auth"


class IndependentContractFake:
    def __init__(self, clock, events):
        self.clock, self.events = clock, events
        self.arm_matches = True
        self.arm_seconds = 0
        self.owns_recovery = True
        self.can_confirm = True
        self.persist_confirmation = True

    def arm(self, record):
        current = json.loads(record.state_file.read_bytes())
        assert current["phase"] == "armed" and current["capture_deadline_ns"] == record.capture_deadline_ns
        self.events.append("armed")
        self.clock.advance(self.arm_seconds)
        proof = record.acknowledgement()
        return proof if self.arm_matches else replace(proof, recovery_deadline_ns=0)

    def claim_recovery(self, record):
        self.events.append("claim")
        return self.owns_recovery

    def confirm_recovered(self, record):
        marker = json.loads(record.state_file.read_bytes())
        assert marker["phase"] == "recovered"
        self.events.append(("confirm", marker["capture_ok"], marker["ready_ns"]))
        if self.can_confirm and self.persist_confirmation:
            with private_directory(record.state_file.parent) as directory:
                mark_phase(directory, record, "confirmed", capture_ok=marker["capture_ok"],
                           ready_ns=self.clock())
        return self.can_confirm


class CaptureCoordinatorTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        wal = root / "state"
        stage = root / "stage"
        wal.mkdir(mode=0o700)
        stage.mkdir(mode=0o700)
        self.plan = CapturePlan("20261221T150000Z-0123456789abcdef",
                                "4c3aa018-e68b-4bdb-8f72-5dc25fde0001",
                                "messenger-production", "messenger_production",
                                "messenger-production_attachments_data",
                                wal, root / "operate.lock", stage, 2, 120 * S, 35 * S)
        self.events = []
        self.clock = FakeClock()
        self.adapter = Adapter(self.clock, self.events)
        self.watchdog = IndependentContractFake(self.clock, self.events)

    def run_capture(self):
        return run_capture(self.plan, self.adapter, self.watchdog, clock_ns=self.clock,
                           wall_clock=lambda: datetime.datetime(2026, 12, 21, 15, 0, 15,
                                                               tzinfo=datetime.timezone.utc))

    def marker(self):
        return json.loads((self.plan.state_dir / f"{self.plan.backup_id}.json").read_bytes())

    def tags(self):
        return [event[0] if isinstance(event, tuple) else event for event in self.events]

    def test_arm_stop_capture_and_exact_restore_under_budget(self):
        pair = self.run_capture()
        self.assertEqual(self.tags(), ["preflight", "armed", "stop", "capture", "claim", "cancel",
                                       "start", "ready", "ready", "ready", "ready", "confirm"])
        self.assertEqual(self.events[2], ("stop", WRITERS, 85 * S))
        self.assertEqual(self.events[3], ("capture", 85 * S))
        self.assertEqual(self.events[6], ("start", WRITERS, 120 * S))
        self.assertEqual(pair.snapshot_at, "2026-12-21T15:00:15Z")
        self.assertEqual(pair.backup_id, "20261221T150015Z-0123456789abcdef")
        self.assertTrue(self.marker()["capture_ok"])
        self.assertLess(self.marker()["ready_ns"], 120 * S)

    def test_failed_or_late_watchdog_ack_never_stops(self):
        self.watchdog.arm_matches = False
        with self.assertRaisesRegex(CaptureError, "acknowledge"):
            self.run_capture()
        self.assertEqual(self.tags(), ["preflight", "armed"])
        self.assertEqual(self.marker()["phase"], "armed")

    def test_rejects_late_arm_even_if_the_ack_matches(self):
        self.watchdog.arm_seconds = 85
        with self.assertRaisesRegex(CaptureError, "budget"):
            self.run_capture()
        self.assertEqual(self.tags(), ["preflight", "armed"])

    def test_failed_preflight_creates_no_recovery_record_and_never_stops(self):
        self.adapter.preflight_ok = False
        with self.assertRaisesRegex(CaptureError, "preflight"):
            self.run_capture()
        self.assertEqual(self.tags(), ["preflight"])
        self.assertFalse(list(self.plan.state_dir.iterdir()))

    def test_shared_lock_conflict_never_enters_preflight(self):
        with shared_lock(self.plan.shared_lock):
            with self.assertRaisesRegex(CaptureError, "conflicts"):
                self.run_capture()
        self.assertEqual(self.events, [])

    def test_timeout_and_partial_never_release(self):
        self.adapter.capture_seconds = 71
        with self.assertRaisesRegex(CaptureError, "original writers recovered"):
            self.run_capture()
        self.assertEqual(self.marker()["phase"], "confirmed")
        self.assertFalse(self.marker()["capture_ok"])
        self.assertFalse(self.events[-1][1])  # durable negative outcome confirmed

    def test_capture_error_recovers_but_never_returns_partial(self):
        self.adapter.capture_error = True
        with self.assertRaisesRegex(CaptureError, "original writers recovered"):
            self.run_capture()
        self.assertIn(("start", WRITERS, 120 * S), self.events)
        self.assertFalse((self.plan.staging_dir / "attachments.tar.gz").exists())
        self.assertFalse(self.marker()["capture_ok"])

    def test_writer_alive_prevents_capture(self):
        self.adapter.remaining_writer = True
        with self.assertRaises(CaptureError):
            self.run_capture()
        self.assertNotIn("capture", self.tags())
        self.assertIn("start", self.tags())

    def test_unsettled_commands_trigger_external_watchdog_not_local_restart(self):
        self.adapter.cancel_success = False
        with self.assertRaisesRegex(CaptureError, "remains armed"):
            self.run_capture()
        self.assertNotIn("start", self.tags())
        self.assertNotIn("confirm", self.tags())
        self.assertEqual(self.marker()["phase"], "recovering")

    def test_external_recovery_claim_prevents_local_mutation(self):
        self.watchdog.owns_recovery = False
        with self.assertRaisesRegex(CaptureError, "remains armed"):
            self.run_capture()
        self.assertNotIn("cancel", self.tags())
        self.assertNotIn("start", self.tags())

    def test_wrong_set_and_readiness_never_release(self):
        self.adapter.restore_different_id = True
        with self.assertRaisesRegex(CaptureError, "remains armed"):
            self.run_capture()
        self.assertNotIn("ready", self.tags())
        self.assertNotIn("confirm", self.tags())

    def test_readiness_probes_each_original_id(self):
        self.adapter.ready_success = False
        with self.assertRaisesRegex(CaptureError, "remains armed"):
            self.run_capture()
        self.assertEqual([e[1] for e in self.events if isinstance(e, tuple) and e[0] == "ready"],
                         [container.id for container in WRITERS])
        self.assertNotIn("confirm", self.tags())
        self.assertEqual(self.marker()["phase"], "recovering")

    def test_late_ready_does_not_confirm_or_release(self):
        self.adapter.ready_seconds = 25
        with self.assertRaisesRegex(CaptureError, "remains armed"):
            self.run_capture()
        self.assertNotIn("confirm", self.tags())
        self.assertEqual(self.marker()["phase"], "recovering")

    def test_bad_output_path_is_never_released(self):
        self.adapter.bad_paths = True
        with self.assertRaisesRegex(CaptureError, "original writers recovered"):
            self.run_capture()
        self.assertFalse(self.marker()["capture_ok"])

    def test_confirm_refusal_is_not_success_even_if_locally_recovered(self):
        self.watchdog.can_confirm = False
        with self.assertRaisesRegex(CaptureError, "remains armed"):
            self.run_capture()

    def next_attempt(self, *, new_boot=False):
        stage = self.plan.staging_dir.with_name(self.plan.staging_dir.name + "-fresh")
        stage.mkdir(mode=0o700)
        boot = "4c3aa018-e68b-4bdb-8f72-5dc25fde0002" if new_boot else self.plan.boot_id
        self.plan = replace(self.plan, backup_id="20261221T150001Z-0123456789abcdee",
                            boot_id=boot, staging_dir=stage)
        self.events.clear()

    def test_plain_recovered_is_not_terminal_and_fresh_id_is_blocked(self):
        self.watchdog.can_confirm = False
        with self.assertRaises(CaptureError):
            self.run_capture()
        self.assertEqual(self.marker()["phase"], "recovered")
        self.next_attempt()
        with self.assertRaisesRegex(CaptureError, "earlier project recovery is unconfirmed"):
            self.run_capture()
        self.assertFalse(self.events)

    def test_acked_but_unpersisted_confirmation_is_not_success(self):
        self.watchdog.persist_confirmation = False
        with self.assertRaises(CaptureError):
            self.run_capture()
        self.assertEqual(self.marker()["phase"], "recovered")

    def test_durable_confirmation_allows_fresh_id(self):
        self.run_capture()
        self.assertEqual(self.marker()["phase"], "confirmed")
        self.assertTrue(self.marker()["capture_ok"])
        self.next_attempt()
        self.run_capture()
        self.assertEqual(self.marker()["phase"], "confirmed")
        self.assertEqual(self.tags()[:3], ["preflight", "armed", "stop"])

    def test_prior_boot_unconfirmed_recovery_blocks_before_preflight(self):
        self.watchdog.can_confirm = False
        with self.assertRaises(CaptureError):
            self.run_capture()
        self.next_attempt(new_boot=True)
        with self.assertRaisesRegex(CaptureError, "another boot"):
            self.run_capture()
        self.assertFalse(self.events)

    def test_watcher_terminal_fallback_does_not_authorize_capture_but_allows_next(self):
        for phase in ("watchdog_restored", "watchdog_restored_late", "watchdog_untouched"):
            with self.subTest(phase=phase):
                path = self.plan.state_dir / f"{self.plan.backup_id}.json"
                self.watchdog.can_confirm = False
                with self.assertRaises(CaptureError):
                    self.run_capture()
                m = self.marker()
                m["phase"] = phase
                if phase == "watchdog_untouched":
                    del m["ready_ns"], m["capture_ok"]
                else:
                    m["capture_ok"] = False
                    if phase.endswith("_late"):
                        m["ready_ns"] = m["recovery_deadline_ns"] + 1
                        self.clock.now = m["ready_ns"]
                path.write_text(json.dumps(m) + "\n")
                # Exercise the historical journal plus fresh run without reusing IDs.
                previous = self.plan
                self.next_attempt()
                self.watchdog.can_confirm = True
                self.run_capture()
                self.assertEqual(self.marker()["phase"], "confirmed")
                # Synthetic fixture reset only: production coordinator never clears journals.
                (self.plan.state_dir / f"{self.plan.backup_id}.json").unlink()
                self.plan.staging_dir.joinpath("postgres.dump").unlink()
                self.plan.staging_dir.joinpath("attachments.tar.gz").unlink()
                self.plan.staging_dir.rmdir()
                path.unlink()
                previous.staging_dir.joinpath("postgres.dump").unlink()
                previous.staging_dir.joinpath("attachments.tar.gz").unlink()
                self.plan = previous
                self.events.clear()

    def test_rejects_future_same_boot_readiness_proof_before_preflight(self):
        self.run_capture()
        path = self.plan.state_dir / f"{self.plan.backup_id}.json"
        data = self.marker()
        data["ready_ns"] += S
        path.write_text(json.dumps(data) + "\n")
        self.next_attempt()
        with self.assertRaisesRegex(CaptureError, "future monotonic time"):
            self.run_capture()
        self.assertFalse(self.events)

    def test_invalid_prior_record_fails_closed_before_preflight(self):
        path = self.plan.state_dir / "broken.json"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as target:
            target.write(b'{"phase":"confirmed","phase":"armed"}\n')
        with self.assertRaisesRegex(CaptureError, "invalid recovery journal"):
            self.run_capture()
        self.assertFalse(self.events)

    def test_hard_maximum_cannot_be_extended(self):
        self.plan = replace(self.plan, budget_ns=121 * S)
        with self.assertRaisesRegex(CaptureError, "120s"):
            self.run_capture()
        self.assertEqual(self.events, [])


if __name__ == "__main__":
    unittest.main()
