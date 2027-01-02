from contextlib import nullcontext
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
from types import SimpleNamespace
import unittest

from backup_job import JobPaths
from source_delivery import archive_limits
from unittest.mock import MagicMock, patch

from capture_coordinator import (
    CaptureError, CapturePlan, mark_phase, private_directory, read_journal_entry,
    reject_unresolved_journals, shared_lock,
)
from docker_stop_authority import StopAuthority, StopProof
from manual_reconcile import settle_readers
from postgres_generation import HostGeneration, INSIDE_PROBE, PostgresGeneration
from production_adapter import parse_container_inspect
from recovery_evidence import Evidence, RECOVERY_SLOTS
from runtime_capture import (
    CaptureOutcome, CaptureRuntimeError, Docker, DockerReadUnavailable, DUMP_SCRIPT, INVENTORY, LAB_HANG_SCRIPT, NS,
    RecoveryStartAdmission,
    PG_CLEAR_GATE_WITNESSES, PG_CREATE_GATE, PG_REVOKE_GATE, PG_VERIFY_REVOKED, PG_VERIFY_SETTLED,
    PG_TIMEOUT_PROBE, PG_TIMEOUT_RECEIPT,
    CAPTURE_MIN_INODES, JOURNAL_MIN_BYTES, JOURNAL_MIN_INODES, JOB_METADATA_MIN_BYTES,
    JOB_STATE_MIN_INODES, JOB_STAGE_MIN_INODES, FRESHNESS_MIN_INODES, OUTBOX_MIN_INODES,
    SETTLED, clear_recovered_stage, filesystem_space, prune_recovered_stages, start_missing,
    take_snapshot, verify_capture_space,
)


