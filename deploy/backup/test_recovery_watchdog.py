"""Non-live tests: fake services plus real fork/socket/peer-exit behavior."""

import json
import os
from pathlib import Path
import signal
import tempfile
import time
import unittest

from capture_coordinator import (
    CapturePlan,
    Container,
    PreflightReport,
    RecoveryRecord,
    StagedPair,
    mark_phase,
    private_directory,
    run_capture,
    shared_lock,
)
from recovery_watchdog import WatchdogClient, control_socket_pair, serve_rehearsal

NS = 1_000_000_000
BOOT = "4c3aa018-e68b-4bdb-8f72-5dc25fde0001"
WRITERS = tuple(Container(letter * 64, role) for letter, role in
                zip("abcd", ("auth", "history", "chat", "chat")))
IDS = tuple(container.id for container in WRITERS)


class FakeServices:
    """Share only synthetic state between the forked test processes."""

    rehearsal_only = True

    def __init__(self, path):
        self.path = path
        self.path.write_text(json.dumps(IDS))
        self.unready = None
        self.starts = []
        self.probes = []
        self.fences = 0
        self.pid = None
        self.fence_ok = True
        self.fence_pause = 0
        self.kill_fake_worker = False
        self.exit_code = None

    def _save(self, ids):
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(ids))
        temporary.replace(self.path)

    def cut_writers(self):
        self._save(())

    def preflight(self, plan):
        return PreflightReport(plan.project, plan.database, plan.attachment_volume,
                               WRITERS, True, True, True, True, True)

    def stop(self, containers, _deadline):
        assert containers == WRITERS
        self.cut_writers()

    def capture_pair(self, plan, _deadline):
        paths = tuple(plan.staging_dir / name for name in ("postgres.dump", "attachments.tar.gz"))
        for path in paths:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(b"synthetic fixture only")
        return StagedPair(*paths)

    def cancel_pending(self, plan, deadline):
        return True

    def active_container_ids(self, plan, deadline):
        return tuple(json.loads(self.path.read_text()))

    def start(self, containers, deadline):
        self.starts.extend(c.id for c in containers)
        self._save(sorted(set(self.active_container_ids(None, deadline)) | {c.id for c in containers}))

    def ready(self, container, deadline):
        self.probes.append(container.id)
        return container.id != self.unready and container.id in self.active_container_ids(None, deadline)

    def wait_worker(self, deadline):
        if self.exit_code is not None:
            return True
        while time.monotonic_ns() < deadline:
            child, status = os.waitpid(self.pid, os.WNOHANG)
            if child:
                self.exit_code = os.waitstatus_to_exitcode(status)
                return True
            time.sleep(0.005)
        return False

    def fence_and_settle(self, plan, deadline):
        self.fences += 1
        if not self.fence_ok:
            return False
        if self.fence_pause:
            time.sleep(self.fence_pause)
        # This is ONLY the known child created by the test. No production
        # signaling is implemented or simulated as daemon-side cancellation.
        if self.kill_fake_worker and not self.wait_worker(time.monotonic_ns() + 10_000_000):
            os.kill(self.pid, signal.SIGKILL)
        return self.wait_worker(deadline)


class WatchdogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        wal = self.root / "state"
        stage = self.root / "stage"
        wal.mkdir(mode=0o700)
        stage.mkdir(mode=0o700)
        self.plan = CapturePlan("20261221T150000Z-0123456789abcdef", BOOT,
                                "test-tiding", "test_db", "test_volume", wal,
                                self.root / "operation.lock", stage, 2, 4 * NS, 2 * NS)
        self.backend = FakeServices(self.root / "synthetic-services.json")
        self.alerts = []

    def supervise(self, write_state, *, server_boot=BOOT, notify=None):
        parent, child = control_socket_pair()
        pid = os.fork()
        if pid == 0:
            parent.close()
            try:
                write_state(WatchdogClient(child))
            except BaseException:
                os._exit(99)
            os._exit(0)
        child.close()
        self.backend.pid = pid
        try:
            return serve_rehearsal(parent, self.plan, self.backend,
                                   alert=self.alerts.append if notify is None else notify,
                                   boot_id=lambda: server_boot)
        finally:
            parent.close()
            if not self.backend.wait_worker(time.monotonic_ns() + NS):
                os.kill(pid, signal.SIGKILL)
                self.assertTrue(self.backend.wait_worker(time.monotonic_ns() + NS))

    def interrupted(self, client, *, stall=False, unknown=False, touch=True):
        plan = self.plan
        with shared_lock(plan.shared_lock), private_directory(plan.state_dir) as directory:
            at = time.monotonic_ns()
            record = RecoveryRecord(
                plan.backup_id, plan.boot_id, plan.project, WRITERS,
                plan.state_dir / f"{plan.backup_id}.json", plan.shared_lock,
                plan.staging_dir, at, at + plan.budget_ns - plan.restart_reserve_ns,
                at + plan.budget_ns,
            )
            mark_phase(directory, record, "armed", initial=True)
            assert client.arm(record) == record.acknowledgement()
            if touch:
                mark_phase(directory, record, "stopping")
                self.backend.cut_writers()
                if unknown:
                    self.backend._save(("f" * 64,))
            if stall:
                time.sleep(20)
            # Abrupt process exit, not a clean release from run_capture.
            os._exit(23)

    def marker(self):
        return json.loads((self.plan.state_dir / f"{self.plan.backup_id}.json").read_bytes())

    def test_independent_peer_confirms_normal_coordinator_run(self):
        def normal(client):
            pair = run_capture(self.plan, self.backend, client)
            assert pair.dump.read_bytes() == b"synthetic fixture only"

        self.assertEqual(self.supervise(normal).status, "confirmed")
        self.assertEqual(self.backend.exit_code, 0)
        self.assertEqual(self.marker()["phase"], "confirmed")
        self.assertTrue(self.marker()["capture_ok"])
        self.assertEqual(self.backend.fences, 0)
        self.assertEqual(self.backend.probes, list(IDS))
        self.assertFalse(self.alerts)

    def test_worker_exit_triggers_exact_restore_and_no_backup_permission(self):
        outcome = self.supervise(self.interrupted)
        self.assertEqual(outcome.status, "restored")
        self.assertEqual(self.backend.exit_code, 23)
        self.assertEqual(self.backend.fences, 1)
        self.assertEqual(self.backend.starts, list(IDS))
        self.assertEqual(self.backend.probes, list(IDS))
        self.assertEqual(self.marker()["phase"], "watchdog_restored")
        self.assertFalse(self.marker()["capture_ok"])
        self.assertLess(outcome.ready_ns, self.marker()["recovery_deadline_ns"])
        self.assertEqual(len(self.alerts), 1)
        self.assertIn("within budget", self.alerts[0])

    def test_capture_deadline_fences_stalled_peer_before_start(self):
        from dataclasses import replace
        self.plan = replace(self.plan, budget_ns=2 * NS,
                            restart_reserve_ns=1600_000_000)
        self.backend.kill_fake_worker = True
        outcome = self.supervise(lambda client: self.interrupted(client, stall=True))
        self.assertEqual(outcome.status, "restored")
        self.assertEqual(self.backend.exit_code, -signal.SIGKILL)
        self.assertEqual(self.backend.starts, list(IDS))
        self.assertFalse(self.marker()["capture_ok"])

    def test_disconnect_before_stop_is_harmless(self):
        self.assertEqual(self.supervise(lambda c: self.interrupted(c, touch=False)).status, "untouched")
        self.assertEqual(self.marker()["phase"], "watchdog_untouched")
        self.assertFalse(self.backend.starts)
        self.assertEqual(len(self.alerts), 1)
        self.assertIn("before any writer", self.alerts[0])

    def test_unsettled_operation_never_starts_any_writer(self):
        self.backend.fence_ok = False
        self.assertEqual(self.supervise(self.interrupted).status, "failed")
        self.assertEqual(self.marker()["phase"], "stopping")
        self.assertFalse(self.backend.starts)
        self.assertTrue(self.alerts)

    def test_unexpected_identity_never_starts_any_writer(self):
        self.assertEqual(self.supervise(lambda c: self.interrupted(c, unknown=True)).status, "failed")
        self.assertEqual(self.marker()["phase"], "stopping")
        self.assertFalse(self.backend.starts)
        self.assertTrue(self.alerts)

    def test_unready_replica_does_not_authorize_recovery(self):
        self.backend.unready = IDS[-1]
        self.assertEqual(self.supervise(self.interrupted).status, "failed")
        self.assertEqual(self.backend.starts, list(IDS))
        self.assertEqual(self.backend.probes, list(IDS))
        self.assertEqual(self.marker()["phase"], "stopping")
        self.assertTrue(self.alerts)

    def test_late_restore_marks_incident_and_never_authorizes_snapshot(self):
        from dataclasses import replace
        self.plan = replace(self.plan, budget_ns=500_000_000, restart_reserve_ns=200_000_000)
        self.backend.fence_pause = 0.6
        observed = []

        def notify(message):
            with shared_lock(self.plan.shared_lock):
                observed.append(self.marker()["phase"])
            self.alerts.append(message)
            raise OSError("synthetic late notification outage")

        outcome = self.supervise(self.interrupted, notify=notify)
        self.assertEqual(outcome.status, "restored_late")
        self.assertTrue(outcome.notification_failed)
        self.assertEqual(observed, ["watchdog_restored_late"])
        self.assertEqual(self.backend.starts, list(IDS))
        self.assertEqual(self.backend.probes, list(IDS))
        self.assertEqual(self.marker()["phase"], "watchdog_restored_late")
        self.assertFalse(self.marker()["capture_ok"])
        self.assertTrue(self.alerts)

    def test_terminal_marker_and_unlocked_state_precede_failing_notifier(self):
        observed = []

        def notify(message):
            # Terminal must already be readable and notifier must run without
            # holding the disruptive operation lock.
            with shared_lock(self.plan.shared_lock):
                observed.append((self.marker()["phase"], message))
            raise RuntimeError("synthetic notification channel outage")

        outcome = self.supervise(self.interrupted, notify=notify)
        self.assertEqual(outcome.status, "restored")
        self.assertTrue(outcome.notification_failed)
        self.assertEqual(len(observed), 1)
        self.assertEqual(observed[0][0], "watchdog_restored")
        self.assertFalse(self.marker()["capture_ok"])

    def test_failed_recovery_retains_original_intent_if_notifier_also_fails(self):
        self.backend.fence_ok = False

        def notify(_message):
            raise OSError("synthetic notification channel outage")

        outcome = self.supervise(self.interrupted, notify=notify)
        self.assertEqual(outcome.status, "failed")
        self.assertTrue(outcome.notification_failed)
        self.assertEqual(self.marker()["phase"], "stopping")
        self.assertFalse(self.backend.starts)

    def test_rehearsal_requires_explicit_fake_backend_marker(self):
        self.backend.rehearsal_only = False
        self.assertEqual(self.supervise(self.interrupted).status, "refused")
        self.assertEqual(self.marker()["phase"], "armed")
        self.assertFalse(self.backend.starts)
        self.assertEqual(self.backend.fences, 0)
        self.assertTrue(self.alerts)

    def test_wrong_boot_never_acknowledges_intent(self):
        other = "4c3aa018-e68b-4bdb-8f72-5dc25fde0042"
        self.assertEqual(self.supervise(self.interrupted, server_boot=other).status, "refused")
        self.assertEqual(self.marker()["phase"], "armed")
        self.assertFalse(self.backend.starts)
        self.assertEqual(self.backend.fences, 0)
        self.assertTrue(self.alerts)


if __name__ == "__main__":
    unittest.main()
