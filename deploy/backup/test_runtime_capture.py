from dataclasses import dataclass, replace
import errno
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

from capture_coordinator import CaptureError, CapturePlan, read_journal_entry
from docker_stop_authority import StopProof
from postgres_generation import HostGeneration, INSIDE_PROBE, PostgresGeneration
from production_adapter import parse_container_inspect
from runtime_capture import (
    CaptureRuntimeError, Docker, DUMP_SCRIPT, INVENTORY, LAB_HANG_SCRIPT, NS, PG_CREATE_GATE, PG_REVOKE_GATE,
    PG_TIMEOUT_PROBE, PG_TIMEOUT_RECEIPT,
    SETTLED, clear_recovered_stage, prune_recovered_stages, take_snapshot,
)


IDENTIFIER = "20261221T140000Z-0123456789abcdef"
BOOT = "12345678-0000-0000-0000-123456789abc"
APP = "b" * 40
IMAGE = "sha256:" + "f" * 64
PG_GATE = "/tmp/.tiding-backup-pg-" + "7" * 32
GENERATION = PostgresGeneration(HostGeneration(55, 100), "pid:[101]/19")
NEW_GENERATION = PostgresGeneration(HostGeneration(56, 300), "pid:[102]/29")


@dataclass(frozen=True)
class Container:
    id: str
    service: str
    image: str = IMAGE
    status: str = "running"
    project: str = "tiding-backup-lab-review"


class Lifecycle:
    def __init__(self):
        self.rows = {name: tuple(Container(f"{idx:064x}", name) for idx in
                                range(index * 3 + 1, index * 3 + n + 1))
                     for index, (name, n) in enumerate(INVENTORY.items())}
        self.events = []
        self.max_capture_bytes = 16384
        self.stopped = set()
        self.start_calls = []
        self.settle_stop = True
        self.partial_stop = False
        self.response_lost = False
        self.late_stop = False
        self.settle_capture = True
        self.valid_capture = True
        self.break_peer = None

    def inventory(self, deadline):
        self.events.append("inventory")
        return self.rows

    def verify_resources(self, rows, deadline, *, state_dir=None):
        self.events.append("volumes")

    def read(self, *args, deadline):
        assert args[:2] == ("image", "inspect")
        return APP

    def pg(self, postgres, query, deadline):
        if "pg_stat_activity" in query:
            return "0"
        return "tiding_lab_review|18.7|3|f|12|f"

    def prove_ready(self, writers, ingress, deadline):
        assert not self.exited and len(writers) == 4
        self.events.append("all-four-ready")
        return time.monotonic_ns()

    @property
    def exited(self):
        return bool(self.stopped)

    def postgres_generation(self, postgres, deadline):
        return GENERATION

    def watch_postgres_generation(self):
        pass

    def postgres_restart(self):
        return None

    def verify_postgres_timeout(self, postgres, deadline):
        pass

    def open_postgres_gate(self, postgres, deadline):
        self.events.append("open-pg-gate")
        return PG_GATE

    def discard_postgres_gate(self, postgres, gate):
        self.events.append("discard-pg-gate")

    def arm_stops(self, rows, ingress, deadline, *, postgres):
        self.original = tuple(row.id for row in rows)
        return self

    def watch_exec(self, target, exec_id):
        assert target == self.rows["postgres"][0].id and len(exec_id) == 64

    def completed_exec(self, exec_id, deadline):
        return False

    def stop(self, grace, request_deadline, proof_deadline):
        self.stopped.update(self.original)
        self.events.append("stop")
        if self.break_peer is not None:
            self.break_peer.close()
        if self.partial_stop:
            self.stopped.remove(self.original[0])
        return tuple(
            StopProof(target, "unresolved") if i == 0 and not self.settle_stop else
            StopProof(target, "event") if i == 0 and self.response_lost else
            StopProof(target, "http", 500 if i == 0 and self.partial_stop else 204)
            for i, target in enumerate(self.original)
        )

    def reconcile(self, proofs, deadline):
        if self.late_stop:
            return tuple(StopProof(row.target, "event") if not row.settled else row for row in proofs)
        return proofs

    def close(self):
        pass

    def inspect(self, ids, deadline):
        return tuple(Container(row.id, row.service, status="exited" if row.id in self.stopped else "running")
                     for entries in self.rows.values() for row in entries if row.id in ids)

    def capture(self, postgres, stage, plan, cutoff, settle_deadline, peer, fault, *, remote=False, stop_authority=None, postgres_gate, postgres_generation):
        self.events.append("capture")
        return self.settle_capture, self.valid_capture

    def start(self, rows, *, deadline):
        self.events.append("start")
        targets = {row.id for row in rows}
        self.start_calls.append(targets)
        assert targets <= self.stopped
        self.stopped -= targets
        return True