IDENTIFIER = "20261221T140000Z-0123456789abcdef"
CAPTURE_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff"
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
        self.writer_times = {}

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
        assert len(writers) == 4
        if self.exited:
            raise CaptureRuntimeError("an original writer is not ready")
        self.events.append("all-four-ready")
        return time.monotonic_ns()

    def readiness_generations(self, rows, deadline):
        return {row.id: 1 for row in rows}

    def writer_start_times(self, rows, deadline):
        return {row.id: self.writer_times.get(row.id, "2026-12-28T00:00:00Z") for row in rows}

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

    def confirm_clean_stops(self, deadline):
        return True

    def capture_not_vetoed(self):
        return True

    def start_admission(self, target):
        assert target in self.original
        return nullcontext((True, False))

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

    def reconcile(self, proofs, deadline, *, pending_receipts_while=None):
        if self.late_stop:
            return tuple(StopProof(row.target, "event") if not row.settled else row for row in proofs)
        return proofs

    def close(self):
        pass

    def inspect(self, ids, deadline):
        return tuple(Container(row.id, row.service, status="exited" if row.id in self.stopped else "running")
                     for entries in self.rows.values() for row in entries if row.id in ids)

    def capture(self, postgres, stage, plan, cutoff, settle_deadline, peer, fault, *, remote=False, stop_authority=None, postgres_gate, postgres_generation, evidence=None):
        self.events.append("capture")
        return CaptureOutcome(self.settle_capture, self.valid_capture)

    def start(self, rows, *, deadline, evidence=None, admission=None):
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

    def capture(self, peer=None, metadata=None, deadline_notice=lambda: None, *,
                min_free=1, job_paths=None, attempts_dir=None):
        with patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess(
            [], 0, stdout=b"pg_restore (PostgreSQL) 18.7\n",
        )):
            return take_snapshot(
                self.wh, self.plan, metadata or (lambda _rows, _deadline: ({"app_sha": APP}, self.expected_schemas)),
                {name: IMAGE for name in INVENTORY},
                min_free=min_free, grace=1, peer=peer, preflight_release=lambda: True,
                deadline_notice=deadline_notice, restore_tool=Path("/bin/false"),
                job_paths=job_paths, attempts_dir=attempts_dir,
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

    def test_journal_inode_floor_before_stop_even_with_room_for_capture(self):
        def stats(path, *, protected_uuid=None):
            return 1, SimpleNamespace(f_bavail=100_000, f_frsize=4096,
                                      f_favail=JOURNAL_MIN_INODES - 1 if path == self.state else 10_000)

        with (patch("runtime_capture.filesystem_space", side_effect=stats),
              self.assertRaisesRegex(CaptureRuntimeError, "free-space check failed.*recovery journal")):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertNotIn("open-pg-gate", self.wh.events)
        self.assertEqual(list(self.state.iterdir()), [])

    def test_capacity_boundary_accounts_for_distinct_and_shared_filesystems(self):
        available = {self.snap: CAPTURE_MIN_INODES, self.state: JOURNAL_MIN_INODES}
        devices = {self.snap: 1, self.state: 2}

        def stats(path, *, protected_uuid=None):
            return devices[path], SimpleNamespace(f_bavail=100_000, f_frsize=4096, f_favail=available[path])

        with patch("runtime_capture.filesystem_space", side_effect=stats):
            verify_capture_space(self.snap, self.state, 1, 16_384)
            available[self.state] -= 1
            with self.assertRaisesRegex(CaptureRuntimeError, "free-space check failed.*recovery journal"):
                verify_capture_space(self.snap, self.state, 1, 16_384)
            available[self.state] += 1
            devices[self.state] = 1
            with self.assertRaisesRegex(CaptureRuntimeError, "free-space check failed.*capture"):
                verify_capture_space(self.snap, self.state, 1, 16_384)
            available[self.snap] += JOURNAL_MIN_INODES
            available[self.state] += CAPTURE_MIN_INODES
            verify_capture_space(self.snap, self.state, 1, 16_384)

    def test_separate_protected_captures_does_not_hide_unusable_outbox_before_stop(self):
        # Current captures mount has room, but the normal source disk cannot
        # hold a bounded new ciphertext. No STOP/journal mutation is needed.
        paths = JobPaths(self.root / "job", self.root / "packaging", self.root / "outbox")
        attempts = self.root / "freshness"
        for path in (*vars(paths).values(), attempts):
            path.mkdir(mode=0o700)
        mb = 1024 * 1024
        self.wh.max_capture_bytes = 16 * mb

        def stats(path, *, protected_uuid=None):
            capture = path == self.snap
            return int(capture), SimpleNamespace(f_bavail=(256 if capture else 3) * mb,
                                                 f_frsize=1, f_favail=100_000)

        with (patch("runtime_capture.filesystem_space", side_effect=stats),
              self.assertRaisesRegex(CaptureRuntimeError, "free-space check failed.*outbox")):
            self.capture(min_free=64 * mb, job_paths=paths, attempts_dir=attempts)
        self.assertNotIn("stop", self.wh.events)
        self.assertNotIn("open-pg-gate", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(list(self.state.iterdir()), [])

    def test_source_capacity_aggregates_real_output_limits_and_reserve_once_per_device(self):
        cap, reserve = 16 * 1024 * 1024, 64 * 1024 * 1024
        _, cipher = archive_limits(cap)
        paths = JobPaths(self.root / "job", self.root / "packaging", self.root / "outbox")
        attempts = self.root / "freshness"
        # Contributions include the two raw capture files and one new .tar.age
        # inode regardless of hard-link publication, not a second plaintext tar.
        all_paths = (self.snap, self.state, paths.outbox, paths.staging, paths.state, attempts)
        bytes_required = (2 * cap, JOURNAL_MIN_BYTES, cipher, JOB_METADATA_MIN_BYTES,
                          JOB_METADATA_MIN_BYTES, JOB_METADATA_MIN_BYTES)
        inodes_required = (CAPTURE_MIN_INODES, JOURNAL_MIN_INODES, OUTBOX_MIN_INODES,
                           JOB_STAGE_MIN_INODES, JOB_STATE_MIN_INODES, FRESHNESS_MIN_INODES)

        for layout in ((0, 0, 0, 0, 0, 0), (1, 0, 0, 0, 0, 0),
                       (0, 1, 2, 0, 1, 1), (0, 1, 2, 3, 4, 5)):
            with self.subTest(layout=layout):
                devices = dict(zip(all_paths, layout))
                available = {
                    device: [reserve + sum(need for d, need in zip(layout, bytes_required) if d == device),
                             sum(need for d, need in zip(layout, inodes_required) if d == device)]
                    for device in set(layout)
                }

                def stats(path, *, protected_uuid=None):
                    device = devices[path]
                    size, inodes = available[device]
                    return device, SimpleNamespace(f_bavail=size, f_frsize=1, f_favail=inodes)

                def verify():
                    verify_capture_space(self.snap, self.state, reserve, cap,
                                         job_paths=paths, attempts_dir=attempts)

                with patch("runtime_capture.filesystem_space", side_effect=stats):
                    verify()  # exact capacity and inode requirements; any duplicate reserve fails here
                    for device in available:
                        for index in (0, 1):
                            available[device][index] -= 1
                            with self.assertRaisesRegex(CaptureRuntimeError, "free-space check failed"):
                                verify()
                            available[device][index] += 1

    def test_measures_the_private_open_directory_not_an_assumed_parent_device(self):
        device, space = filesystem_space(self.snap)
        self.assertEqual(device, self.snap.stat().st_dev)
        self.assertEqual(space.f_frsize, os.statvfs(self.snap).f_frsize)
        symlink = self.root / "aliased"
        symlink.symlink_to(self.snap, target_is_directory=True)
        with self.assertRaises(OSError):
            filesystem_space(symlink)

    def test_failed_preallocation_never_sends_stop_and_releases_new_slots(self):
        actual = os.posix_fallocate
        calls = 0

        def exhaust(fd, offset, length):
            nonlocal calls
            calls += 1
            if calls == 3:
                raise OSError(errno.ENOSPC, "simulated journal exhausted")
            return actual(fd, offset, length)

        with (patch("recovery_evidence.os.posix_fallocate", side_effect=exhaust),
              self.assertRaisesRegex(OSError, "simulated journal exhausted")):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(list(self.state.iterdir()), [])

    def test_first_armed_write_failure_releases_only_live_owned_slots(self):
        before = os.open
        abandoned = IDENTIFIER[:-1] + "a"
        writers = tuple(row.id for key in ("auth", "history", "chat") for row in self.wh.rows[key])
        Evidence(self.state, abandoned).reserve(writers)
        existing = set(self.state.glob(f"{abandoned}.*.evidence"))

        def refuse_first_phase(path, flags, *args, **kwargs):
            if isinstance(path, str) and path.startswith(f".{IDENTIFIER}.json.") and flags & os.O_CREAT:
                self.assertEqual(len(tuple(self.state.glob(f"{IDENTIFIER}.*.evidence"))), RECOVERY_SLOTS)
                raise OSError(errno.ENOSPC, "first armed journal failed")
            return before(path, flags, *args, **kwargs)

        with (patch("runtime_capture.os.open", side_effect=refuse_first_phase),
              self.assertRaisesRegex(OSError, "first armed journal failed")):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(set(self.state.iterdir()), existing)

    def test_scope_frame_write_failure_releases_own_unjournalled_slots(self):
        with (patch("recovery_evidence.os.pwrite", side_effect=OSError(errno.ENOSPC, "scope write failed")),
              self.assertRaisesRegex(OSError, "scope write failed")):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertFalse(tuple(self.state.iterdir()))

    def test_existing_unjournalled_bank_for_same_id_cannot_be_adopted_or_erased(self):
        writers = tuple(row.id for key in ("auth", "history", "chat") for row in self.wh.rows[key])
        Evidence(self.state, IDENTIFIER).reserve(writers)
        existing = {path: path.stat().st_ino for path in self.state.iterdir()}
        with self.assertRaises(FileExistsError):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertEqual({path: path.stat().st_ino for path in self.state.iterdir()}, existing)

    def test_visible_armed_journal_uses_normal_terminal_cleanup_after_late_error(self):
        def visible_then_error(*args, **kwargs):
            mark_phase(*args, **kwargs)
            if args[2] == "armed":
                raise OSError(errno.EIO, "armed writer lost final acknowledgement")

        with (patch("runtime_capture.mark_phase", side_effect=visible_then_error),
              self.assertRaisesRegex(OSError, "armed writer lost final acknowledgement")):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertEqual(self.phase(), "watchdog_untouched")
        self.assertEqual(len(tuple(self.state.glob(f"{IDENTIFIER}.*.evidence"))), RECOVERY_SLOTS)

    def test_capture_past_stop_budget_after_fsync_sends_no_wire_stop_and_remains_untouched(self):
        self.assert_no_wire_stop_and_readiness()

    def test_no_wire_stop_does_not_unfence_an_independently_down_writer(self):
        self.assert_no_wire_stop_and_readiness(fault="down")

    def test_no_wire_stop_does_not_unfence_a_writer_that_exits_after_readiness(self):
        self.assert_no_wire_stop_and_readiness(fault="exit-after-ready")

    def test_no_wire_stop_does_not_unfence_a_writer_that_restarts_after_readiness(self):
        self.assert_no_wire_stop_and_readiness(fault="restart-after-ready")

    def assert_no_wire_stop_and_readiness(self, *, fault=None):
        import queue

        from test_docker_stop_authority import Client, Engine, INGRESS, TARGETS

        self.plan = replace(self.plan, budget_ns=120 * NS, restart_reserve_ns=30 * NS)
        writers = iter(TARGETS)
        for service in ("auth", "history", "chat"):
            self.wh.rows[service] = tuple(replace(row, id=next(writers)) for row in self.wh.rows[service])
        self.wh.rows["ingress"] = (replace(self.wh.rows["ingress"][0], id=INGRESS),)
        fixture = self.wh
        path = self.root / "engine.sock"

        class ObservedEngine(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    return super().do_POST()
                target = self.path.split("/")[3]
                assert target in TARGETS and self.path.endswith("/stop?t=1")
                self.server.calls.append(target)
                fixture.stopped.add(target)
                return self.reply(204)

        with Client(str(path), ObservedEngine) as engine:
            engine.channel = queue.Queue()
            engine.calls = []
            engine.stop_modes = {}
            engine.send_probe = True
            thread = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            thread.start()
            try:
                cli = Docker("/bin/false", path, self.plan.project, self.plan.database, "unused", "unused",
                             "172.20.0.0/24", 32)
                self.wh.arm_stops = cli.arm_stops
                spent = threading.Event()

                def spend_dispatch_window():
                    if fault == "down":
                        # Independent failure occurs before anyone probes
                        # readiness, even on a version that skips the probe.
                        fixture.stopped.add(TARGETS[0])
                    spent.set()

                ready = threading.Barrier(len(TARGETS), action=spend_dispatch_window, timeout=4)
                real_clock = time.monotonic_ns
                intent = Evidence.stop_intent
                prove_ready, generations = fixture.prove_ready, fixture.readiness_generations
                fresh_probes = []
                rollover = False

                def writes_before_stall(bank, target):
                    intent(bank, target)
                    ready.wait()  # every write really finished before the virtual +200 s stall

                def readiness(writers, ingress, deadline):
                    nonlocal rollover
                    if spent.is_set():
                        fresh_probes.append(tuple(row.id for row in writers))
                        if fault == "down":
                            self.assertEqual(fixture.stopped, {TARGETS[0]})
                            raise CaptureRuntimeError("an unrelated writer lost readiness")
                    ready_ns = prove_ready(writers, ingress, deadline)
                    if spent.is_set():
                        if fault == "exit-after-ready":
                            fixture.stopped.add(TARGETS[0])
                        elif fault == "restart-after-ready":
                            rollover = True
                    return ready_ns

                def generation(rows, deadline):
                    return {id_: (v + 1 if rollover and id_ == TARGETS[0] else v)
                            for id_, v in generations(rows, deadline).items()}

                with (patch("runtime_capture.time.monotonic_ns",
                            side_effect=lambda: real_clock() + (200 * NS if spent.is_set() else 0)),
                      patch.object(Evidence, "stop_intent", autospec=True, side_effect=writes_before_stall),
                      patch.object(fixture, "prove_ready", side_effect=readiness),
                      patch.object(fixture, "readiness_generations", side_effect=generation),
                      self.assertRaises(CaptureRuntimeError) as abandoned):
                    self.capture()
                self.assertTrue(spent.is_set())
                self.assertEqual(engine.calls, [])
                self.assertEqual(self.phase(), "stopping" if fault else "watchdog_untouched")
                self.assertEqual(fresh_probes, [TARGETS])
                message = {
                    "down": "an unrelated writer lost readiness",
                    "exit-after-ready": "is not running after untouched readiness",
                    "restart-after-ready": "generation changed during untouched readiness",
                    None: "STOP failed or lost its response",
                }[fault]
                self.assertIn(message, str(abandoned.exception))
            finally:
                engine.channel.put(None)
                engine.shutdown()
                thread.join(1)
        self.assertEqual(self.wh.stopped, {TARGETS[0]} if fault in {"down", "exit-after-ready"} else set())
        self.assertFalse(self.wh.start_calls)
        self.assertNotIn("capture", self.wh.events)
        self.assertEqual(self.plan.staging_dir.exists(), bool(fault))
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(target) == "unsent" for target in TARGETS))
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            if fault:
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            else:
                reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_stalled_http_stop_receipt_does_not_hold_safe_peers_past_deadline(self):
        self.assert_stalled_stop_receipt_recovery()

    def test_late_event_stop_receipt_only_returns_that_peer_after_other_safe_starts(self):
        self.assert_stalled_stop_receipt_recovery(event_only=True, release_on_first_start=True)

    def test_stalled_stop_audit_does_not_hold_all_writers_past_deadline(self):
        self.assert_stalled_stop_receipt_recovery(audit=True)

    def assert_stalled_stop_receipt_recovery(self, *, event_only=False, release_on_first_start=False, audit=False):
        import queue

        from docker_stop_authority import ROOT
        from runtime_capture import record_stop_proofs
        from test_docker_stop_authority import Client, Engine, EXEC_ID

        self.plan = replace(self.plan, budget_ns=120 * NS, restart_reserve_ns=30 * NS)
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        target, *other = targets
        ingress, = fixture.rows["ingress"]
        endpoint = self.root / "engine.sock"
        stalled, release, disk_done, first_start, expired = (threading.Event() for _ in range(5))
        confirmations, observed_started = [], []
        on_wire = threading.Barrier(len(targets), timeout=4)
        peers_durable = threading.Event()
        peer_receipts = set()
        receipt_lock = threading.Lock()
        real_clock, fsync, stop_done = time.monotonic_ns, os.fsync, Evidence.stop_done

        def persisted(bank, proof):
            stop_done(bank, proof)
            with receipt_lock:
                if proof.target in other:
                    peer_receipts.add(proof.target)
                if set(other).issubset(peer_receipts):
                    peers_durable.set()
        original_start = fixture.start

        def now():
            return real_clock() + (151 * NS if expired.is_set() else 0)

        def bounded_start(rows, *, deadline, evidence=None, admission=None):
            if now() >= deadline:
                return False
            observed_started.append((now(), release.is_set()))
            admissions = {row.id: evidence.start_intent(row.id) for row in rows}
            result = original_start(rows, deadline=deadline)
            for row in rows:
                evidence.start_done(row.id, admissions[row.id])
            first_start.set()
            if release_on_first_start:
                release.set()
            return result

        fixture.start = bounded_start

        def pause(run):
            stalled.set()
            if not release.wait(5):
                raise OSError("test never released the disk")
            try:
                return run()
            finally:
                disk_done.set()

        def blocked_fsync(fd):
            name = os.readlink(f"/proc/self/fd/{fd}")
            if (not audit and name.endswith(f".stopped-{target}.evidence")
                    and os.pread(fd, 1, 0) != b"\0" and not disk_done.is_set()):
                return pause(lambda: fsync(fd))
            return fsync(fd)

        def blocked_audit(*args, **kwargs):
            if audit and not kwargs.get("late", False):
                return pause(lambda: record_stop_proofs(*args, **kwargs))
            return record_stop_proofs(*args, **kwargs)

        class RealStops(Engine):
            def do_POST(self):
                if self.path == ROOT + f"/containers/{ingress.id}/exec":
                    body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress.id, "exec_create: " + " ".join(body["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                exact = self.path.split("/")[3]
                assert exact in targets and self.path.endswith("/stop?t=1")
                confirmations.append(exact)
                fixture.stopped.add(exact)
                if event_only:
                    on_wire.wait()
                    self.event(exact, "stop")
                    # All intended wire STOPs and the three independent
                    # durable receipts precede any lost HTTP. Otherwise
                    # early cancellation may legally prevent an operation
                    # this stalled-disk scenario is meant to exercise.
                    assert stalled.wait(2)
                    assert peers_durable.wait(2)
                    self.close_connection = True
                    return
                return self.reply(204)

        with Client(str(endpoint), RealStops) as engine:
            engine.channel = queue.Queue()
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            fixture.arm_stops = docker.arm_stops
            failures = queue.Queue()
            begin = now()

            def owner():
                try:
                    self.capture()
                except Exception as exc:
                    failures.put(exc)

            capture = threading.Thread(target=owner, daemon=True)
            try:
                with (patch("runtime_capture.time.monotonic_ns", side_effect=now),
                      patch("recovery_evidence.os.fsync", side_effect=blocked_fsync),
                      patch.object(Evidence, "stop_done", persisted),
                      patch("runtime_capture.record_stop_proofs", side_effect=blocked_audit)):
                    capture.start()
                    try:
                        self.assertTrue(stalled.wait(3))
                        self.assertTrue(first_start.wait(2.5), "disk wait held every peer past its START window")
                        self.assertCountEqual(confirmations, targets)
                        self.assertLess(observed_started[0][0] - begin, 120 * NS)
                        self.assertFalse(observed_started[0][1], "the first return must not wait for disk")
                        if not release_on_first_start:
                            capture.join(3)
                            self.assertFalse(capture.is_alive())
                            self.assertFalse(disk_done.is_set(), "receipt still pending when owner returns")
                    finally:
                        if not first_start.is_set():
                            expired.set()  # model the old owner only resuming after its START window
                        release.set()
                        capture.join(3)
                        if stalled.is_set():
                            self.assertTrue(disk_done.wait(3))
            finally:
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)
        self.assertFalse(capture.is_alive())
        error = failures.get_nowait()
        self.assertIsInstance(error, CaptureError)
        self.assertNotIn("capture", fixture.events)
        if audit:
            self.assertEqual(fixture.start_calls, [set(targets)])
            self.assertEqual(self.phase(), "recovering")
        elif release_on_first_start:
            self.assertEqual(fixture.start_calls, [set(other), {target}])
            self.assertEqual(self.phase(), "watchdog_restored")
        else:
            self.assertEqual(fixture.start_calls, [set(other)])
            self.assertEqual(fixture.stopped, {target})
            self.assertEqual(self.phase(), "stopping")
            with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            # A separately durable late receipt can later authorize manual
            # recovery, but cannot cause any new Docker action by itself.
            bank = Evidence(self.state, IDENTIFIER)
            self.assertEqual(bank.stop_state(target), "settled")
            self.assertEqual(bank.start_state(target), "unsent")
            self.assertTrue(all(bank.start_state(peer) == "settled" for peer in other))

    def test_post_stop_inode_exhaustion_does_not_prevent_original_writer_start(self):
        real_transition = Docker("/bin/false", self.root / "socket", self.plan.project,
                                 self.plan.database, "unused", "unused", "172.20.0.0/24", 32)
        open_actual = os.open
        original_stop = self.wh.stop
        full = False
        rejected = []

        def no_new_inodes(path, flags, *args, **kwargs):
            if full and flags & os.O_CREAT:
                rejected.append(path)
                raise OSError(errno.ENOSPC, "simulated no inodes after STOP")
            return open_actual(path, flags, *args, **kwargs)

        def stop(*args):
            nonlocal full
            proofs = original_stop(*args)
            self.assertEqual(len(tuple(self.state.glob(f"{IDENTIFIER}.*.evidence"))), RECOVERY_SLOTS)
            # Positive exact STOP results are known to the live owner; their
            # original reserved slots already exist before the disk fills.
            full = True
            for proof in proofs:
                self.wh.evidence.stop_intent(proof.target)
                self.wh.evidence.stop_done(proof)
            return proofs

        def popen(argv, **kwargs):
            self.assertEqual(argv[-2], "start")
            self.wh.stopped.remove(argv[-1])
            process = MagicMock()
            process.wait.return_value = 0
            return process

        with (patch.object(self.wh, "stop", side_effect=stop),
              patch.object(self.wh, "start", side_effect=real_transition.start),
              patch("runtime_capture.os.open", side_effect=no_new_inodes),
              patch("runtime_capture.subprocess.Popen", side_effect=popen) as launch,
              self.assertRaisesRegex(CaptureRuntimeError, "durable Docker STOP proof is missing")):
            self.capture()
        self.assertTrue(rejected)  # real post-STOP file creation hit ENOSPC
        self.assertEqual(launch.call_count, 4)
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.wh.events.count("all-four-ready"), 2)
        self.assertNotEqual(self.phase(), "confirmed")
        evidence = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(evidence.start_state(target) == "settled" for target in self.wh.original))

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

        absent = run(PG_VERIFY_SETTLED, gate)
        self.assertNotEqual(absent.returncode, 0)
        self.assertEqual(absent.stdout, b"")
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
        marker = run(PG_VERIFY_SETTLED, gate)
        self.assertEqual((marker.returncode, marker.stdout), (0, f"settled:{gate}\n".encode()))
        duplicate = run(PG_CREATE_GATE, gate)
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertFalse(gate.exists())
        marker_path = gate.with_suffix(".settled")
        marker_path.rmdir()
        marker_path.symlink_to(self.root, target_is_directory=True)
        invalid_marker = run(PG_VERIFY_SETTLED, gate)
        self.assertNotEqual(invalid_marker.returncode, 0)
        self.assertEqual(invalid_marker.stdout, b"")
        self.assertFalse(queried.exists())
        self.assertEqual(run(PG_REVOKE_GATE, gate).stdout, f"revoked:{gate}\n".encode())
        self.assertTrue(gate.with_suffix(".revoked").is_dir())
        self.assertNotEqual(run(PG_CREATE_GATE, gate).returncode, 0)
        self.assertEqual(run(PG_CLEAR_GATE_WITNESSES, gate).returncode, 0)
        self.assertEqual(run(PG_REVOKE_GATE, gate).stdout, f"not-revoked:{gate}\n".encode())

        second_gate = self.root / "private-gate-second"
        self.assertEqual(run(PG_CREATE_GATE, second_gate).returncode, 0)
        foreign = second_gate.with_suffix(".revoked")
        foreign.symlink_to(self.root, target_is_directory=True)
        self.assertEqual(run(PG_REVOKE_GATE, second_gate).stdout, f"not-revoked:{second_gate}\n".encode())
        self.assertTrue(second_gate.is_dir())
        foreign.unlink()
        stale = run(DUMP_SCRIPT, "tiding_lab_review", "2", second_gate, GENERATION.inside)
        self.assertEqual(stale.returncode, 78)
        self.assertTrue(second_gate.is_dir())
        self.assertFalse(queried.exists())
        admitted = run(DUMP_SCRIPT, "tiding_lab_review", "2", second_gate, inside)
        self.assertEqual(admitted.returncode, 0)
        self.assertTrue(queried.exists())
        self.assertEqual(run(PG_REVOKE_GATE, second_gate).stdout, f"not-revoked:{second_gate}\n".encode())

    def test_readonly_revocation_witness_rejects_live_gate_and_invalid_witness(self):
        gate = self.root / "private-gate"
        witness = gate.with_suffix(".revoked")

        def verify():
            return subprocess.run(("/bin/sh", "-ec", PG_VERIFY_REVOKED, "gate", str(gate)),
                                  capture_output=True, check=False)

        def absent():
            result = verify()
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")

        absent()  # neither gate nor witness
        gate.mkdir()
        absent()  # live admission: verification must never rename it
        self.assertTrue(gate.is_dir())
        witness.mkdir()
        absent()  # even an owned witness cannot overrule an existing gate
        self.assertTrue(gate.is_dir())
        gate.rmdir()
        result = verify()
        self.assertEqual((result.returncode, result.stdout), (0, f"revoked:{gate}\n".encode()))
        self.assertTrue(witness.is_dir())
        gate.symlink_to(self.root / "does-not-exist")
        absent()  # broken symlinks are not positive absence
        self.assertTrue(gate.is_symlink())
        gate.unlink()
        witness.rmdir()
        witness.write_text("not a directory")
        absent()
        witness.unlink()
        witness.symlink_to(self.root, target_is_directory=True)
        absent()
        self.assertTrue(witness.is_symlink())
        witness.unlink()
        if os.geteuid() == 0:
            witness.mkdir()
            os.chown(witness, 65534, 65534)
            absent()  # foreign-owned directory is not an authoritative witness
            witness.rmdir()

    def test_readonly_revocation_probe_pins_exact_gate_and_response(self):
        d = Docker("/bin/false", self.root / "socket", self.plan.project, self.plan.database,
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        deadline = time.monotonic_ns() + 2 * NS
        with patch.object(d, "read", return_value="revoked:" + PG_GATE) as read:
            self.assertTrue(d.postgres_gate_revoked(pg, PG_GATE, deadline))
            read.assert_called_once_with("exec", pg.id, "/bin/sh", "-ec", PG_VERIFY_REVOKED,
                                         "gate", PG_GATE, deadline=deadline)
        with patch.object(d, "read", return_value="revoked:" + PG_GATE + "x"):
            self.assertFalse(d.postgres_gate_revoked(pg, PG_GATE, deadline))
        with patch.object(d, "read", side_effect=OSError(errno.EIO, "unverified witness")):
            self.assertFalse(d.postgres_gate_revoked(pg, PG_GATE, deadline))
        with patch.object(d, "read") as read:
            with self.assertRaisesRegex(CaptureRuntimeError, "invalid PostgreSQL backup admission path"):
                d.postgres_gate_revoked(pg, "/tmp/foreign", deadline)
            read.assert_not_called()

    def test_opener_requires_real_revoke_probe_before_distinct_reader_admission(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        scope = "/tmp/.tiding-backup-pg-"
        paths = (scope + "1" * 32, scope + "2" * 32)
        now = time.monotonic_ns()

        with (patch("runtime_capture.secrets.token_hex", side_effect=("1" * 32, "2" * 32)),
              patch.object(d, "read", side_effect=[
                  "opened:" + paths[0], "revoked:" + paths[0], "", "opened:" + paths[1],
              ]) as read):
            self.assertEqual(d.open_postgres_gate(pg, now + 5 * NS), paths[1])
            self.assertEqual([(call.args[1], call.args[4], call.args[6]) for call in read.call_args_list],
                             [(pg.id, PG_CREATE_GATE, paths[0]), (pg.id, PG_REVOKE_GATE, paths[0]),
                              (pg.id, PG_CLEAR_GATE_WITNESSES, paths[0]), (pg.id, PG_CREATE_GATE, paths[1])])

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

        def lost_upgrade(target, _deadline, _event_deadline, _consume, reconcile, **_):
            return reconcile(target, time.monotonic_ns() + 50_000_000), False

        for revoked in (True, False, None):
            with self.subTest(revoked=revoked):
                now = time.monotonic_ns()
                with (patch.object(d, "revoke_postgres_gate", return_value=revoked) as revoke,
                      patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
                      patch("runtime_capture.PostgresReader.stream", side_effect=lost_upgrade),
                      patch("runtime_capture.ArchiveReader.prepare", return_value=None)):
                    self.assertEqual(CaptureOutcome(revoked is True, False, revoked is True), d.capture(
                        pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS,
                        None, postgres_gate=PG_GATE, postgres_generation=GENERATION,
                    ))
                self.assertEqual(revoke.call_args.args[:2], (pg, PG_GATE))
                (self.plan.staging_dir / "postgres.dump").unlink()

    def test_live_pg_done_witness_recovers_after_reply_and_event_loss(self):
        self.assert_live_pg_done_witness()

    def test_live_pg_without_done_witness_stays_fenced_after_reply_and_event_loss(self):
        self.assert_live_pg_done_witness(missing_witness=True)

    def test_live_pg_done_witness_does_not_settle_unknown_archive(self):
        self.assert_live_pg_done_witness(unknown_archive=True)

    def test_stalled_pg_reader_receipt_does_not_hold_writers(self):
        self.assert_live_pg_done_witness(stalled_receipt="postgres")

    def test_stalled_archive_reader_receipt_keeps_helper_but_does_not_hold_writers(self):
        self.assert_live_pg_done_witness(stalled_receipt="archive")

    def assert_live_pg_done_witness(self, *, missing_witness=False, unknown_archive=False, stalled_receipt=None):
        import queue

        from test_postgres_reader import Engine, ROOT, Server, packet

        self.plan = replace(self.plan, budget_ns=8 * NS, restart_reserve_ns=2 * NS)
        fixture = self.wh
        postgres = fixture.rows["postgres"][0]
        self.wh.postgres_generation = lambda _row, _deadline: replace(
            GENERATION, inside=subprocess.check_output(
                ("/bin/sh", "-ec", INSIDE_PROBE), text=True, timeout=2).strip())
        endpoint = self.root / "engine.sock"
        gate = self.root / Path(PG_GATE).name
        witness = gate.with_suffix(".settled")
        dump_ran = self.root / "dump-ran"
        ready_log = self.root / "pg-gate-probes"
        stalled, release, disk_done, first_start, expired = (threading.Event() for _ in range(5))
        real_clock, fsync = time.monotonic_ns, os.fsync
        original_start = fixture.start

        def now():
            return real_clock() + (10 * NS if expired.is_set() else 0)

        def observed_start(rows, *, deadline, evidence=None, admission=None):
            if stalled_receipt:
                self.assertTrue(stalled.is_set())
                self.assertFalse(release.is_set())
                self.assertLess(now() - begun, self.plan.budget_ns)
                other = "archive" if stalled_receipt == "postgres" else "postgres"
                self.assertEqual(evidence.reader_state(other)[0], "settled")
            returned = original_start(rows, deadline=deadline)
            first_start.set()
            return returned

        def block_reader_fsync(fd):
            name = os.readlink(f"/proc/self/fd/{fd}")
            if (name.endswith(f".{stalled_receipt}-reader-done.evidence")
                    and os.pread(fd, 1, 0) != bytes(1) and not disk_done.is_set()):
                stalled.set()
                if not release.wait(5):
                    raise OSError("test never released reader receipt")
                try:
                    return fsync(fd)
                finally:
                    disk_done.set()
            return fsync(fd)

        helper = "d" * 64
        exec_id = "e" * 64
        direct = self.local_timeout_driver()
        dump = self.root / "pg_dump"
        dump.write_text('#!/bin/sh\n: > "$TEST_MARKER"\nprintf "dummy dump"\n')
        dump.chmod(0o700)
        env = os.environ | {"PATH": str(self.root) + ":/usr/bin:/bin", "POSTGRES_DB": self.plan.database,
                            "POSTGRES_USER": "postgres", "TEST_MARKER": str(dump_ran)}
        subprocess.run(("/bin/sh", "-ec", PG_CREATE_GATE, "gate", str(gate)),
                       env=env, capture_output=True, check=True, timeout=2)

        class LostReply(Engine):
            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                self.server.requests.append(self.path)
                if self.path.startswith(ROOT + "/containers/create?"):
                    if unknown_archive or stalled_receipt:
                        return self.reply(201, json.dumps({"Id": helper}).encode())
                    return self.reply(409, b'{"message":"archive unavailable"}')
                if self.path == ROOT + f"/containers/{postgres.id}/exec":
                    command = json.loads(raw)["Cmd"]
                    assert command[:4] == ["/bin/sh", "-ec", DUMP_SCRIPT, "dump"]
                    assert command[6] == PG_GATE
                    command[2] = command[2].replace("/bin/busybox", str(direct))
                    command[6] = str(gate)
                    self.server.command = command
                    return self.reply(201, json.dumps({"Id": exec_id}).encode())
                assert self.path == ROOT + f"/exec/{exec_id}/start"
                assert fixture.stopped == set(fixture.original)
                assert self.headers["Upgrade"] == "tcp"
                report = subprocess.run(self.server.command, env=env, capture_output=True,
                                        check=True, timeout=2)
                assert report.stdout == b"dummy dump" and report.stderr == SETTLED
                if missing_witness:
                    witness.rmdir()
                if stalled_receipt:
                    self.send_response(101)
                    self.send_header("Connection", "Upgrade")
                    self.send_header("Upgrade", "tcp")
                    self.send_header("Content-Type", "application/vnd.docker.multiplexed-stream")
                    self.end_headers()
                    self.wfile.write(packet(1, report.stdout) + packet(2, report.stderr))
                # The normal variants lose 101, data and the terminal event.
                self.close_connection = True

            def do_DELETE(self):
                self.server.requests.append(self.path)
                assert self.path == ROOT + f"/containers/{helper}?force=true&v=true"
                if stalled_receipt:
                    assert stalled_receipt != "archive" or release.is_set(), (
                        "do not remove a helper with pending archive proof")
                    return self.reply(204)
                return self.reply(404, b'{"message":"no removal receipt"}')

            def do_GET(self):
                self.server.requests.append(self.path)
                if stalled_receipt and self.path == ROOT + f"/exec/{exec_id}/json":
                    return self.reply(200, json.dumps({"ID": exec_id, "ContainerID": postgres.id,
                                                       "Running": False, "ExitCode": 0}).encode())
                self.reply(500)

        docker_cli = self.root / "fixture-docker"
        docker_cli.write_text(f'''#!/usr/bin/env python3
from pathlib import Path
import subprocess
import sys
assert sys.argv[1:3] == ["--host", "unix://" + {str(endpoint)!r}]
args = sys.argv[3:]
if args == ["start", "--attach", {helper!r}]:
    if {bool(stalled_receipt)!r}:
        sys.stdout.buffer.write(b"dummy archive")
        sys.stderr.buffer.write({SETTLED!r})
        sys.exit(0)
    sys.exit(2)
assert args[:4] == ["exec", {postgres.id!r}, "/bin/sh", "-ec"] and args[6] == {PG_GATE!r}
shell = args[4]
assert shell in ({PG_REVOKE_GATE!r}, {PG_VERIFY_SETTLED!r})
with Path({str(ready_log)!r}).open("a") as log:
    print("settled" if shell == {PG_VERIFY_SETTLED!r} else "revoke", file=log)
report = subprocess.run([*args[2:6], {str(gate)!r}], capture_output=True, check=False)
sys.stdout.buffer.write(report.stdout.replace({str(gate).encode()!r}, {PG_GATE.encode()!r}))
sys.exit(report.returncode)
''')
        docker_cli.chmod(0o700)
        restore = self.root / "fixture-pg-restore"
        restore.write_text('#!/bin/sh\n[ "$1" = --version ] && printf "pg_restore (PostgreSQL) 18.7\\n"\n')
        restore.chmod(0o700)
        d = Docker(docker_cli, endpoint, self.plan.project, self.plan.database,
                   "unused", self.plan.attachment_volume, "172.20.0.0/24", 32)
        fixture.capture = d.capture
        fixture.start = observed_start

        def run_owner():
            return take_snapshot(fixture, self.plan, lambda *_: ({"app_sha": APP}, self.expected_schemas),
                                 {name: IMAGE for name in INVENTORY}, min_free=1, grace=1, peer=None,
                                 preflight_release=lambda: True, deadline_notice=lambda: None,
                                 restore_tool=restore)

        with Server(str(endpoint), LostReply) as server:
            server.requests = []
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            thread.start()
            try:
                # The test constrains elapsed time for the negative branch;
                # the production proof boundary and ordering still run.
                if stalled_receipt:
                    errors = queue.Queue()

                    def owner():
                        try:
                            run_owner()
                        except Exception as exc:
                            errors.put(exc)

                    capture = threading.Thread(target=owner, daemon=True)
                    begun = now()
                    with (patch("runtime_capture.time.monotonic_ns", side_effect=now),
                          patch("recovery_evidence.os.fsync", side_effect=block_reader_fsync)):
                        capture.start()
                        try:
                            self.assertTrue(stalled.wait(3))
                            self.assertTrue(first_start.wait(2.5), "reader receipt blocked safe writer START")
                            capture.join(3)
                            self.assertFalse(capture.is_alive(), "receipt still pending when owner returns")
                            self.assertFalse(disk_done.is_set())
                            self.assertIn("durable reader proof is missing", str(errors.get_nowait()))
                            self.assertEqual(self.phase(), "recovering")
                            self.assertTrue(self.plan.staging_dir.is_dir())
                            with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
                                with self.assertRaises(CaptureError):
                                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
                        finally:
                            if not first_start.is_set():
                                expired.set()
                            release.set()
                            capture.join(3)
                            if stalled.is_set():
                                self.assertTrue(disk_done.wait(3))
                else:
                    with (patch("runtime_capture.EMERGENCY_RECOVERY_NS", 2 * NS),
                          self.assertRaisesRegex(CaptureRuntimeError, "authorized point")):
                        run_owner()
                self.assertEqual(server.requests.count(ROOT + f"/exec/{exec_id}/start"), 1)
                if unknown_archive:
                    self.assertIn(ROOT + f"/containers/{helper}?force=true&v=true", server.requests)
            finally:
                server.shutdown()
                thread.join(2)
        self.assertTrue(dump_ran.exists())
        self.assertFalse(gate.exists())
        self.assertEqual(witness.exists(), not missing_witness)
        bank = Evidence(self.state, IDENTIFIER)
        if stalled_receipt:
            self.assertEqual(bank.reader_state("postgres"), ("settled", exec_id))
            self.assertEqual(bank.reader_state("archive"), ("settled", helper))
            self.assertEqual(fixture.start_calls, [set(fixture.original)])
            self.assertFalse(fixture.stopped)
            return
        self.assertIn("settled", ready_log.read_text().splitlines())
        self.assertEqual(bank.reader_state("postgres"), ("unknown" if missing_witness else "settled", exec_id))
        self.assertEqual(bank.reader_state("archive"), ("unknown", helper) if unknown_archive else ("unsent", None))
        blocked = missing_witness or unknown_archive
        self.assertEqual(fixture.start_calls, [] if blocked else [set(fixture.original)])
        self.assertEqual(fixture.stopped, set(fixture.original) if blocked else set())
        self.assertEqual(self.phase(), "capturing" if blocked else "watchdog_restored")
        self.assertEqual(self.plan.staging_dir.exists(), blocked)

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

        def lost_upgrade(target, _deadline, _event_deadline, _consume, reconcile, **_):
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

        def completed_child(_target, _deadline, _event_deadline, consume, _reconcile, **_):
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

        def lost_upgrade(target, drain_until, proof_until, consume, reconcile, **_):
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

    def test_event_loss_retains_late_complete_http_204_and_restores_all_writers(self):
        self.assert_http_after_event_loss(status=204)

    def test_event_loss_retains_late_keepalive_http_204_and_restores_all_writers(self):
        self.assert_http_after_event_loss(status=204, close_connection=False)

    def test_event_loss_retains_late_complete_http_500_without_granting_start(self):
        self.assert_http_after_event_loss(status=500)

    def test_incomplete_http_204_headers_do_not_authorize_writer_start(self):
        self.assert_http_after_event_loss(status=204, truncated=b"HTTP/1.1 204 No Content\r\n"
                                          b"Content-Length: 0\r\n")

    def test_absent_http_500_body_does_not_authorize_writer_start(self):
        self.assert_http_after_event_loss(status=500, truncated=b"HTTP/1.1 500 Error\r\n"
                                          b"Content-Length: 3\r\n\r\n")

    def assert_http_after_event_loss(self, *, status, close_connection=True, truncated=None):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # The real capture plan uses a 10 s STOP request window here,
        # followed by a longer proof window. HTTPConnection socket timeouts
        # are per I/O operation: a slowly delivered response or body can
        # legitimately finish in the latter interval.
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        delayed = targets[0]
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        owners, deadlines, posts, wire_completed = [], [], [], []
        seen_http, sent = threading.Event(), threading.Event()

        class SlowResponse(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                target = self.path.split("/")[3]
                assert target in targets and self.path.endswith("/stop?t=1")
                posts.append(target)
                fixture.stopped.add(target)
                submitted.wait(timeout=4)
                if target != delayed:
                    return self.reply(204)
                if truncated is not None:
                    self.close_connection = True
                    self.wfile.write(truncated)
                    self.wfile.flush()
                    sent.set()
                    return
                if status == 204:
                    self.close_connection = close_connection
                    head = b"HTTP/1.1 204 No Content\r\n"
                    if close_connection:
                        head += b"Connection: close\r\n"
                    pieces = (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n")
                else:
                    # An error is a terminal response, not a clean STOP.
                    # Do not settle it until all Content-Length bytes arrive.
                    head = b"HTTP/1.1 500 Error\r\nContent-Length: 3\r\n\r\n"
                    pieces = (b"x", b"x", b"y")
                self.wfile.write(head)
                self.wfile.flush()
                for piece in pieces:
                    time.sleep(3.55)
                    self.wfile.write(piece)
                    self.wfile.flush()
                wire_completed.append(time.monotonic_ns())
                sent.set()

        with Client(str(endpoint), SlowResponse) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()
            submitted = threading.Barrier(len(targets), action=lambda: engine.channel.put(None))
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                owners.append(owner)
                stop, observe = owner.stop, owner._observe_stop

                def tracked_stop(grace, request_deadline, proof_deadline):
                    deadlines.extend((request_deadline, proof_deadline))
                    return stop(grace, request_deadline, proof_deadline)

                def tracked_observation(proof):
                    observe(proof)
                    if proof.target == delayed and proof.via == "http":
                        seen_http.set()

                owner.stop = tracked_stop
                owner._observe_stop = tracked_observation
                return owner

            fixture.arm_stops = arm
            start = fixture.start

            def durable_start(rows, *, deadline, evidence=None, admission=None):
                attempts = {row.id: evidence.start_intent(row.id) for row in rows}
                done = start(rows, deadline=deadline)
                for row in rows:
                    evidence.start_done(row.id, attempts[row.id])
                return done

            fixture.start = durable_start
            error = None
            try:
                try:
                    self.capture()
                except CaptureRuntimeError as exc:
                    error = exc
                self.assertTrue(sent.wait(3))
                if truncated is None:
                    self.assertTrue(seen_http.wait(2), "the complete late HTTP reply must be observed")
            finally:
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertCountEqual(posts, targets)
        self.assertTrue(owners[0]._fault)
        fresh = Evidence(self.state, IDENTIFIER)
        if truncated is not None:
            self.assertEqual(fresh.stop_state(delayed), "unknown")
            self.assertIsNone(fresh.get("stopped-" + delayed))
            self.assertEqual(fresh.start_state(delayed), "unsent")
            self.assertFalse(seen_http.is_set())
            self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets[1:]))
            self.assertTrue(all(fresh.start_state(target) == "settled" for target in targets[1:]))
            self.assertCountEqual([target for group in fixture.start_calls for target in group], targets[1:])
            self.assertEqual(fixture.stopped, {delayed})
            self.assertEqual(self.phase(), "stopping")
            self.assertNotIn("capture", fixture.events)
            self.assertIsInstance(error, CaptureRuntimeError)
            with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            return
        self.assertLessEqual(deadlines[0], wire_completed[0])
        self.assertLess(wire_completed[0], deadlines[1])
        self.assertEqual(fresh.stop_state(delayed), "settled")
        self.assertEqual(fresh.get("stopped-" + delayed),
                         {"id": delayed, "via": "http", "status": status})
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets))
        expected = targets if status == 204 else targets[1:]
        self.assertTrue(all(fresh.start_state(target) == "settled" for target in expected))
        self.assertFalse(owners[0].evidence_fault)
        self.assertCountEqual([target for group in fixture.start_calls for target in group], expected)
        self.assertEqual(fixture.stopped, set(targets) - set(expected))
        if status == 204:
            self.assertIsNone(error)
            self.assertEqual(self.phase(), "confirmed")
            self.assertIn("capture", fixture.events)
        else:
            self.assertIsInstance(error, CaptureRuntimeError)
            # Final 500 headers exclude capture while its body is
            # still pending. Recovery must retain the later full proof.
            self.assertEqual(fresh.start_state(delayed), "unsent")
            initial = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
            late = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
            self.assertEqual(initial["targets"][0], {"id": delayed, "via": "unresolved", "status": None})
            self.assertEqual(late["targets"][0], {"id": delayed, "via": "http", "status": 500})
            self.assertEqual(self.phase(), "stopping")
            self.assertNotIn("capture", fixture.events)
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            if status == 204:
                reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            else:
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_definitive_stop_error_returns_safe_peers_while_events_still_live(self):
        self.assert_live_event_recovery_after_nonclean_stop(late_event=True)

    def test_definitive_stop_error_never_returns_unknown_writer_without_proof(self):
        self.assert_live_event_recovery_after_nonclean_stop(late_event=False)

    def test_last_early_event_preserves_capture_when_clean_http_arrives_before_cutoff(self):
        self.assert_live_event_and_http_window(mode="early-clean")

    def test_last_early_event_never_extends_capture_cutoff_for_late_clean_http(self):
        self.assert_live_event_and_http_window(mode="early-after-cutoff")

    def test_live_event_after_capture_cutoff_only_grants_late_recovery(self):
        self.assert_live_event_and_http_window(mode="late-event")

    def test_event_and_completed_lost_http_still_recover_without_waiting_for_cutoff(self):
        self.assert_live_event_and_http_window(mode="lost-reply")

    def test_source_disconnect_returns_all_proven_stops_before_clean_http(self):
        self.assert_live_event_and_http_window(mode="source-lost")

    def test_source_disconnect_returns_only_proven_peers_until_late_http(self):
        self.assert_live_event_and_http_window(mode="source-lost-unknown")

    def assert_live_event_and_http_window(self, *, mode):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # The standard 20/5 plan allows valid dribbled HTTP headers after
        # the 10 s dispatch window, but not after the 15 s capture cutoff.
        # A shorter real plan exercises the event-after-cutoff case.
        if mode == "late-event":
            self.plan = replace(self.plan, budget_ns=7 * NS, restart_reserve_ns=4 * NS)
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        delayed = targets[0]
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        stops, starts, grants, event_at, response_at, captures = [], [], [], [], [], []
        deadlines, owners = [], []
        done, halt = threading.Event(), threading.Event()
        event_lock = threading.Lock()
        on_wire = threading.Barrier(len(targets), timeout=4)
        immediate_durable = threading.Event()
        source_lost = mode.startswith("source-lost")
        source_unknown = mode == "source-lost-unknown"
        peer = requester = None
        disconnected_at = []
        source_receipts = set()
        if source_lost:
            peer, requester = socket.socketpair()
            self.addCleanup(peer.close)
            self.addCleanup(requester.close)
        peer_receipts = set()
        receipt_lock = threading.Lock()
        fixture_state = self.state
        original_capture = fixture.capture

        def capture(*args, **kwargs):
            captures.append(time.monotonic_ns())
            return original_capture(*args, **kwargs)

        fixture.capture = capture

        class LiveEvents(Engine):
            def delayed_event(self):
                with event_lock:
                    if not event_at:
                        event_at.append(time.monotonic_ns())
                        self.event(delayed, "stop")

            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                exact = self.path.split("/")[3]
                assert exact in targets
                if self.path.endswith("/start"):
                    fresh = Evidence(fixture_state, IDENTIFIER)
                    grants.append((exact, fresh.stop_state(exact), fresh.start_state(exact)))
                    starts.append((exact, time.monotonic_ns(), owners[0]._fault))
                    halt.set()  # no heartbeat writes after recovery closes Events
                    fixture.stopped.remove(exact)
                    if mode == "late-event" and exact != delayed:
                        # Only after a proven peer's recovery can this
                        # event grant authority for the fourth writer.
                        self.delayed_event()
                    return self.reply(204)
                assert self.path.endswith("/stop?t=1")
                stops.append(exact)
                fixture.stopped.add(exact)
                on_wire.wait()
                if exact != delayed:
                    return self.reply(204)
                if mode != "late-event" and not source_unknown:
                    self.delayed_event()
                if mode == "lost-reply":
                    assert immediate_durable.wait(2)
                    self.close_connection = True
                    self.connection.shutdown(socket.SHUT_RDWR)
                    done.set()
                    return
                self.wfile.write(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n")
                self.wfile.flush()
                self.close_connection = True
                if mode == "early-clean":
                    pieces, delay = (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n"), 3.55
                else:
                    pieces = (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n")
                    delay = .25 if source_lost else 4 if mode == "early-after-cutoff" else 1
                for piece in pieces:
                    time.sleep(delay)
                    if piece == b"\r\n":
                        response_at.append(time.monotonic_ns())
                    self.wfile.write(piece)
                    self.wfile.flush()
                done.set()

        with Client(str(endpoint), LiveEvents) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()

            def heartbeat():
                while not halt.wait(.4):
                    engine.channel.put({"Type": "other"})

            pulse = threading.Thread(target=heartbeat, daemon=True)
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            pulse.start()
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            # Real Docker.start/transition, token receipts and subprocess
            # over AF_UNIX; only the Docker CLI executable is substituted.
            docker.tool = (sys.executable, "-c", """
import http.client, socket, sys
assert sys.argv[1] == "--host" and sys.argv[2].startswith("unix://")
assert sys.argv[3] == "start" and len(sys.argv[4]) == 64
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
    sock.connect(sys.argv[2][7:])
    conn = http.client.HTTPConnection("localhost")
    conn.sock = sock
    conn.request("POST", "/v1.44/containers/" + sys.argv[4] + "/start", body=b"")
    with conn.getresponse() as response:
        response.read()
        sys.exit(0 if response.status == 204 else 1)
""", "--host", "unix://" + str(endpoint))

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                owners.append(owner)
                write = owner._write_stop_receipt

                def persisted(proof):
                    write(proof)
                    with receipt_lock:
                        if source_lost:
                            source_receipts.add(proof.target)
                            expected = targets[1:] if source_unknown else targets
                            if not disconnected_at and set(expected).issubset(source_receipts):
                                disconnected_at.append(time.monotonic_ns())
                                requester.close()
                        if proof.target != delayed:
                            peer_receipts.add(proof.target)
                        if set(targets[1:]).issubset(peer_receipts):
                            immediate_durable.set()

                owner._write_stop_receipt = persisted
                stop = owner.stop

                def tracked(grace, request_deadline, proof_deadline):
                    deadlines.extend((request_deadline, proof_deadline))
                    return stop(grace, request_deadline, proof_deadline)

                owner.stop = tracked
                return owner

            fixture.arm_stops, fixture.start = arm, docker.start
            error = None
            try:
                try:
                    self.capture(peer=peer)
                except CaptureRuntimeError as exc:
                    error = exc
                # The owner has returned and closed Events; finish the
                # fixture's event channel while the late HTTP response
                # may still be completing on its separate socket.
                halt.set()
                pulse.join(1)
                engine.channel.put(None)
                self.assertTrue(done.wait(8))
            finally:
                halt.set()
                pulse.join(1)
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertCountEqual(stops, targets)
        self.assertCountEqual([row[0] for row in starts], targets)
        self.assertCountEqual(grants, [(target, "settled", "unknown") for target in targets])
        self.assertTrue(all(not fault for _, _, fault in starts))
        self.assertEqual(len(event_at), 0 if source_unknown else 1)
        record = json.loads((self.state / (IDENTIFIER + ".json")).read_text())
        cutoff, budget = record["capture_deadline_ns"], record["recovery_deadline_ns"]
        self.assertEqual(deadlines[1], cutoff)
        first_start = min(when for _, when, _ in starts)
        last_start = max(when for _, when, _ in starts)
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(t) == fresh.start_state(t) == "settled" for t in targets))
        self.assertEqual(fresh.get("stopped-" + delayed),
                         {"id": delayed, "via": "http" if source_unknown else "event",
                          "status": 204 if source_unknown else None})
        self.assertFalse(fixture.stopped)
        first_audit = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
        self.assertLess(last_start, budget)
        if mode == "early-clean":
            self.assertLess(event_at[0], deadlines[0])
            self.assertEqual(len(response_at), 1)
            self.assertLess(deadlines[0], response_at[0])
            self.assertLess(response_at[0], cutoff)
            self.assertIsNone(error, "a live event must not discard a possible clean capture")
            self.assertEqual(len(captures), 1)
            self.assertLessEqual(response_at[0], captures[0])
            self.assertLess(captures[0], first_start)
            self.assertEqual(self.phase(), "confirmed")
            self.assertEqual([row["via"] for row in first_audit["targets"]], ["http"] * 4)
        else:
            self.assertIsInstance(error, CaptureRuntimeError)
            self.assertFalse(captures)
            self.assertEqual(self.phase(), "watchdog_restored")
            if source_lost:
                self.assertEqual(len(disconnected_at), 1)
                self.assertEqual(len(response_at), 1)
                self.assertLessEqual(disconnected_at[0], first_start)
                self.assertLess(first_start, response_at[0], "source loss must not wait for clean HTTP")
                self.assertLess(first_start - disconnected_at[0], 500_000_000)
                by_id = {target: when for target, when, _ in starts}
                if source_unknown:
                    self.assertLessEqual(response_at[0], by_id[delayed],
                                         "unknown STOP cannot authorize START before its proof")
                    self.assertEqual([row["via"] for row in first_audit["targets"]],
                                     ["unresolved"] + ["http"] * 3)
                else:
                    self.assertLess(last_start, response_at[0])
                    self.assertEqual([row["via"] for row in first_audit["targets"]],
                                     ["event"] + ["http"] * 3)
            elif mode == "lost-reply":
                self.assertFalse(response_at)
                self.assertLess(last_start, record["armed_at_ns"] + 2 * NS,
                                "irrecoverable lost HTTP must not delay safe recovery")
            else:
                self.assertEqual(len(response_at), 1)
                self.assertLess(cutoff, response_at[0])
                self.assertLessEqual(cutoff, first_start)
                self.assertLess(first_start, cutoff + 600_000_000)
                self.assertLess(last_start, response_at[0], "late HTTP must not delay recovery past cutoff")
                if mode == "early-after-cutoff":
                    self.assertLess(event_at[0], cutoff)
                    self.assertEqual([row["via"] for row in first_audit["targets"]], ["event"] + ["http"] * 3)
                else:
                    self.assertLess(cutoff, event_at[0])
                    by_id = {target: when for target, when, _ in starts}
                    self.assertLess(first_start, event_at[0])
                    self.assertLessEqual(event_at[0], by_id[delayed])
                    self.assertEqual([row["via"] for row in first_audit["targets"]],
                                     ["unresolved"] + ["http"] * 3)
                    late_audit = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
                    self.assertEqual([row["via"] for row in late_audit["targets"]], ["event"] + ["http"] * 3)
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_confirmed_four_stops_recover_after_1_25_second_docker_read_outage(self):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # Drive the normal all-stops-settled path, not overlapping late waves.
        # The Engine fixture speaks HTTP over a private Unix socket, and
        # start/inspect both launch a CLI subprocess. The CLI stand-in makes
        # the ordinary errors/receipts deterministic without a shared Docker.
        fixture = self.wh
        targets = {row.id: row for name in ("auth", "history", "chat") for row in fixture.rows[name]}
        endpoint = self.root / "engine.sock"
        stops, starts, unavailable = [], [], []
        outage = []
        guard = threading.Lock()
        ingress = fixture.rows["ingress"][0].id
        state = self.state
        project = self.plan.project

        class Outage(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                exact = self.path.split("/")[3]
                assert exact in targets
                with guard:
                    if self.path.endswith("/stop?t=1"):
                        assert exact not in fixture.stopped
                        fixture.stopped.add(exact)
                        stops.append(exact)
                    else:
                        assert self.path.endswith("/start") and outage and time.monotonic() >= outage[0]
                        evidence = Evidence(state, IDENTIFIER)
                        assert evidence.stop_state(exact) == "settled" and evidence.start_state(exact) == "unknown"
                        fixture.stopped.remove(exact)
                        starts.append(exact)
                return self.reply(204)

            def do_GET(self):
                if not self.path.endswith("/json"):
                    return super().do_GET()
                exact = self.path.split("/")[3]
                with guard:
                    if len(stops) == len(targets) and not outage:
                        # Inject only after all four HTTP 204 receipts have
                        # durably settled, at the first recovery inspect.
                        # Scheduling/fsync latency cannot consume the fault.
                        evidence = Evidence(state, IDENTIFIER)
                        for target in targets:
                            assert evidence.get("stopped-" + target) == {
                                "id": target, "via": "http", "status": 204}
                            assert evidence.start_state(target) == "unsent"
                        outage.append(time.monotonic() + 1.25)
                    # Hold at least 1.25 s and fail at least two observed
                    # reads even if the host deschedules a retry that long.
                    if outage and (time.monotonic() < outage[0] or len(unavailable) < 2):
                        unavailable.append(exact)
                        return self.reply(503)
                    status = "exited" if exact in fixture.stopped else "running"
                return self.reply(200, [exact, project, targets[exact].service, IMAGE, status, None])

        cli = self.root / "fixture-docker"
        cli.write_text("""#!/usr/bin/python3
import http.client, json, socket, sys
assert sys.argv[1] == "--host" and sys.argv[2].startswith("unix://")
inspect = sys.argv[3:5] == ["container", "inspect"]
ids = sys.argv[7:] if inspect else sys.argv[4:]
assert (inspect or sys.argv[3] == "start") and ids
for target in ids:
    assert len(target) == 64
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(sys.argv[2][7:])
        conn = http.client.HTTPConnection("localhost")
        conn.sock = sock
        conn.request("GET" if inspect else "POST",
                     "/v1.44/containers/" + target + ("/json" if inspect else "/start"), body=b"")
        with conn.getresponse() as response:
            raw = response.read()
            if response.status != (200 if inspect else 204):
                sys.exit(1)
            if inspect:
                print(" ".join(json.dumps(value) for value in json.loads(raw)))
""")
        cli.chmod(0o700)
        restore_tool = self.root / "pg_restore"
        restore_tool.write_text("#!/bin/sh\necho 'pg_restore (PostgreSQL) 18.7'\n")
        restore_tool.chmod(0o700)

        # The generic Engine fixture has a 5 s idle event timeout. A
        # deliberately slow inspect or durable receipt can exceed it; keep
        # Events live for this plan's preflight + recovery and close explicitly.
        event_budget = self.plan.budget_ns / NS + 65  # 30s preflight, 30s emergency, 5s fixture slack

        class LiveEvents(queue.Queue):
            def get(self, block=True, timeout=None):
                return super().get(block, timeout=event_budget if timeout is not None else None)

        with Client(str(endpoint), Outage) as engine:
            engine.chunked_events = True
            engine.channel = LiveEvents()
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker(cli, endpoint, project, self.plan.database, "unused", "unused", "172.20.0.0/24", 32)
            delayed = []

            def inspect(ids, deadline):
                if not delayed and fixture.stopped == set(targets):
                    delayed.append(True)
                    # Reproduce legal host latency greater than the outage.
                    # The next GET must still see the injected failure.
                    time.sleep(1.45)
                return docker.inspect(ids, deadline)

            fixture.arm_stops, fixture.start, fixture.inspect = docker.arm_stops, docker.start, inspect
            try:
                # The first failed read refuses the point; recovery-only
                # repeats exact read until it is safe to start all four.
                with self.assertRaisesRegex(DockerReadUnavailable, "pinned Docker read"):
                    take_snapshot(
                        fixture, self.plan, lambda _rows, _deadline: ({"app_sha": APP}, self.expected_schemas),
                        {name: IMAGE for name in INVENTORY},
                        min_free=1, grace=1, peer=None, preflight_release=lambda: True,
                        deadline_notice=lambda: None, restore_tool=restore_tool,
                    )
            finally:
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)
        self.assertEqual(delayed, [True])
        self.assertGreaterEqual(len(unavailable), 2)
        self.assertCountEqual(stops, targets.keys())
        self.assertCountEqual(starts, targets.keys())
        self.assertFalse(fixture.stopped)
        evidence = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(evidence.start_state(target) == evidence.stop_state(target) == "settled"
                            for target in targets))
        self.assertNotIn("capture", fixture.events)
        self.assertEqual(self.phase(), "watchdog_restored")
        self.assertEqual(fixture.events.count("all-four-ready"), 2)
        self.assertFalse(self.plan.staging_dir.exists())

    def test_completed_lost_stop_transport_returns_safe_peers_while_events_live(self):
        self.assert_live_event_recovery_after_nonclean_stop(late_event=True, terminal_error=False)

    def test_completed_lost_stop_transport_never_returns_unknown_writer_without_proof(self):
        self.assert_live_event_recovery_after_nonclean_stop(late_event=False, terminal_error=False)

    def test_transient_inspect_with_permanent_unknown_stop_restores_proven_peers(self):
        self.assert_live_event_recovery_after_nonclean_stop(late_event=False, terminal_error=False,
                                                           inspect_outage=(.35, .65))

    def test_event_eof_with_delayed_stop_http_does_not_end_proven_peers_inspect(self):
        self.assert_live_event_recovery_after_nonclean_stop(late_event=False, terminal_error=False,
                                                           inspect_outage=(1.1, .15), slow_proof=True)

    def assert_live_event_recovery_after_nonclean_stop(self, *, late_event, terminal_error=True,
                                                     inspect_outage=None, slow_proof=False):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # Actual short capture plan: the initial cutoff is 3 s. There is
        # no viable snapshot after the exact STOP transport completed
        # without clean HTTP (with or without another definitive HTTP500),
        # even while live Events can still prove its eventual completion.
        self.plan = replace(self.plan, budget_ns=7 * NS, restart_reserve_ns=4 * NS)
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        unknown, nonclean, *_ = targets
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        stops, starts, grants, owners = [], [], [], []
        first_start = threading.Event()
        clean_peers_durable, terminal_peers_durable = threading.Event(), threading.Event()
        durable_peers = set()
        receipt_lock = threading.Lock()
        start_lock = threading.Lock()
        outage_until, failed_inspects, scopes = [], [], []
        fixture_state = self.state
        # A complete HTTP500 is terminal handler evidence, not proof the
        # writer is stopped. Cover both actual stopped and still running.
        error_stopped = late_event or not terminal_error

        class LiveEvents(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                exact = self.path.split("/")[3]
                assert exact in targets
                if self.path.endswith("/start"):
                    fresh = Evidence(fixture_state, IDENTIFIER)
                    grants.append((exact, fresh.stop_state(exact), fresh.start_state(exact)))
                    starts.append((exact, time.monotonic_ns(), owners[0]._fault))
                    fixture.stopped.remove(exact)
                    with start_lock:
                        if not first_start.is_set():
                            first_start.set()
                            if late_event:
                                # Keep Events alive to prove the unknown
                                # STOP only AFTER safe recovery has begun.
                                self.event(unknown, "stop")
                            elif not inspect_outage:
                                # A later EOF makes the absent proof
                                # permanently unavailable for this owner.
                                self.server.channel.put(None)
                    return self.reply(204)
                assert self.path.endswith("/stop?t=1")
                stops.append(exact)
                if exact != nonclean or error_stopped:
                    fixture.stopped.add(exact)
                all_stopped.wait(timeout=4)
                if exact == unknown:
                    # This scenario requires the other three receipts
                    # in the initial recovery wave. Pin real durability,
                    # not a race between HTTP response processing threads.
                    assert terminal_peers_durable.wait(2)
                    if inspect_outage:
                        outage_until.append(time.monotonic() + inspect_outage[0])
                        self.server.eof_timer = threading.Timer(inspect_outage[1], self.server.channel.put, args=(None,))
                        self.server.eof_timer.start()
                    self.close_connection = True
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return  # no HTTP or live event until safe START
                if slow_proof and exact == targets[-1]:
                    self.event(exact, "stop")  # independent proof before late HTTP
                    time.sleep(1.7)
                if exact == nonclean and terminal_error:
                    assert clean_peers_durable.wait(2)
                    return self.reply(500, {"message": "definitive test response"})
                return self.reply(204)

        with Client(str(endpoint), LiveEvents) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()
            all_stopped = threading.Barrier(len(targets))
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            # Actual Docker.start/transition, token receipts and subprocess
            # over AF_UNIX; only the Docker CLI executable is substituted.
            docker.tool = (sys.executable, "-c", """
import http.client, socket, sys
assert sys.argv[1] == "--host" and sys.argv[2].startswith("unix://")
assert sys.argv[3] == "start" and len(sys.argv[4]) == 64
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
    sock.connect(sys.argv[2][7:])
    conn = http.client.HTTPConnection("localhost")
    conn.sock = sock
    conn.request("POST", "/v1.44/containers/" + sys.argv[4] + "/start", body=b"")
    with conn.getresponse() as response:
        response.read()
        sys.exit(0 if response.status == 204 else 1)
""", "--host", "unix://" + str(endpoint))

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                owners.append(owner)
                write = owner._write_stop_receipt

                def persisted(proof):
                    write(proof)
                    with receipt_lock:
                        if proof.target != unknown:
                            durable_peers.add(proof.target)
                        if set(targets[2:]).issubset(durable_peers):
                            clean_peers_durable.set()
                        if set(targets[1:]).issubset(durable_peers):
                            terminal_peers_durable.set()

                owner._write_stop_receipt = persisted
                return owner

            normal_inspect = fixture.inspect

            def inspect(ids, deadline):
                scopes.append(tuple(ids))
                if outage_until and time.monotonic() < outage_until[0]:
                    failed_inspects.append(tuple(ids))
                    with patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess([], 1, b"")):
                        return docker.inspect(ids, deadline)  # actual nonzero CLI read
                return normal_inspect(ids, deadline)

            fixture.arm_stops, fixture.start, fixture.inspect = arm, docker.start, inspect
            try:
                with self.assertRaisesRegex(CaptureRuntimeError, "not ready" if late_event and terminal_error else "unconfirmed daemon STOP"):
                    self.capture()
            finally:
                if inspect_outage and hasattr(engine, "eof_timer"):
                    engine.eof_timer.join(2)
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertCountEqual(stops, targets)
        if inspect_outage:
            self.assertTrue(failed_inspects)
            self.assertTrue(all(set(ids) == set(targets[1:]) for ids in scopes))
        expected = tuple(target for target in targets
                         if (target != unknown or late_event) and (target != nonclean or not terminal_error))
        self.assertEqual(len(starts), len(expected))
        first = min(starts, key=lambda row: row[1])
        record = json.loads((self.state / (IDENTIFIER + ".json")).read_text())
        if not inspect_outage:
            self.assertFalse(first[2], "safe START depended on loss of the live Events channel")
        self.assertLess(first[1], record["capture_deadline_ns"] - NS,
                        "safe START waited until cutoff although capture was already impossible")
        self.assertCountEqual([row[0] for row in starts], expected)
        self.assertCountEqual(grants, [(target, "settled", "unknown") for target in expected])
        self.assertNotIn("capture", fixture.events)
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertEqual(fresh.get("stopped-" + nonclean),
                         {"id": nonclean, "via": "http", "status": 500 if terminal_error else 204})
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets[1:]))
        self.assertTrue(all(fresh.start_state(target) == "settled" for target in expected))
        first_audit = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
        unknown_via, nonclean_via, *peer_vias = [row["via"] for row in first_audit["targets"]]
        self.assertEqual(unknown_via, "unresolved")
        # A final HTTP 500 header can end capture before its terminal receipt
        # reaches the collector. The durable per-ID proof is checked above.
        self.assertIn(nonclean_via, {"http", "unresolved"} if terminal_error else {"http"})
        self.assertEqual(peer_vias, ["http", "event" if slow_proof else "http"])
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            if late_event:
                self.assertEqual(fresh.get("stopped-" + unknown),
                                 {"id": unknown, "via": "event", "status": None})
                late_audit = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
                self.assertEqual([row["via"] for row in late_audit["targets"]],
                                 ["event", "http", "http", "http"])
                if terminal_error:
                    self.assertEqual(fresh.start_state(nonclean), "unsent")
                    self.assertEqual(fixture.stopped, {nonclean})
                    self.assertEqual(self.phase(), "stopping")
                    with self.assertRaises(CaptureError):
                        reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
                else:
                    self.assertFalse(fixture.stopped)
                    self.assertEqual(self.phase(), "watchdog_restored")
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            else:
                self.assertEqual(fresh.stop_state(unknown), "unknown")
                self.assertEqual(fresh.start_state(unknown), "unsent")
                self.assertEqual(fresh.start_state(nonclean), "unsent" if terminal_error else "settled")
                self.assertEqual(fixture.stopped, {unknown})
                self.assertEqual(self.phase(), "stopping")
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_terminal_stop_error_recovers_safe_peers_before_admitted_slow_http(self):
        self.assert_recovery_before_transport_join(mode="late-clean")

    def test_terminal_stop_error_never_starts_admitted_transport_without_proof(self):
        self.assert_recovery_before_transport_join(mode="lost")

    def test_recoverable_active_transport_still_allows_clean_capture(self):
        self.assert_recovery_before_transport_join(mode="all-clean")

    def assert_recovery_before_transport_join(self, *, mode):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # Actual 20/5 capture plan, request deadline 10 s. All four STOP
        # workers crossed admission; the fourth synchronous handler is
        # still active when its siblings have durable terminal responses.
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        delayed, nonclean, *_ = targets
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        stops, starts, grants, owners = [], [], [], []
        response_at, terminal_at = [], []
        safe_receipts, first_start, halt = (threading.Event() for _ in range(3))
        all_on_wire = threading.Barrier(len(targets), timeout=4)
        fixture_state = self.state
        durable = set()
        lock = threading.Lock()
        all_clean = mode == "all-clean"

        class SlowTransport(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                exact = self.path.split("/")[3]
                assert exact in targets
                if self.path.endswith("/start"):
                    fresh = Evidence(fixture_state, IDENTIFIER)
                    grants.append((exact, fresh.stop_state(exact), fresh.start_state(exact)))
                    starts.append((exact, time.monotonic_ns(), owners[0]._fault))
                    fixture.stopped.remove(exact)
                    first_start.set()
                    return self.reply(204)
                assert self.path.endswith("/stop?t=1")
                stops.append(exact)
                fixture.stopped.add(exact)
                all_on_wire.wait()
                if exact == delayed:
                    # On the failure path, a real recovery START releases
                    # the slow handler. Fall back after 2.5 s so the old
                    # unconditional join also completes, making its delay
                    # a non-hanging, independently falsifiable control.
                    if all_clean:
                        time.sleep(.5)
                    else:
                        first_start.wait(2.5)
                        time.sleep(.25)
                    response_at.append(time.monotonic_ns())
                    if mode == "lost":
                        self.close_connection = True
                        self.connection.shutdown(socket.SHUT_RDWR)
                        self.server.channel.put(None)
                        return
                    return self.reply(204)
                if exact == nonclean and not all_clean:
                    assert safe_receipts.wait(3)
                    return self.reply(500, {"message": "definitive test response"})
                return self.reply(204)

        with Client(str(endpoint), SlowTransport) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()

            def heartbeat():
                while not halt.wait(.25):
                    engine.channel.put({"Type": "other"})

            pulse = threading.Thread(target=heartbeat, daemon=True)
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            pulse.start()
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            # Actual Docker.start/transition, token receipts and subprocess
            # over AF_UNIX; only the Docker CLI executable is substituted.
            docker.tool = (sys.executable, "-c", """
import http.client, socket, sys
assert sys.argv[1] == "--host" and sys.argv[2].startswith("unix://")
assert sys.argv[3] == "start" and len(sys.argv[4]) == 64
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
    sock.connect(sys.argv[2][7:])
    conn = http.client.HTTPConnection("localhost")
    conn.sock = sock
    conn.request("POST", "/v1.44/containers/" + sys.argv[4] + "/start", body=b"")
    with conn.getresponse() as response:
        response.read()
        sys.exit(0 if response.status == 204 else 1)
""", "--host", "unix://" + str(endpoint))

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                owners.append(owner)
                write = owner._write_stop_receipt

                def persisted(proof):
                    write(proof)
                    with lock:
                        if proof.clean_stop:
                            durable.add(proof.target)
                        if set(targets[2:]).issubset(durable):
                            safe_receipts.set()
                        if proof.target == nonclean and not all_clean:
                            terminal_at.append(time.monotonic_ns())

                owner._write_stop_receipt = persisted
                return owner

            fixture.arm_stops, fixture.start = arm, docker.start
            error = None
            try:
                try:
                    self.capture()
                except CaptureRuntimeError as exc:
                    error = exc
            finally:
                halt.set()
                pulse.join(1)
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertCountEqual(stops, targets)
        expected = targets if all_clean else targets[2:] if mode == "lost" else (delayed, *targets[2:])
        self.assertCountEqual([row[0] for row in starts], expected)
        self.assertCountEqual(grants, [(target, "settled", "unknown") for target in expected])
        self.assertEqual(len(response_at), 1)
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(t) == fresh.start_state(t) == "settled" for t in expected))
        first = min(starts, key=lambda row: row[1])
        self.assertFalse(first[2])
        record = json.loads((self.state / (IDENTIFIER + ".json")).read_text())
        first_audit = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
        if all_clean:
            self.assertIsNone(error)
            self.assertIn("capture", fixture.events)
            self.assertLess(response_at[0], first[1])
            self.assertEqual(self.phase(), "confirmed")
            self.assertFalse(getattr(owners[0], "_stop_dispatch_closed", False))
        else:
            self.assertIsInstance(error, CaptureRuntimeError)
            self.assertNotIn("capture", fixture.events)
            self.assertLess(first[1], response_at[0], "safe recovery was serialized behind slow STOP")
            self.assertLess(first[1], record["armed_at_ns"] + NS)
            self.assertEqual(len(terminal_at), 1)
            self.assertTrue(owners[0]._stop_dispatch_closed)
            self.assertEqual(first_audit["targets"][0]["via"], "unresolved")
            self.assertEqual(fresh.get("stopped-" + nonclean),
                             {"id": nonclean, "via": "http", "status": 500})
            self.assertEqual(fresh.start_state(nonclean), "unsent")
            self.assertEqual(self.phase(), "stopping")
            if mode == "lost":
                self.assertEqual(fresh.stop_state(delayed), "unknown")
                self.assertEqual(fresh.start_state(delayed), "unsent")
                self.assertEqual(fixture.stopped, {delayed, nonclean})
            else:
                self.assertLess(response_at[0], next(when for exact, when, _ in starts if exact == delayed))
                self.assertEqual(fixture.stopped, {nonclean})
                late = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
                self.assertEqual([row["via"] for row in late["targets"]], ["http"] * 4)
            with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_unadmitted_active_stop_after_eof_returns_safe_peers_before_request_deadline(self):
        self.assert_unadmitted_transport_recovery(mode="fault")

    def test_unadmitted_active_stop_after_request_deadline_returns_safe_peers_with_live_events(self):
        self.assert_unadmitted_transport_recovery(mode="live")

    def test_definitive_error_closes_new_stop_admission_before_request_deadline(self):
        self.assert_unadmitted_transport_recovery(mode="terminal")

    def test_unadmitted_stop_released_before_deadline_still_allows_clean_capture(self):
        self.assert_unadmitted_transport_recovery(mode="all-clean")

    def test_definitive_stop_error_revokes_admission_before_collector_gets_cpu(self):
        self.assert_unadmitted_transport_recovery(mode="terminal", suspend_collector=True)

    def test_clean_stop_preserves_admission_before_collector_gets_cpu(self):
        self.assert_unadmitted_transport_recovery(mode="all-clean", suspend_collector=True)

    def assert_unadmitted_transport_recovery(self, *, mode, suspend_collector=False):
        import queue
        import docker_stop_authority as transport_module

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # Actual 20/5 plan: the dispatch group is bounded at 10 s,
        # capture cutoff is 15 s. One active worker has not crossed
        # exact HTTP admission; its release is tied to safe recovery
        # (or, for the positive case, before the dispatch deadline).
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        delayed = targets[0]
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        release, paused, delayed_done, halt = (threading.Event() for _ in range(4))
        stops, starts, grants, owners, initial, deadline_samples = [], [], [], [], [], []
        before_release = []
        lock = threading.Lock()
        fixture_state = self.state
        all_clean = mode == "all-clean"
        # Deliver the terminal error or EOF only after the other wire
        # operations have genuinely persisted their independent receipts.
        nonclean = targets[1]
        durable_peers = set()
        ready_for_error, full_error_receipt = threading.Event(), threading.Event()
        collector_paused, delayed_receipt = threading.Event(), threading.Event()
        release_state = []

        class DelayedAdmission(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                exact = self.path.split("/")[3]
                assert exact in targets
                if self.path.endswith("/start"):
                    fresh = Evidence(fixture_state, IDENTIFIER)
                    grants.append((exact, fresh.stop_state(exact), fresh.start_state(exact)))
                    with lock:
                        first = not starts
                        starts.append((exact, time.monotonic_ns()))
                        fixture.stopped.remove(exact)
                        if first:
                            halt.set()
                            with owners[0]._changed:
                                before_release.append((
                                    delayed in owners[0]._sent_at,
                                    delayed in owners[0]._stop_workers,
                                    fresh.stop_state(delayed), delayed_done.is_set(),
                                ))
                            release.set()
                    return self.reply(204)
                assert self.path.endswith("/stop?t=1")
                with lock:
                    stops.append(exact)
                    fixture.stopped.add(exact)
                    if len(stops) == 3 and all_clean and not suspend_collector:
                        release.set()
                if suspend_collector and exact == nonclean:
                    assert paused.wait(2)
                    assert collector_paused.wait(2)
                if mode == "terminal" and exact == nonclean:
                    assert ready_for_error.wait(3)
                    return self.reply(500, {"message": "definitive test response"})
                return self.reply(204)

        with Client(str(endpoint), DelayedAdmission) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()

            def heartbeat():
                while not halt.wait(.25):
                    engine.channel.put({"Type": "other"})

            pulse = threading.Thread(target=heartbeat, daemon=True)
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            pulse.start()
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            # Actual Docker.start/transition, token receipts and subprocess
            # over AF_UNIX; only the Docker CLI executable is substituted.
            docker.tool = (sys.executable, "-c", """
import http.client, socket, sys
assert sys.argv[1] == "--host" and sys.argv[2].startswith("unix://")
assert sys.argv[3] == "start" and len(sys.argv[4]) == 64
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
    sock.connect(sys.argv[2][7:])
    conn = http.client.HTTPConnection("localhost")
    conn.sock = sock
    conn.request("POST", "/v1.44/containers/" + sys.argv[4] + "/start", body=b"")
    with conn.getresponse() as response:
        response.read()
        sys.exit(0 if response.status == 204 else 1)
""", "--host", "unix://" + str(endpoint))

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                owners.append(owner)
                stop, transport, reconcile = owner.stop, owner._stop, owner.reconcile
                write_receipt = owner._write_stop_receipt

                def persisted(proof):
                    write_receipt(proof)
                    if proof.target == nonclean and proof.status == 500:
                        full_error_receipt.set()
                    if proof.target == delayed:
                        delayed_receipt.set()
                        return
                    if suspend_collector and proof.target == nonclean:
                        fresh = Evidence(fixture_state, IDENTIFIER)
                        with owner._changed:
                            release_state.append((
                                delayed in owner._sent_at, delayed in owner._stop_workers,
                                fresh.stop_state(delayed), fresh.get("stopped-" + nonclean)["status"],
                                owner._stop_dispatch_closed, owner._fault,
                            ))
                        release.set()
                    with lock:
                        if proof.clean_stop:
                            durable_peers.add(proof.target)
                        if mode == "fault" and durable_peers == set(targets[1:]):
                            halt.set()
                            engine.channel.put(None)
                        elif mode == "terminal" and durable_peers == set(targets[2:]):
                            ready_for_error.set()

                def tracked_stop(grace, request_deadline, proof_deadline):
                    deadline_samples.extend((request_deadline, proof_deadline))
                    return stop(grace, request_deadline, proof_deadline)

                def hold_transport(exact, grace, request_deadline):
                    if exact != delayed:
                        return transport(exact, grace, request_deadline)
                    paused.set()
                    if not release.wait(22):
                        raise AssertionError("test never released transport")
                    try:
                        return transport(exact, grace, request_deadline)
                    finally:
                        delayed_done.set()

                def tracked_reconcile(proofs, deadline, **kwargs):
                    if kwargs.get("for_capture"):
                        with owner._changed:
                            initial.append((time.monotonic_ns(), owner._fault,
                                            delayed in owner._sent_at, delayed in owner._stop_workers))
                            if mode == "terminal" and not suspend_collector:
                                self.assertTrue(owner._stop_dispatch_closed)
                        if mode == "terminal" and not suspend_collector:
                            # Sample the closed gate above without waiting. Only the
                            # initial audit in this case requires the full 500 receipt.
                            self.assertTrue(full_error_receipt.wait(3))
                    return reconcile(proofs, deadline, **kwargs)

                owner.stop, owner._stop, owner.reconcile = tracked_stop, hold_transport, tracked_reconcile
                owner._write_stop_receipt = persisted
                return owner

            fixture.arm_stops, fixture.start = arm, docker.start
            error = None
            dispatch = transport_module.dispatch_when_ready

            def descheduled_collector(*args, **kwargs):
                collect = kwargs.get("await_results")
                if suspend_collector and collect is not None:
                    def collect_later(results):
                        # Delay only the owner/collector, not the actual
                        # transport or receipt workers. The fourth worker
                        # attempts admission after its peer's receipt
                        # became durable, before the owner can close any gate.
                        collector_paused.set()
                        assert delayed_done.wait(3)
                        assert delayed_receipt.wait(2)
                        owner = owners[0]
                        with owner._changed:
                            until = time.monotonic_ns() + 2 * NS
                            while delayed in owner._stop_workers:
                                left = (until - time.monotonic_ns()) / NS
                                assert left > 0
                                owner._changed.wait(left)
                        return collect(results)
                    kwargs["await_results"] = collect_later
                return dispatch(*args, **kwargs)

            try:
                try:
                    with patch.object(transport_module, "dispatch_when_ready", descheduled_collector):
                        self.capture()
                except CaptureRuntimeError as exc:
                    error = exc
                self.assertTrue(delayed_done.wait(2))
            finally:
                release.set()
                halt.set()
                pulse.join(1)
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertTrue(paused.is_set())
        stopped = targets if all_clean else targets[1:]
        expected = targets[2:] if mode == "terminal" else stopped
        self.assertCountEqual(stops, stopped)
        self.assertCountEqual([row[0] for row in starts], expected)
        self.assertCountEqual(grants, [(target, "settled", "unknown") for target in expected])
        self.assertEqual(fixture.stopped, {nonclean} if mode == "terminal" else set())
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(t) == fresh.start_state(t) == "settled" for t in expected))
        first_audit = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
        record = json.loads((self.state / (IDENTIFIER + ".json")).read_text())
        request_deadline, proof_deadline = deadline_samples
        self.assertEqual(proof_deadline, record["capture_deadline_ns"])
        self.assertEqual(len(initial), 1)
        if suspend_collector:
            self.assertEqual(release_state, [(False, True, "unknown", 204 if all_clean else 500,
                                              not all_clean, False)])
        if all_clean:
            self.assertIsNone(error)
            self.assertTrue(initial[0][2], "delayed writer must be genuinely admitted")
            self.assertIn("capture", fixture.events)
            self.assertEqual(self.phase(), "confirmed")
            self.assertEqual([row["via"] for row in first_audit["targets"]], ["http"] * 4)
        else:
            self.assertIsInstance(error, CaptureRuntimeError)
            self.assertNotIn("capture", fixture.events)
            if suspend_collector:
                self.assertEqual(initial[0][1:], (False, False, False))
                self.assertEqual(before_release, [(False, False, "unsent", True)])
            else:
                self.assertEqual(initial[0][1:], (mode == "fault", False, True))
                self.assertEqual(before_release, [(False, True, "unknown", False)],
                                 "capture exclusion must not invent a nondispatch receipt")
            first_start = min(when for _, when in starts)
            if mode == "live":
                self.assertLessEqual(request_deadline, first_start)
                self.assertLess(first_start, request_deadline + 700_000_000,
                                "unadmitted worker delayed recovery past its dispatch deadline")
            else:
                self.assertLess(first_start, request_deadline - 5 * NS,
                                "irrevocable capture failure delayed recovery until dispatch expiry")
                self.assertTrue(owners[0]._stop_dispatch_closed)
            if mode == "terminal":
                self.assertEqual(fresh.get("stopped-" + nonclean),
                                 {"id": nonclean, "via": "http", "status": 500})
                self.assertEqual(fresh.start_state(nonclean), "unsent")
            self.assertLess(first_start, proof_deadline)
            self.assertEqual(fresh.stop_state(delayed), "unsent")
            self.assertEqual(fresh.start_state(delayed), "unsent")
            self.assertEqual(fresh.get("stopped-" + delayed),
                             {"id": delayed, "via": "not-sent", "status": None})
            if suspend_collector:
                self.assertEqual([row["via"] for row in first_audit["targets"]],
                                 ["not-sent"] + ["http"] * 3)
                self.assertFalse((self.state / (IDENTIFIER + ".late.stops")).exists())
            else:
                self.assertEqual([row["via"] for row in first_audit["targets"]],
                                 ["unresolved"] + ["http"] * 3)
                late_audit = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
                self.assertEqual([row["via"] for row in late_audit["targets"]], ["not-sent"] + ["http"] * 3)
            self.assertEqual(self.phase(), "stopping" if mode == "terminal" else "watchdog_restored")
        self.assertEqual(owners[0]._stop_request_deadline, request_deadline)
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            if mode == "terminal":
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            else:
                reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_event_loss_and_permanent_unknown_stop_return_safe_peers_before_proof_deadline(self):
        self.assert_mixed_stop_recovery_waves(late_count=1)

    def test_event_loss_and_two_late_http_proofs_return_each_new_safe_peer(self):
        self.assert_mixed_stop_recovery_waves(late_count=2, short_window=True)

    def assert_mixed_stop_recovery_waves(self, *, late_count, short_window=False):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        unknown = targets[0]
        late = targets[1:late_count + 1]
        immediate = targets[late_count + 1:]
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        release = {target: threading.Event() for target in late}
        posts, waves, deadlines, late_deadlines = [], [], [], []
        immediate_durable = threading.Event()
        peer_receipts = set()
        receipt_lock = threading.Lock()
        shortened_late_by = None
        in_stop = False

        class MixedStops(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                target = self.path.split("/")[3]
                assert target in targets and self.path.endswith("/stop?t=1")
                posts.append(target)
                fixture.stopped.add(target)
                submitted.wait(timeout=4)
                if target == unknown:
                    # Fix the first wave to the genuine independent
                    # receipts rather than a race with lost transport.
                    assert immediate_durable.wait(.5)
                    self.close_connection = True
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return  # daemon action occurred, no independent terminal proof
                if target in immediate:
                    return self.reply(204)
                self.wfile.write(b"HTTP/1.1 204 No Content\r\n")
                self.wfile.flush()
                # Real keep-alive headers remain incomplete until the
                # preceding safe wave has actually been STARTed. Neither
                # the socket timeout nor a positive proof is fabricated.
                for _ in range(90):
                    if release[target].wait(.25):
                        break
                    self.wfile.write(b"X-Pad: ok\r\n")
                    self.wfile.flush()
                else:
                    raise AssertionError("preceding writer recovery did not run")
                self.wfile.write(b"\r\n")
                self.wfile.flush()

        with Client(str(endpoint), MixedStops) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()
            submitted = threading.Barrier(len(targets), action=lambda: engine.channel.put(None))
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                stop, reconcile = owner.stop, owner.reconcile
                write = owner._write_stop_receipt

                def persisted(proof):
                    write(proof)
                    with receipt_lock:
                        if proof.target in immediate:
                            peer_receipts.add(proof.target)
                        if set(immediate).issubset(peer_receipts):
                            immediate_durable.set()

                owner._write_stop_receipt = persisted

                def tracked_stop(grace, request_deadline, proof_deadline):
                    nonlocal in_stop, shortened_late_by
                    if short_window:
                        # Scale only this second fault scenario's time
                        # windows; the real daemon I/O and capture/recovery
                        # orchestration are unchanged. Fix one final bound
                        # rather than granting another budget each wave.
                        now = time.monotonic_ns()
                        request_deadline = min(request_deadline, now + 800_000_000)
                        proof_deadline = min(proof_deadline, now + 1700_000_000)
                        shortened_late_by = now + 4 * NS
                    deadlines.extend((request_deadline, proof_deadline))
                    in_stop = True
                    try:
                        return stop(grace, request_deadline, proof_deadline)
                    finally:
                        in_stop = False

                def tracked_reconcile(proofs, deadline, **kwargs):
                    if not in_stop:
                        late_deadlines.append(deadline)
                        if shortened_late_by is not None:
                            deadline = min(deadline, shortened_late_by)
                    return reconcile(proofs, deadline, **kwargs)

                owner.stop = tracked_stop
                owner.reconcile = tracked_reconcile
                return owner

            fixture.arm_stops = arm
            start = fixture.start

            def durable_start(rows, *, deadline, evidence=None, admission=None):
                ids = tuple(row.id for row in rows)
                waves.append((ids, time.monotonic_ns()))
                attempts = {id_: evidence.start_intent(id_) for id_ in ids}
                done = start(rows, deadline=deadline)
                for id_ in ids:
                    evidence.start_done(id_, attempts[id_])
                if set(ids) == set(immediate):
                    release[late[0]].set()
                elif late_count == 2 and ids == (late[0],):
                    release[late[1]].set()
                return done

            fixture.start = durable_start
            try:
                with self.assertRaisesRegex(CaptureRuntimeError, "unconfirmed daemon STOP"):
                    self.capture()
            finally:
                for gate in release.values():
                    gate.set()
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertCountEqual(posts, targets)
        self.assertEqual([ids for ids, _ in waves], [immediate, *((target,) for target in late)])
        # With one late peer use the actual take_snapshot 10 s request
        # window and 15 s capture cutoff. The first START must not consume
        # the remaining capture window merely because a different STOP
        # is unknown.
        first_start = waves[0][1]
        self.assertLess(first_start, deadlines[1] - (200_000_000 if short_window else NS))
        if short_window:
            self.assertLess(waves[-1][1], shortened_late_by - 300_000_000)
        self.assertEqual(len(late_deadlines), late_count + 1)
        self.assertEqual(len(set(late_deadlines)), 1, "late waves cannot extend the original recovery budget")
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertEqual(fresh.stop_state(unknown), "unknown")
        self.assertEqual(fresh.start_state(unknown), "unsent")
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets[1:]))
        self.assertTrue(all(fresh.start_state(target) == "settled" for target in targets[1:]))
        self.assertEqual(fixture.stopped, {unknown})
        self.assertEqual(self.phase(), "stopping")
        self.assertNotIn("capture", fixture.events)
        initial_audit = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
        late_audit = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
        self.assertEqual([row["via"] for row in initial_audit["targets"]],
                         ["unresolved"] * (late_count + 1) + ["http"] * len(immediate))
        self.assertEqual([row["via"] for row in late_audit["targets"]], ["unresolved", "http", "http", "http"])
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            with self.assertRaises(CaptureError):
                reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_late_stop_proof_after_capture_cutoff_returns_safe_peers_first(self):
        self.assert_stop_proof_relative_to_capture_cutoff(after_cutoff=True)

    def test_all_stop_proofs_before_capture_cutoff_still_allow_capture(self):
        self.assert_stop_proof_relative_to_capture_cutoff(after_cutoff=False)

    def test_late_stop_proof_after_standard_capture_cutoff_returns_safe_peers_first(self):
        self.assert_stop_proof_relative_to_capture_cutoff(after_cutoff=True, standard_budget=True)

    def assert_stop_proof_relative_to_capture_cutoff(self, *, after_cutoff, standard_budget=False):
        import queue

        from runtime_capture import EMERGENCY_RECOVERY_NS
        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # A valid short plan gives a 2 s capture cutoff and 4 s
        # legacy initial proof deadline. Also test the actual 20/5 plan
        # (15 s cutoff, 17.5 s legacy proof deadline). No mock clock.
        if not standard_budget:
            self.plan = replace(self.plan, budget_ns=6 * NS, restart_reserve_ns=4 * NS)
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        delayed = targets[0]
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        posts, wire_completed, waves, deadlines, late_deadlines = [], [], [], [], []
        in_stop = False

        class SlowCompleteStop(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                target = self.path.split("/")[3]
                assert target in targets and self.path.endswith("/stop?t=1")
                posts.append(target)
                fixture.stopped.add(target)
                submitted.wait(timeout=4)
                if target != delayed:
                    return self.reply(204)
                self.wfile.write(b"HTTP/1.1 204 No Content\r\n")
                self.wfile.flush()
                for piece in (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n"):
                    time.sleep(4 if standard_budget else (.8 if after_cutoff else .3))
                    if piece == b"\r\n":
                        wire_completed.append(time.monotonic_ns())
                    self.wfile.write(piece)
                    self.wfile.flush()

        with Client(str(endpoint), SlowCompleteStop) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()
            submitted = threading.Barrier(len(targets), action=lambda: engine.channel.put(None))
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)

            def arm(*args, **kwargs):
                owner = docker.arm_stops(*args, **kwargs)
                stop, reconcile = owner.stop, owner.reconcile

                def tracked_stop(grace, request_deadline, proof_deadline):
                    nonlocal in_stop
                    deadlines.extend((request_deadline, proof_deadline))
                    in_stop = True
                    try:
                        return stop(grace, request_deadline, proof_deadline)
                    finally:
                        in_stop = False

                def tracked_reconcile(proofs, deadline, **kwargs):
                    if not in_stop:
                        late_deadlines.append(deadline)
                    return reconcile(proofs, deadline, **kwargs)

                owner.stop = tracked_stop
                owner.reconcile = tracked_reconcile
                return owner

            fixture.arm_stops = arm
            start = fixture.start

            def durable_start(rows, *, deadline, evidence=None, admission=None):
                ids = tuple(row.id for row in rows)
                waves.append((ids, time.monotonic_ns()))
                tokens = {id_: evidence.start_intent(id_) for id_ in ids}
                done = start(rows, deadline=deadline)
                for id_ in ids:
                    evidence.start_done(id_, tokens[id_])
                return done

            fixture.start = durable_start
            error = None
            try:
                try:
                    self.capture()
                except CaptureRuntimeError as exc:
                    error = exc
            finally:
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        self.assertCountEqual(posts, targets)
        self.assertEqual(len(wire_completed), 1)
        record = json.loads((self.state / (IDENTIFIER + ".json")).read_text())
        cutoff = record["capture_deadline_ns"]
        recovery_deadline = record["recovery_deadline_ns"]
        legacy_proof_until = recovery_deadline - self.plan.restart_reserve_ns // 2
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets))
        self.assertTrue(all(fresh.start_state(target) == "settled" for target in targets))
        self.assertFalse(fixture.stopped)
        if after_cutoff:
            self.assertLess(cutoff, wire_completed[0])
            self.assertLess(wire_completed[0], legacy_proof_until)
            self.assertEqual([ids for ids, _ in waves], [targets[1:], (delayed,)])
            self.assertLessEqual(cutoff, waves[0][1])
            self.assertLess(waves[0][1], wire_completed[0], "do not delay safe peers beyond capture cutoff")
            self.assertLess(waves[0][1], cutoff + 600_000_000)
            self.assertEqual(deadlines[1], cutoff)
            if standard_budget:
                self.assertLess(deadlines[0], cutoff)
            else:
                self.assertEqual(deadlines[0], cutoff)
            self.assertEqual(late_deadlines, [max(legacy_proof_until, recovery_deadline + EMERGENCY_RECOVERY_NS - 5 * NS)])
            self.assertIsInstance(error, CaptureRuntimeError)
            self.assertEqual(self.phase(), "watchdog_restored")
            self.assertNotIn("capture", fixture.events)
            first = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
            final = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
            self.assertEqual([row["via"] for row in first["targets"]], ["unresolved", "http", "http", "http"])
            self.assertEqual([row["via"] for row in final["targets"]], ["http"] * 4)
        else:
            self.assertLess(wire_completed[0], cutoff)
            self.assertEqual([ids for ids, _ in waves], [targets])
            self.assertIsNone(error)
            self.assertEqual(self.phase(), "confirmed")
            self.assertIn("capture", fixture.events)
            self.assertFalse(late_deadlines)
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def test_late_stop_return_does_not_wait_for_prior_slow_start_reply(self):
        self.assert_independent_start_waves(lost_start_reply=False)

    def test_late_stop_return_does_not_wait_for_prior_lost_start_reply(self):
        self.assert_independent_start_waves(lost_start_reply=True)

    def test_late_event_stop_receipt_after_slow_early_start_reply_is_recovered(self):
        self.assert_independent_start_waves(lost_start_reply=False, pending_receipt=True)

    def test_late_stop_return_after_one_local_coordinator_start_failure(self):
        self.assert_independent_start_waves(lost_start_reply=False, coordinator_failures=1)

    def test_late_stop_return_after_two_local_coordinator_start_failures(self):
        self.assert_independent_start_waves(lost_start_reply=False, coordinator_failures=2)

    def test_late_stop_inspect_does_not_wait_for_prior_slow_start_reply(self):
        self.assert_independent_start_waves(lost_start_reply=False, inspect_outage=True)

    def assert_independent_start_waves(self, *, lost_start_reply, pending_receipt=False,
                                       coordinator_failures=0, inspect_outage=False):
        import queue

        from test_docker_stop_authority import Client, Engine, EXEC_ID

        # Real AF_UNIX STOP responses and START subprocesses with genuine
        # token-bound receipts. This 6/4 plan has a 2 s capture cutoff.
        self.plan = replace(self.plan, budget_ns=6 * NS, restart_reserve_ns=4 * NS)
        fixture = self.wh
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        delayed, slow, *_ = targets
        ingress = fixture.rows["ingress"][0].id
        endpoint = self.root / "engine.sock"
        late_started = threading.Event()
        receipt_entered, release_receipt = threading.Event(), threading.Event()
        peers_durable = threading.Event()
        persisted_peers = set()
        receipt_lock = threading.Lock()
        stops, starts, replies, admissions, stop_receipts = [], [], [], [], []
        stop_done, fsync = Evidence.stop_done, os.fsync
        thread_start = threading.Thread.start
        coordinator_attempts, rejected_coordinators = [], []

        def start_coordinator(thread):
            name = getattr(thread._target, "__qualname__", "")
            if name in {"RecoveryStartWaves._launch_worker.<locals>.run",
                        "RecoveryStartWaves._prepare_worker.<locals>.run"}:
                coordinator_attempts.append(thread)
                if len(rejected_coordinators) < coordinator_failures:
                    rejected_coordinators.append(thread)
                    raise RuntimeError("positively local transient coordinator startup failure")
            return thread_start(thread)

        def record_stop(bank, proof):
            stop_done(bank, proof)
            with receipt_lock:
                stop_receipts.append((proof.target, time.monotonic_ns()))
                if proof.target != delayed:
                    persisted_peers.add(proof.target)
                if set(targets[1:]).issubset(persisted_peers):
                    peers_durable.set()

        def blocked_fsync(fd):
            name = os.readlink(f"/proc/self/fd/{fd}")
            if (pending_receipt and name.endswith(f".stopped-{delayed}.evidence")
                    and os.pread(fd, 1, 0) != b"\0"):
                receipt_entered.set()
                if not release_receipt.wait(5):
                    raise OSError("test never released STOP evidence fsync")
            return fsync(fd)

        class MixedReplies(Engine):
            def do_POST(self):
                if self.path.endswith("/exec"):
                    data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.event(ingress, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
                    return self.reply(201, {"Id": EXEC_ID})
                target = self.path.split("/")[3]
                assert target in targets
                if self.path.endswith("/start"):
                    starts.append((target, time.monotonic_ns()))
                    fresh = Evidence(fixture_state, IDENTIFIER)
                    admissions.append((target, fresh.stop_state(target), fresh.start_state(target)))
                    fixture.stopped.remove(target)
                    if target == delayed:
                        late_started.set()
                    if target == slow and pending_receipt:
                        # The fourth STOP is already observed, yet its
                        # actual receipt fsync remains blocked. Only release
                        # it after a slow genuine START response (>1 s
                        # receipt wait) of a different exact writer.
                        assert receipt_entered.wait(1)
                        time.sleep(1.4)
                        replies.append((target, time.monotonic_ns()))
                        self.reply(204)
                        release_receipt.set()
                        return
                    if target == slow:
                        # Give the old serial collector time to miss the
                        # nominal recovery budget, but eventually reply
                        # even on that build. The new collector starts the
                        # late target before this prior reply is available.
                        late_started.wait(4.5)
                        if lost_start_reply:
                            replies.append((target, time.monotonic_ns()))
                            self.close_connection = True
                            self.connection.shutdown(socket.SHUT_RDWR)
                            return
                    replies.append((target, time.monotonic_ns()))
                    return self.reply(204)
                assert self.path.endswith("/stop?t=1")
                stops.append(target)
                fixture.stopped.add(target)
                submitted.wait(timeout=4)
                if pending_receipt:
                    self.event(target, "stop")
                    # All four event observations, including the blocked
                    # fsync and three durable peers, must precede the
                    # first transport completion. Otherwise an earlier
                    # safe START can finish this fault before cutoff.
                    assert receipt_entered.wait(1)
                    assert peers_durable.wait(1)
                    self.close_connection = True
                    return
                if target != delayed:
                    return self.reply(204)
                self.wfile.write(b"HTTP/1.1 204 No Content\r\n")
                self.wfile.flush()
                for part in (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n"):
                    time.sleep(.7)
                    self.wfile.write(part)
                    self.wfile.flush()

        fixture_state = self.state
        with Client(str(endpoint), MixedReplies) as engine:
            engine.chunked_events = True
            engine.channel = queue.Queue()
            submitted = threading.Barrier(len(targets),
                                          action=None if pending_receipt else lambda: engine.channel.put(None))
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            # Replace only the CLI executable with a synthetic HTTP client.
            # Docker.start, transition, subprocess and StartIntent are real.
            docker.tool = (sys.executable, "-c", """
import http.client, socket, sys
assert sys.argv[1] == "--host" and sys.argv[2].startswith("unix://")
assert sys.argv[3] == "start" and len(sys.argv[4]) == 64
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
    sock.connect(sys.argv[2][7:])
    conn = http.client.HTTPConnection("localhost")
    conn.sock = sock
    conn.request("POST", "/v1.44/containers/" + sys.argv[4] + "/start", body=b"")
    with conn.getresponse() as response:
        response.read()
        sys.exit(0 if response.status == 204 else 1)
""", "--host", "unix://" + str(endpoint))
            failed_scopes = []
            if inspect_outage:
                original_inspect = fixture.inspect

                def unavailable_subset(ids, deadline):
                    scope = tuple(ids)
                    if scope == (delayed,) or scope == targets and targets not in failed_scopes:
                        failed_scopes.append(scope)
                        raise DockerReadUnavailable("late peer inspect unavailable")
                    return original_inspect(ids, deadline)

                fixture.inspect = unavailable_subset
            fixture.arm_stops = docker.arm_stops
            fixture.start = docker.start
            try:
                with (patch.object(Evidence, "stop_done", record_stop),
                      patch.object(threading.Thread, "start", start_coordinator),
                      patch("recovery_evidence.os.fsync", side_effect=blocked_fsync),
                      self.assertRaises(CaptureError) as abandoned):
                    self.capture()
            finally:
                late_started.set()
                release_receipt.set()
                engine.channel.put(None)
                engine.shutdown()
                server.join(1)

        if inspect_outage:
            self.assertIn((delayed,), failed_scopes)
            self.assertIn(targets, failed_scopes)
        self.assertEqual(len(rejected_coordinators), coordinator_failures)
        self.assertGreater(len(coordinator_attempts), coordinator_failures)
        self.assertCountEqual(stops, targets)
        self.assertCountEqual([target for target, _ in starts], targets)
        self.assertCountEqual(admissions, [(target, "settled", "unknown") for target in targets])
        self.assertCountEqual([target for target, _ in stop_receipts], targets)
        by_start, by_reply, by_stop = dict(starts), dict(replies), dict(stop_receipts)
        record = json.loads((self.state / (IDENTIFIER + ".json")).read_text())
        self.assertLess(record["capture_deadline_ns"], by_stop[delayed])
        self.assertLessEqual(by_stop[delayed], by_start[delayed])
        self.assertLess(by_start[slow], by_start[delayed])
        if pending_receipt:
            self.assertTrue(receipt_entered.is_set())
            self.assertLess(by_start[slow], by_stop[delayed], "safe START waited for blocked receipt")
            self.assertLessEqual(by_reply[slow], by_stop[delayed])
        else:
            self.assertLess(by_start[delayed], by_reply[slow],
                            "newly proven peer was held behind another START reply")
        self.assertLess(by_start[delayed], record["recovery_deadline_ns"])
        self.assertFalse(fixture.stopped)
        self.assertNotIn("capture", fixture.events)
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets))
        self.assertTrue(all(fresh.start_state(target) == "settled" for target in targets if target != slow))
        initial = json.loads((self.state / (IDENTIFIER + ".stops")).read_text())
        terminal = json.loads((self.state / (IDENTIFIER + ".late.stops")).read_text())
        via = "event" if pending_receipt else "http"
        self.assertEqual([row["via"] for row in initial["targets"]], ["unresolved"] + [via] * 3)
        self.assertEqual([row["via"] for row in terminal["targets"]], [via] * 4)
        with shared_lock(self.plan.shared_lock) as fd, private_directory(self.state) as journal:
            if lost_start_reply:
                from manual_reconcile import reconcile_locked
                self.assertEqual(fresh.start_state(slow), "unknown")
                self.assertIn("daemon START is unresolved", str(abandoned.exception))
                self.assertEqual(self.phase(), "recovering")
                self.assertTrue(self.plan.staging_dir.exists())
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
                # Independent manual owner reads the exact durable journal.
                # All peers are running, but the lost reply cannot be
                # replaced by readiness or a duplicate START.
                with (patch.object(fixture, "start") as resend,
                      self.assertRaisesRegex(CaptureError, "START requests are unresolved")):
                    reconcile_locked(fixture, self.plan, journal, owner_lock_fd=fd)
                resend.assert_not_called()
                self.assertEqual(self.phase(), "recovering")
            else:
                self.assertEqual(fresh.start_state(slow), "settled")
                self.assertIn("unconfirmed daemon STOP", str(abandoned.exception))
                self.assertEqual(self.phase(), "watchdog_restored")
                self.assertFalse(self.plan.staging_dir.exists())
                reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def coordinator_lock_fds(self):
        found = []
        for fd in os.listdir("/proc/self/fd"):
            try:
                if os.readlink(f"/proc/self/fd/{fd}") == str(self.plan.shared_lock):
                    found.append(fd)
            except FileNotFoundError:
                pass  # the descriptor used to list /proc/self/fd
        return found

    def assert_coordinator_reserve_released(self, threads):
        for thread in threads:
            if thread.ident is not None:
                thread.join(2)
                self.assertFalse(thread.is_alive(), "unused or failed reserve worker leaked")
        self.assertFalse(self.coordinator_lock_fds())
        with shared_lock(self.plan.shared_lock):
            pass  # no unused duplicate retains the maintenance lease

    def test_start_coordinator_reserve_is_prearmed_and_released_on_complete_capture(self):
        start = threading.Thread.start
        stop = self.wh.stop
        coordinators = []

        def track(thread):
            if getattr(thread._target, "__qualname__", "") == "RecoveryStartWaves._prepare_worker.<locals>.run":
                coordinators.append(thread)
            start(thread)

        def stop_with_reserve(*args):
            self.assertEqual(len(coordinators), 4, "every coordinator must be prearmed before STOP")
            self.assertTrue(all(thread.is_alive() for thread in coordinators))
            self.assertEqual(len(self.coordinator_lock_fds()), 5)  # owner + four unused slots
            self.assertFalse(self.wh.start_calls)
            return stop(*args)

        with (patch.object(threading.Thread, "start", track),
              patch.object(self.wh, "stop", side_effect=stop_with_reserve)):
            self.capture()
        self.assertEqual(self.phase(), "confirmed")
        self.assertEqual(len(coordinators), 4, "no recovery-time coordinator creation")
        self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
        self.assert_coordinator_reserve_released(coordinators)

    def test_start_coordinator_reserve_persistent_failure_refuses_before_stop(self):
        self.assert_failed_coordinator_reserve(partial_start=False)

    def test_start_coordinator_reserve_partial_start_failure_releases_every_idle_slot(self):
        self.assert_failed_coordinator_reserve(partial_start=True)

    def assert_failed_coordinator_reserve(self, *, partial_start):
        start = threading.Thread.start
        coordinators = []
        def fail(thread):
            if getattr(thread._target, "__qualname__", "") != "RecoveryStartWaves._prepare_worker.<locals>.run":
                return start(thread)
            coordinators.append(thread)
            if partial_start:
                # Two real successes, then four failures *after* actual
                # startup. None of the rejected threads may touch Docker
                # or a recycled duplicate FD, and both idle successes must
                # also be canceled when the reserve cannot be completed.
                start(thread)
                if len(coordinators) <= 2:
                    return
            raise RuntimeError("local coordinator capacity unavailable")

        with (patch.object(threading.Thread, "start", fail),
              self.assertRaisesRegex(CaptureRuntimeError, "START coordinator reserve unavailable before STOP")):
            self.capture()
        self.assertEqual(len(coordinators), 6, "bounded four-slot reserve with two retry attempts")
        self.assertNotIn("stop", self.wh.events)
        self.assertNotIn("capture", self.wh.events)
        self.assertNotIn("open-pg-gate", self.wh.events)
        self.assertFalse(self.wh.start_calls)
        self.assertFalse(self.wh.stopped)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(list(self.state.iterdir()), [])
        self.assert_coordinator_reserve_released(coordinators)

    def test_start_coordinator_reserve_released_after_preflight_exception(self):
        start = threading.Thread.start
        coordinators = []

        def track(thread):
            if getattr(thread._target, "__qualname__", "") == "RecoveryStartWaves._prepare_worker.<locals>.run":
                coordinators.append(thread)
            start(thread)

        with (patch.object(threading.Thread, "start", track),
              patch.object(self.wh, "arm_stops", side_effect=CaptureRuntimeError("test preflight fault")),
              self.assertRaisesRegex(CaptureRuntimeError, "test preflight fault")):
            self.capture()
        self.assertEqual(len(coordinators), 4)
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(list(self.state.iterdir()), [])
        self.assert_coordinator_reserve_released(coordinators)

    def test_start_coordinator_reserve_released_when_source_disconnects_before_stop(self):
        start = threading.Thread.start
        coordinators = []
        peer, requester = socket.socketpair()
        with peer, requester:
            def track(thread):
                if getattr(thread._target, "__qualname__", "") == "RecoveryStartWaves._prepare_worker.<locals>.run":
                    coordinators.append(thread)
                start(thread)
                if len(coordinators) == 4:
                    requester.close()

            with (patch.object(threading.Thread, "start", track),
                  self.assertRaisesRegex(CaptureRuntimeError, "source disconnected while reserving recovery capacity")):
                self.capture(peer=peer)
        self.assertEqual(len(coordinators), 4)
        self.assertNotIn("stop", self.wh.events)
        self.assertNotIn("open-pg-gate", self.wh.events)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(list(self.state.iterdir()), [])
        self.assert_coordinator_reserve_released(coordinators)

    def test_start_coordinator_reserve_preflight_expiry_cancels_all_slots(self):
        from runtime_capture import RecoveryStartWaves

        start = threading.Thread.start
        real_clock = time.monotonic_ns
        coordinators = []

        def track(thread):
            if getattr(thread._target, "__qualname__", "") == "RecoveryStartWaves._prepare_worker.<locals>.run":
                coordinators.append(thread)
            start(thread)

        def clock():
            return real_clock() + (10 * NS if len(coordinators) == 4 else 0)

        with shared_lock(self.plan.shared_lock) as fd:
            evidence = Evidence(self.state, IDENTIFIER, owner_lock_fd=fd)
            waves = RecoveryStartWaves(self.wh, self.plan.project, None, set(), evidence)
            with (patch.object(threading.Thread, "start", track),
                  patch("runtime_capture.time.monotonic_ns", side_effect=clock)):
                self.assertFalse(waves.prepare(4, real_clock() + 5 * NS))
            self.assertFalse(waves.active())
            self.assertEqual(waves.spares, [])
            self.assertEqual(len(self.coordinator_lock_fds()), 1)
        self.assertEqual(len(coordinators), 4)
        self.assertFalse(self.wh.start_calls)
        self.assert_coordinator_reserve_released(coordinators)

    def test_start_coordinator_four_distinct_slots_do_not_dispatch_duplicate(self):
        from runtime_capture import RecoveryStartWaves

        fixture = self.wh
        rows = tuple(row for key in ("auth", "history", "chat") for row in fixture.rows[key])
        targets = tuple(row.id for row in rows)
        fixture.stopped.update(targets)
        attempted = set()
        with shared_lock(self.plan.shared_lock) as fd:
            evidence = Evidence(self.state, IDENTIFIER, owner_lock_fd=fd)
            evidence.reserve(targets)
            waves = RecoveryStartWaves(fixture, self.plan.project, time.monotonic_ns() + 3 * NS,
                                       attempted, evidence)
            self.assertTrue(waves.prepare(4, waves.deadline))
            self.assertFalse(waves.active())  # unused slots are not in-flight work
            for row in rows:
                waves.launch((row,))
                waves.launch((row,))
            self.assertTrue(waves.finish())
            self.assertEqual(len(waves.workers), 4)
            self.assertFalse(waves.active())
        self.assertEqual(attempted, set(targets))
        self.assertCountEqual(fixture.start_calls, [{target} for target in targets])
        self.assertFalse(fixture.stopped)
        self.assert_coordinator_reserve_released([thread for thread, *_ in waves.workers])

    def test_start_wave_failed_thread_launch_cannot_dispatch_twice(self):
        from runtime_capture import RecoveryStartWaves

        fixture = self.wh
        target, = fixture.rows["auth"]
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        fixture.stopped.add(target.id)
        start = threading.Thread.start
        denied_threads = []
        attempted = set()

        def start_then_raise(thread):
            start(thread)
            if not denied_threads:
                denied_threads.append(thread)
                raise RuntimeError("thread launched before startup failure")

        with shared_lock(self.plan.shared_lock) as fd:
            evidence = Evidence(self.state, IDENTIFIER, owner_lock_fd=fd)
            evidence.reserve(targets)
            waves = RecoveryStartWaves(fixture, self.plan.project, time.monotonic_ns() + 3 * NS,
                                       attempted, evidence)
            with patch.object(threading.Thread, "start", start_then_raise):
                self.assertTrue(waves.prepare(1, waves.deadline))
                waves.launch((target,))
                waves.launch((target,))  # duplicate grant is not new authority
                self.assertTrue(waves.finish())
            denied_threads[0].join(1)
            self.assertFalse(denied_threads[0].is_alive())
        self.assertEqual(fixture.start_calls, [{target.id}])
        self.assertEqual(attempted, {target.id})
        self.assertFalse(fixture.stopped)

    def test_start_wave_timed_out_join_retains_lock_until_worker_exits(self):
        from runtime_capture import RecoveryStartWaves

        fixture = self.wh
        target, = fixture.rows["auth"]
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        fixture.stopped.add(target.id)
        entered, release = threading.Event(), threading.Event()
        inspect = fixture.inspect
        attempted = set()

        def stalled_inspect(ids, deadline):
            entered.set()
            if not release.wait(3):
                raise OSError("test never released exact inspect")
            return inspect(ids, deadline)

        docker = Docker("/bin/false", self.root / "engine.sock", self.plan.project, self.plan.database,
                        "unused", "unused", "172.20.0.0/24", 32)
        fixture.inspect = stalled_inspect
        fixture.start = docker.start
        with patch("runtime_capture.subprocess.Popen") as popen:
            with shared_lock(self.plan.shared_lock) as fd:
                evidence = Evidence(self.state, IDENTIFIER, owner_lock_fd=fd)
                evidence.reserve(targets)
                waves = RecoveryStartWaves(fixture, self.plan.project, time.monotonic_ns() + 600_000_000,
                                           attempted, evidence)
                self.assertTrue(waves.prepare(1, waves.deadline))
                waves.launch((target,))
                self.assertTrue(entered.wait(.5))
                self.assertFalse(waves.finish())
                self.assertEqual(attempted, {target.id})
            try:
                # The caller closed its original FD. The pending wave
                # still has an independent lease on that inode.
                with self.assertRaisesRegex(CaptureError, "conflicts"):
                    with shared_lock(self.plan.shared_lock):
                        self.fail("overlapping maintenance admitted")
            finally:
                release.set()
                self.assertFalse(waves.finish())
                for thread, *_ in waves.workers:
                    thread.join(2)
                    self.assertFalse(thread.is_alive())
            popen.assert_not_called()
        self.assertEqual(Evidence(self.state, IDENTIFIER).start_state(target.id), "unsent")
        with shared_lock(self.plan.shared_lock):
            pass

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

    def test_unobserved_writer_restart_during_readers_cannot_confirm_capture(self):
        fixture = self.wh
        affected = fixture.rows["auth"][0].id
        original_capture, calls = fixture.capture, self.root / "starts"
        cli = self.root / "docker"
        cli.write_text("#!/bin/sh\nprintf '%s\\n' \"$4\" >> " + str(calls) + "\n")
        cli.chmod(0o700)
        docker = Docker(cli, self.root / "socket", self.plan.project, self.plan.database,
                        "unused", "unused", "172.20.0.0/24", 32)

        def capture(*args, **kwargs):
            result = original_capture(*args, **kwargs)
            # Simulate event EOF: no live veto is delivered. The stopped
            # original ID has started, written and died in a new generation
            # while the readers were active.
            fixture.writer_times[affected] = "2026-12-28T00:00:01.123456789Z"
            return result

        def start(rows, **kwargs):
            result = docker.start(rows, **kwargs)
            fixture.stopped.difference_update(calls.read_text().splitlines())
            return result

        with patch.object(fixture, "capture", side_effect=capture), patch.object(fixture, "start", side_effect=start):
            with self.assertRaises(CaptureRuntimeError):
                self.capture()
        self.assertEqual(self.phase(), "capturing")
        self.assertEqual(fixture.stopped, {affected})
        self.assertCountEqual(calls.read_text().splitlines(), fixture.original[1:])
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertEqual(fresh.start_state(affected), "denied")
        self.assertTrue(all(fresh.start_state(id_) == "settled" for id_ in fixture.original[1:]))

    def test_known_stop_rejection_or_generation_change_during_intent_blocks_only_that_start(self):
        for fault in ("http304", "writer-restarted", "none"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory(dir=self.root) as work:
                work = Path(work)
                calls, cli = work / "starts", work / "docker"
                cli.write_text("#!/bin/sh\nprintf '%s\\n' \"$4\" >> " + str(calls) + "\n")
                cli.chmod(0o700)
                docker = Docker(cli, work / "socket", self.plan.project, self.plan.database,
                                "unused", "unused", "172.20.0.0/24", 32)
                rows = tuple(row for name in ("auth", "history", "chat") for row in self.wh.rows[name])
                ids = tuple(row.id for row in rows)
                affected, safe = ids[:2]
                authority = StopAuthority(work / "socket", ids, self.wh.rows["ingress"][0].id)
                authority._observe_stop(StopProof(affected, "event"))
                authority._observe_stop(StopProof(safe, "http", 204))
                admission = RecoveryStartAdmission()
                admission.stop_authority = authority
                injected = []
                with shared_lock(work / "maintenance.lock") as fd:
                    evidence = Evidence(work, IDENTIFIER, owner_lock_fd=fd)
                    evidence.reserve(ids)
                    for target, proof in ((affected, StopProof(affected, "event")), (safe, StopProof(safe, "http", 204))):
                        evidence.stop_intent(target)
                        evidence.stop_done(proof)
                    prepare = evidence.start_intent

                    def intent(target):
                        token = prepare(target)
                        if target == affected:
                            # The intent is on disk, but its worker has not
                            # returned yet. An earlier caller-side check
                            # cannot see either of these facts.
                            if fault == "http304":
                                authority._observe_stop(StopProof(target, "http", 304))
                            elif fault == "writer-restarted":
                                for action in ("start", "die"):
                                    authority.feed_event({"Type": "container", "Action": action,
                                                          "Actor": {"ID": target}, "timeNano": time.time_ns()})
                            injected.append(target)
                        return token

                    with patch.object(evidence, "start_intent", side_effect=intent):
                        result = docker.start(rows[:2], deadline=time.monotonic_ns() + 10 * NS,
                                              evidence=evidence, admission=admission)
                    self.assertEqual(injected, [affected])
                    self.assertEqual(result, fault == "none")
                    self.assertCountEqual(calls.read_text().splitlines(), ids[:2] if fault == "none" else (safe,))
                    self.assertEqual(evidence.start_state(safe), "settled")
                    self.assertEqual(evidence.start_state(affected), "settled" if fault == "none" else "denied")
                authority.close()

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

    def test_transient_first_wave_inspect_failure_recovers_in_final_pass(self):
        self.assert_first_wave_inspect_recovery("transient")

    def test_partial_wave_does_not_retry_scope_mismatch_or_spend_an_expired_budget(self):
        rows = self.wh.rows["chat"]
        wrong_scope = tuple(replace(row, project="other") for row in rows)
        cases = ((wrong_scope, None, 2 * NS), (None, DockerReadUnavailable("offline"), 1_000_000))
        for answer, failure, budget in cases:
            with self.subTest(failure=failure), patch.object(
                    self.wh, "inspect", return_value=answer, side_effect=failure) as inspect:
                attempted = set()
                with self.assertRaises(CaptureRuntimeError):
                    start_missing(self.wh, rows, self.plan.project, time.monotonic_ns() + budget,
                                  attempted, inspect_scope=lambda: rows)
                inspect.assert_called_once()
                self.assertFalse(attempted)
                self.assertFalse(self.wh.start_calls)

    def test_broader_inspect_does_not_hide_changed_identity_outside_wave(self):
        rows = self.wh.rows["chat"]
        extra, = self.wh.rows["auth"]
        full, wrong = (*rows, extra), (*rows, replace(extra, project="other"))
        with patch.object(self.wh, "inspect", side_effect=[DockerReadUnavailable("offline"), wrong]) as inspect:
            attempted = set()
            with self.assertRaisesRegex(CaptureRuntimeError, "exact original writers"):
                start_missing(self.wh, rows, self.plan.project, time.monotonic_ns() + NS,
                              attempted, inspect_scope=lambda: full)
            self.assertEqual([call.args[0] for call in inspect.call_args_list],
                             [tuple(row.id for row in group) for group in (rows, full)])
            self.assertFalse(attempted)
            self.assertFalse(self.wh.start_calls)

    def test_first_wave_image_mismatch_fences_later_starts(self):
        fixture = self.wh
        fixture.settle_stop = False
        fixture.late_stop = True
        inspect, reconcile = fixture.inspect, fixture.reconcile
        rejected = []

        def inspect_recovery(ids, deadline):
            rows = inspect(ids, deadline)
            if set(ids) == set(fixture.original[1:]) and not rejected:
                rejected.append(ids)
                return (replace(rows[0], image="sha256:" + "a" * 64), *rows[1:])
            return rows

        def reconcile_after_first_wave(proofs, deadline, *, pending_receipts_while):
            while pending_receipts_while() and time.monotonic_ns() < deadline:
                time.sleep(.005)
            self.assertFalse(pending_receipts_while())
            return reconcile(proofs, deadline)

        fixture.inspect = inspect_recovery
        fixture.reconcile = reconcile_after_first_wave
        with self.assertRaises(CaptureRuntimeError) as abandoned:
            self.capture()
        self.assertEqual(len(rejected), 1)
        self.assertFalse(fixture.start_calls)
        self.assertIn("exact original writers", str(abandoned.exception))
        self.assertEqual(fixture.stopped, set(fixture.original))
        self.assertEqual(self.phase(), "stopping")
        self.assertNotIn("capture", fixture.events)

    def test_scope_mismatch_cancels_prepared_starts_in_overlapping_waves(self):
        self.assert_overlapping_start_waves(mismatched_image=True)

    def test_matching_scope_allows_prepared_starts_in_overlapping_waves(self):
        self.assert_overlapping_start_waves(mismatched_image=False)

    def assert_overlapping_start_waves(self, *, mismatched_image):
        from runtime_capture import RecoveryStartWaves
        from test_docker_stop_authority import Client, Engine

        fixture = self.wh
        fixture.settle_stop = False
        fixture.late_stop = True
        targets = tuple(row.id for name in ("auth", "history", "chat") for row in fixture.rows[name])
        late, *early = targets
        endpoint = self.root / "engine.sock"
        starts, syncing = [], set()
        early_syncing, release_intents = threading.Event(), threading.Event()
        sync_lock = threading.Lock()
        stop, reconcile, inspect = fixture.stop, fixture.reconcile, fixture.inspect
        finish, fsync = RecoveryStartWaves.finish, os.fsync

        def durable_stop(*args):
            for target in targets:
                fixture.evidence.stop_intent(target)
            fixture.evidence.seal_stops(targets)
            proofs = stop(*args)
            for proof in proofs:
                fixture.evidence.stop_done(proof)
            return proofs

        def grant_late_stop(proofs, deadline, *, pending_receipts_while):
            self.assertTrue(early_syncing.wait(2), "early START intents did not overlap the late STOP")
            self.assertTrue(pending_receipts_while())
            result = reconcile(proofs, deadline)
            fixture.evidence.stop_done(result[0])
            return result

        def inspect_recovery(ids, deadline):
            rows = inspect(ids, deadline)
            if mismatched_image and ids == (late,):
                return (replace(rows[0], image="sha256:" + "a" * 64),)
            return rows

        def hold_intent_sync(fd):
            name = os.readlink(f"/proc/self/fd/{fd}")
            for target in early:
                if name.endswith(f".start-{target}.evidence") and os.pread(fd, 1, 0) != bytes(1):
                    with sync_lock:
                        syncing.add(target)
                        if len(syncing) == len(early):
                            early_syncing.set()
                    if not release_intents.wait(3):
                        raise OSError("test never released early START intents")
                    break
            return fsync(fd)

        def finish_after_late_wave(waves, **kwargs):
            try:
                self.assertEqual(len(waves.workers), 2)
                late_worker, *_ = waves.workers[-1]
                late_worker.join(2)
                self.assertFalse(late_worker.is_alive(), "late wave waited for an early intent")
            finally:
                release_intents.set()
            return finish(waves, **kwargs)

        class StartEngine(Engine):
            def do_POST(self):
                target = self.path.split("/")[3]
                assert self.path.endswith("/start") and target in targets
                starts.append(target)
                fixture.stopped.remove(target)
                return self.reply(204)

        with Client(str(endpoint), StartEngine) as engine:
            server = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            server.start()
            docker = Docker("/bin/false", endpoint, self.plan.project, self.plan.database,
                            "unused", "unused", "172.20.0.0/24", 32)
            docker.tool = (sys.executable, "-c", """
import http.client, socket, sys
assert sys.argv[2] == "start" and len(sys.argv[3]) == 64
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
    sock.connect(sys.argv[1])
    conn = http.client.HTTPConnection("localhost")
    conn.sock = sock
    conn.request("POST", "/v1.44/containers/" + sys.argv[3] + "/start", body=b"")
    with conn.getresponse() as response:
        response.read()
        sys.exit(0 if response.status == 204 else 1)
""", str(endpoint))
            fixture.stop, fixture.reconcile, fixture.inspect = durable_stop, grant_late_stop, inspect_recovery
            fixture.start = docker.start
            try:
                with (patch.object(RecoveryStartWaves, "finish", finish_after_late_wave),
                      patch("recovery_evidence.os.fsync", side_effect=hold_intent_sync),
                      patch("runtime_capture.STOP_RECEIPT_WAIT_NS", 3 * NS),
                      self.assertRaises(CaptureRuntimeError) as abandoned):
                    self.capture()
            finally:
                release_intents.set()
                engine.shutdown()
                server.join(1)

        self.assertEqual(syncing, set(early))
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets))
        self.assertNotIn("capture", fixture.events)
        if mismatched_image:
            self.assertFalse(starts, "Docker socket received START after rejection")
            self.assertIn("exact original writers", str(abandoned.exception))
            self.assertEqual(fixture.stopped, set(targets))
            self.assertEqual(self.phase(), "stopping")
            for target in early:
                token = fresh.get("start-" + target)["token"]
                self.assertEqual(fresh.get("started-" + target),
                                 {"id": target, "token": token, "outcome": "not-sent"})
            self.assertIsNone(fresh.get("start-" + late))
        else:
            self.assertCountEqual(starts, targets)
            self.assertEqual(starts[0], late)
            self.assertTrue(all(fresh.start_state(target) == "settled" for target in targets))
            self.assertEqual(self.phase(), "watchdog_restored")

    def test_final_inspect_outage_after_completed_start_waves_does_not_fence_next_backup(self):
        self.assert_first_wave_inspect_recovery("completed-waves")

    def test_persistent_recovery_inspect_failure_retains_fence(self):
        self.assert_first_wave_inspect_recovery("persistent")

    def test_first_wave_exception_after_start_retains_fence(self):
        self.assert_first_wave_inspect_recovery("lost-start")

    def assert_first_wave_inspect_recovery(self, mode):
        fixture = self.wh
        fixture.settle_stop = False
        fixture.late_stop = True
        if mode == "persistent":
            self.plan = replace(self.plan, budget_ns=2 * NS, restart_reserve_ns=NS)
            settle = patch("runtime_capture.EMERGENCY_RECOVERY_NS", 0)
            settle.start()
            self.addCleanup(settle.stop)
        targets = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
        early = set(targets[1:])
        stop, reconcile = fixture.stop, fixture.reconcile
        inspect, start = fixture.inspect, fixture.start
        failed = []

        def durable_stop(*args):
            for target in targets:
                fixture.evidence.stop_intent(target)
            fixture.evidence.seal_stops(targets)
            proofs = stop(*args)
            for proof in proofs:
                fixture.evidence.stop_done(proof)
            return proofs

        def durable_reconcile(proofs, *args, **kwargs):
            result = reconcile(proofs, *args, **kwargs)
            for previous, proof in zip(proofs, result):
                if not previous.settled:
                    fixture.evidence.stop_done(proof)
            return result

        def inspect_recovery(ids, deadline):
            if set(ids) == set(targets):
                self.assertTrue(all(fixture.evidence.stop_state(t) == "settled" for t in targets))
            if mode == "completed-waves" and set(ids) == set(targets) and not fixture.stopped:
                raise DockerReadUnavailable("redundant inspect after all STARTs settled")
            if mode in {"transient", "persistent"} and (
                set(ids) == early or mode == "persistent" and set(ids) == set(targets)
            ):
                failed.append(set(ids))
                self.assertTrue(all(fixture.evidence.start_state(target) == "unsent" for target in early))
                raise DockerReadUnavailable("read-only recovery inspect failed")
            return inspect(ids, deadline)

        def durable_start(rows, *, deadline, evidence, admission=None):
            token = {row.id: evidence.start_intent(row.id) for row in rows}
            result = start(rows, deadline=deadline)
            if mode == "lost-start" and set(token) == early:
                raise CaptureRuntimeError("START response lost after dispatch")
            for target, attempt in token.items():
                evidence.start_done(target, attempt)
            return result

        fixture.stop, fixture.reconcile = durable_stop, durable_reconcile
        fixture.inspect, fixture.start = inspect_recovery, durable_start
        with self.assertRaises(CaptureRuntimeError) as abandoned:
            self.capture()
        fresh = Evidence(self.state, IDENTIFIER)
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in targets))
        self.assertCountEqual([target for group in fixture.start_calls for target in group],
                              [targets[0]] if mode == "persistent" else targets)
        self.assertEqual(fixture.stopped, early if mode == "persistent" else set())
        self.assertEqual(fresh.start_state(targets[0]), "settled")
        expected = {"persistent": "unsent", "lost-start": "unknown"}.get(mode, "settled")
        self.assertTrue(all(fresh.start_state(target) == expected for target in early))
        early_failures = failed.count(early)
        if mode in {"lost-start", "completed-waves"}:
            self.assertFalse(failed)
        else:
            self.assertGreaterEqual(early_failures, 1)
            full_failures = failed.count(set(targets))
            self.assertEqual(early_failures + full_failures, len(failed))
            self.assertEqual(bool(full_failures), mode == "persistent")
            if mode == "persistent":
                self.assertGreaterEqual(full_failures, 2)
        restored = mode in {"transient", "completed-waves"}
        self.assertEqual(self.phase(), {"persistent": "stopping", "lost-start": "recovering"}.get(
            mode, "watchdog_restored",
        ))
        self.assertNotIn("capture", fixture.events)
        self.assertEqual(self.plan.staging_dir.exists(), not restored)
        self.assertEqual(fixture.events.count("all-four-ready"), 1 if mode == "persistent" else 2)
        with shared_lock(self.plan.shared_lock), private_directory(self.state) as journal:
            if restored:
                reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
            else:
                with self.assertRaises(CaptureError):
                    reject_unresolved_journals(self.plan, journal, time.monotonic_ns)
        error = {"persistent": "read-only recovery inspect failed",
                 "lost-start": "daemon START is unresolved"}.get(mode, "unconfirmed daemon STOP")
        self.assertIn(error, str(abandoned.exception))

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

    def assert_terminal_stage_mount_guard(self, *, protected, configure_storage=lambda _job: None):
        from backup_runtime import handle, read_packet, send_packet
        from unittest.mock import Mock

        # Create a genuine terminal capture record using the normal owner
        # and place two synthetic old plaintext files at its stage.
        self.capture()
        old_stage = self.plan.staging_dir
        payloads = {"postgres.dump": b"synthetic old DB", "attachments.tar.gz": b"synthetic old attachments"}
        for name, payload in payloads.items():
            path = old_stage / name
            path.write_bytes(payload)
            path.chmod(0o600)
        old_state = {path.name: path.read_bytes() for path in self.state.iterdir() if path.is_file()}
        identifier = "20261221T140001Z-fedcba9876543210"
        self.plan = replace(self.plan, backup_id=identifier, staging_dir=self.snap / identifier)
        self.wh = Lifecycle()
        job = JobPaths(self.root / "job", self.root / "packaging", self.root / "outbox")
        attempts = self.root / "freshness"
        for path in (*vars(job).values(), attempts):
            path.mkdir(mode=0o700)
        restore = self.root / "pg_restore-version"
        restore.write_text("#!/bin/sh\nprintf '%s\\n' 'pg_restore (PostgreSQL) 18.7'\n")
        restore.chmod(0o700)
        source = SimpleNamespace(
            lab=False, docker=self.wh, plan=lambda _id: self.plan, restore_tool=restore,
            local_metadata=lambda *_: ({"app_sha": APP}, self.expected_schemas),
            verify_release=Mock(return_value=True), mirror_attempt=Mock(),
            cfg={"images": {name: IMAGE for name in INVENTORY},
                 "reserve_free_bytes": 1, "stop_grace_seconds": 1, "capture_luks_uuid": CAPTURE_UUID},
            paths=SimpleNamespace(captures=self.snap, job=job, attempts=attempts),
            release={"id": "test-stage", "manifest_sha256": "a" * 64},
        )
        configure_storage(job)
        client, owner = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with client, owner:
            send_packet(client, {"version": 1, "operation": "capture", "fault": None,
                                 "started_at": "2026-12-21T14:00:00Z"})
            result = handle(owner, source)
            response = read_packet(client)
        if protected:
            self.assertTrue(result, response)
            self.assertTrue(response["ok"])
            self.assertFalse(old_stage.exists())
            source.verify_release.assert_called_once_with("test-stage", "a" * 64)
            source.mirror_attempt.assert_not_called()
            self.assertEqual(self.wh.events.count("stop"), 1)
            self.assertEqual(self.wh.start_calls, [set(self.wh.original)])
            self.assertEqual(len(self.wh.original), 4)
            self.assertEqual(self.wh.events.count("all-four-ready"), 2)
            self.assertEqual(self.phase(), "confirmed")
        else:
            self.assertFalse(result, response)
            self.assertEqual(response, {"ok": False})
            self.assertEqual(self.wh.events, [])
            self.assertFalse(self.plan.staging_dir.exists())
            source.mirror_attempt.assert_called_once()
            source.verify_release.assert_not_called()
            self.assertEqual({path.name: path.read_bytes() for path in old_stage.iterdir()}, payloads)
            self.assertTrue(all(path.stat().st_mode & 0o777 == 0o600 for path in old_stage.iterdir()))
            self.assertEqual({path.name: path.read_bytes() for path in self.state.iterdir() if path.is_file()},
                             old_state)

    def test_missing_protected_mount_preserves_terminal_stage_before_any_prune(self):
        # Linux tmpfs is not a LUKS2 dm-crypt device, regardless of the
        # device backing the test runner's ordinary temporary directory.
        root = tempfile.TemporaryDirectory(dir="/dev/shm")
        self.addCleanup(root.cleanup)
        self.snap = Path(root.name)
        self.plan = replace(self.plan, staging_dir=self.snap / IDENTIFIER)
        self.assert_terminal_stage_mount_guard(protected=False)

    def fixture_luks_device(self, value):
        devices = self.root / "device-fixture"
        device = self.snap.stat().st_dev
        uuid = devices / f"{os.major(device)}:{os.minor(device)}" / "dm" / "uuid"
        uuid.parent.mkdir(parents=True)
        uuid.write_text("CRYPT-LUKS2-" + value.replace("-", "") + "-synthetic-stage\n")
        return patch("capture_staging.BLOCK_DEVICES", devices)

    def test_unapproved_luks_volume_preserves_terminal_stage_before_any_prune(self):
        with self.fixture_luks_device("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"):
            self.assert_terminal_stage_mount_guard(protected=False)

    def test_protected_mount_allows_terminal_stage_prune_under_maintenance_lock(self):
        from capture_staging import require_protected_storage

        # Only the device identity is simulated. The actual handle, lock,
        # socket and filesystem cleanup are all exercised by the fixture.
        def verify(directory, expected_uuid):
            with self.assertRaisesRegex(CaptureError, "conflicts"):
                with shared_lock(self.plan.shared_lock):
                    self.fail("another maintenance owner entered")
            require_protected_storage(directory, expected_uuid)

        with (self.fixture_luks_device(CAPTURE_UUID),
              patch("runtime_capture.require_protected_storage", side_effect=verify) as guard):
            self.assert_terminal_stage_mount_guard(protected=True)
            self.assertEqual(guard.call_count, 2)

    def test_readonly_same_device_outbox_refuses_before_cleanup_and_stop(self):
        real_statvfs = os.fstatvfs

        def configure(job):
            self.assertEqual(job.outbox.stat().st_dev, self.state.stat().st_dev)
            outbox = job.outbox.stat().st_ino

            def statvfs(fd):
                stats = real_statvfs(fd)
                if os.fstat(fd).st_ino == outbox:
                    fields = list(stats)
                    fields[8] |= os.ST_RDONLY
                    return os.statvfs_result(fields)
                return stats

            mocked = patch("runtime_capture.os.fstatvfs", side_effect=statvfs)
            mocked.start()
            self.addCleanup(mocked.stop)

        with self.fixture_luks_device(CAPTURE_UUID):
            self.assert_terminal_stage_mount_guard(protected=False, configure_storage=configure)

    @unittest.skipIf(os.geteuid() == 0, "source requires a dedicated non-root user")
    def test_nonwritable_outbox_refuses_before_cleanup_and_stop(self):
        def configure(job):
            job.outbox.chmod(0o500)
            self.addCleanup(job.outbox.chmod, 0o700)
            self.assertFalse(os.access(job.outbox, os.W_OK))

        with self.fixture_luks_device(CAPTURE_UUID):
            self.assert_terminal_stage_mount_guard(protected=False, configure_storage=configure)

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

    def test_watchdog_thread_failure_with_a_down_writer_leaves_armed_fence(self):
        def fail_timer():
            self.wh.stopped.add(self.wh.original[0])
            raise RuntimeError("no local watchdog thread")

        def failed_generation(_rows, _deadline):
            raise CaptureRuntimeError("original writer is not running")

        with (patch("runtime_capture.threading.Timer.start", side_effect=fail_timer),
              patch.object(self.wh, "readiness_generations", side_effect=failed_generation),
              self.assertRaisesRegex(CaptureRuntimeError, "original writer is not running")):
            self.capture()
        self.assertNotIn("stop", self.wh.events)
        self.assertFalse(self.wh.start_calls)
        self.assertEqual(self.phase(), "armed")
        self.assertTrue(self.plan.staging_dir.exists())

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

        def successful_pg(_target, _deadline, _event_deadline, consume, _event_proof, **_):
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

    def _settled_archive_fixture(self):
        target = "a" * 64
        cli = Docker("/bin/false", self.root / "socket", self.plan.project, self.plan.database,
                     "unused", "unused", "172.20.0.0/24", 32)
        cli.tool = (sys.executable, "-c",
                    f"import sys; sys.stdout.buffer.write(b'archive'); sys.stderr.buffer.write({SETTLED!r})")
        self.plan.staging_dir.mkdir(mode=0o700)
        evidence = Evidence(self.state, IDENTIFIER)
        evidence.reserve(tuple(row.id for key in ("auth", "history", "chat") for row in self.wh.rows[key]))
        return cli, evidence, target

    def test_positive_archive_receipt_survives_owner_exit_after_delete_204(self):
        cli, evidence, target = self._settled_archive_fixture()
        postgres = self.wh.rows["postgres"][0]
        requests = []

        def engine(_authority, method, uri, _deadline, payload=None):
            requests.append(method)
            if method == "POST":
                return 201, json.dumps({"Id": target}).encode()
            self.assertEqual(evidence.reader_state("archive"), ("settled", target))
            return 204, b""

        now = time.monotonic_ns()
        with (patch("runtime_capture.PostgresReader.prepare", return_value=None),
              patch("runtime_capture.ArchiveReader.request", autospec=True, side_effect=engine),
              patch("runtime_capture.ArchiveReader._retire", side_effect=SystemExit(23)),
              patch("runtime_capture.dispatch_when_ready",
                    side_effect=lambda items, action, **_: tuple(action(item) for item in items))):
            with self.assertRaises(SystemExit) as stopped:
                cli.capture(postgres, self.plan.staging_dir, self.plan, now + 8 * NS, now + 10 * NS, None,
                            postgres_gate=PG_GATE, postgres_generation=GENERATION, evidence=evidence)
        self.assertEqual(stopped.exception.code, 23)
        self.assertEqual(requests, ["POST", "DELETE"])
        # A fresh owner doesn't need to ask for a DELETE that would now 404.
        after = Evidence(self.state, IDENTIFIER)
        with patch("manual_reconcile.ArchiveReader.remove", return_value=False) as retry_delete:
            settle_readers(cli, self.plan, postgres, PG_GATE, after, deadline=time.monotonic_ns() + 2 * NS)
        retry_delete.assert_not_called()

    def test_known_archive_helper_is_not_removed_if_proof_cannot_be_saved(self):
        cli, evidence, target = self._settled_archive_fixture()
        now = time.monotonic_ns()
        with (patch("runtime_capture.PostgresReader.prepare", return_value=None),
              patch("runtime_capture.ArchiveReader.prepare", return_value=target),
              patch("runtime_capture.ArchiveReader.remove") as remove,
              patch.object(evidence, "reader_done", side_effect=OSError(errno.ENOSPC, "simulated proof fsync"))):
            result = cli.capture(self.wh.rows["postgres"][0], self.plan.staging_dir, self.plan,
                                 now + 8 * NS, now + 10 * NS, None,
                                 postgres_gate=PG_GATE, postgres_generation=GENERATION, evidence=evidence)
        remove.assert_not_called()
        self.assertEqual(result, CaptureOutcome(True, False, False))
        self.assertEqual(evidence.reader_state("archive"), ("unknown", target))

    def test_reader_receipt_thread_shortage_never_creates_or_admits_readers(self):
        cli, evidence, _ = self._settled_archive_fixture()
        now = time.monotonic_ns()
        start = threading.Thread.start
        receipt_starts = 0
        lock = threading.Lock()

        def no_receipt(thread):
            nonlocal receipt_starts
            name = getattr(thread._target, "__qualname__", "")
            if name in {"ReceiptWriter._write", "bounded_local.<locals>.write"}:
                with lock:
                    receipt_starts += 1
                start(thread)  # partial creation failure: no local writes
                raise RuntimeError("receipt thread unavailable")
            start(thread)

        with (patch.object(threading.Thread, "start", no_receipt),
              patch("runtime_capture.PostgresReader.prepare", return_value=None) as postgres_create,
              patch("runtime_capture.ArchiveReader.prepare", return_value=None) as archive_create,
              patch("runtime_capture.subprocess.Popen") as popen):
            report = cli.capture(self.wh.rows["postgres"][0], self.plan.staging_dir, self.plan,
                                 now + 8 * NS, now + 10 * NS, None,
                                 postgres_gate=PG_GATE, postgres_generation=GENERATION, evidence=evidence)
        self.assertEqual(report, CaptureOutcome(True, False))
        postgres_create.assert_not_called()
        archive_create.assert_not_called()
        popen.assert_not_called()
        self.assertEqual(receipt_starts, 4)
        self.assertEqual(evidence.reader_state("postgres"), ("unsent", None))
        self.assertEqual(evidence.reader_state("archive"), ("unsent", None))

    def test_stalled_reader_intent_cannot_dispatch_after_owner_closes_admission(self):
        import queue

        cli, evidence, _ = self._settled_archive_fixture()
        target = "b" * 64
        waited, advance, release, recorded = (threading.Event() for _ in range(4))
        real_clock = time.monotonic_ns
        begin = real_clock()
        original_intent, original_done = evidence.reader_intent, evidence.reader_done
        results = queue.Queue()

        def clock():
            return real_clock() + (7 * NS if advance.is_set() else 0)

        def intent(kind, exact):
            self.assertEqual((kind, exact), ("postgres", target))
            original_intent(kind, exact)
            waited.set()
            self.assertTrue(release.wait(5))

        def done(kind, exact):
            original_done(kind, exact)
            recorded.set()

        def capture():
            try:
                results.put(cli.capture(self.wh.rows["postgres"][0], self.plan.staging_dir, self.plan,
                                        begin + 6 * NS, begin + 15 * NS, None, postgres_gate=PG_GATE,
                                        postgres_generation=GENERATION, evidence=evidence))
            except Exception as exc:
                results.put(exc)

        worker = threading.Thread(target=capture, daemon=True)
        with (patch("runtime_capture.time.monotonic_ns", side_effect=clock),
              patch.object(evidence, "reader_intent", side_effect=intent),
              patch.object(evidence, "reader_done", side_effect=done),
              patch("runtime_capture.PostgresReader.prepare", return_value=target),
              patch("runtime_capture.PostgresReader.stream") as stream,
              patch("runtime_capture.ArchiveReader.prepare", return_value=None)):
            worker.start()
            try:
                self.assertTrue(waited.wait(2))
                advance.set()
                self.assertEqual(results.get(timeout=2.5), CaptureOutcome(True, False, False))
                stream.assert_not_called()
            finally:
                release.set()
                worker.join(2)
                self.assertTrue(recorded.wait(2))
            stream.assert_not_called()

    def test_stalled_capture_phase_sync_refuses_readers_but_returns_writers(self):
        import queue

        stalled, release, disk_done, first_start = (threading.Event() for _ in range(4))
        fsync, original_start = os.fsync, self.wh.start

        def block_if_capturing(fd):
            name = os.readlink(f"/proc/self/fd/{fd}")
            if f".{IDENTIFIER}.json." in name and b'"phase":"capturing"' in Path(f"/proc/self/fd/{fd}").read_bytes():
                stalled.set()
                if not release.wait(5):
                    raise OSError("test never released capturing phase fsync")
                try:
                    return fsync(fd)
                finally:
                    disk_done.set()
            return fsync(fd)

        def start(rows, *, deadline, evidence=None, admission=None):
            result = original_start(rows, deadline=deadline)
            first_start.set()
            return result

        errors = queue.Queue()

        def run_owner():
            try:
                self.capture()
            except Exception as exc:
                errors.put(exc)

        worker = threading.Thread(target=run_owner, daemon=True)
        with (patch("capture_coordinator.os.fsync", side_effect=block_if_capturing),
              patch.object(self.wh, "start", side_effect=start)):
            worker.start()
            try:
                self.assertTrue(stalled.wait(3))
                self.assertTrue(first_start.wait(2.5), "uncommitted capture phase blocked safe return")
                worker.join(3)
                self.assertFalse(worker.is_alive())
                self.assertFalse(disk_done.is_set())
                self.assertNotIn("capture", self.wh.events)
                self.assertIn("no reader START", str(errors.get_nowait()))
                self.assertEqual(self.phase(), "watchdog_restored")
            finally:
                release.set()
                worker.join(3)
                if stalled.is_set():
                    self.assertTrue(disk_done.wait(2))
        # The detached work held only the prepared inode. It cannot
        # overwrite the later terminal phase.
        self.assertEqual(self.phase(), "watchdog_restored")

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
            self.assertEqual(CaptureOutcome(True, False), d.capture(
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

        def lost_reply(rows, *, deadline, evidence=None, admission=None):
            self.assertTrue(original_start(rows, deadline=deadline, evidence=evidence))
            return False

        self.wh.start = lost_reply
        with self.assertRaisesRegex(CaptureRuntimeError, "daemon START is unresolved"):
            self.capture()
        self.assertEqual(len(self.wh.start_calls), 1)
        self.assertFalse(self.wh.stopped)
        self.assertEqual(self.wh.events.count("all-four-ready"), 2)
        self.assertEqual(self.phase(), "recovering")
        self.assertTrue(self.plan.staging_dir.exists())

    def test_real_writer_start_cannot_spawn_after_its_intent_spends_dispatch_budget(self):
        cli, evidence, _ = self._settled_archive_fixture()
        target, = self.wh.rows["auth"]
        now = time.monotonic_ns()
        clock = SimpleNamespace(monotonic_ns=lambda: now)
        intent = evidence.start_intent

        def delayed_intent(cid):
            token = intent(cid)
            clock.monotonic_ns = lambda: now + 9 * NS
            return token

        with (shared_lock(self.plan.shared_lock) as owner_fd,
              patch("runtime_capture.time", clock),
              patch.object(evidence, "start_intent", side_effect=delayed_intent),
              patch("runtime_capture.subprocess.Popen") as popen):
            evidence.owner_lock_fd = owner_fd
            self.assertFalse(cli.start((target,), deadline=now + 5 * NS, evidence=evidence))
        popen.assert_not_called()
        self.assertEqual(evidence.get("started-" + target.id)["outcome"], "not-sent")

    def test_capture_cutoff_spent_before_dispatch_is_positively_settled(self):
        d = Docker("/bin/false", self.root / "socket", "tiding-backup-lab-review", "tiding_lab_review",
                   "unused", "unused", "172.20.0.0/24", 32)
        pg = self.wh.rows["postgres"][0]
        self.plan.staging_dir.mkdir(mode=0o700)
        now = time.monotonic_ns()
        with patch("runtime_capture.subprocess.Popen") as popen:
            self.assertEqual(CaptureOutcome(True, False),
                             d.capture(pg, self.plan.staging_dir, self.plan, now, now + 5 * NS, None, postgres_gate=PG_GATE, postgres_generation=GENERATION))
            popen.assert_not_called()

    def test_postgres_intent_that_finishes_after_cutoff_cannot_admit_stream(self):
        d, evidence, _ = self._settled_archive_fixture()
        target, now = "b" * 64, time.monotonic_ns()
        clock = SimpleNamespace(monotonic_ns=lambda: now)
        intent = evidence.reader_intent

        def delayed_intent(kind, ident):
            intent(kind, ident)
            self.assertEqual(kind, "postgres")
            clock.monotonic_ns = lambda: now + 9 * NS

        with (patch("runtime_capture.time", clock),
              patch.object(evidence, "reader_intent", side_effect=delayed_intent),
              patch("runtime_capture.PostgresReader.prepare", return_value=target),
              patch("runtime_capture.PostgresReader.stream") as stream,
              patch("runtime_capture.ArchiveReader.prepare") as archive,
              patch("runtime_capture.dispatch_when_ready",
                    side_effect=lambda items, action, **_: tuple(action(item) for item in items))):
            self.assertEqual(d.capture(self.wh.rows["postgres"][0], self.plan.staging_dir, self.plan,
                                       now + 8 * NS, now + 12 * NS, None, postgres_gate=PG_GATE,
                                       postgres_generation=GENERATION, evidence=evidence), CaptureOutcome(True, False))
        stream.assert_not_called()
        archive.assert_not_called()
        self.assertEqual(evidence.reader_state("postgres"), ("settled", target))

    def test_archive_output_open_after_cutoff_cannot_spawn_attach(self):
        d, evidence, target = self._settled_archive_fixture()
        now = time.monotonic_ns()
        clock = SimpleNamespace(monotonic_ns=lambda: now)

        def open_output(path):
            handle = path.open("wb", buffering=0)
            if path.name == "attachments.tar.gz":
                clock.monotonic_ns = lambda: now + 9 * NS
            return handle

        with (patch("runtime_capture.time", clock),
              patch("runtime_capture.new_output", side_effect=open_output),
              patch("runtime_capture.PostgresReader.prepare", return_value=None),
              patch("runtime_capture.ArchiveReader.prepare", return_value=target),
              patch("runtime_capture.ArchiveReader.remove", return_value=True) as remove,
              patch("runtime_capture.subprocess.Popen") as popen,
              patch("runtime_capture.dispatch_when_ready",
                    side_effect=lambda items, action, **_: tuple(action(item) for item in items))):
            self.assertEqual(d.capture(self.wh.rows["postgres"][0], self.plan.staging_dir, self.plan,
                                       now + 8 * NS, now + 12 * NS, None, postgres_gate=PG_GATE,
                                       postgres_generation=GENERATION, evidence=evidence), CaptureOutcome(True, False))
        popen.assert_not_called()
        remove.assert_called_once()
        self.assertEqual(evidence.reader_state("archive"), ("settled", target))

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

        def successful_pg(_target, _deadline, _event_deadline, consume, _event_proof, **_):
            for _ in range(4):
                consume(b"x" * 65536)
            return True, True

        with (patch("runtime_capture.ArchiveReader.prepare", return_value="a" * 64),
              patch("runtime_capture.ArchiveReader.remove", return_value=True),
              patch("runtime_capture.PostgresReader.prepare", return_value="b" * 64),
              patch("runtime_capture.PostgresReader.stream", side_effect=successful_pg)):
            self.assertEqual(CaptureOutcome(True, False),
                             d.capture(pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS,
                                       None, postgres_gate=PG_GATE, postgres_generation=GENERATION))
            os.unlink(self.plan.staging_dir / "postgres.dump")
            os.unlink(self.plan.staging_dir / "attachments.tar.gz")
            d.max_capture_bytes = 1024 * 1024
            with patch("runtime_capture.new_output", side_effect=lambda _p: open("/dev/full", "wb", buffering=0)):
                self.assertEqual(CaptureOutcome(True, False),
                                 d.capture(pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS,
                                       None, postgres_gate=PG_GATE, postgres_generation=GENERATION))
            with patch("runtime_capture.new_output", side_effect=OSError("ENOSPC before launch")):
                with patch("runtime_capture.subprocess.Popen") as popen:
                    self.assertEqual(CaptureOutcome(True, False), d.capture(
                        pg, self.plan.staging_dir, self.plan, now + 10 * NS, now + 15 * NS, None, postgres_gate=PG_GATE, postgres_generation=GENERATION,
                    ))
                    popen.assert_not_called()


def valid_stage(plan):
    return plan.staging_dir.is_dir()


if __name__ == "__main__":
    unittest.main()