class TestStandaloneCapture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.state = self.root / "state"
        self.snap = self.root / "captures"
        self.state.mkdir(mode=0o700)
        self.snap.mkdir(mode=0o700)
        self.plan = CapturePlan(IDENTIFIER, BOOT, "tiding-backup-lab-review", "tiding_lab_review",
                                "tiding-backup-lab-review_attachments_data", self.state,
                                self.root / "deploy.lock", self.snap / IDENTIFIER, 2, 20 * NS, 5 * NS)
        self.wh = Lifecycle()
        self.expected_schemas = {"auth": 3, "history": 12}

    def capture(self, peer=None, metadata=None, deadline_notice=lambda: None):
        with patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess(
            [], 0, stdout=b"pg_restore (PostgreSQL) 18.7\n",
        )):
            return take_snapshot(
                self.wh, self.plan, metadata or (lambda _rows, _deadline: ({"app_sha": APP}, self.expected_schemas)),
                {name: IMAGE for name in INVENTORY},
                min_free=1, grace=1, peer=peer, preflight_release=lambda: True,
                deadline_notice=deadline_notice, restore_tool=Path("/bin/false"),
            )

    def local_timeout_driver(self, *, exec_target=True):
        binary = self.root / ("direct-busybox" if exec_target else "stand-in-supervisor")
        binary.write_text('#!/bin/sh\n[ "$1" = timeout ] || exit 78\nshift 4\n'
                          + ('exec "$@"\n' if exec_target else '"$@"\nexit $?\n'))
        binary.chmod(0o700)
        return binary

    def test_unverified_timeout_preflight_never_stops_writers(self):
        with patch.object(self.wh, "verify_postgres_timeout",
                          side_effect=CaptureRuntimeError("timeout cannot exec the direct reader")):
            with self.assertRaisesRegex(CaptureRuntimeError, "timeout cannot exec"):
                self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertNotIn("capture", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())

    def test_pinned_timeout_preflight_and_child_signal_are_distinct_from_a_supervisor(self):
        gate = self.root / "private-gate"
        queried = self.root / "pg-dump-launched"
        pg_dump = self.root / "pg_dump"
        pg_dump.write_text('#!/bin/sh\n: > "$TEST_MARKER"\nexit "$TEST_CHILD_STATUS"\n')
        pg_dump.chmod(0o700)
        env = os.environ | {"PATH": str(self.root) + ":/usr/bin:/bin", "POSTGRES_DB": "tiding_lab_review",
                            "POSTGRES_USER": "postgres", "TEST_MARKER": str(queried)}

        def run(script, driver, *args, status="137"):
            return subprocess.run(
                ("/bin/sh", "-ec", script.replace("/bin/busybox", str(driver)), "gate", *map(str, args)),
                env=env | {"TEST_CHILD_STATUS": status}, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=2, check=False,
            )

        direct = self.local_timeout_driver()
        wrong = self.local_timeout_driver(exec_target=False)
        inside = run(INSIDE_PROBE, direct).stdout.decode().strip()
        verified = run(PG_TIMEOUT_PROBE, direct)
        self.assertEqual((verified.returncode, verified.stdout), (0, (PG_TIMEOUT_RECEIPT + "\n").encode()))
        refused = run(PG_TIMEOUT_PROBE, wrong)
        self.assertEqual((refused.returncode, refused.stdout), (78, b""))

        gate.mkdir()
        refused = run(DUMP_SCRIPT, wrong, "tiding_lab_review", "2", gate, inside)
        self.assertEqual((refused.returncode, refused.stderr), (78, SETTLED))
        self.assertFalse(queried.exists())

        for code in ("137", "143"):
            with self.subTest(code=code):
                gate.mkdir()
                failed = run(DUMP_SCRIPT, direct, "tiding_lab_review", "2", gate, inside, status=code)
                self.assertEqual((failed.returncode, failed.stderr), (79, SETTLED))
                self.assertTrue(queried.exists())
                queried.unlink()

        # The lab hang uses the same direct timeout setup. Model the
        # watchdog's terminal status without a Docker fault injection.
        sleep = self.root / "sleep"
        sleep.write_text('#!/bin/sh\n[ "$1" = 3600 ] || exit 78\nexit 137\n')
        sleep.chmod(0o700)
        gate.mkdir()
        bounded = run(LAB_HANG_SCRIPT, direct, "tiding_lab_review", "2", gate, inside)
        self.assertEqual((bounded.returncode, bounded.stderr), (79, SETTLED))

    def test_failed_gate_preflight_has_no_writer_stop_or_pg_start(self):
        with patch.object(self.wh, "open_postgres_gate", side_effect=CaptureRuntimeError("gate unavailable")):
            with self.assertRaisesRegex(CaptureRuntimeError, "gate unavailable"):
                self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertNotIn("capture", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())

    def test_cancelled_gate_prevents_delayed_pg_dump_even_if_daemon_did_start_shell(self):
        gate = self.root / "private-gate"
        queried = self.root / "pg-dump-launched"
        pg_dump = self.root / "pg_dump"
        pg_dump.write_text('#!/bin/sh\n: > "$TEST_MARKER"\n')
        pg_dump.chmod(0o700)
        env = os.environ | {"PATH": str(self.root) + ":/usr/bin:/bin", "POSTGRES_DB": "tiding_lab_review",
                            "POSTGRES_USER": "postgres", "TEST_MARKER": str(queried)}

        direct = self.local_timeout_driver()

        def run(script, *args):
            script = script.replace("/bin/busybox", str(direct))
            return subprocess.run(("/bin/sh", "-ec", script, "gate", *map(str, args)), env=env,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)

        opened = run(PG_CREATE_GATE, gate)
        self.assertEqual(opened.returncode, 0)
        self.assertEqual(opened.stdout, f"opened:{gate}\n".encode())
        self.assertEqual(gate.stat().st_mode & 0o777, 0o700)
        revoked = run(PG_REVOKE_GATE, gate)
        self.assertEqual(revoked.stdout, f"revoked:{gate}\n".encode())
        inside = run(INSIDE_PROBE).stdout.decode().strip()
        self.assertRegex(inside, r"^pid:\[[0-9]+\]/[0-9]+$")
        late = run(DUMP_SCRIPT, "tiding_lab_review", "2", gate, inside)
        self.assertEqual(late.returncode, 78)
        self.assertEqual(late.stderr, SETTLED)
        self.assertFalse(queried.exists())
        self.assertEqual(run(PG_REVOKE_GATE, gate).stdout, f"not-revoked:{gate}\n".encode())

        second_gate = self.root / "private-gate-second"
        self.assertEqual(run(PG_CREATE_GATE, second_gate).returncode, 0)
        stale = run(DUMP_SCRIPT, "tiding_lab_review", "2", second_gate, GENERATION.inside)
        self.assertEqual(stale.returncode, 78)
        self.assertTrue(second_gate.is_dir())
        self.assertFalse(queried.exists())
        admitted = run(DUMP_SCRIPT, "tiding_lab_review", "2", second_gate, inside)
        self.assertEqual(admitted.returncode, 0)
        self.assertTrue(queried.exists())
        self.assertEqual(run(PG_REVOKE_GATE, second_gate).stdout, f"not-revoked:{second_gate}\n".encode())

    def test_opener_requires_real_revoke_probe_before_distinct_reader_admission(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        scope = "/tmp/.tiding-backup-pg-"
        paths = (scope + "1" * 32, scope + "2" * 32)
        now = time.monotonic_ns()

        with (patch("runtime_capture.secrets.token_hex", side_effect=("1" * 32, "2" * 32)),
              patch.object(d, "read", side_effect=[
                  "opened:" + paths[0], "revoked:" + paths[0], "opened:" + paths[1],
              ]) as read):
            self.assertEqual(d.open_postgres_gate(pg, now + 5 * NS), paths[1])
            self.assertEqual([(call.args[1], call.args[4], call.args[6]) for call in read.call_args_list],
                             [(pg.id, PG_CREATE_GATE, paths[0]), (pg.id, PG_REVOKE_GATE, paths[0]),
                              (pg.id, PG_CREATE_GATE, paths[1])])

        with (patch("runtime_capture.secrets.token_hex", return_value="1" * 32),
              patch.object(d, "read", side_effect=["opened:" + paths[0], "not-revoked:" + paths[0]]) as read,
              self.assertRaisesRegex(CaptureRuntimeError, "could not be positively revoked")):
            d.open_postgres_gate(pg, now + 5 * NS)
        self.assertEqual(read.call_count, 2)

    def test_gate_preflight_rejects_an_image_without_rmdir_without_launching(self):
        utilities = self.root / "restricted-utilities"
        utilities.mkdir()
        (utilities / "mkdir").symlink_to("/usr/bin/mkdir")
        gate = self.root / "private-gate"
        opened = subprocess.run(("/bin/sh", "-ec", PG_CREATE_GATE, "gate", str(gate)),
                                env={"PATH": str(utilities)}, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, check=False)
        self.assertNotEqual(opened.returncode, 0)
        self.assertEqual(opened.stdout, b"")
        self.assertFalse(gate.exists())
        self.assertFalse(gate.with_suffix(".probe").exists())

    def test_uncertain_pg_start_recovery_depends_on_positive_revocation(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        self.plan.staging_dir.mkdir(mode=0o700)

        def lost_upgrade(target, _deadline, _event_deadline, _consume, reconcile):
            return reconcile(target, time.monotonic_ns() + 50_000_000), False

        for revoked in (True, False, None):
            with self.subTest(revoked=revoked):
                now = time.monotonic_ns()
                with (patch.object(d, "revoke_postgres_gate", return_value=revoked) as revoke,
                      patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
                      patch("runtime_capture.PostgresReader.stream", side_effect=lost_upgrade),
                      patch("runtime_capture.ArchiveReader.prepare", return_value=None)):
                    self.assertEqual((revoked is True, False), d.capture(
                        pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS,
                        None, postgres_gate=PG_GATE, postgres_generation=GENERATION,
                    ))
                self.assertEqual(revoke.call_args.args[:2], (pg, PG_GATE))
                (self.plan.staging_dir / "postgres.dump").unlink()

    def test_generation_change_after_otherwise_valid_pair_is_recovery_only(self):
        with patch.object(self.wh, "postgres_generation", side_effect=[GENERATION, NEW_GENERATION]):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture()
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertFalse(self.plan.staging_dir.exists())

    def test_restarted_scope_must_be_attested_and_ready_not_merely_running(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        deadline = time.monotonic_ns() + 5 * NS
        with (patch.object(d, "postgres_generation", return_value=NEW_GENERATION) as inspect,
              patch.object(d, "pg", return_value="1") as query):
            self.assertTrue(d.postgres_restart_ready(pg, GENERATION, (200, 400), deadline))
        query.assert_called_once_with(pg, "SELECT 1", deadline)
        self.assertEqual(inspect.call_count, 2)
        for new, pair, ready in ((NEW_GENERATION, None, "1"), (GENERATION, (200, 400), "1"),
                                 (NEW_GENERATION, (310, 400), "1"), (NEW_GENERATION, (200, 400), "0")):
            with (self.subTest(new=new, pair=pair, ready=ready),
                  patch.object(d, "postgres_generation", return_value=new),
                  patch.object(d, "pg", return_value=ready)):
                self.assertFalse(d.postgres_restart_ready(pg, GENERATION, pair, deadline))
        with (patch.object(d, "postgres_generation", return_value=NEW_GENERATION),
              patch.object(d, "pg", side_effect=subprocess.TimeoutExpired("psql", 1))):
            self.assertFalse(d.postgres_restart_ready(pg, GENERATION, (200, 400), deadline))
        with (patch.object(d, "postgres_generation", side_effect=[NEW_GENERATION, GENERATION]),
              patch.object(d, "pg", return_value="1")):
            self.assertFalse(d.postgres_restart_ready(pg, GENERATION, (200, 400), deadline))

    def test_admitted_pg_unknown_only_restores_four_with_attested_restart(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        self.wh.capture = d.capture

        def lost_upgrade(target, _deadline, _event_deadline, _consume, reconcile):
            return reconcile(target, time.monotonic_ns() + 100_000_000), False

        with (patch.object(d, "revoke_postgres_gate", return_value=False),
              patch.object(self.wh, "postgres_restart", return_value=(200, 400)),
              patch.object(d, "postgres_generation", return_value=NEW_GENERATION),
              patch.object(d, "pg", return_value="1"),
              patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
              patch("runtime_capture.PostgresReader.stream", side_effect=lost_upgrade),
              patch("runtime_capture.ArchiveReader.prepare", return_value=None)):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture()
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertFalse(self.plan.staging_dir.exists())

    def test_positive_direct_child_signal_restores_same_generation_without_publication(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        self.wh.capture = d.capture

        def completed_child(_target, _deadline, _event_deadline, consume, _reconcile):
            consume(b"partial dump")
            return True, False

        with (patch.object(d, "revoke_postgres_gate") as revoke,
              patch.object(self.wh, "postgres_restart") as restart,
              patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
              patch("runtime_capture.PostgresReader.stream", side_effect=completed_child),
              patch("runtime_capture.ArchiveReader.prepare", return_value=None)):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture()
        revoke.assert_not_called()
        restart.assert_not_called()
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertFalse(self.plan.staging_dir.exists())

    def _pg_restart_recovery_timing(self, pg_ready_after):
        base = time.monotonic_ns()
        self.plan = replace(self.plan, budget_ns=120 * NS, restart_reserve_ns=35 * NS)
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        self.wh.capture = d.capture

        class Clock:
            now = base
            alarm_at = None
            alarm = None

            def monotonic_ns(self):
                return self.now

            def sleep(self, seconds):
                self.now += round(seconds * NS)
                if self.alarm_at is not None and self.now >= self.alarm_at:
                    self.alarm_at = None
                    self.alarm()

            def timer(self, seconds, callback):
                def arm():
                    self.alarm_at = self.now + round(seconds * NS)
                    self.alarm = callback

                def cancel():
                    self.alarm_at = None

                return MagicMock(start=arm, cancel=cancel)

        clock = Clock()
        notices = []
        ready_at = base + pg_ready_after * NS if pg_ready_after is not None else None
        restarted = (200, 400) if pg_ready_after is not None else None
        recovery_query_times = []

        def lost_upgrade(target, drain_until, proof_until, consume, reconcile):
            self.assertEqual(drain_until, base + 88 * NS)
            self.assertEqual(proof_until, base + 140 * NS)
            clock.sleep((drain_until - clock.now) / NS)
            consume(b"not captureable after cutoff")
            return reconcile(target, proof_until), False

        def pg_is_ready(_postgres, query, _deadline):
            self.assertEqual(query, "SELECT 1")
            recovery_query_times.append(clock.now)
            return "1" if ready_at is not None and clock.now >= ready_at else "0"

        def mark_ready(writers, ingress, deadline):
            Lifecycle.prove_ready(self.wh, writers, ingress, deadline)
            return clock.now

        with (patch("runtime_capture.time", clock),
              patch("runtime_capture.threading.Timer", side_effect=clock.timer),
              patch.object(self.wh, "prove_ready", side_effect=mark_ready),
              patch.object(d, "revoke_postgres_gate", return_value=False),
              patch.object(self.wh, "postgres_restart", return_value=restarted),
              patch.object(d, "postgres_generation", return_value=NEW_GENERATION),
              patch.object(d, "pg", side_effect=pg_is_ready),
              patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
              patch("runtime_capture.PostgresReader.stream", side_effect=lost_upgrade),
              patch("runtime_capture.ArchiveReader.prepare", return_value=None)):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture(deadline_notice=lambda: notices.append(clock.now))

        if pg_ready_after is None:
            self.assertFalse(recovery_query_times)
            self.assertEqual(self.wh.start_calls, [])
            self.assertEqual(self.wh.stopped, set(self.wh.original))
            self.assertEqual(self.phase(), "capturing")
            self.assertEqual(clock.now, base + 140 * NS)
            self.assertEqual((self.plan.staging_dir / "postgres.dump").read_bytes(), b"")
        else:
            self.assertEqual(recovery_query_times[-1], ready_at)
            self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
            self.assertFalse(self.wh.stopped)
            self.assertFalse(self.plan.staging_dir.exists())
            self.assertEqual(self.phase(), "watchdog_restored" if pg_ready_after < 120 else "watchdog_restored_late")
        self.assertEqual(notices, [] if pg_ready_after is not None and pg_ready_after < 120 else [base + 120 * NS])

    def test_restore_writers_after_capture_grace_but_before_nominal_deadline(self):
        self._pg_restart_recovery_timing(92)

    def test_late_verified_postgres_restores_with_notification_without_publication(self):
        self._pg_restart_recovery_timing(125)

    def test_unknown_postgres_remains_fenced_after_bounded_emergency_window(self):
        self._pg_restart_recovery_timing(None)

    def test_external_configuration_change_after_stop_is_never_authorized(self):
        observations = iter(("before", "after"))
        def metadata(_rows, _deadline):
            return {"app_sha": APP, "configuration": next(observations)}, self.expected_schemas
        with self.assertRaises(CaptureRuntimeError):
            self.capture(metadata=metadata)
        self.assertIn("start", self.wh.events)
        self.assertEqual(self.phase(), "watchdog_restored")

    def test_failed_configuration_preflight_never_stops_writers(self):
        def metadata(_rows, _deadline):
            raise CaptureRuntimeError("config drift")
        with self.assertRaisesRegex(CaptureRuntimeError, "config drift"):
            self.capture(metadata=metadata)
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())

    def phase(self):
        name = self.state / f"{IDENTIFIER}.json"
        directory = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY)
        try:
            return read_journal_entry(directory, name)["phase"]
        finally:
            os.close(directory)

    def test_resource_scope_consumes_real_docker_inspect_mount_shape(self):
        project = "tiding-backup-lab-review"
        volume = project + "_attachments_data"
        d = Docker("/bin/false", self.root / "socket", project, "tiding_lab_review",
                   project + "_default", volume, "172.20.0.0/24", 32)
        rows = {}
        for service, entries in self.wh.rows.items():
            facts = []
            for entry in entries:
                fields = [entry.id, project, service, entry.image, "running", None]
                if service == "history":
                    fields.extend(("volume", volume, "/var/lib/messenger/attachments", True))
                line = " ".join(json.dumps(value) for value in fields)
                facts.extend(parse_container_inspect(line, (entry.id,)))
            rows[service] = tuple(facts)
        history_id = rows["history"][0].id
        peers = {row.id: {} for service, entries in rows.items() if service != "redis" for row in entries}
        replies = [" ".join(json.dumps(v) for v in (volume, project, "attachments_data")),
                   history_id, "{}", json.dumps(peers)]
        with patch.object(d, "read", side_effect=replies) as read:
            self.assertIsNone(d.verify_resources(rows, time.monotonic_ns() + NS))
        self.assertEqual(read.call_count, 4)

    def test_post_rollback_newer_schema_cannot_use_old_grants(self):
        self.expected_schemas = {"auth": 3, "history": 11}
        with self.assertRaisesRegex(CaptureError, "running migration versions differ"):
            self.capture()
        self.assertNotIn("stop", self.wh.events)

    def test_normal_resumes_before_authorizing(self):
        result = self.capture()
        self.assertEqual(self.wh.events,
                         ["inventory", "volumes", "all-four-ready", "open-pg-gate", "stop", "capture", "start",
                          "all-four-ready", "inventory", "discard-pg-gate"])
        self.assertEqual("confirmed", self.phase())
        self.assertEqual(18, int(result.metadata["runtime"]["postgres_version"].split(".")[0]))
        self.assertTrue(valid_stage(self.plan))
        clear_recovered_stage(self.snap, self.state, IDENTIFIER)
        self.assertFalse(self.plan.staging_dir.exists())

    def test_peer_disappears_during_stop_no_capture_and_all_ready(self):
        caller, owner = socket.socketpair()
        with caller, owner:
            self.wh.break_peer = caller
            with self.assertRaises(CaptureRuntimeError):
                self.capture(peer=owner)
        self.assertEqual("watchdog_restored", self.phase())
        self.assertFalse(self.wh.exited)
        self.assertNotIn("capture", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())

    def test_failed_but_positively_settled_capture_resumes(self):
        self.wh.valid_capture = False
        with self.assertRaises(CaptureError):
            self.capture()
        self.assertEqual("watchdog_restored", self.phase())
        self.assertFalse(self.wh.exited)

    def test_unresolved_stop_fences_only_that_original(self):
        self.wh.settle_stop = False
        with self.assertRaises(CaptureError):
            self.capture()
        self.assertEqual("stopping", self.phase())
        self.assertEqual(self.wh.start_calls, [set(self.wh.original[1:])])
        self.assertEqual(self.wh.stopped, {self.wh.original[0]})
        self.assertNotIn("capture", self.wh.events)

    def test_partial_terminal_error_restores_only_stopped_originals(self):
        self.wh.partial_stop = True
        with self.assertRaises(CaptureError):
            self.capture()
        self.assertEqual("watchdog_restored", self.phase())
        self.assertEqual(self.wh.start_calls, [set(self.wh.original[1:])])
        self.assertFalse(self.wh.stopped)
        self.assertNotIn("capture", self.wh.events)

    def test_lost_stop_response_requires_live_terminal_event(self):
        self.wh.response_lost = True
        with self.assertRaises(CaptureError):
            self.capture()
        self.assertEqual("watchdog_restored", self.phase())
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assertFalse(self.wh.stopped)
        self.assertNotIn("capture", self.wh.events)

    def test_positive_late_event_restores_last_original_after_settled_peers(self):
        self.wh.settle_stop = False
        self.wh.late_stop = True
        with self.assertRaises(CaptureError):
            self.capture()
        self.assertEqual("watchdog_restored", self.phase())
        self.assertEqual(self.wh.start_calls, [set(self.wh.original[1:]), {self.wh.original[0]}])
        self.assertFalse(self.wh.stopped)
        self.assertNotIn("capture", self.wh.events)

    def test_proof_persistence_failure_does_not_prevent_safe_start(self):
        with patch("runtime_capture.record_stop_proofs", side_effect=OSError("test fsync failure")):
            with self.assertRaisesRegex(CaptureError, "durable Docker STOP proof is missing"):
                self.capture()
        self.assertEqual("recovering", self.phase())
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assertFalse(self.wh.stopped)
        self.assertNotIn("capture", self.wh.events)

    def test_lost_reader_reply_fences_start(self):
        self.wh.settle_capture = False
        with self.assertRaises(CaptureError):
            self.capture()
        self.assertEqual("capturing", self.phase())
        self.assertNotIn("start", self.wh.events)

    def test_empty_orphan_stage_does_not_block_next_backup(self):
        self.plan.staging_dir.mkdir(mode=0o700)
        prune_recovered_stages(self.snap, self.state)
        self.assertFalse(self.plan.staging_dir.exists())
        self.capture()

    def test_nonempty_orphan_stage_requires_reconciliation(self):
        self.plan.staging_dir.mkdir(mode=0o700)
        secret = self.plan.staging_dir / "postgres.dump"
        secret.touch(mode=0o600)
        with self.assertRaises(CaptureError):
            prune_recovered_stages(self.snap, self.state)
        self.assertTrue(secret.exists())

    def test_transient_pre_start_exact_inspect_launch_failure_does_not_strand_writers(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        original_inspect = self.wh.inspect
        fake_inspects = 0

        def inspect(ids, deadline):
            if self.wh.events[-1] == "capture":
                d.read("container", "inspect", *ids, deadline=deadline)
            return original_inspect(ids, deadline)

        def runner(argv, **_kwargs):
            nonlocal fake_inspects
            if argv[0] == "/bin/false" and "container" in argv:
                fake_inspects += 1
                if fake_inspects < 4:
                    raise OSError(errno.EMFILE, "no local inspect process")
                return subprocess.CompletedProcess(argv, 0, stdout=b"valid proof")
            return subprocess.CompletedProcess(argv, 0, stdout=b"pg_restore (PostgreSQL) 18.7\n")

        self.wh.inspect = inspect
        with patch("runtime_capture.subprocess.run", side_effect=runner):
            take_snapshot(
                self.wh, self.plan, lambda _rows, _deadline: ({"app_sha": APP}, self.expected_schemas),
                {name: IMAGE for name in INVENTORY},
                min_free=1, grace=1, peer=None, preflight_release=lambda: True,
                deadline_notice=lambda: None, restore_tool=Path("/bin/false"),
            )
        self.assertEqual(fake_inspects, 4)
        self.assertEqual(len(self.wh.start_calls[0]), 4)
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.phase(), "confirmed")
        with patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess(
            [], 1, stdout=b"wrong identity",
        )) as rejected:
            with self.assertRaises(CaptureRuntimeError):
                d.read("container", "inspect", deadline=time.monotonic_ns() + 10 * NS)
        rejected.assert_called_once()

    def test_watchdog_thread_failure_before_stop_does_not_leave_recovery_fence(self):
        with patch("runtime_capture.threading.Timer.start", side_effect=RuntimeError("no local watchdog thread")):
            with self.assertRaisesRegex(RuntimeError, "no local watchdog thread"):
                self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.phase(), "watchdog_untouched")
        self.assertFalse(self.plan.staging_dir.exists())

    def test_reader_popen_failure_restores_all_four_without_authorizing(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        self.wh.capture = d.capture
        with (patch("runtime_capture.ArchiveReader.prepare", return_value="a" * 64),
              patch("runtime_capture.ArchiveReader.remove", return_value=True),
              patch("runtime_capture.subprocess.Popen", side_effect=OSError(errno.EAGAIN, "no local child")) as popen):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture()
        popen.assert_called_once()
        self.assertEqual(len(self.wh.start_calls[0]), 4)
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.wh.events.count("all-four-ready"), 2)
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertFalse(self.plan.staging_dir.exists())

    def _archive_refused_after_dump(self, *, removable):
        script = self.root / "capture_cli.py"
        marker = self.root / "dump-completed"
        script.write_text(
            "from pathlib import Path\nimport sys,time\n"
            "marker = Path(sys.argv[1])\n"
            "if sys.argv[2] == 'exec':\n"
            "    sys.stdout.buffer.write(b'complete dump')\n"
            f"    sys.stderr.buffer.write({SETTLED!r})\n"
            "    sys.stdout.buffer.flush(); sys.stderr.buffer.flush()\n"
            "    marker.touch()\n"
            "else:\n"
            "    for _ in range(100):\n"
            "        if marker.exists(): break\n"
            "        time.sleep(0.01)\n"
            "    sys.exit(125)\n"
        )
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        d.tool = (sys.executable, str(script), str(marker))
        self.wh.capture = d.capture
        calls = []

        def engine(_authority, method, uri, _deadline, payload=None):
            calls.append((method, uri))
            if method == "POST":
                self.assertEqual(payload["HostConfig"]["LogConfig"], {"Type": "none"})
                return 201, json.dumps({"Id": "a" * 64}).encode()
            self.assertTrue(marker.exists())
            # No settlement without actual Engine receipt for this ID.
            return (204, b"") if removable else (404, b"")

        def successful_pg(_target, _deadline, _event_deadline, consume, _event_proof):
            consume(b"complete dump")
            marker.touch()
            return True, True

        begin = time.monotonic_ns()
        with (patch("runtime_capture.ArchiveReader.request", autospec=True, side_effect=engine),
              patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
              patch("runtime_capture.PostgresReader.stream", side_effect=successful_pg)):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture()
        self.assertLess(time.monotonic_ns() - begin, 120 * NS)
        self.assertTrue(marker.exists())
        self.assertEqual(calls, [
            ("POST", "/containers/create?name=tiding-backup-20261221t140000z-0123456789abcdef"),
            ("DELETE", f"/containers/{'a' * 64}?force=true&v=true"),
        ])
        if removable:
            self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
            self.assertFalse(self.wh.stopped)
            self.assertEqual(self.wh.events.count("all-four-ready"), 2)
            self.assertEqual(self.phase(), "watchdog_restored")
            self.assertFalse(self.plan.staging_dir.exists())
        else:
            self.assertEqual(self.wh.start_calls, [])
            self.assertEqual(self.wh.stopped, set(self.wh.original))
            self.assertEqual(self.phase(), "capturing")

    def test_engine_fence_restores_originals_after_archive_start_refusal(self):
        self._archive_refused_after_dump(removable=True)

    def test_missing_engine_fence_after_archive_start_fails_closed(self):
        self._archive_refused_after_dump(removable=False)

    def test_create_refusal_can_never_dispatch_archive(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        self.wh.capture = d.capture
        with (patch("runtime_capture.ArchiveReader.request", return_value=(500, b"")),
              patch("runtime_capture.subprocess.Popen", side_effect=OSError(errno.EAGAIN, "no local child")) as popen):
            with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
                self.capture()
        popen.assert_not_called()
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertFalse(self.plan.staging_dir.exists())

    def test_reader_worker_start_failure_never_launches_reader(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        calls = 0
        start = threading.Thread.start
        def fail_second(thread):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError("no worker thread")
            start(thread)
        now = time.monotonic_ns()
        with (patch.object(threading.Thread, "start", fail_second),
              patch("runtime_capture.subprocess.Popen") as popen):
            self.assertEqual((True, False), d.capture(
                self.wh.rows["postgres"][0], self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS, None, postgres_gate=PG_GATE, postgres_generation=GENERATION,
            ))
        self.assertEqual(calls, 2)
        popen.assert_not_called()

    def test_start_local_resource_failure_retries_without_duplicating_dispatched_start(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        proc = MagicMock()
        proc.wait.return_value = 0
        writers = self.wh.rows["chat"]
        attempts = 0
        def worker_start_failed(_thread):
            raise RuntimeError("worker unavailable")
        def launch(argv, **_kwargs):
            nonlocal attempts
            attempts += 1
            if attempts <= 5:
                raise OSError(errno.EAGAIN, "no subprocess started")
            return proc
        with (patch.object(threading.Thread, "start", worker_start_failed),
              patch("runtime_capture.subprocess.Popen", side_effect=launch) as popen):
            self.assertTrue(d.start(writers, deadline=time.monotonic_ns() + 10 * NS))
        self.assertEqual([entry.args[0][-1] for entry in popen.call_args_list],
                         [writers[0].id] * 6 + [writers[1].id])

        # An indefinitely unavailable local executor stays within its budget
        # and leaves an explicit reserve for observing actual readiness.
        synthetic_now = time.monotonic_ns()
        begin = synthetic_now
        def elapse(seconds):
            nonlocal synthetic_now
            synthetic_now += round(seconds * NS)
        with (patch("runtime_capture.time.monotonic_ns", side_effect=lambda: synthetic_now),
              patch("runtime_capture.time.sleep", side_effect=elapse),
              patch("runtime_capture.subprocess.Popen", side_effect=OSError(errno.EMFILE, "no local pipe")) as popen):
            self.assertFalse(d.start(writers[:1], deadline=begin + 3 * NS))
        self.assertGreater(popen.call_count, 3)
        self.assertEqual(synthetic_now, begin + 2 * NS)

        proc.wait.side_effect = [subprocess.TimeoutExpired("docker", 1), 0]
        with patch("runtime_capture.subprocess.Popen", return_value=proc) as popen:
            self.assertFalse(d.start(writers[:1], deadline=time.monotonic_ns() + 10 * NS))
        popen.assert_called_once()
        proc.kill.assert_called_once()

    def test_ambiguous_start_reply_still_checks_exact_writers_readiness(self):
        original_start = self.wh.start

        def lost_reply(rows, *, deadline):
            self.assertTrue(original_start(rows, deadline=deadline))
            return False

        self.wh.start = lost_reply
        with self.assertRaisesRegex(CaptureRuntimeError, "authorized point"):
            self.capture()
        self.assertEqual(len(self.wh.start_calls), 1)
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.wh.events.count("all-four-ready"), 2)
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertFalse(self.plan.staging_dir.exists())

    def test_capture_cutoff_spent_before_dispatch_is_positively_settled(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        self.plan.staging_dir.mkdir(mode=0o700)
        now = time.monotonic_ns()
        with patch("runtime_capture.subprocess.Popen") as popen:
            self.assertEqual((True, False),
                             d.capture(pg, self.plan.staging_dir, self.plan, now, now + 5 * NS, None, postgres_gate=PG_GATE, postgres_generation=GENERATION))
            popen.assert_not_called()

    def test_readers_prove_completion_even_after_output_size_or_enospc(self):
        script = self.root / "capture_cli.py"
        script.write_text("import sys\nsys.stdout.buffer.write(b'x' * 262144)\n"
                          f"sys.stderr.buffer.write({SETTLED!r})\n")
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        d.tool = (sys.executable, str(script))
        pg = self.wh.rows["postgres"][0]
        self.plan.staging_dir.mkdir(mode=0o700)
        now = time.monotonic_ns()

        def successful_pg(_target, _deadline, _event_deadline, consume, _event_proof):
            for _ in range(4):
                consume(b"x" * 65536)
            return True, True

        with (patch("runtime_capture.ArchiveReader.prepare", return_value="a" * 64),
              patch("runtime_capture.ArchiveReader.remove", return_value=True),
              patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
              patch("runtime_capture.PostgresReader.stream", side_effect=successful_pg)):
            self.assertEqual((True, False),
                             d.capture(pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS,
                                       None, postgres_gate=PG_GATE, postgres_generation=GENERATION))
            os.unlink(self.plan.staging_dir / "postgres.dump")
            os.unlink(self.plan.staging_dir / "attachments.tar.gz")
            d.max_capture_bytes = 1024 * 1024
            with patch("runtime_capture.new_output", side_effect=lambda _p: open("/dev/full", "wb", buffering=0)):
                self.assertEqual((True, False),
                                 d.capture(pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS,
                                       None, postgres_gate=PG_GATE, postgres_generation=GENERATION))
            with patch("runtime_capture.new_output", side_effect=OSError("ENOSPC before launch")):
                with patch("runtime_capture.subprocess.Popen") as popen:
                    self.assertEqual((True, False), d.capture(
                        pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS, None, postgres_gate=PG_GATE, postgres_generation=GENERATION,
                    ))
                    popen.assert_not_called()


def valid_stage(plan):
    return plan.staging_dir.is_dir()


if __name__ == "__main__":
    unittest.main()
