from contextlib import contextmanager, nullcontext
from dataclasses import replace
import errno
import io
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from backup_job import JobPaths, private_lock
from backup_runtime import Paths, boot, main
from capture_coordinator import (
    CaptureError, CapturePlan, Container, RecoveryRecord, mark_phase, private_directory,
    read_journal_entry, reject_unresolved_journals, shared_lock,
)
from docker_stop_authority import ROOT, StopProof
from manual_reconcile import clean_stop_supplements, decide_writer, reconcile, writer_permission
from recovery_evidence import Evidence, RECOVERY_SLOTS
from runtime_capture import (CaptureRuntimeError, Docker, DockerReadUnavailable, NS, RecoveryStartAdmission,
                             clear_recovered_stage, prune_terminal_evidence)
from test_runtime_capture import Lifecycle, PG_GATE


ID = "20261222T113010Z-1111222233334444"
BOOT = "11111111-2222-3333-4444-555555555555"
PROJECT = "tiding-backup-lab-review"
EXEC = "e" * 64
ARCHIVE = "f" * 64


class ManagedDocker(Lifecycle):
    """Use real recovery orchestration, simulated local Docker writes."""

    def __init__(self, path):
        super().__init__()
        self.socket_path = path
        self.fail_start = None
        self.pg_settled = False
        self.pg_revoked = False
        self.pg_revoked_witness = False
        self.generation_calls = 0
        self.rollover = False

    def inventory(self, deadline):
        rows = super().inventory(deadline)
        return {service: tuple(replace(row, status="exited") if row.id in self.stopped else row for row in group)
                for service, group in rows.items()}

    def start(self, rows, *, deadline, evidence=None, admission=None):
        attempts = {row.id: evidence.start_intent(row.id) for row in rows}
        allowed = tuple(row for row in rows if admission is None or admission.check_generation(row.id, deadline))
        if allowed:
            super().start(allowed, deadline=deadline)
        for row in rows:
            if row not in allowed:
                evidence.start_denied(row.id, attempts[row.id])
            elif row.id != self.fail_start:
                evidence.start_done(row.id, attempts[row.id])
        return len(allowed) == len(rows) and self.fail_start is None

    def postgres_reader_settled(self, postgres, gate, deadline):
        assert postgres.id == self.rows["postgres"][0].id and gate == PG_GATE
        self.events.append("check-postgres-reader")
        return self.pg_settled

    def postgres_gate_revoked(self, postgres, gate, deadline):
        assert postgres.id == self.rows["postgres"][0].id and gate == PG_GATE
        self.events.append("check-postgres-revoked")
        return self.pg_revoked_witness

    def revoke_postgres_gate(self, postgres, gate, deadline):
        self.events.append("revoke-postgres-gate")
        return self.pg_revoked

    def readiness_generations(self, rows, deadline):
        self.generation_calls += 1
        return {row.id: 1 + (self.rollover and self.generation_calls > 1) for row in rows}


def crash_after_live_stop_receipt_fault(root):
    """Isolate an owner death on the real STOP proof and START-intent paths."""
    import queue
    import threading

    from runtime_capture import INVENTORY, take_snapshot
    from test_docker_stop_authority import Client, Engine, EXEC_ID
    from test_runtime_capture import APP, IMAGE

    fixture = Lifecycle()
    writers = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
    uncertain = writers[0]
    ingress = fixture.rows["ingress"][0].id
    sock = root / "engine.sock"
    admitted = threading.Barrier(len(writers), timeout=4)
    peers_durable = threading.Event()
    persisted = set()
    receipt_lock = threading.Lock()
    stop_done = Evidence.stop_done

    def observe_receipt(bank, proof):
        stop_done(bank, proof)
        with receipt_lock:
            if proof.target != uncertain:
                persisted.add(proof.target)
            if set(writers[1:]).issubset(persisted):
                peers_durable.set()

    plan = CapturePlan(ID, BOOT, PROJECT, "tiding_lab_review", PROJECT + "_attachments_data",
                       root / "state", root / "maintenance.lock", root / "captures" / ID,
                       2, 120 * NS, 30 * NS)

    class LocalEngine(Engine):
        def do_POST(self):
            if self.path.endswith("/exec"):
                assert self.path.split("/")[3] == ingress
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.event(ingress, "exec_create: " + " ".join(body["Cmd"]), {"execID": EXEC_ID})
                return self.reply(201, {"Id": EXEC_ID})
            target = self.path.split("/")[3]
            assert target in writers and self.path.endswith("/stop?t=3")
            fixture.stopped.add(target)
            (root / ("stopped-" + target)).touch(mode=0o600)
            admitted.wait()
            if target == uncertain:
                # The crash scenario kills the first START after all
                # writers were admitted and the other three receipts
                # persisted. Do not rely on transport collector timing.
                assert peers_durable.wait(3)
            return self.reply(204)

    server = Client(str(sock), LocalEngine)
    server.channel = queue.Queue()
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
    thread.start()
    cli = Docker("/bin/false", sock, PROJECT, plan.database, "unused", "unused", "172.20.0.0/24", 32)
    fixture.arm_stops = cli.arm_stops
    fixture.start = cli.start
    write = os.pwrite

    def stop_receipt_eio(fd, data, offset):
        path = os.readlink(f"/proc/self/fd/{fd}")
        if path.endswith(f".stopped-{uncertain}.evidence"):
            (root / "stop-receipt-eio").touch(mode=0o600)
            raise OSError(errno.EIO, "simulated STOP receipt write failure")
        return write(fd, data, offset)

    def killed_before_exec(argv, **kwargs):
        assert argv[-2:] == ("start", uncertain)
        assert fixture.stopped == set(writers)
        assert "capture" not in fixture.events
        os._exit(23)

    # Real transition uses its positively-undispatched serial fallback so
    # death follows exactly one intention; the fake daemon is a local Unix
    # socket and the START CLI is killed before spawning any process.
    with (patch("recovery_evidence.os.pwrite", side_effect=stop_receipt_eio),
          patch.object(Evidence, "stop_done", observe_receipt),
          patch("runtime_capture.dispatch_when_ready", return_value=None),
          patch("runtime_capture.subprocess.Popen", side_effect=killed_before_exec),
          patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess(
              [], 0, stdout=b"pg_restore (PostgreSQL) 18.7\n"))):
        take_snapshot(fixture, plan, lambda *_: ({"app_sha": APP}, {"auth": 3, "history": 12}),
                      {name: IMAGE for name in INVENTORY}, min_free=1, grace=3, peer=None,
                      preflight_release=lambda: True, deadline_notice=lambda: None,
                      restore_tool=Path("/bin/false"))
    raise AssertionError("owner must die at the first START intent")


def crash_after_event_loss_during_stop_prepare(root):
    """Real capture owner exits at the post-prepare decision, before any POST."""
    import queue

    from docker_stop_authority import StopAuthority
    from runtime_capture import INVENTORY, take_snapshot
    from test_docker_stop_authority import Client, Engine, EXEC_ID
    from test_runtime_capture import APP, IMAGE

    fixture = Lifecycle()
    writers = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
    ingress = fixture.rows["ingress"][0].id
    sock = root / "engine.sock"
    plan = CapturePlan(ID, BOOT, PROJECT, "tiding_lab_review", PROJECT + "_attachments_data",
                       root / "state", root / "maintenance.lock", root / "captures" / ID,
                       2, 120 * NS, 30 * NS)

    class LocalEngine(Engine):
        def do_POST(self):
            if self.path.endswith("/exec"):
                assert self.path.split("/")[3] == ingress
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.event(ingress, "exec_create: " + " ".join(body["Cmd"]), {"execID": EXEC_ID})
                return self.reply(201, {"Id": EXEC_ID})
            target = self.path.split("/")[3]
            assert target in writers and self.path.endswith("/stop?t=3")
            (root / ("stopped-" + target)).touch(mode=0o600)
            fixture.stopped.add(target)
            return self.reply(204)

    with Client(str(sock), LocalEngine) as engine:
        engine.channel = queue.Queue()
        engine.chunked_events = True
        thread = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
        thread.start()
        cli = Docker("/bin/false", sock, PROJECT, plan.database, "unused", "unused", "172.20.0.0/24", 32)
        owners = []

        def real_arm(*args, **kwargs):
            owner = cli.arm_stops(*args, **kwargs)
            owners.append(owner)
            return owner

        fixture.arm_stops = real_arm
        intent, seal = Evidence.stop_intent, Evidence.seal_stops

        def lose_stream():
            engine.channel.put(None)
            owner = owners[0]
            owner._thread.join(2)
            assert not owner._thread.is_alive() and owner._fault and not owner._open
            (root / "events-ended").touch(mode=0o600)

        barrier = threading.Barrier(len(writers), action=lose_stream, timeout=5)

        def prepare(bank, target):
            intent(bank, target)
            barrier.wait()

        def sealed_then_die(bank, targets):
            assert owners[0]._fault
            seal(bank, targets)
            # Negative control: old code durably seals an already dead
            # batch. Death before the first POST falsely fences all peers.
            os._exit(73)

        def non_dispatch_then_die(owner, deadline):
            assert owner is owners[0] and owner._fault
            assert not owner._sent_at
            assert all(owner.evidence.get("stop-" + target) == {"id": target}
                       for target in writers)
            # Death before nondispatch receipts exercises only durable
            # pre-seal evidence. Manual reconciliation must clear it.
            os._exit(74)

        try:
            with (patch.object(Evidence, "stop_intent", prepare),
                  patch.object(Evidence, "seal_stops", sealed_then_die),
                  patch.object(StopAuthority, "_batch_not_sent", non_dispatch_then_die),
                  patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess(
                      [], 0, stdout=b"pg_restore (PostgreSQL) 18.7\n"))):
                take_snapshot(fixture, plan, lambda *_: ({"app_sha": APP}, {"auth": 3, "history": 12}),
                              {name: IMAGE for name in INVENTORY}, min_free=1, grace=3, peer=None,
                              preflight_release=lambda: True, deadline_notice=lambda: None,
                              restore_tool=Path("/bin/false"))
        finally:
            engine.channel.put(None)
            engine.shutdown()
            thread.join(1)
    raise AssertionError("owner must die at the durable STOP batch decision")


def crash_after_first_late_stop_return(root):
    """Kill a capture owner between two real late STOP recovery waves."""
    import queue

    from runtime_capture import INVENTORY, take_snapshot
    from test_docker_stop_authority import Client, Engine, EXEC_ID
    from test_runtime_capture import APP, IMAGE

    fixture = Lifecycle()
    writers = tuple(row.id for key in ("auth", "history", "chat") for row in fixture.rows[key])
    unknown, first_late, second_late, immediate = writers
    ingress = fixture.rows["ingress"][0].id
    sock = root / "engine.sock"
    plan = CapturePlan(ID, BOOT, PROJECT, "tiding_lab_review", PROJECT + "_attachments_data",
                       root / "state", root / "maintenance.lock", root / "captures" / ID,
                       2, 120 * NS, 30 * NS)
    release = threading.Event()

    class MixedEngine(Engine):
        def do_POST(self):
            if self.path.endswith("/exec"):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.event(ingress, "exec_create: " + " ".join(body["Cmd"]), {"execID": EXEC_ID})
                return self.reply(201, {"Id": EXEC_ID})
            target = self.path.split("/")[3]
            assert target in writers and self.path.endswith("/stop?t=3")
            fixture.stopped.add(target)
            (root / ("stopped-" + target)).touch(mode=0o600)
            ready.wait(timeout=4)
            if target == unknown:
                self.close_connection = True
                self.connection.shutdown(socket.SHUT_RDWR)
                return
            if target == immediate:
                return self.reply(204)
            self.wfile.write(b"HTTP/1.1 204 No Content\r\n")
            self.wfile.flush()
            # second_late never delivers a complete response before the
            # process dies, while first_late is released by immediate START.
            for _ in range(50):
                if target == first_late and release.wait(.1):
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                    return
                if target == second_late:
                    time.sleep(.1)
                self.wfile.write(b"X-Pad: ok\r\n")
                self.wfile.flush()
            raise AssertionError("owner must die between recovery waves")

    with Client(str(sock), MixedEngine) as engine:
        engine.channel = queue.Queue()
        engine.chunked_events = True
        ready = threading.Barrier(len(writers), action=lambda: engine.channel.put(None))
        thread = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
        thread.start()
        cli = Docker("/bin/false", sock, PROJECT, plan.database, "unused", "unused", "172.20.0.0/24", 32)
        late_by = None
        in_stop = False

        def arm(*args, **kwargs):
            owner = cli.arm_stops(*args, **kwargs)
            stop, reconcile = owner.stop, owner.reconcile

            def short_stop(grace, request_deadline, proof_deadline):
                nonlocal late_by, in_stop
                now = time.monotonic_ns()
                late_by = now + 4 * NS
                in_stop = True
                try:
                    return stop(grace, min(request_deadline, now + 800_000_000),
                                min(proof_deadline, now + 1700_000_000))
                finally:
                    in_stop = False

            def bounded_reconcile(proofs, deadline, **kwargs):
                return reconcile(proofs, deadline if in_stop else min(deadline, late_by), **kwargs)

            owner.stop = short_stop
            owner.reconcile = bounded_reconcile
            return owner

        fixture.arm_stops = arm
        start = fixture.start

        def durable_start(rows, *, deadline, evidence=None, admission=None):
            ids = tuple(row.id for row in rows)
            tokens = {id_: evidence.start_intent(id_) for id_ in ids}
            done = start(rows, deadline=deadline)
            for id_ in ids:
                evidence.start_done(id_, tokens[id_])
                (root / ("started-" + id_)).touch(mode=0o600)
            if ids == (immediate,):
                release.set()
            elif ids == (first_late,):
                # If aggregate audit is not yet published, these exact
                # receipts must be sufficient for the next manual owner.
                os._exit(79)
            return done

        fixture.start = durable_start
        try:
            with patch("runtime_capture.subprocess.run", return_value=subprocess.CompletedProcess(
                    [], 0, stdout=b"pg_restore (PostgreSQL) 18.7\n")):
                take_snapshot(fixture, plan, lambda *_: ({"app_sha": APP}, {"auth": 3, "history": 12}),
                              {name: IMAGE for name in INVENTORY}, min_free=1, grace=3, peer=None,
                              preflight_release=lambda: True, deadline_notice=lambda: None,
                              restore_tool=Path("/bin/false"))
        finally:
            release.set()
            engine.channel.put(None)
            engine.shutdown()
            thread.join(1)
    raise AssertionError("capture must die after the first late receipt and START")


class TestManualReconcile(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        job = JobPaths(self.root / "job", self.root / "packages", self.root / "outbox")
        self.paths = SimpleNamespace(job=job)
        self.plan = CapturePlan(ID, BOOT, PROJECT, "tiding_lab_review", PROJECT + "_attachments_data",
                                self.root / "state", self.root / "maintenance.lock",
                                self.root / "captures" / ID, 2, 120 * NS, 30 * NS)
        for path in (job.state, job.staging, job.outbox, self.plan.state_dir, self.plan.staging_dir.parent,
                     self.plan.staging_dir):
            path.mkdir(mode=0o700)
        self.docker = ManagedDocker(self.root / "docker")
        self.source = SimpleNamespace(plan=lambda id_: replace(self.plan, backup_id=id_), paths=self.paths,
                                      docker=self.docker)
        self.authors = tuple(row for name in ("auth", "history", "chat") for row in self.docker.rows[name])
        self.ingress = self.docker.rows["ingress"][0]
        self.postgres = self.docker.rows["postgres"][0]
        start = time.monotonic_ns() - NS
        self.record = RecoveryRecord(ID, BOOT, PROJECT, tuple(Container(row.id, row.service)
                                                              for row in self.authors),
                                     self.plan.state_dir / f"{ID}.json", self.plan.shared_lock,
                                     self.plan.staging_dir, start, start + 90 * NS, start + 120 * NS)
        self.evidence = Evidence(self.plan.state_dir, ID)
        self.last = job.state / "last-usable.json"
        self.last.write_bytes(b"previous-good-point\n")
        self.partial = self.plan.staging_dir / "postgres.dump"
        self.partial.write_bytes(b"not-a-complete-point")

    def initialize(self, phase="armed", *, legacy=False, pinned=False):
        if not legacy:
            starts = self.docker.writer_start_times(self.authors, None) if pinned else None
            self.evidence.scope(self.record, self.plan, self.authors, self.ingress, self.postgres, PG_GATE,
                                writer_starts=starts)
        with private_directory(self.plan.state_dir) as directory:
            fields = {"snapshot_at": "2026-12-22T11:30:10Z"} if phase == "capturing" else {}
            mark_phase(directory, self.record, phase, initial=True, **fields)

    def state(self):
        with private_directory(self.plan.state_dir) as journal:
            return read_journal_entry(journal, self.record.state_file)

    def ordinary_fence(self):
        with shared_lock(self.plan.shared_lock), private_directory(self.plan.state_dir) as journal:
            reject_unresolved_journals(self.plan, journal, time.monotonic_ns)

    def admit_stops(self):
        for row in self.authors:
            self.evidence.stop_intent(row.id)
        self.evidence.seal_stops(tuple(row.id for row in self.authors))

    def stops(self, *, count=4, remaining_unsent=False):
        self.admit_stops()
        for row in self.authors[:count]:
            self.evidence.stop_done(StopProof(row.id, "http", 204))
            self.docker.stopped.add(row.id)
        if remaining_unsent:
            for row in self.authors[count:]:
                self.evidence.stop_done(StopProof(row.id, "not-sent"))

    def expect_fenced(self, pattern):
        with self.assertRaisesRegex((CaptureError, OSError), pattern):
            reconcile(self.source, ID)
        with self.assertRaises(CaptureError):
            self.ordinary_fence()
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")
        self.assertTrue(self.partial.exists())

    def test_all_per_writer_proof_runtime_combinations(self):
        proof_outcome = {
            ("unsent", "unsent"): ("running", "not-running", "not-running"),
            ("unsent", "settled"): ("conflicting-evidence",) * 3,
            ("unsent", "unknown"): ("conflicting-evidence",) * 3,
            ("settled", "unsent"): ("running", "start", "unexpected-state"),
            ("settled", "settled"): ("running", "not-running", "not-running"),
            ("settled", "unknown"): ("unknown-start",) * 3,
            ("settled", "denied"): ("running", "denied-start", "denied-start"),
            ("unknown", "denied"): ("unknown-stop",) * 3,
            ("unknown", "unsent"): ("unknown-stop",) * 3,
            ("unknown", "settled"): ("unknown-stop",) * 3,
            ("unknown", "unknown"): ("unknown-stop",) * 3,
        }
        groups = (
            ("running",), ("exited", "created"),
            ("paused", "restarting", "removing", "dead", "unrecognized"),
        )
        for (stop, start), expected in proof_outcome.items():
            for statuses, action in zip(groups, expected):
                for status in statuses:
                    with self.subTest(stop=stop, start=start, status=status):
                        self.assertEqual(decide_writer(writer_permission(stop, start), status), action)

    def test_rejected_http_stop_does_not_grant_manual_start(self):
        self.assert_manual_observe_only(StopProof(self.authors[0].id, "http", 304))

    def test_event_first_receipt_cannot_regrant_start_after_lost_owner(self):
        # The old live owner may have seen a conflicting terminal HTTP
        # reply after the event slot was committed and then disappeared.
        self.assert_manual_observe_only(StopProof(self.authors[0].id, "event"))

    def test_durable_denial_cannot_be_retried_with_an_earlier_clean_stop(self):
        self.assert_manual_observe_only(StopProof(self.authors[0].id, "http", 204), denied=True)

    def assert_manual_observe_only(self, proof, *, denied=False):
        self.initialize("stopping")
        self.admit_stops()
        affected = self.authors[0].id
        for row in self.authors:
            self.evidence.stop_done(proof if row.id == affected else StopProof(row.id, "http", 204))
            self.docker.stopped.add(row.id)
        if denied:
            token = self.evidence.start_intent(affected)
            self.evidence.start_denied(affected, token)
        self.expect_fenced("START authority was revoked" if denied else "writer not running despite prior recovery proof")
        self.assertEqual(self.docker.stopped, {affected})
        self.assertEqual(self.evidence.start_state(affected), "denied" if denied else "unsent")
        self.assertTrue(all(self.evidence.start_state(row.id) == "settled" for row in self.authors[1:]))

    def test_operator_restored_denied_writer_resolves_without_another_start(self):
        self.initialize("stopping", pinned=True)
        self.stops()
        affected = self.authors[0].id
        self.evidence.start_denied(affected, self.evidence.start_intent(affected))
        self.expect_fenced("START authority was revoked")
        peers = {row.id for row in self.authors[1:]}
        self.assertEqual(self.docker.start_calls, [peers])

        # Outside the reconciliation, an operator restores the same ID in
        # a new generation. The original captured pin remains unchanged.
        self.docker.stopped.remove(affected)
        self.docker.writer_times[affected] = "2026-12-28T00:00:01.100000001Z"
        self.docker.events.clear()
        with patch.object(self.docker, "prove_ready", side_effect=CaptureRuntimeError("not ready")):
            self.expect_fenced("not ready")
        self.docker.generation_calls, self.docker.rollover = 0, True
        self.expect_fenced("writer generation changed during readiness")
        self.docker.rollover = False
        result = reconcile(self.source, ID)
        self.assertEqual(result["phase"], "watchdog_restored")
        self.assertFalse(self.state()["capture_ok"])
        self.assertEqual(self.docker.start_calls, [peers])
        self.assertNotIn("revoke-postgres-gate", self.docker.events)
        self.assertEqual(self.evidence.start_state(affected), "denied")
        self.assertEqual(reconcile(self.source, ID)["outcome"], "already-terminal")
        self.ordinary_fence()

    def test_denial_observation_does_not_resolve_uncertain_reader(self):
        self.initialize("capturing", pinned=True)
        self.stops()
        denied, *peers = (row.id for row in self.authors)
        self.evidence.start_denied(denied, self.evidence.start_intent(denied))
        for id_ in peers:
            self.evidence.start_done(id_, self.evidence.start_intent(id_))
        self.docker.stopped.clear()
        self.evidence.reader_intent("postgres", EXEC)
        self.expect_fenced("backup readers did not both settle")
        self.assertNotIn("revoke-postgres-gate", self.docker.events)
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(self.state()["phase"], "capturing")

    def test_denial_observation_does_not_resolve_uncertain_other_start(self):
        self.initialize("stopping", pinned=True)
        self.stops()
        denied, unknown, *peers = (row.id for row in self.authors)
        self.evidence.start_denied(denied, self.evidence.start_intent(denied))
        self.evidence.start_intent(unknown)  # still ambiguous despite running
        for id_ in peers:
            self.evidence.start_done(id_, self.evidence.start_intent(id_))
        self.docker.stopped.clear()
        self.expect_fenced("daemon START requests are unresolved")
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(self.state()["phase"], "stopping")

    def test_new_capturing_owner_loss_event_first_recovers_with_separate_clean_http_receipts(self):
        self.initialize("capturing", pinned=True)
        self.admit_stops()
        ids = tuple(row.id for row in self.authors)
        for id_ in ids:
            self.evidence.stop_done(StopProof(id_, "event"))
            self.docker.stopped.add(id_)
        for id_ in ids:
            self.evidence.record_clean_stop(StopProof(id_, "http", 204))
        self.evidence.reader_intent("archive", ARCHIVE)
        self.evidence.reader_done("archive", ARCHIVE)
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(self.docker.start_calls, [set(ids)])
        self.assertTrue(all(self.evidence.start_state(id_) == "settled" for id_ in ids))

    def test_already_started_event_receipt_cannot_shift_original_sla(self):
        # Original outage age is already 119 s: any synchronous optional
        # fsync on the independently recovered writer would push peers late.
        now = 200 * NS  # Fixed test clock, independent of runner uptime.
        armed = now - 119 * NS
        self.record = replace(self.record, armed_at_ns=armed,
                              capture_deadline_ns=armed + self.plan.budget_ns - self.plan.restart_reserve_ns,
                              recovery_deadline_ns=armed + self.plan.budget_ns)
        self.initialize("stopping", pinned=True)
        self.admit_stops()
        previous = self.authors[-1].id
        for row in self.authors:
            self.evidence.stop_done(StopProof(row.id, "event" if row.id == previous else "http",
                                              None if row.id == previous else 204))
        self.evidence.start_done(previous, self.evidence.start_intent(previous))
        peers = {row.id for row in self.authors} - {previous}
        self.docker.stopped.update(peers)
        clock = [now]
        sync = os.fsync
        delayed = []

        def expensive_optional(fd):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(f".clean-stop-{previous}.evidence"):
                delayed.append(True)
                clock[0] += 1_350_000_000
            return sync(fd)

        with (patch.object(time, "monotonic_ns", side_effect=lambda: clock[0]),
              patch.object(os, "fsync", side_effect=expensive_optional)):
            outcome = reconcile(self.source, ID)
        self.assertEqual(delayed, [])
        self.assertFalse(outcome["sla_exceeded"])
        self.assertEqual(outcome["ready_ms"], 119_000)
        self.assertEqual(self.docker.start_calls, [peers])

    def test_late_optional_receipt_keeps_maintenance_lease_but_cannot_grant_start(self):
        self.initialize("stopping", pinned=True)
        self.admit_stops()
        target = self.authors[0].id
        self.evidence.stop_done(StopProof(target, "event"))
        self.evidence.record_clean_stop(StopProof(target, "http", 204))
        entered, release = threading.Event(), threading.Event()
        get = Evidence.has_clean_stop

        def delayed(evidence, id_):
            entered.set()
            release.wait(5)
            return get(evidence, id_)

        try:
            with (shared_lock(self.plan.shared_lock) as fd,
                  patch.object(Evidence, "has_clean_stop", delayed),
                  patch("manual_reconcile.STOP_RECEIPT_WAIT_NS", 200_000_000)):
                evidence = Evidence(self.plan.state_dir, ID, owner_lock_fd=fd)
                verified = clean_stop_supplements(evidence, (target,), time.monotonic_ns() + 2 * NS)
                self.assertEqual(verified, set())
                self.assertTrue(entered.is_set())
            with self.assertRaisesRegex(CaptureError, "conflicts"):
                with shared_lock(self.plan.shared_lock):
                    self.fail("late optional reader lost the shared lease")
        finally:
            release.set()
        until = time.monotonic() + 3
        while True:
            try:
                with shared_lock(self.plan.shared_lock):
                    break
            except CaptureError:
                if time.monotonic() >= until:
                    raise
                time.sleep(.01)
        self.assertEqual(verified, set())
        self.assertEqual(self.evidence.start_state(target), "unsent")

    def test_clean_optional_waves_keep_original_deadline_for_independent_starts(self):
        target, peers = self.prepare_optional_wave()
        observed_deadlines = []
        start = self.docker.start

        def observe(rows, *, deadline, evidence, admission=None):
            observed_deadlines.append(deadline)
            return start(rows, deadline=deadline, evidence=evidence, admission=admission)

        with patch.object(self.docker, "start", side_effect=observe):
            self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertCountEqual(self.docker.start_calls, [{id_} for id_ in peers | {target}])
        self.assertEqual(len(observed_deadlines), 4)
        self.assertEqual(len(set(observed_deadlines)), 1)
        self.assertTrue(all(self.evidence.start_state(row.id) == "settled" for row in self.authors))

    def test_manual_singleton_inspect_retries_transient_error_within_same_attempt(self):
        target, peers = self.prepare_optional_wave()
        affected = self.authors[1].id
        inspected, inspect = [], self.docker.inspect

        def unavailable_once(ids, deadline):
            if len(ids) < len(self.authors) and affected in ids:
                inspected.append((ids, deadline))
                if len(inspected) == 1:
                    raise DockerReadUnavailable("temporary exact-ID read failure")
            return inspect(ids, deadline)

        with patch.object(self.docker, "inspect", side_effect=unavailable_once):
            self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertGreaterEqual(len(inspected), 2)
        self.assertTrue(all(ids == (affected,) for ids, _ in inspected))
        self.assertEqual(len({deadline for _, deadline in inspected}), 1)
        self.assertCountEqual(self.docker.start_calls, [{id_} for id_ in peers | {target}])
        self.assertTrue(all(self.evidence.start_state(row.id) == "settled" for row in self.authors))

    def test_manual_known_scope_mismatch_fences_independent_wave_starts(self):
        self.prepare_optional_wave()
        affected = self.authors[1].id
        rejected = threading.Event()
        inspect, reject = self.docker.inspect, RecoveryStartAdmission.reject

        def mismatched_scope(ids, deadline):
            rows = inspect(ids, deadline)
            if len(ids) == len(self.authors):
                return rows  # the initial post-reader scope is still valid
            if affected in ids:
                return tuple(replace(row, image="sha256:" + "a" * 64) if row.id == affected else row
                             for row in rows)
            # Other reads finish only after the actual scope veto is published.
            self.assertTrue(rejected.wait(2))
            return rows

        def observed_rejection(admission):
            reject(admission)
            rejected.set()

        with (patch.object(self.docker, "inspect", side_effect=mismatched_scope),
              patch.object(RecoveryStartAdmission, "reject", observed_rejection)):
            self.expect_fenced("Docker recovery scope differs from the exact original writers")
        self.assertTrue(rejected.is_set())
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(self.docker.stopped, {row.id for row in self.authors})
        self.assertTrue(all(self.evidence.start_state(row.id) == "unsent" for row in self.authors))

    def test_optional_wave_capacity_failure_preserves_ordinary_clean_peers(self):
        target, peers = self.prepare_optional_wave()
        with (patch("manual_reconcile.RecoveryStartWaves.prepare", return_value=False),
              patch.object(Evidence, "has_clean_stop", side_effect=AssertionError("unnecessary optional read"))):
            self.expect_fenced("writer not running despite prior recovery proof")
        self.assertEqual(self.docker.start_calls, [peers])
        self.assertEqual(self.docker.stopped, {target})
        self.assertEqual(self.evidence.start_state(target), "unsent")

    def prepare_optional_wave(self):
        self.initialize("stopping", pinned=True)
        self.admit_stops()
        target = self.authors[0].id
        for row in self.authors:
            self.evidence.stop_done(StopProof(row.id, "event" if row.id == target else "http",
                                              None if row.id == target else 204))
        self.evidence.record_clean_stop(StopProof(target, "http", 204))
        self.docker.stopped.update(row.id for row in self.authors)
        return target, {row.id for row in self.authors} - {target}

    def test_manual_mixed_http304_returns_all_three_independently_proven_event_first_peers(self):
        self.assert_mixed_event_first_recovery(corrupt=False)

    def test_manual_corrupt_supplement_does_not_veto_other_exact_event_first_peers(self):
        self.assert_mixed_event_first_recovery(corrupt=True)

    def assert_mixed_event_first_recovery(self, *, corrupt):
        self.initialize("stopping", pinned=True)
        self.admit_stops()
        ids = tuple(row.id for row in self.authors)
        for id_ in ids[:3]:
            self.evidence.stop_done(StopProof(id_, "event"))
            self.evidence.record_clean_stop(StopProof(id_, "http", 204))
        self.evidence.stop_done(StopProof(ids[3], "http", 304))
        self.docker.stopped.update(ids)
        if corrupt:
            broken = self.plan.state_dir / f"{ID}.clean-stop-{ids[0]}.evidence"
            with broken.open("r+b") as out:
                out.write(b"BAD")  # same inode, wrong frame checksum
        self.expect_fenced("writer not running despite prior recovery proof")
        expected = set(ids[1:3] if corrupt else ids[:3])
        self.assertEqual(self.docker.start_calls, [expected])
        self.assertEqual(self.docker.stopped, set(ids) - expected)
        self.assertTrue(all(self.evidence.start_state(id_) == "settled" for id_ in expected))
        self.assertTrue(all(self.evidence.start_state(id_) == "unsent" for id_ in set(ids) - expected))

    def test_crash_before_start_intent_after_restart_cannot_start_changed_generation(self):
        self.initialize("stopping", pinned=True)
        self.stops()
        affected = self.authors[0].id
        self.docker.writer_times[affected] = "2026-12-28T00:00:01.100000001Z"
        self.expect_fenced("START result did not settle or START did not dispatch")
        self.assertEqual(self.docker.stopped, {affected})
        self.assertEqual(self.evidence.start_state(affected), "denied")
        self.assertTrue(all(self.evidence.start_state(row.id) == "settled" for row in self.authors[1:]))

    def test_diagnostic_clean_stop_audit_alone_cannot_upgrade_old_event(self):
        from runtime_capture import record_stop_proofs

        self.initialize("capturing", pinned=True)
        self.admit_stops()
        ids = tuple(row.id for row in self.authors)
        for row in self.authors:
            self.evidence.stop_done(StopProof(row.id, "event" if row.id == ids[0] else "http",
                                              None if row.id == ids[0] else 204))
            self.docker.stopped.add(row.id)
        with private_directory(self.plan.state_dir) as journal:
            record_stop_proofs(journal, ID, tuple(StopProof(id_, "http", 204) for id_ in ids))
        self.expect_fenced("writer not running despite prior recovery proof")
        self.assertEqual(self.docker.stopped, {ids[0]})
        self.assertCountEqual(self.docker.start_calls, [{id_} for id_ in ids[1:]])
        self.assertEqual(self.evidence.start_state(ids[0]), "unsent")
        self.assertTrue(all(self.evidence.start_state(id_) == "settled" for id_ in ids[1:]))

    def test_legacy_capturing_304_settles_readers_before_returning_only_clean_peers(self):
        self.initialize("capturing")
        # A previous release did not allocate the new slot at all.
        for row in self.authors:
            (self.plan.state_dir / f"{ID}.clean-stop-{row.id}.evidence").unlink()
        self.admit_stops()
        ids = tuple(row.id for row in self.authors)
        for id_ in ids:
            self.evidence.stop_done(StopProof(id_, "http", 304 if id_ == ids[0] else 204))
            self.docker.stopped.add(id_)
        self.evidence.reader_intent("postgres", EXEC)
        self.docker.pg_settled = True
        self.expect_fenced("writer not running despite prior recovery proof")
        self.assertIn("check-postgres-reader", self.docker.events)
        self.assertEqual(self.evidence.reader_state("postgres"), ("settled", EXEC))
        self.assertEqual(self.docker.start_calls, [set(ids[1:])])
        self.assertEqual(self.docker.stopped, {ids[0]})

    def test_unexpected_peer_runtime_state_does_not_veto_other_exact_starts(self):
        self.initialize("recovering")
        self.stops()
        bad = self.authors[0].id
        inspect = self.docker.inspect

        def paused(ids, deadline):
            return tuple(replace(row, status="paused") if row.id == bad else row
                         for row in inspect(ids, deadline))

        with patch.object(self.docker, "inspect", side_effect=paused):
            self.expect_fenced("unexpected original writer state")
            self.expect_fenced("unexpected original writer state")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[1:]}])
        self.assertEqual(self.docker.stopped, {bad})
        self.assertEqual(self.evidence.start_state(bad), "unsent")
        self.assertEqual(self.state()["phase"], "recovering")
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(self.docker.start_calls[-1], {bad})
        self.ordinary_fence()

    def test_positively_undispatched_but_unexpectedly_down_does_not_veto_peers(self):
        self.initialize("stopping")
        self.stops(count=3, remaining_unsent=True)
        lost = self.authors[3].id
        self.docker.stopped.add(lost)
        self.expect_fenced("writer not running despite prior recovery proof")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[:3]}])
        self.assertEqual(self.docker.stopped, {lost})
        self.assertEqual(self.evidence.start_state(lost), "unsent")
        self.assertEqual(self.state()["phase"], "stopping")

    def test_capture_phase_without_all_proven_stops_refuses_every_writer(self):
        self.initialize("capturing")
        self.stops(count=3, remaining_unsent=True)
        self.expect_fenced("reader phase contradicts writer STOP evidence")
        self.assertFalse(self.docker.start_calls)
        self.assertFalse(self.docker.events)

    def test_recovering_with_earlier_reader_and_confirmed_unsent_stop_is_inconsistent(self):
        self.initialize("recovering")
        self.stops(count=3, remaining_unsent=True)
        self.evidence.reader_intent("archive", ARCHIVE)
        self.evidence.reader_done("archive", ARCHIVE)
        self.expect_fenced("reader phase contradicts writer STOP evidence")
        self.assertFalse(self.docker.start_calls)
        self.assertFalse(self.docker.events)

    def test_slow_initial_evidence_validation_does_not_spend_manual_docker_budget(self):
        self.initialize("recovering")
        self.stops()
        before = self.record.armed_at_ns + 119 * NS
        clock = SimpleNamespace(monotonic_ns=lambda: before)
        scope = Evidence.verify_scope
        inventory = self.docker.inventory
        checked = []

        def slow_scope(bank, record, plan, **options):
            rows = scope(bank, record, plan, **options)
            clock.monotonic_ns = lambda: before + 31 * NS
            return rows

        def bounded_inventory(deadline):
            checked.append(deadline - clock.monotonic_ns())
            if deadline <= clock.monotonic_ns():
                raise CaptureRuntimeError("Docker operation deadline expired before first inventory")
            return inventory(deadline)

        with (patch("manual_reconcile.time", clock), patch("runtime_capture.time", clock),
              patch.object(Evidence, "verify_scope", slow_scope),
              patch.object(self.docker, "inventory", side_effect=bounded_inventory),
              patch.object(self.docker, "prove_ready", side_effect=lambda *_: clock.monotonic_ns())):
            result = reconcile(self.source, ID)
        self.assertEqual(self.docker.start_calls, [set(row.id for row in self.authors)])
        self.assertTrue(all(budget == 30 * NS for budget in checked))
        self.assertEqual(result["phase"], "watchdog_restored_late")
        self.assertTrue(result["sla_exceeded"])
        self.assertEqual(result["ready_ms"], 150_000)
        with patch("test_manual_reconcile.time", clock):
            self.ordinary_fence()

    def test_inspect_past_manual_budget_does_not_dispatch_writer_start(self):
        self.initialize("recovering")
        self.stops()
        inspect = self.docker.inspect
        now = time.monotonic_ns()
        clock = SimpleNamespace(monotonic_ns=lambda: now)

        def delayed(ids, deadline):
            result = inspect(ids, deadline)
            clock.monotonic_ns = lambda: deadline + NS
            return result

        with (patch("manual_reconcile.time", clock),
              patch.object(self.docker, "inspect", side_effect=delayed)):
            self.expect_fenced("manual recovery budget expired before writer START")
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(self.state()["phase"], "recovering")
        self.assertTrue(all(self.evidence.start_state(row.id) == "unsent" for row in self.authors))

    def test_exact_armed_stage_is_no_stop_and_never_published(self):
        self.initialize()
        with self.assertRaises(CaptureError):
            self.ordinary_fence()
        result = reconcile(self.source, ID)
        self.assertEqual(result["phase"], "watchdog_untouched")
        self.assertIsNone(result["ready_ms"])
        self.assertFalse(self.docker.start_calls)
        self.ordinary_fence()
        self.assertTrue(self.partial.exists())  # the next capture will prune this exact private stage

    def test_visible_terminal_rename_requires_file_and_directory_sync_on_every_retry(self):
        self.initialize("recovering")
        self.stops()
        fsync, observed = os.fsync, []
        fail = "directory"
        directory = self.plan.state_dir.stat()

        def watched_sync(fd):
            inode = os.fstat(fd)
            if self.state()["phase"] == "watchdog_restored":
                terminal = self.record.state_file.stat()
                if (inode.st_dev, inode.st_ino) == (terminal.st_dev, terminal.st_ino):
                    observed.append("file")
                    if fail == "file":
                        raise OSError(errno.EIO, "simulated terminal file I/O failure")
                if (inode.st_dev, inode.st_ino) == (directory.st_dev, directory.st_ino):
                    observed.append("directory")
                    if fail == "directory":
                        raise OSError(errno.EIO, "simulated failure after real terminal rename")
            fsync(fd)

        with patch("manual_reconcile.os.fsync", side_effect=watched_sync):
            with self.assertRaisesRegex(CaptureRuntimeError, "could not be durably written"):
                reconcile(self.source, ID)
            self.assertEqual(self.state()["phase"], "watchdog_restored")
            self.assertEqual(observed, ["directory"])
            # The deployed ordinary fence intentionally observes the current
            # journal, not the durability of an already-visible rename.
            self.ordinary_fence()
            for _ in range(2):
                observed.clear()
                with self.assertRaisesRegex(CaptureRuntimeError, "visible terminal journal could not be synced"):
                    reconcile(self.source, ID)
                self.assertEqual(observed, ["file", "directory"])
            fail = "file"
            observed.clear()
            with self.assertRaisesRegex(CaptureRuntimeError, "visible terminal journal could not be synced"):
                reconcile(self.source, ID)
            self.assertEqual(observed, ["file"])
            fail = None
            observed.clear()
            self.assertEqual(reconcile(self.source, ID)["outcome"], "already-terminal")
            self.assertEqual(observed, ["file", "directory"])
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors}])
        self.assertEqual(self.docker.events.count("all-four-ready"), 1)
        self.assertFalse(self.state()["capture_ok"])
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")
        self.assertTrue(self.partial.exists())
        self.assertFalse(tuple(self.paths.job.outbox.iterdir()))

    def test_retry_after_losing_terminal_rename_does_not_repeat_durable_starts(self):
        self.initialize("recovering")
        self.stops()
        fsync = os.fsync
        directory_ino = self.plan.state_dir.stat().st_ino

        def fail_final_directory(fd):
            if os.fstat(fd).st_ino == directory_ino and self.state()["phase"] == "watchdog_restored":
                raise OSError(errno.EIO, "simulated terminal rename not durable")
            fsync(fd)

        with (patch("manual_reconcile.os.fsync", side_effect=fail_final_directory),
              self.assertRaisesRegex(CaptureRuntimeError, "could not be durably written")):
            reconcile(self.source, ID)
        self.assertEqual(self.state()["phase"], "watchdog_restored")
        # Model only the directory losing that rename on crash. Existing
        # START receipts were synced on separate files and still settle it.
        with shared_lock(self.plan.shared_lock), private_directory(self.plan.state_dir) as journal:
            mark_phase(journal, self.record, "recovering")
        with self.assertRaises(CaptureError):
            self.ordinary_fence()
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors}])
        self.assertEqual(self.docker.events.count("all-four-ready"), 2)
        self.assertFalse(self.state()["capture_ok"])
        self.ordinary_fence()

    def test_wrong_boot_terminal_does_not_sync_or_touch_writers(self):
        self.initialize("armed")
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_untouched")
        self.plan = replace(self.plan, boot_id="12345678-2222-3333-4444-555555555555")
        self.docker.events.clear()
        with (patch("manual_reconcile.os.fsync") as fsync,
              self.assertRaisesRegex(CaptureError, "journal does not match")):
            reconcile(self.source, ID)
        fsync.assert_not_called()
        self.assertFalse(self.docker.events)

    def test_owner_lost_in_stopping_recovers_only_settled_writers(self):
        self.initialize("stopping")
        self.stops(count=2, remaining_unsent=True)
        result = reconcile(self.source, ID)
        self.assertGreater(result["ready_ms"], 0)
        self.assertFalse(result["sla_exceeded"])
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[:2]}])
        self.assertEqual(self.docker.events.count("all-four-ready"), 1)
        self.assertFalse(self.state()["capture_ok"])
        self.assertEqual(reconcile(self.source, ID)["outcome"], "already-terminal")
        self.assertEqual(len(self.docker.start_calls), 1)
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")
        self.ordinary_fence()

    def test_missing_stop_receipt_is_not_process_exit_or_running_status(self):
        self.initialize("stopping")
        self.admit_stops()
        self.expect_fenced("STOP requests are unresolved")
        self.assertEqual(self.docker.events, [])

    def test_unknown_stop_in_stopping_restores_proven_peers_but_retains_fence(self):
        self.initialize("stopping")
        self.stops(count=3)
        uncertain = self.authors[3].id
        self.docker.stopped.add(uncertain)
        expected = {row.id for row in self.authors[:3]}
        self.expect_fenced("STOP requests are unresolved")
        self.assertEqual(self.docker.start_calls, [expected])
        self.assertEqual(self.docker.stopped, {uncertain})
        self.assertEqual(self.evidence.start_state(uncertain), "unsent")
        self.assertEqual(self.state()["phase"], "stopping")
        self.assertNotIn("all-four-ready", self.docker.events)
        # Repeated failure does not restart already returned writers.
        self.expect_fenced("STOP requests are unresolved")
        self.assertEqual(self.docker.start_calls, [expected])
        # Once the exact positive receipt exists, only the last ID is started.
        self.evidence.stop_done(StopProof(uncertain, "http", 204))
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(self.docker.start_calls, [expected, {uncertain}])
        self.assertFalse(self.state()["capture_ok"])
        self.ordinary_fence()

    def test_unknown_stop_does_not_restore_peers_after_reader_admission(self):
        self.initialize("capturing")
        self.stops(count=3)
        self.evidence.reader_intent("archive", ARCHIVE)
        self.expect_fenced("STOP requests are unresolved")
        self.assertEqual(self.state()["phase"], "capturing")
        self.assertFalse(self.docker.start_calls)

    def test_stopping_with_reader_intent_is_not_positive_pre_read_boundary(self):
        self.initialize("stopping")
        self.stops(count=3)
        self.evidence.reader_intent("postgres", EXEC)
        self.expect_fenced("reader evidence contradicts")
        self.assertFalse(self.docker.start_calls)

    def test_unresolved_start_is_not_replayed_during_partial_stop_recovery(self):
        self.initialize("stopping")
        self.stops(count=3)
        self.evidence.start_intent(self.authors[0].id)
        self.expect_fenced("STOP requests are unresolved")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[1:3]}])
        self.assertIn(self.authors[0].id, self.docker.stopped)
        self.assertEqual(self.evidence.start_state(self.authors[0].id), "unknown")

    def test_no_stop_in_stopping_is_untouched_even_past_original_deadline(self):
        self.record = replace(self.record, armed_at_ns=NS, capture_deadline_ns=91 * NS,
                              recovery_deadline_ns=121 * NS)
        self.initialize("stopping")
        # No-intent slots and positive daemon non-dispatch receipts both
        # prove no STOP was sent, rather than assuming it from uptime.
        self.evidence.stop_done(StopProof(self.authors[0].id, "not-sent"))
        with patch("manual_reconcile.time.monotonic_ns", return_value=181 * NS):
            result = reconcile(self.source, ID)
        self.assertEqual(result["phase"], "watchdog_untouched")
        self.assertIsNone(result["ready_ms"])
        self.assertFalse(result["sla_exceeded"])
        self.assertNotIn("ready_ns", self.state())
        self.assertFalse(self.docker.start_calls)
        self.ordinary_fence()

    def test_owner_lost_in_capture_requires_both_exact_readers(self):
        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.evidence.reader_intent("archive", ARCHIVE)
        self.docker.pg_settled = True
        with patch("manual_reconcile.ArchiveReader.remove", return_value=True) as remove:
            result = reconcile(self.source, ID)
        self.assertEqual(result["phase"], "watchdog_restored")
        self.assertEqual(self.evidence.reader_state("postgres"), ("settled", EXEC))
        self.assertEqual(self.evidence.reader_state("archive"), ("settled", ARCHIVE))
        remove.assert_called_once()
        self.assertEqual(remove.call_args.args[0], ARCHIVE)
        self.assertEqual(len(self.docker.start_calls), 1)

    def test_gate_revocation_cannot_substitute_archive_proof(self):
        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.evidence.reader_intent("archive", ARCHIVE)
        self.docker.pg_revoked = True
        with patch("manual_reconcile.ArchiveReader.remove", return_value=False):
            self.expect_fenced("readers did not both settle")
        self.assertEqual(self.evidence.reader_state("postgres"), ("settled", EXEC))
        self.assertEqual(self.evidence.reader_state("archive"), ("unknown", ARCHIVE))
        self.assertFalse(self.docker.start_calls)

    def test_manual_pending_reader_receipt_allows_safe_start_but_keeps_fence(self):
        import threading

        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.docker.pg_settled = True
        paused, release, saved = (threading.Event() for _ in range(3))
        original = Evidence.reader_done

        def delayed(bank, kind, target):
            paused.set()
            if not release.wait(4):
                raise OSError("test never released reader receipt")
            original(bank, kind, target)
            saved.set()

        try:
            with patch.object(Evidence, "reader_done", delayed):
                self.expect_fenced("writers are ready but durable reader proof is missing")
                self.assertTrue(paused.is_set())
                self.assertFalse(saved.is_set())
                self.assertEqual(self.docker.start_calls, [set(row.id for row in self.authors)])
                self.assertFalse(self.docker.stopped)
        finally:
            release.set()
            self.assertTrue(saved.wait(2))
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(len(self.docker.start_calls), 1)
        self.ordinary_fence()

    def test_reader_receipt_shortage_does_not_revoke_new_gate_or_start_writers(self):
        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.docker.pg_revoked = True  # a mutation would succeed, but is not authorized
        with patch("manual_reconcile.ReceiptWriter.arm", return_value=None):
            self.expect_fenced("readers did not both settle")
        self.assertIn("check-postgres-revoked", self.docker.events)
        self.assertNotIn("revoke-postgres-gate", self.docker.events)
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(self.evidence.reader_state("postgres"), ("unknown", EXEC))

    def test_reader_receipt_shortage_with_settled_witness_preserves_recovery_fence(self):
        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.docker.pg_settled = True
        with patch("manual_reconcile.ReceiptWriter.arm", return_value=None):
            self.expect_fenced("writers are ready but durable reader proof is missing")
        self.assertFalse(self.docker.stopped)
        self.assertNotIn("revoke-postgres-gate", self.docker.events)
        self.assertEqual(self.evidence.reader_state("postgres"), ("unknown", EXEC))
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(len(self.docker.start_calls), 1)
        self.ordinary_fence()

    def test_archive_fence_cannot_substitute_postgres_proof(self):
        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.evidence.reader_intent("archive", ARCHIVE)
        # Model spent reader budget, not actual PostgreSQL/container restart.
        clock_values = iter((0, 0))
        with (patch("manual_reconcile.ArchiveReader.remove", return_value=True),
              patch("manual_reconcile.time.sleep", side_effect=lambda _: None),
              patch("manual_reconcile.time.monotonic_ns", side_effect=lambda: next(clock_values, 6 * NS))):
            # Real plan timestamps are from another monotonic epoch; directly
            # test reader validation with a local synthetic monotonic clock.
            from manual_reconcile import settle_readers
            with self.assertRaisesRegex(CaptureRuntimeError, "both settle"):
                settle_readers(self.docker, self.plan, self.postgres, PG_GATE, self.evidence, deadline=30 * NS)
        self.assertEqual(self.evidence.reader_state("postgres"), ("unknown", EXEC))
        self.assertEqual(self.evidence.reader_state("archive"), ("settled", ARCHIVE))
        self.assertFalse(self.docker.start_calls)

    def test_owner_lost_while_returning_does_not_repeat_settled_start(self):
        self.initialize("recovering")
        self.stops()
        for row in self.authors[:2]:
            attempt = self.evidence.start_intent(row.id)
            self.evidence.start_done(row.id, attempt)
            self.docker.stopped.remove(row.id)
        reconcile(self.source, ID)
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[2:]}])
        self.ordinary_fence()

    def test_crash_after_start_intent_restores_other_peers_after_both_readers(self):
        self.initialize("recovering")
        self.stops()
        for reader, ident in (("postgres", EXEC), ("archive", ARCHIVE)):
            self.evidence.reader_intent(reader, ident)
            self.evidence.reader_done(reader, ident)
        uncertain = self.authors[0].id
        # The old process dies after fsyncing ONE START, before dispatching
        # the remaining three. Its intent cannot tell the next owner whether
        # that single START reached Engine. No Docker daemon is contacted.
        child = (
            "import os, sys; from pathlib import Path; "
            "from capture_coordinator import shared_lock; from recovery_evidence import Evidence; "
            "guard = shared_lock(Path(sys.argv[1])); guard.__enter__(); "
            "Evidence(Path(sys.argv[2]), sys.argv[3]).start_intent(sys.argv[4]); os._exit(23)"
        )
        result = subprocess.run((sys.executable, "-B", "-c", child, str(self.plan.shared_lock),
                                 str(self.plan.state_dir), ID, uncertain),
                                cwd=Path(__file__).parent, check=False, timeout=5)
        self.assertEqual(result.returncode, 23)
        self.expect_fenced("START requests are unresolved; recovery remains fenced; read-only readiness unconfirmed")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[1:]}])
        self.assertEqual(self.docker.stopped, {uncertain})
        self.assertEqual(self.state()["phase"], "recovering")
        self.assertNotIn("all-four-ready", self.docker.events)
        self.docker.stopped.remove(uncertain)  # late engine START may have applied
        self.docker.rollover = True
        with self.assertRaisesRegex(CaptureRuntimeError, "read-only readiness unconfirmed") as error:
            reconcile(self.source, ID)
        self.assertNotIn("ready_ms=", str(error.exception))
        self.assertEqual(self.docker.events.count("all-four-ready"), 1)
        self.assertEqual(self.state()["phase"], "recovering")
        with self.assertRaises(CaptureError):
            self.ordinary_fence()
        self.assertEqual(len(self.docker.start_calls), 1)
        self.assertEqual(self.evidence.start_state(uncertain), "unknown")

    def test_unknown_starts_only_return_peers_after_a_fresh_two_reader_proof(self):
        self.initialize("capturing")
        self.stops()
        self.evidence.reader_intent("postgres", EXEC)
        self.evidence.reader_intent("archive", ARCHIVE)
        uncertain = {row.id for row in self.authors[:2]}
        for target in uncertain:
            self.evidence.start_intent(target)
        self.docker.pg_settled = True
        with patch("manual_reconcile.ArchiveReader.remove", return_value=False):
            self.expect_fenced("readers did not both settle.*START requests are unresolved.*read-only readiness unconfirmed")
        self.assertFalse(self.docker.start_calls)
        self.assertNotIn("all-four-ready", self.docker.events)
        self.assertEqual(self.evidence.reader_state("postgres"), ("settled", EXEC))
        self.assertEqual(self.evidence.reader_state("archive"), ("unknown", ARCHIVE))
        with patch("manual_reconcile.ArchiveReader.remove", return_value=True) as remove:
            self.expect_fenced("START requests are unresolved")
            remove.assert_called_once()
        self.assertEqual(self.evidence.reader_state("archive"), ("settled", ARCHIVE))
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[2:]}])
        self.assertEqual(self.docker.stopped, uncertain)
        self.assertEqual(self.state()["phase"], "capturing")

    def test_combined_unknown_stop_and_start_before_readers_in_recovering(self):
        self.initialize("recovering")
        # A live owner can see a terminal STOP reply it failed to persist,
        # abort capture, enter recovery and die after another writer intent.
        self.stops(count=3)
        uncertain_stop = self.authors[3].id
        unknown_start = self.authors[0].id
        self.docker.stopped.add(uncertain_stop)
        self.evidence.start_intent(unknown_start)
        self.expect_fenced("STOP requests are unresolved.*START requests are unresolved.*read-only readiness unconfirmed")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[1:3]}])
        self.assertNotIn("all-four-ready", self.docker.events)
        self.assertEqual(self.docker.stopped, {uncertain_stop, unknown_start})
        self.assertEqual(self.state()["phase"], "recovering")

    def test_crash_after_post_arm_event_loss_can_reconcile_unsealed_intents(self):
        self.partial.unlink()
        self.plan.staging_dir.rmdir()
        child = ("import sys; from pathlib import Path; "
                 "from test_manual_reconcile import crash_after_event_loss_during_stop_prepare; "
                 "crash_after_event_loss_during_stop_prepare(Path(sys.argv[1]))")
        result = subprocess.run((sys.executable, "-B", "-c", child, str(self.root)),
                                cwd=Path(__file__).parent, check=False, timeout=12)
        self.assertIn(result.returncode, (73, 74))
        self.assertTrue((self.root / "events-ended").exists(), "real event stream must terminate")
        self.assertEqual(self.state()["phase"], "stopping")
        ids = tuple(row.id for row in self.authors)
        for id_ in ids:
            self.assertFalse((self.root / ("stopped-" + id_)).exists())
            self.assertEqual(self.evidence.get("stop-" + id_), {"id": id_})
            self.assertEqual(self.evidence.stop_state(id_), "unknown")
            self.assertEqual(self.evidence.start_state(id_), "unsent")
        self.assertTrue(all(self.evidence.reader_state(reader) == ("unsent", None)
                            for reader in ("postgres", "archive")))
        sealed = self.evidence.stops_admitted(ids)
        # Reproduce the actual operator entry point, not just a local
        # assertion about an in-memory authority's returned StopProof.
        outcome = reconcile(self.source, ID)
        self.assertEqual(result.returncode, 74)
        self.assertFalse(sealed)
        self.assertEqual(outcome["phase"], "watchdog_untouched")
        self.assertEqual(self.state()["phase"], "watchdog_untouched")
        self.assertFalse(self.docker.start_calls)
        self.assertIn("all-four-ready", self.docker.events)
        self.ordinary_fence()
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")
        self.assertFalse(tuple(self.paths.job.outbox.iterdir()))

    def test_crash_between_late_stop_recovery_waves_retains_individual_durable_proofs(self):
        self.partial.unlink()
        self.plan.staging_dir.rmdir()
        child = ("import sys; from pathlib import Path; "
                 "from test_manual_reconcile import crash_after_first_late_stop_return; "
                 "crash_after_first_late_stop_return(Path(sys.argv[1]))")
        result = subprocess.run((sys.executable, "-B", "-c", child, str(self.root)),
                                cwd=Path(__file__).parent, check=False, timeout=12)
        self.assertEqual(result.returncode, 79)
        unknown, first_late, second_late, immediate = (row.id for row in self.authors)
        untouched = {unknown, second_late}
        for row in self.authors:
            self.assertTrue((self.root / ("stopped-" + row.id)).exists())
            if row.id in untouched:
                self.docker.stopped.add(row.id)
                self.assertFalse((self.root / ("started-" + row.id)).exists())
                self.assertEqual(self.evidence.stop_state(row.id), "unknown")
                self.assertEqual(self.evidence.start_state(row.id), "unsent")
            else:
                self.assertTrue((self.root / ("started-" + row.id)).exists())
                self.assertEqual(self.evidence.stop_state(row.id), "settled")
                self.assertEqual(self.evidence.start_state(row.id), "settled")
        self.assertTrue((self.plan.state_dir / (ID + ".stops")).is_file())
        self.assertFalse((self.plan.state_dir / (ID + ".late.stops")).exists())
        self.assertEqual(self.state()["phase"], "stopping")
        self.assertTrue(all(self.evidence.reader_state(reader) == ("unsent", None)
                            for reader in ("postgres", "archive")))
        # The independent recovery owner must respect each exact receipt
        # without the final aggregate audit. No late/unknown writer can
        # be started, and neither already restored peer can be repeated.
        with self.assertRaisesRegex(CaptureError, "STOP requests are unresolved"):
            reconcile(self.source, ID)
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(self.docker.stopped, untouched)
        with self.assertRaises(CaptureError):
            self.ordinary_fence()
        self.assertEqual(self.state()["phase"], "stopping")
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")
        self.assertFalse(tuple(self.paths.job.outbox.iterdir()))

    def test_live_stop_receipt_eio_and_crashed_start_keep_only_that_exact_id_fenced(self):
        self.partial.unlink()
        self.plan.staging_dir.rmdir()
        child = ("import sys; from pathlib import Path; "
                 "from test_manual_reconcile import crash_after_live_stop_receipt_fault; "
                 "crash_after_live_stop_receipt_fault(Path(sys.argv[1]))")
        result = subprocess.run((sys.executable, "-B", "-c", child, str(self.root)),
                                cwd=Path(__file__).parent, check=False, timeout=10)
        self.assertEqual(result.returncode, 23)
        self.assertTrue((self.root / "stop-receipt-eio").exists())
        self.assertEqual(self.state()["phase"], "stopping")
        for i, row in enumerate(self.authors):
            self.assertTrue((self.root / ("stopped-" + row.id)).exists())
            self.docker.stopped.add(row.id)
            self.assertEqual(self.evidence.stop_state(row.id), "unknown" if i == 0 else "settled")
            self.assertEqual(self.evidence.start_state(row.id), "unknown" if i == 0 else "unsent")
        self.assertTrue(all(self.evidence.reader_state(reader) == ("unsent", None)
                            for reader in ("postgres", "archive")))
        for _ in range(2):
            with self.assertRaisesRegex(CaptureError, "STOP requests are unresolved"):
                reconcile(self.source, ID)
            with self.assertRaises(CaptureError):
                self.ordinary_fence()
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[1:]}])
        self.assertEqual(self.docker.stopped, {self.authors[0].id})
        self.assertEqual(self.state()["phase"], "stopping")
        self.assertNotIn("all-four-ready", self.docker.events)
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")
        self.assertTrue(self.plan.staging_dir.is_dir())
        self.assertFalse(tuple(self.paths.job.outbox.iterdir()))

    def test_unknown_stop_with_settled_start_is_not_a_terminal_proof(self):
        self.initialize("stopping")
        self.stops(count=3)
        uncertain = self.authors[3].id
        attempt = self.evidence.start_intent(uncertain)
        self.evidence.start_done(uncertain, attempt)
        self.expect_fenced("STOP requests are unresolved")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[:3]}])
        self.assertFalse(self.docker.stopped)
        self.assertEqual(self.state()["phase"], "stopping")
        self.assertEqual(self.evidence.stop_state(uncertain), "unknown")

    def test_confirmed_unsent_stop_and_admitted_start_refuse_every_writer(self):
        self.initialize("recovering")
        self.stops(count=3)
        impossible = self.authors[3].id
        self.evidence.stop_done(StopProof(impossible, "not-sent"))
        attempt = self.evidence.start_intent(impossible)
        self.expect_fenced("START evidence contradicts its STOP evidence")
        self.evidence.start_done(impossible, attempt)
        self.expect_fenced("START evidence contradicts its STOP evidence")
        self.assertFalse(self.docker.start_calls)
        self.assertFalse(self.docker.events)

    def test_same_id_unknown_stop_and_start_after_reader_admission_still_refuse(self):
        self.initialize("recovering")
        self.stops(count=3)
        uncertain = self.authors[3].id
        self.evidence.start_intent(uncertain)
        for reader, ident in (("postgres", EXEC), ("archive", ARCHIVE)):
            self.evidence.reader_intent(reader, ident)
            self.evidence.reader_done(reader, ident)
        self.expect_fenced("STOP requests are unresolved")
        self.assertFalse(self.docker.start_calls)
        self.assertFalse(self.docker.events)

    def test_armed_phase_with_admitted_stop_and_start_still_refuses(self):
        self.initialize("armed")
        self.stops(count=3)
        uncertain = self.authors[3].id
        self.evidence.start_intent(uncertain)
        self.expect_fenced("armed phase has a dispatched STOP.*START requests are unresolved.*read-only readiness unconfirmed")
        self.assertFalse(self.docker.start_calls)
        self.assertFalse(self.docker.events)

    def test_ambiguous_start_is_not_settled_by_currently_running_writer(self):
        self.initialize("recovering")
        self.stops()
        self.docker.fail_start = self.authors[1].id
        self.expect_fenced("START result did not settle")
        self.assertFalse(self.docker.stopped)  # actual daemon applied all starts
        self.expect_fenced("START requests are unresolved")
        self.assertEqual(len(self.docker.start_calls), 1)

    def test_failed_start_partial_running_is_not_a_readiness_measurement(self):
        self.initialize("recovering")
        self.stops()
        failed = self.authors[0].id
        self.docker.fail_start = failed
        actual = self.docker.start

        def partial(rows, *, deadline, evidence):
            result = actual(rows, deadline=deadline, evidence=evidence)
            self.docker.stopped.add(failed)
            return result

        with patch.object(self.docker, "start", side_effect=partial):
            with self.assertRaisesRegex(CaptureRuntimeError, "read-only readiness unconfirmed") as error:
                reconcile(self.source, ID)
        self.assertNotIn("ready_ms=", str(error.exception))
        self.assertNotIn("all-four-ready", self.docker.events)
        self.assertEqual(self.docker.stopped, {failed})
        self.assertEqual(self.evidence.start_state(failed), "unknown")
        with self.assertRaises(CaptureError):
            self.ordinary_fence()

    def test_failed_start_generation_change_invalidates_diagnostic_readiness(self):
        self.initialize("recovering")
        self.stops()
        self.docker.fail_start = self.authors[0].id
        self.docker.rollover = True
        with self.assertRaisesRegex(CaptureRuntimeError, "read-only readiness unconfirmed") as error:
            reconcile(self.source, ID)
        self.assertNotIn("ready_ms=", str(error.exception))
        self.assertEqual(self.docker.events.count("all-four-ready"), 1)
        self.assertEqual(self.state()["phase"], "recovering")
        with self.assertRaises(CaptureError):
            self.ordinary_fence()

    def test_failed_start_diagnostic_probe_timeout_does_not_invent_sla(self):
        self.initialize("recovering")
        self.stops()
        self.docker.fail_start = self.authors[0].id
        with (patch.object(self.docker, "prove_ready", side_effect=subprocess.TimeoutExpired("probe", 1)),
              self.assertRaisesRegex(CaptureRuntimeError, "read-only readiness unconfirmed") as error):
            reconcile(self.source, ID)
        self.assertIn("START result did not settle", str(error.exception))
        self.assertNotIn("ready_ms=", str(error.exception))
        self.assertEqual(self.state()["phase"], "recovering")
        with self.assertRaises(CaptureError):
            self.ordinary_fence()

    def test_failed_start_expired_budget_does_not_begin_diagnostic_probes(self):
        self.initialize("recovering")
        self.stops()
        self.docker.fail_start = self.authors[0].id
        clock = SimpleNamespace(monotonic_ns=time.monotonic_ns)
        actual = self.docker.start

        def return_after_budget(rows, *, deadline, evidence):
            result = actual(rows, deadline=deadline, evidence=evidence)
            clock.monotonic_ns = lambda: deadline + NS
            return result

        with (patch("manual_reconcile.time", clock),
              patch.object(self.docker, "start", side_effect=return_after_budget),
              self.assertRaisesRegex(CaptureRuntimeError, "read-only readiness unconfirmed") as error):
            reconcile(self.source, ID)
        self.assertNotIn("ready_ms=", str(error.exception))
        self.assertNotIn("all-four-ready", self.docker.events)
        self.assertEqual(self.state()["phase"], "recovering")
        self.assertFalse(self.docker.stopped)
        with self.assertRaises(CaptureError):
            self.ordinary_fence()

    def test_failed_start_late_diagnostic_reports_original_sla_without_terminalizing(self):
        self.record = replace(self.record, armed_at_ns=NS, capture_deadline_ns=91 * NS,
                              recovery_deadline_ns=121 * NS)
        self.initialize("recovering")
        self.stops()
        self.docker.fail_start = self.authors[0].id
        with (patch("manual_reconcile.time.monotonic_ns", return_value=181 * NS),
              self.assertRaisesRegex(CaptureRuntimeError, "ready_ms=180000, sla_exceeded=true")):
            reconcile(self.source, ID)
        self.assertEqual(self.docker.events.count("all-four-ready"), 1)
        self.assertEqual(self.state()["phase"], "recovering")
        self.assertNotIn("ready_ns", self.state())
        self.assertEqual(self.evidence.start_state(self.authors[0].id), "unknown")
        self.assertFalse(tuple(self.paths.job.outbox.iterdir()))
        with patch("test_manual_reconcile.time.monotonic_ns", return_value=181 * NS):
            with self.assertRaises(CaptureError):
                self.ordinary_fence()

    def test_exhausted_local_spawn_retry_records_nondispatch_and_allows_later_start(self):
        self.initialize("recovering")
        self.stops()
        real_transition = Docker("/bin/false", self.docker.socket_path, PROJECT, self.plan.database,
                                 "unused", "unused", "172.20.0.0/24", 32)

        def bounded_start(rows, *, deadline, evidence):
            return real_transition.start(rows, deadline=min(deadline, time.monotonic_ns() + NS // 4),
                                         evidence=evidence)

        with (patch.object(self.docker, "start", side_effect=bounded_start),
              patch("runtime_capture.subprocess.Popen", side_effect=OSError(errno.EAGAIN, "no child")) as popen):
            self.expect_fenced("START did not dispatch")
        self.assertGreaterEqual(popen.call_count, 4)
        self.assertEqual(self.docker.stopped, {row.id for row in self.authors})
        for row in self.authors:
            receipt = self.evidence.get("started-" + row.id)
            self.assertEqual(receipt["outcome"], "not-sent")
            self.assertEqual(self.evidence.start_state(row.id), "unsent")
        reconcile(self.source, ID)
        self.assertEqual(len(self.docker.start_calls), 1)
        self.ordinary_fence()

    def test_deferred_start_receipt_io_failure_does_not_veto_peers_or_admit_retry(self):
        self.assert_deferred_start_receipt_failure(stalled=False)

    def test_deferred_start_receipt_stall_does_not_veto_peers_or_block_recovery_budget(self):
        self.assert_deferred_start_receipt_failure(stalled=True)

    def assert_deferred_start_receipt_failure(self, *, stalled):
        self.initialize("recovering")
        self.stops()
        binary, launched = self.root / "docker-cli", self.root / "launched"
        binary.write_text(f'#!/bin/sh\necho "$4" >> "{launched}"\n')
        binary.chmod(0o700)
        client = Docker(binary, self.docker.socket_path, PROJECT, self.plan.database, "unused", "unused",
                        "172.20.0.0/24", 32)
        target = self.authors[0].id
        writing, release, completed = (threading.Event() for _ in range(3))
        original = Evidence.start_done

        def failed_receipt(bank, id_, token, **kwargs):
            if id_ == target:
                writing.set()
                if not stalled:
                    raise OSError(errno.EIO, "simulated receipt write failure")
                if not release.wait(5):
                    raise OSError("test never released receipt")
            original(bank, id_, token, **kwargs)
            if id_ == target:
                completed.set()

        def real_start(rows, *, deadline, evidence):
            returned = client.start(rows, deadline=deadline, evidence=evidence)
            self.docker.stopped.difference_update(launched.read_text().splitlines())
            return returned

        peers = {row.id for row in self.authors} - {target}
        try:
            with (patch.object(self.docker, "start", side_effect=real_start),
                  patch.object(Evidence, "start_done", side_effect=failed_receipt, autospec=True),
                  patch("runtime_capture.dispatch_when_ready", return_value=None)):
                self.expect_fenced("START result did not settle")
                self.assertTrue(writing.is_set())
                self.assertFalse(completed.is_set())
                self.assertFalse(self.docker.stopped)
                self.assertEqual(self.evidence.start_state(target), "unknown")
                self.assertTrue(all(self.evidence.start_state(id_) == "settled" for id_ in peers))
                self.assertCountEqual(launched.read_text().splitlines(), peers | {target})
                if not stalled:
                    self.expect_fenced("START requests are unresolved")
        finally:
            release.set()
            if stalled and writing.is_set():
                self.assertTrue(completed.wait(2))
        if stalled:
            self.wait_owner_release()
            result = reconcile(self.source, ID)
            self.assertEqual(result["phase"], "watchdog_restored")
            self.ordinary_fence()
        self.assertCountEqual(launched.read_text().splitlines(), peers | {target})

    def test_late_serial_start_intent_before_write_retains_owner(self):
        self.assert_late_start_intent_guard(after_write=False, serial=True)

    def test_late_serial_start_intent_after_write_retains_owner(self):
        self.assert_late_start_intent_guard(after_write=True, serial=True)

    def test_late_parallel_start_intent_retains_owner_until_nondispatch_receipt(self):
        self.assert_late_start_intent_guard(after_write=True, serial=False)

    def assert_late_start_intent_guard(self, *, after_write, serial):
        self.initialize("recovering")
        self.stops()
        target = self.authors[0].id
        # A previous positively unsent token is especially important: a
        # new owner could otherwise see it and overwrite the late one.
        previous = self.evidence.start_intent(target)
        self.evidence.start_done(target, previous, dispatched=False)
        binary, launched = self.root / "docker-cli", self.root / "launched"
        binary.write_text(f'#!/bin/sh\necho "$4" >> "{launched}"\n')
        binary.chmod(0o700)
        client = Docker(binary, self.docker.socket_path, PROJECT, self.plan.database, "unused", "unused",
                        "172.20.0.0/24", 32)
        stalled, release = (threading.Event() for _ in range(2))
        write = os.pwrite
        peers = {row.id for row in self.authors} - {target}

        def delayed_intent(fd, data, offset):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(f".start-{target}.evidence"):
                count = write(fd, data, offset) if after_write else None
                stalled.set()
                if not release.wait(5):
                    raise OSError("test never released intent")
                if after_write:
                    return count
            return write(fd, data, offset)

        def real_start(rows, *, deadline, evidence):
            returned = client.start(rows, deadline=deadline, evidence=evidence)
            self.docker.stopped.difference_update(launched.read_text().splitlines())
            return returned

        fallback = patch("runtime_capture.dispatch_when_ready", return_value=None) if serial else nullcontext()
        with patch.object(self.docker, "start", side_effect=real_start):
            try:
                with (fallback, patch("manual_reconcile.MANUAL_BUDGET_NS", 3 * NS),
                      patch("recovery_evidence.os.pwrite", side_effect=delayed_intent)):
                    began = time.monotonic()
                    self.expect_fenced("START result did not settle")
                    self.assertLess(time.monotonic() - began, 3)
                    self.assertTrue(stalled.is_set())
                    self.assertCountEqual(launched.read_text().splitlines(), peers)
                    self.assertEqual(self.docker.stopped, {target})
                    self.assertTrue(all(self.evidence.start_state(id_) == "settled" for id_ in peers))
                    if after_write:
                        self.assertEqual(self.evidence.start_state(target), "unknown")
                    else:
                        self.assertEqual(self.evidence.start_state(target), "unsent")
                        self.assertEqual(self.evidence.get("start-" + target)["token"], previous)
                    # Both a new owner and ordinary maintenance must be
                    # refused by the actual kernel lock, not just journal.
                    with self.assertRaisesRegex(CaptureError, "capture conflicts"):
                        reconcile(self.source, ID)
                    child = subprocess.run((sys.executable, "-B", "-c",
                                            "from pathlib import Path; import sys\n"
                                            "from capture_coordinator import shared_lock\n"
                                            "with shared_lock(Path(sys.argv[1])): pass",
                                            str(self.plan.shared_lock)), cwd=Path(__file__).parent,
                                           capture_output=True, text=True, timeout=5)
                    self.assertNotEqual(child.returncode, 0)
                    self.assertIn("capture conflicts", child.stderr)
            finally:
                release.set()
            self.wait_owner_release()
            self.assertCountEqual(launched.read_text().splitlines(), peers)
            canceled = self.evidence.get("start-" + target)["token"]
            self.assertNotEqual(canceled, previous)
            self.assertEqual(self.evidence.get("started-" + target),
                             {"id": target, "token": canceled, "outcome": "not-sent"})
            self.assertEqual(self.evidence.start_state(target), "unsent")
            result = reconcile(self.source, ID)
        self.assertEqual(result["phase"], "watchdog_restored")
        self.assertCountEqual(launched.read_text().splitlines(), peers | {target})
        final = self.evidence.get("start-" + target)["token"]
        self.assertNotEqual(final, canceled)
        self.assertEqual(self.evidence.get("started-" + target),
                         {"id": target, "token": final, "outcome": "settled"})
        self.ordinary_fence()

    def wait_owner_release(self):
        until = time.monotonic() + 2
        while True:
            try:
                with shared_lock(self.plan.shared_lock):
                    return
            except CaptureError:
                if time.monotonic() >= until:
                    raise
                time.sleep(.01)

    def test_missing_start_owner_guard_skips_only_that_id(self):
        self.initialize("recovering")
        self.stops()
        binary, launched = self.root / "docker-cli", self.root / "launched"
        binary.write_text(f'#!/bin/sh\necho "$4" >> "{launched}"\n')
        binary.chmod(0o700)
        client = Docker(binary, self.docker.socket_path, PROJECT, self.plan.database, "unused", "unused",
                        "172.20.0.0/24", 32)
        target = self.authors[0].id
        peers = {row.id for row in self.authors} - {target}
        pin, attempts = Evidence.pin_owner, 0

        def missing_guard(bank):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise OSError(errno.EMFILE, "no local lock duplicate")
            return pin(bank)

        def real_start(rows, *, deadline, evidence):
            returned = client.start(rows, deadline=deadline, evidence=evidence)
            self.docker.stopped.difference_update(launched.read_text().splitlines())
            return returned

        with patch.object(self.docker, "start", side_effect=real_start):
            with patch.object(Evidence, "pin_owner", side_effect=missing_guard, autospec=True):
                self.expect_fenced("START result did not settle")
            self.assertCountEqual(launched.read_text().splitlines(), peers)
            self.assertEqual(self.evidence.start_state(target), "unsent")
            self.assertIsNone(self.evidence.get("start-" + target))
            self.assertTrue(all(self.evidence.start_state(id_) == "settled" for id_ in peers))
            self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertCountEqual(launched.read_text().splitlines(), peers | {target})
        self.ordinary_fence()

    def test_repairing_unexecutable_docker_allows_real_popen_retry(self):
        self.initialize("recovering")
        self.stops()
        binary = self.root / "docker-cli"
        launched = self.root / "launched"
        binary.write_text(f'#!/bin/sh\necho "$4" >> "{launched}"\n')
        binary.chmod(0o600)
        client = Docker(binary, self.docker.socket_path, PROJECT, self.plan.database, "unused", "unused",
                        "172.20.0.0/24", 32)

        def start(rows, *, deadline, evidence):
            result = client.start(rows, deadline=deadline, evidence=evidence)
            if result:
                self.docker.stopped.difference_update(row.id for row in rows)
            return result

        with patch.object(self.docker, "start", side_effect=start):
            with patch("runtime_capture.subprocess.Popen", wraps=subprocess.Popen) as popen:
                self.expect_fenced("START did not dispatch")
            self.assertEqual(popen.call_count, 4)
            self.assertFalse(launched.exists())
            self.assertEqual(self.docker.stopped, {row.id for row in self.authors})
            self.assertTrue(all(self.evidence.get("started-" + row.id)["outcome"] == "not-sent"
                                for row in self.authors))
            binary.chmod(0o700)
            result = reconcile(self.source, ID)
        self.assertEqual(result["phase"], "watchdog_restored")
        self.assertCountEqual(launched.read_text().splitlines(), [row.id for row in self.authors])
        self.ordinary_fence()

    def test_real_exec_errors_are_terminal_nondispatch_but_launched_cli_is_not(self):
        self.initialize("recovering")
        self.stops()
        row = self.authors[0]
        binary = self.root / "docker-cli"
        client = Docker(binary, self.docker.socket_path, PROJECT, self.plan.database, "unused", "unused",
                        "172.20.0.0/24", 32)

        with shared_lock(self.plan.shared_lock) as owner_fd:
            owned_evidence = Evidence(self.plan.state_dir, ID, owner_lock_fd=owner_fd)
            def check_not_sent(error):
                attempts = []

                # Use the actual Popen before patching its reference in the
                # shared subprocess module, so this observes real errno values.
                spawn = subprocess.Popen

                def traced(*args, **kwargs):
                    try:
                        return spawn(*args, **kwargs)
                    except OSError as exc:
                        attempts.append(exc.errno)
                        raise

                with patch("runtime_capture.subprocess.Popen", side_effect=traced):
                    self.assertFalse(client.start((row,), deadline=time.monotonic_ns() + 2 * NS,
                                                  evidence=owned_evidence))
                self.assertEqual(attempts, [error])
                self.assertEqual(self.evidence.start_state(row.id), "unsent")

            check_not_sent(errno.ENOENT)
            binary.write_text("invalid executable format\n")
            binary.chmod(0o700)
            check_not_sent(errno.ENOEXEC)
            with binary.open("w") as writer:
                writer.write("#!/bin/sh\nexit 0\n")
                writer.flush()
                check_not_sent(errno.ETXTBSY)
            launched = self.root / "launched"
            binary.write_text(f'#!/bin/sh\necho called >> "{launched}"\nexit 127\n')
            self.assertFalse(client.start((row,), deadline=time.monotonic_ns() + 2 * NS, evidence=owned_evidence))
            self.assertEqual(self.evidence.start_state(row.id), "unknown")
            self.assertFalse(client.start((row,), deadline=time.monotonic_ns() + 2 * NS, evidence=owned_evidence))
            self.assertEqual(launched.read_text(), "called\n")

    def test_nondispatch_of_old_token_does_not_settle_new_start(self):
        self.initialize("recovering")
        self.stops()
        cid = self.authors[0].id
        first = self.evidence.start_intent(cid)
        self.evidence.start_done(cid, first, dispatched=False)
        second = self.evidence.start_intent(cid)
        self.assertNotEqual(first, second)
        self.expect_fenced("START requests are unresolved")
        with self.assertRaisesRegex(CaptureError, "no matching attempt"):
            self.evidence.start_done(cid, first, dispatched=False)
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors[1:]}])
        self.assertEqual(self.docker.stopped, {cid})
        self.assertEqual(self.evidence.start_state(cid), "unknown")

    def test_missing_or_corrupted_reserved_slot_is_not_positive_nondispatch(self):
        self.initialize("recovering")
        self.stops()
        missing = "start-" + self.authors[2].id
        path = self.plan.state_dir / f"{ID}.{missing}.evidence"
        with path.open("r+b") as output:
            output.write(b"PARTIAL")
        self.expect_fenced("damaged recovery evidence")
        path.unlink()
        self.expect_fenced("slot is missing")
        self.assertFalse(self.docker.start_calls)

    def test_after_sla_proves_readiness_but_does_not_authorize_point(self):
        self.record = replace(self.record, armed_at_ns=NS, capture_deadline_ns=91 * NS,
                              recovery_deadline_ns=121 * NS)
        self.initialize("recovering")
        self.stops()
        with patch("manual_reconcile.time.monotonic_ns", return_value=181 * NS):
            result = reconcile(self.source, ID)
        self.assertTrue(result["sla_exceeded"])
        self.assertGreater(result["ready_ms"], 120_000)
        self.assertEqual(self.state()["phase"], "watchdog_restored_late")
        self.assertFalse(self.state()["capture_ok"])

    def test_changed_writer_during_readiness_is_fenced_with_no_duplicate_start(self):
        self.initialize("recovering")
        self.stops()
        self.docker.rollover = True
        self.expect_fenced("generation changed")
        self.assertEqual(len(self.docker.start_calls), 1)
        self.docker.rollover = False
        reconcile(self.source, ID)
        self.assertEqual(len(self.docker.start_calls), 1)

    def test_original_writer_exits_between_readiness_and_terminal_inventory(self):
        self.initialize("recovering")
        self.stops()
        inventory = self.docker.inventory

        def fails_after_readiness(deadline):
            if "all-four-ready" in self.docker.events:
                self.docker.stopped.add(self.authors[0].id)
            return inventory(deadline)

        with patch.object(self.docker, "inventory", side_effect=fails_after_readiness) as checks:
            self.expect_fenced("original writer is not running after readiness")
        self.assertEqual(checks.call_count, 2)
        self.assertEqual(self.docker.events.count("all-four-ready"), 1)
        self.assertEqual(self.state()["phase"], "recovering")
        self.assertEqual(len(self.docker.start_calls), 1)
        self.expect_fenced("writer not running despite prior recovery proof")
        self.docker.stopped.remove(self.authors[0].id)  # independently returned to running
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(len(self.docker.start_calls), 1)
        self.ordinary_fence()

    def test_inventory_mismatch_fails_before_mutating(self):
        self.initialize("capturing")
        self.stops()
        self.docker.rows["ingress"] = (replace(self.ingress, id="f" * 64),)
        self.expect_fenced("inventory changed")
        self.assertFalse(self.docker.start_calls)

    def test_legacy_and_foreign_boot_are_never_adopted(self):
        self.initialize("stopping", legacy=True)
        self.expect_fenced("legacy journals remain fenced")
        self.plan = replace(self.plan, boot_id="12345678-2222-3333-4444-555555555555")
        self.expect_fenced("journal does not match")
        self.assertEqual(self.docker.events, [])

    def test_job_and_maintenance_locks_prevent_overlap(self):
        self.initialize("stopping")
        self.stops()
        with private_directory(self.paths.job.state) as directory, private_lock(directory):
            with self.assertRaisesRegex(RuntimeError, "backup job"):
                reconcile(self.source, ID)
        with shared_lock(self.plan.shared_lock):
            with self.assertRaisesRegex(CaptureError, "conflicts"):
                reconcile(self.source, ID)
        self.assertEqual(self.docker.events, [])

    def test_duplicate_intent_and_untrusted_permissions_refused(self):
        self.initialize("stopping")
        self.stops()
        with self.assertRaisesRegex(CaptureError, "already admitted"):
            self.evidence.stop_intent(self.authors[0].id)
        (self.plan.state_dir / f"{ID}.stopped-{self.authors[0].id}.evidence").chmod(0o644)
        self.expect_fenced("unsafe recovery evidence permissions")
        self.assertEqual(self.docker.events, [])

    def test_cli_wires_operator_stage_and_refuses_options_not_in_scope(self):
        self.initialize("stopping")
        self.stops()
        with (patch("backup_runtime.load_source", return_value=self.source) as load,
              patch.object(sys, "argv", ["backup_runtime.py", "reconcile", "--reconcile-stage", ID]),
              patch("sys.stdout", new_callable=io.StringIO) as stdout):
            self.assertEqual(main(), 0)
            load.assert_called_once_with("/etc/tiding-backup/source.json", lab=False)
            result = json.loads(stdout.getvalue())
        self.assertEqual(result["stage_id"], ID)
        self.assertEqual(result["outcome"], "restored")
        for extra in ([], ["--reconcile-stage", "../stage"], ["--reconcile-stage", ID, "--pre-migration"]):
            with (patch("backup_runtime.load_source") as load,
                  patch.object(sys, "argv", ["backup_runtime.py", "reconcile", *extra]),
                  self.assertRaises(CaptureError)):
                main()
            load.assert_not_called()

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_and_locks_with_private_fake_docker(self):
        self.assert_private_cli_recovery(blocked=False)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_returns_other_writers_while_previously_started_peer_is_down(self):
        self.assert_private_cli_recovery(blocked=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_recovers_owner_death_during_stop_intent_preparation(self):
        self.assert_private_cli_recovery(blocked=False, pre_batch_crash=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_recovers_owner_death_after_positive_postgres_revoke(self):
        self.assert_private_cli_recovery(blocked=False, pg_revoke_crash=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_start_intent_eio_isolated_even_without_dispatch_workers(self):
        # Fail at every worker creation boundary, including the case where
        # Thread.start creates the thread and then raises. The group gate
        # must exclude those threads before serial dispatch can begin.
        for fail_at in range(1, 5):
            for created in (False, True):
                with self.subTest(fail_at=fail_at, created=created):
                    self.assert_private_cli_recovery(blocked=False,
                                                     start_fault=(fail_at, created, False))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_serial_intent_write_may_have_happened_fences_only_that_writer(self):
        self.assert_private_cli_recovery(blocked=False, start_fault=(1, True, True))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_parallel_intent_eio_has_same_peer_isolation(self):
        self.assert_private_cli_recovery(blocked=False, start_fault=(0, False, False))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_transient_receipt_worker_failure_does_not_lose_start(self):
        for created in (False, True):
            with self.subTest(created=created):
                self.assert_private_cli_recovery(blocked=False, receipt_fault=(False, created))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_persistent_receipt_worker_shortage_keeps_start_unsent(self):
        for created in (False, True):
            with self.subTest(created=created):
                self.assert_private_cli_recovery(blocked=False, receipt_fault=(True, created))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_receipt_worker_shortage_cannot_lose_archive_delete_proof(self):
        for persistent in (False, True):
            for created in (False, True):
                with self.subTest(persistent=persistent, created=created):
                    self.assert_private_cli_recovery(blocked=False, archive_revoke=True,
                                                     receipt_fault=(persistent, created))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_slow_start_intent_cannot_spend_safe_peers_budget(self):
        for after_write in (False, True):
            with self.subTest(after_write=after_write):
                self.assert_private_cli_recovery(blocked=False, intent_stall=(after_write,))

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_stalled_optional_receipt_cannot_delay_three_clean_peers(self):
        for already_started in (True, False):
            with self.subTest(already_started=already_started):
                self.assert_private_cli_recovery(blocked=False, supplement_stall=already_started)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_subset_inspect_failure_recovers_proven_peers_and_retries_only_missing_id(self):
        self.assert_private_cli_recovery(blocked=False, supplement_stall=False, subset_inspect_fault=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_durable_start_proof_does_not_repeat_sync_before_readiness(self):
        self.assert_private_cli_recovery(blocked=False, post_start_sync=True)

    def test_new_owner_must_verify_existing_start_receipt_before_any_mutation(self):
        self.initialize("recovering")
        self.stops()
        previous = self.authors[0].id
        token = self.evidence.start_intent(previous)
        self.evidence.start_done(previous, token)
        self.docker.stopped.remove(previous)
        sync = os.fsync

        def failed_existing_receipt(fd):
            if os.readlink(f"/proc/self/fd/{fd}").endswith(f".started-{previous}.evidence"):
                raise OSError(errno.EIO, "simulated existing START receipt sync failure")
            return sync(fd)

        with patch("recovery_evidence.os.fsync", side_effect=failed_existing_receipt):
            self.expect_fenced("simulated existing START receipt sync failure")
        self.assertFalse(self.docker.events)
        self.assertFalse(self.docker.start_calls)
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.assertEqual(self.docker.start_calls, [{row.id for row in self.authors} - {previous}])
        self.assertEqual(self.evidence.get("started-" + previous)["token"], token)
        self.ordinary_fence()

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_existing_revocation_witness_allows_safe_starts_without_receipt_worker(self):
        self.assert_private_cli_recovery(blocked=False, pg_revoke_crash=True, pg_receipt_shortage=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_applied_start_with_lost_reply_has_readonly_readiness_diagnostic(self):
        self.assert_private_cli_recovery(blocked=False, lost_start_response=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_takeover_restores_three_safe_peers_then_observes_readiness(self):
        self.assert_private_cli_recovery(blocked=False, prior_start_unresolved=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_takeover_incomplete_diagnostic_inventory_reports_unconfirmed(self):
        self.assert_private_cli_recovery(blocked=False, prior_start_unresolved=True,
                                         incomplete_diagnostic_inspect=True)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_real_cli_takeover_incomplete_preflight_reports_unconfirmed_without_retry(self):
        for fault in ("inventory", "peers"):
            with self.subTest(fault=fault):
                self.assert_private_cli_recovery(blocked=False, prior_start_unresolved=True,
                                                 incomplete_before_start=fault)

    def runbook_cohort(self):
        required = {
            "backup_runtime.py", "capture_coordinator.py", "runtime_capture.py",
            "docker_stop_authority.py", "postgres_reader.py", "archive_reader.py",
            "manual_reconcile.py", "recovery_evidence.py",
            "active_config.py", "backup_job.py", "capture_staging.py",
            "source_bundle.py", "source_delivery.py",
        }
        runbook = Path(__file__).with_name("operations.md").read_text(encoding="utf-8")
        _, heading, rule = runbook.partition("- **Обновление и ручное восстановление.**")
        listing, separator, _ = rule.partition("одним согласованным")
        self.assertTrue(heading and separator, "runbook must define one atomic install cohort")
        return required, re.findall(r"`([a-z_]+\.py)`", listing)

    def test_runbook_atomic_bundle_contains_all_compatibility_modules(self):
        required, files = self.runbook_cohort()
        self.assertCountEqual(files, required)

    @unittest.skipIf(os.geteuid() == 0, "source CLI deliberately requires nonroot")
    def test_runbook_atomic_bundle_recovers_archive(self):
        self.assert_runbook_upgrade()

    def assert_runbook_upgrade(self, previous=None):
        """Overlay the documented files on an earlier installation, not the checkout.

        The ordinary unit suite runs without Git history, using a local fixture
        with the previous ArchiveReader.remove signature and unchanged modules.
        A release rehearsal can pass the actual old backup source directory to
        exercise the identical CLI scenario and old lock before/after recovery.
        """
        source = Path(__file__).parent
        required, files = self.runbook_cohort()
        installed = self.root / "installed"
        installed.mkdir()
        for module in (previous or source).glob("*.py"):
            if not module.name.startswith("test_") and (previous is not None or module.name not in required):
                shutil.copyfile(module, installed / module.name)
        if previous is None:
            # Model the incompatible old keyword-only signature without vendoring
            # old source, which would otherwise depend on Git history in CI.
            shutil.copyfile(source / "archive_reader.py", installed / "_archive_fixture.py")
            (installed / "archive_reader.py").write_text(
                "from _archive_fixture import ArchiveReader as _Reader\n"
                "class ArchiveReader(_Reader):\n"
                "    def remove(self, target, deadline, *, name):\n"
                "        return super().remove(target, deadline, name=name)\n",
                encoding="utf-8")
        for filename in files:
            shutil.copyfile(source / filename, installed / filename)
        self.assert_private_cli_recovery(blocked=False, archive_revoke=True,
                                         installation=installed, previous_install=previous, runbook_cleanup=True)
        self.assertCountEqual(files, required)

    def test_batch_scope_mismatch_or_missing_slot_do_not_clear_fence(self):
        self.initialize("stopping")
        ids = tuple(row.id for row in self.authors)
        self.evidence.put("stop-batch", {"ids": list(reversed(ids))}, create_only=True)
        self.expect_fenced("invalid STOP batch admission evidence")
        (self.plan.state_dir / f"{ID}.stop-batch.evidence").unlink()
        self.expect_fenced("slot is missing")
        self.assertFalse(self.docker.events)

    def test_blank_batch_with_later_evidence_is_not_positive_non_dispatch(self):
        self.initialize("stopping")
        target = self.authors[0].id
        self.evidence.stop_intent(target)
        self.evidence.stop_done(StopProof(target, "http", 204))
        self.expect_fenced("STOP batch non-dispatch contradicts")
        self.assertFalse(self.docker.events)

    @contextmanager
    def private_cli_daemon(self, path, archive_revoke):
        if not archive_revoke:
            with socket.socket(socket.AF_UNIX) as daemon:
                daemon.bind(str(path))
                yield daemon
            return
        from test_docker_stop_authority import Client, Engine

        class RemoveEngine(Engine):
            def do_DELETE(self):
                self.server.calls.append(self.path)
                self.reply(204 if len(self.server.calls) == 1
                           and self.path == ROOT + f"/containers/{ARCHIVE}?force=true&v=true" else 404)

        with Client(str(path), RemoveEngine) as daemon:
            daemon.calls = []
            thread = threading.Thread(target=daemon.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            thread.start()
            try:
                yield daemon
            finally:
                daemon.shutdown()
                thread.join(2)

    def assert_private_cli_recovery(self, *, blocked, pre_batch_crash=False, pg_revoke_crash=False,
                                    archive_revoke=False, installation=None, previous_install=None,
                                    start_fault=None, receipt_fault=None, intent_stall=None,
                                    post_start_sync=False, pg_receipt_shortage=False,
                                    lost_start_response=False, prior_start_unresolved=False,
                                    incomplete_diagnostic_inspect=False, incomplete_before_start=None,
                                    runbook_cleanup=False, supplement_stall=None, subset_inspect_fault=False):
        # No Docker daemon, system daemon, credentials or application services.
        root = Path(tempfile.mkdtemp(prefix="cli-", dir=self.root))
        paths = Paths(root)
        paths.initialize()
        fixture = Path(__file__).with_name("source-config.example.json")
        binary = root / "docker.py"
        binary.write_text('''#!/usr/bin/env python3
import json
from pathlib import Path
import sys
root = Path(__file__).parent
rows = json.loads((root / "rows").read_text())
assert sys.argv[1:3] == ["--host", "unix://" + str(root / "docker.sock")]
args = sys.argv[3:]
if args[0:2] == ["container", "ls"]:
    print("\\n".join(rows))
elif args[0:3] == ["container", "inspect", "--format"]:
    targets = args[4:]
    with (root / "inspect-calls").open("a") as out:
        out.write(str(len(targets)) + "\\n")
    unavailable = root / "subset-inspect-unavailable"
    if unavailable.exists() and len(targets) < 4 and unavailable.read_text() in targets and "StartedAt" not in args[3]:
        (root / "subset-inspect-observed").touch()
        raise SystemExit(1)
    fault = root / "incomplete-inspect"
    if fault.exists() and fault.read_text() in ("", "inventory" if len(targets) == 7 else "peers"):
        assert len(targets) > 1
        targets = targets[:1]
        (root / "incomplete-inspect-observed").touch()
    for cid in targets:
        project, service, image, ip = rows[cid]
        if "StartedAt" in args[3]:
            fields = [cid, "2026-12-22T11:30:10Z"]
            if "Pid" in args[3]:
                fields.append(str(301 + int(cid, 16)))
            print(*fields)
        else:
            status = "exited" if (root / cid).exists() else "running"
            print(" ".join(json.dumps(value) for value in (cid, project, service, image, status, ip)))
elif len(args) == 2 and args[0] == "start":
    with (root / "start-calls").open("a") as out:
        out.write(args[1] + "\\n")
    (root / ("start-called-" + args[1])).touch(exist_ok=False)
    (root / args[1]).unlink()
    lost = root / "lost-start-response"
    if lost.exists() and lost.read_text() == args[1]:
        sys.exit(127)  # daemon applied the operation, CLI reply was lost
elif args[:1] == ["exec"]:
    assert args[1] in rows
    if args[2] == "wget":
        assert rows[args[1]][1] == "ingress"
        with (root / "ready-calls").open("a") as out:
            out.write(args[-1] + "\\n")
    else:
        import subprocess
        assert rows[args[1]][1] == "postgres" and args[2:4] == ["/bin/sh", "-ec"]
        gate = root / Path(args[6]).name
        with (root / "pg-commands").open("a") as out:
            out.write(json.dumps(args[4]) + "\\n")
        reply = subprocess.run([*args[2:6], str(gate)], capture_output=True, text=True, check=False)
        sys.stdout.write(reply.stdout.replace(str(gate), args[6]))
        raise SystemExit(reply.returncode)
else:
    raise SystemExit(4)
''', encoding="utf-8")
        binary.chmod(0o700)
        cfg = json.loads(fixture.read_text())
        cfg.pop("capture_luks_uuid")  # production-only storage pin
        cfg.update({
            "uid": os.geteuid(), "machine_id": Path("/etc/machine-id").read_text().strip(),
            "runtime_dir": str(root), "capture_socket": str(root / "capture.sock"),
            "project": PROJECT, "database": self.plan.database, "docker_cli": str(binary),
            "docker_socket": str(root / "docker.sock"), "pg_restore": "/bin/false",
            "release_manifest": str(root / "release.json"), "age_cli": str(root / "age"),
            "web_root": str(root / "web"), "config_files": {"compose.yaml": str(root / "compose.yaml")},
            "recipients": ["age1" + ("q" * 58), "age1" + ("p" * 58)],
            "maintenance_policy": "dual-writer-pins-v1", "bridge_subnet": "172.27.0.0/24",
        })
        config = root / "source.json"
        config.write_text(json.dumps(cfg))
        config.chmod(0o600)
        plan = replace(self.plan, boot_id=boot(), state_dir=paths.journal, shared_lock=paths.lock,
                       staging_dir=paths.captures / ID)
        plan.staging_dir.mkdir(mode=0o700)
        record = replace(self.record, boot_id=plan.boot_id, shared_lock=plan.shared_lock,
                         staging_dir=plan.staging_dir, state_file=plan.state_dir / f"{ID}.json")
        if post_start_sync:
            now = time.monotonic_ns()
            prior_age = min(115 * NS, now - NS)
            armed = now - prior_age
            record = replace(record, armed_at_ns=armed,
                             capture_deadline_ns=armed + plan.budget_ns - plan.restart_reserve_ns,
                             recovery_deadline_ns=armed + plan.budget_ns)
        evidence = Evidence(plan.state_dir, ID)
        writer_times = ({row.id: "2026-12-22T11:30:10Z" for row in self.authors}
                        if supplement_stall is not None else None)
        evidence.scope(record, plan, self.authors, self.ingress, self.postgres, PG_GATE,
                       writer_starts=writer_times)
        with private_directory(plan.state_dir) as journal:
            capturing = pg_revoke_crash or archive_revoke
            phase = "stopping" if pre_batch_crash else "capturing" if capturing else "recovering"
            fields = {"snapshot_at": "2026-12-22T11:30:10Z"} if capturing else {}
            mark_phase(journal, record, phase, initial=True, **fields)
        previous = self.authors[-1]
        missing = ()
        gate = root / Path(PG_GATE).name
        if not pre_batch_crash:
            for row in self.authors:
                evidence.stop_intent(row.id)
            evidence.seal_stops(tuple(row.id for row in self.authors))
            for row in self.authors:
                is_optional = supplement_stall is not None and row == previous
                evidence.stop_done(StopProof(row.id, "event" if is_optional else "http",
                                              None if is_optional else 204))
            if supplement_stall is False:
                evidence.record_clean_stop(StopProof(previous.id, "http", 204))
            missing = self.authors if (pg_revoke_crash or archive_revoke or start_fault or intent_stall
                                       or post_start_sync or supplement_stall is False) else self.authors[:-1]
            if pg_revoke_crash:
                from runtime_capture import PG_CREATE_GATE
                subprocess.run(("/bin/sh", "-ec", PG_CREATE_GATE, "gate", str(gate)),
                               capture_output=True, check=True, timeout=5)
                evidence.reader_intent("postgres", EXEC)
            elif archive_revoke:
                evidence.reader_intent("postgres", EXEC)
                evidence.reader_done("postgres", EXEC)
                evidence.reader_intent("archive", ARCHIVE)
            elif (start_fault is None and intent_stall is None and not post_start_sync
                  and supplement_stall is not False):
                attempt = evidence.start_intent(previous.id)
                if not prior_start_unresolved:
                    evidence.start_done(previous.id, attempt)
            for row in (*missing, *((previous,) if blocked else ())):
                (root / row.id).touch(mode=0o600)
        partial = plan.staging_dir / "postgres.dump"
        partial.write_bytes(b"partial database bytes")
        last = paths.job.state / "last-usable.json"
        last.write_bytes(b"previous-good-point\n")
        all_rows = [row for rows in self.docker.rows.values() for row in rows]
        (root / "rows").write_text(json.dumps({
            row.id: [row.project, row.service, row.image, f"172.27.0.{i}"]
            for i, row in enumerate(all_rows, 2)
        }))
        with self.private_cli_daemon(Path(cfg["docker_socket"]), archive_revoke) as daemon:
            Path(cfg["docker_socket"]).chmod(0o600)
            cli = (sys.executable, "-B", str((installation or Path(__file__).parent) / "backup_runtime.py"))
            options = ("--config", str(config), "--lab")
            command = (*cli, "reconcile", *options, "--reconcile-stage", ID)
            maintenance = (*cli, "lock", *options, "--", "/usr/bin/true")
            rollback = None
            if previous_install is not None:
                rollback = (sys.executable, "-B", str(previous_install / "backup_runtime.py"),
                            "lock", *options, "--", "/usr/bin/true")
                denied = subprocess.run(rollback, capture_output=True, text=True, timeout=8)
                self.assertEqual(denied.returncode, 1, denied.stderr)
                self.assertIn("CaptureError", denied.stderr)
            if pre_batch_crash:
                import select
                daemon.listen()
                child = '''
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch
from capture_coordinator import shared_lock
from docker_stop_authority import NS, StopAuthority
from recovery_evidence import Evidence
sock, state, lock = map(Path, sys.argv[1:4])
attempt, ingress, *ids = sys.argv[4:]
owner = StopAuthority(sock, ids, ingress)
# Isolate actual batch dispatch; the read-only event preflight is out of scope.
owner._armed = True
owner.evidence = Evidence(state, attempt)
original = owner.evidence.stop_intent
def first_durable_intent(target):
    original(target)
    os._exit(38)
def serial(items, action, *, on_worker_error):
    return tuple(action(item) for item in items)
with (shared_lock(lock),
      patch.object(owner.evidence, "stop_intent", side_effect=first_durable_intent),
      patch("docker_stop_authority.dispatch_when_ready", side_effect=serial)):
    now = time.monotonic_ns()
    owner.stop(3, now + 3 * NS, now + 5 * NS)
'''
                died = subprocess.run((sys.executable, "-B", "-c", child, cfg["docker_socket"],
                                       str(plan.state_dir), str(plan.shared_lock), ID, self.ingress.id,
                                       *(row.id for row in self.authors)),
                                      cwd=Path(__file__).parent, capture_output=True, timeout=8)
                self.assertEqual(died.returncode, 38, died.stderr)
                self.assertEqual([evidence.stop_state(row.id) for row in self.authors],
                                 ["unknown", "unsent", "unsent", "unsent"])
                self.assertFalse(select.select([daemon], [], [], 0)[0], "no daemon STOP connection")
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
            if pg_revoke_crash:
                child = '''
import os
import sys
from unittest.mock import patch
from backup_runtime import main
from recovery_evidence import Evidence
def die(_self, kind, target):
    assert kind == "postgres" and len(target) == 64
    os._exit(47)
sys.argv[0] = "backup_runtime.py"
with patch.object(Evidence, "reader_done", die):
    sys.exit(main())
'''
                died = subprocess.run((sys.executable, "-B", "-c", child, *command[3:]),
                                      cwd=Path(__file__).parent, capture_output=True, timeout=8)
                self.assertEqual(died.returncode, 47, died.stderr)
                self.assertEqual(evidence.reader_state("postgres"), ("unknown", EXEC))
                self.assertFalse(gate.exists())
                self.assertFalse(gate.with_suffix(".settled").exists())
                self.assertTrue(all((root / row.id).exists() for row in missing))
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
            if pg_receipt_shortage:
                # The killed process already atomically revoked this exact
                # gate. Only its local evidence writer is unavailable now;
                # the independent writer START receipt workers can run.
                self.assertTrue(pg_revoke_crash)
                witness = gate.with_suffix(".revoked")
                self.assertTrue(witness.is_dir())
                before = (root / "pg-commands").read_text().splitlines()
                child = '''
import os
import sys
from unittest.mock import patch
from backup_runtime import error_kind, main
from docker_stop_authority import ReceiptWriter
arm = ReceiptWriter.arm
first = True
def unavailable_once(deadline):
    global first
    if first:
        first = False
        return None
    return arm(deadline)
sys.argv[0] = "backup_runtime.py"
with patch.object(ReceiptWriter, "arm", side_effect=unavailable_once):
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
'''
                refused = subprocess.run((sys.executable, "-B", "-c", child, *command[3:]),
                                         cwd=Path(__file__).parent, capture_output=True, text=True, timeout=12)
                self.assertEqual(refused.returncode, 1, refused.stderr)
                calls = root / "start-calls"
                self.assertCountEqual(calls.read_text().splitlines() if calls.exists() else [],
                                      [row.id for row in self.authors])
                self.assertIn("writers are ready but durable reader proof is missing", refused.stderr)
                self.assertEqual(len(set((root / "ready-calls").read_text().splitlines())), 4)
                after = (root / "pg-commands").read_text().splitlines()[len(before):]
                from runtime_capture import PG_REVOKE_GATE, PG_CLEAR_GATE_WITNESSES
                self.assertNotIn(PG_REVOKE_GATE, [json.loads(command_) for command_ in after])
                self.assertNotIn(PG_CLEAR_GATE_WITNESSES, [json.loads(command_) for command_ in after])
                self.assertTrue(witness.is_dir())
                self.assertFalse(gate.exists())
                self.assertEqual(evidence.reader_state("postgres"), ("unknown", EXEC))
                self.assertTrue(all(evidence.start_state(row.id) == "settled" for row in self.authors))
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                self.assertFalse(tuple(paths.job.outbox.iterdir()))
            if lost_start_response or prior_start_unresolved:
                failed = missing[0].id if lost_start_response else previous.id
                if lost_start_response:
                    (root / "lost-start-response").write_text(failed)
                original_journal = record.state_file.read_bytes()
                if incomplete_before_start:
                    self.assertTrue(prior_start_unresolved)
                    fault = root / "incomplete-inspect"
                    fault.write_text(incomplete_before_start)
                    refused = subprocess.run(command, capture_output=True, text=True, timeout=8)
                    self.assertEqual(refused.returncode, 1, refused.stderr)
                    self.assertFalse(refused.stdout)
                    self.assertIn("START requests are unresolved", refused.stderr)
                    self.assertIn("read-only readiness unconfirmed", refused.stderr)
                    self.assertNotIn("ready_ms=", refused.stderr)
                    self.assertNotIn("sla_exceeded=", refused.stderr)
                    self.assertTrue((root / "incomplete-inspect-observed").exists())
                    expected = ["7"] if incomplete_before_start == "inventory" else ["7", "4"]
                    self.assertEqual((root / "inspect-calls").read_text().splitlines(), expected)
                    self.assertFalse((root / "start-calls").exists())
                    self.assertFalse((root / "ready-calls").exists())
                    self.assertFalse((root / "pg-commands").exists())
                    self.assertTrue(all((root / row.id).exists() for row in missing))
                    self.assertEqual(evidence.start_state(failed), "unknown")
                    self.assertTrue(all(evidence.start_state(row.id) == "unsent" for row in missing))
                    self.assertEqual(record.state_file.read_bytes(), original_journal)
                    self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                    self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                    self.assertEqual(partial.read_bytes(), b"partial database bytes")
                    self.assertFalse(tuple(paths.job.outbox.iterdir()))
                    fault.unlink()  # a later owner may retry preflight, not unknown START
                refused = subprocess.run(command, capture_output=True, text=True, timeout=12)
                self.assertEqual(refused.returncode, 1, refused.stderr)
                self.assertTrue(all(not (root / row.id).exists() for row in self.authors))
                self.assertEqual(evidence.start_state(failed), "unknown")
                self.assertTrue(all(evidence.start_state(row.id) == "settled"
                                    for row in self.authors if row.id != failed))
                self.assertCountEqual((root / "start-calls").read_text().splitlines(),
                                      [row.id for row in missing])
                self.assertTrue((root / "ready-calls").exists(), refused.stderr)
                self.assertEqual(len(set((root / "ready-calls").read_text().splitlines())), 4)
                reason = "START result did not settle" if lost_start_response else "START requests are unresolved"
                self.assertIn(reason, refused.stderr)
                self.assertIn("read-only readiness 4/4", refused.stderr)
                observed = re.search(r"ready_ms=(\d+), sla_exceeded=false", refused.stderr)
                self.assertIsNotNone(observed, refused.stderr)
                self.assertGreaterEqual(int(observed.group(1)), 1000)
                self.assertFalse(refused.stdout)
                with private_directory(plan.state_dir) as journal:
                    entry = read_journal_entry(journal, record.state_file)
                    self.assertEqual(entry["phase"], "recovering")
                    self.assertNotIn("ready_ns", entry)
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                ready_log = root / "ready-calls"
                probes_before = ready_log.read_text().splitlines()
                if incomplete_diagnostic_inspect:
                    (root / "incomplete-inspect").touch()
                again = subprocess.run(command, capture_output=True, text=True, timeout=8)
                self.assertEqual(again.returncode, 1, again.stderr)
                self.assertFalse(again.stdout)
                self.assertIn("START requests are unresolved", again.stderr)
                if incomplete_diagnostic_inspect:
                    # Docker exits 0 but cannot prove the complete pinned scope.
                    self.assertTrue((root / "incomplete-inspect-observed").exists())
                    self.assertIn("read-only readiness unconfirmed", again.stderr)
                    self.assertNotIn("ready_ms=", again.stderr)
                    self.assertNotIn("sla_exceeded=", again.stderr)
                    self.assertEqual(ready_log.read_text().splitlines(), probes_before)
                else:
                    observed_again = re.search(r"read-only readiness 4/4 observed, ready_ms=(\d+), sla_exceeded=false",
                                               again.stderr)
                    self.assertIsNotNone(observed_again, again.stderr)
                    self.assertGreaterEqual(int(observed_again.group(1)), int(observed.group(1)))
                    self.assertCountEqual(ready_log.read_text().splitlines()[len(probes_before):], probes_before)
                self.assertEqual(evidence.start_state(failed), "unknown")
                self.assertEqual(record.state_file.read_bytes(), original_journal)
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                self.assertCountEqual((root / "start-calls").read_text().splitlines(),
                                      [row.id for row in missing])
                self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                self.assertEqual(partial.read_bytes(), b"partial database bytes")
                self.assertFalse(tuple(paths.job.outbox.iterdir()))
                return
            if start_fault is not None:
                fail_at, created, after_write = start_fault
                failed = missing[max(0, fail_at - 1)].id
                child = '''
import errno
import os
import sys
import threading
from unittest.mock import patch
from backup_runtime import error_kind, main
from docker_stop_authority import dispatch_when_ready
failed, fail_at, created, after_write = sys.argv[1:5]
fail_at, created, after_write = int(fail_at), bool(int(created)), bool(int(after_write))
sys.argv = ["backup_runtime.py", *sys.argv[5:]]
start, write = threading.Thread.start, os.pwrite
calls = 0
def fail_worker_start(thread):
    global calls
    calls += 1
    if calls == fail_at:
        if created:
            start(thread)
        raise RuntimeError("local worker creation failed")
    start(thread)
def gated_dispatch(items, action, **kwargs):
    if items and all(isinstance(item, tuple) and item[0] == "start" for item in items):
        with patch.object(threading.Thread, "start", fail_worker_start):
            results = dispatch_when_ready(items, action, **kwargs)
        assert (results is None) == bool(fail_at)
        if fail_at:
            assert calls == fail_at
        return results
    return dispatch_when_ready(items, action, **kwargs)
def fail_intent(fd, data, offset):
    if os.readlink(f"/proc/self/fd/{fd}").endswith(f".start-{failed}.evidence"):
        if after_write:
            write(fd, data, offset)
        raise OSError(errno.EIO, "simulated START intent write failure")
    return write(fd, data, offset)
with (patch("runtime_capture.dispatch_when_ready", side_effect=gated_dispatch),
      patch("recovery_evidence.os.pwrite", side_effect=fail_intent)):
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
'''
                refused = subprocess.run((sys.executable, "-B", "-c", child, failed, str(fail_at),
                                          str(int(created)), str(int(after_write)), *command[3:]),
                                         cwd=Path(__file__).parent, capture_output=True, text=True, timeout=12)
                self.assertEqual(refused.returncode, 1, refused.stderr)
                peers = {row.id for row in missing} - {failed}
                calls = root / "start-calls"
                self.assertCountEqual(calls.read_text().splitlines() if calls.exists() else [], peers)
                self.assertIn("START result did not settle", refused.stderr)
                self.assertFalse(refused.stdout)
                self.assertTrue((root / failed).exists())
                self.assertTrue(all(not (root / id_).exists() for id_ in peers))
                self.assertTrue(all(evidence.start_state(id_) == "settled" for id_ in peers))
                self.assertEqual(evidence.start_state(failed), "unknown" if after_write else "unsent")
                with private_directory(plan.state_dir) as journal:
                    self.assertEqual(read_journal_entry(journal, record.state_file)["phase"], "recovering")
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                self.assertEqual(partial.read_bytes(), b"partial database bytes")
                self.assertFalse(tuple(paths.job.outbox.iterdir()))
                if after_write:
                    # Even when the CLI was not launched, an ambiguous
                    # durable intent cannot be cleared by a later owner.
                    again = subprocess.run(command, capture_output=True, text=True, timeout=12)
                    self.assertEqual(again.returncode, 1, again.stderr)
                    self.assertIn("START requests are unresolved", again.stderr)
                    self.assertCountEqual(calls.read_text().splitlines(), peers)
                    self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                    self.assertTrue((root / failed).exists())
                    return
            if intent_stall is not None:
                after_write, = intent_stall
                failed = missing[0].id
                child = '''
import os
import sys
import threading
import time
from unittest.mock import patch
from backup_runtime import error_kind, main
from docker_stop_authority import dispatch_when_ready
failed, after_write = sys.argv[1], bool(int(sys.argv[2]))
sys.argv = ["backup_runtime.py", *sys.argv[3:]]
write = os.pwrite
def fail_group_start(_thread):
    raise RuntimeError("START group worker unavailable")
def serial_fallback(items, action, **kwargs):
    if items and all(isinstance(item, tuple) and item[0] == "start" for item in items):
        with patch.object(threading.Thread, "start", fail_group_start):
            return dispatch_when_ready(items, action, **kwargs)
    return dispatch_when_ready(items, action, **kwargs)
def stalled_intent(fd, data, offset):
    if os.readlink(f"/proc/self/fd/{fd}").endswith(f".start-{failed}.evidence"):
        if after_write:
            result = write(fd, data, offset)
            time.sleep(5)
            return result
        time.sleep(5)
    return write(fd, data, offset)
with (patch("runtime_capture.dispatch_when_ready", side_effect=serial_fallback),
      patch("recovery_evidence.os.pwrite", side_effect=stalled_intent),
      patch("manual_reconcile.MANUAL_BUDGET_NS", 3_000_000_000)):
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
'''
                begun = time.monotonic()
                refused = subprocess.run((sys.executable, "-B", "-c", child, failed, str(int(after_write)),
                                          *command[3:]), cwd=Path(__file__).parent, capture_output=True,
                                         text=True, timeout=8)
                elapsed = time.monotonic() - begun
                self.assertEqual(refused.returncode, 1, refused.stderr)
                peers = {row.id for row in missing} - {failed}
                calls = root / "start-calls"
                self.assertCountEqual(calls.read_text().splitlines() if calls.exists() else [], peers)
                self.assertLess(elapsed, 4.5)
                self.assertTrue((root / failed).exists())
                self.assertTrue(all(not (root / id_).exists() for id_ in peers))
                self.assertTrue(all(evidence.start_state(id_) == "settled" for id_ in peers))
                self.assertEqual(evidence.start_state(failed), "unknown" if after_write else "unsent")
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                self.assertFalse(tuple(paths.job.outbox.iterdir()))
                if after_write:
                    again = subprocess.run(command, capture_output=True, text=True, timeout=12)
                    self.assertEqual(again.returncode, 1, again.stderr)
                    self.assertIn("START requests are unresolved", again.stderr)
                    self.assertCountEqual(calls.read_text().splitlines(), peers)
                    return
            if subset_inspect_fault:
                self.assertIs(supplement_stall, False)  # 3 direct 204s and one event + stored 204
                failed = self.authors[0].id
                fault = root / "subset-inspect-unavailable"
                fault.write_text(failed)
                original_journal = record.state_file.read_bytes()
                child = """
import os
import sys
from unittest.mock import patch
from backup_runtime import error_kind, main
import manual_reconcile as mr
sys.argv[0] = "backup_runtime.py"
with patch.object(mr, "MANUAL_BUDGET_NS", 3_000_000_000):
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
"""
                refused = subprocess.run((sys.executable, "-B", "-c", child, *command[3:]),
                                         cwd=Path(__file__).parent, capture_output=True, text=True, timeout=8)
                self.assertTrue((root / "subset-inspect-observed").exists())
                safe = {row.id for row in self.authors} - {failed}
                calls = root / "start-calls"
                self.assertCountEqual(calls.read_text().splitlines() if calls.exists() else [], safe)
                self.assertEqual(refused.returncode, 1, refused.stderr)
                self.assertIn("writer START result did not settle", refused.stderr)
                self.assertTrue((root / failed).exists())
                self.assertEqual(evidence.start_state(failed), "unsent")
                self.assertTrue(all(not (root / id_).exists() for id_ in safe))
                self.assertTrue(all(evidence.start_state(id_) == "settled" for id_ in safe))
                self.assertEqual(record.state_file.read_bytes(), original_journal)
                self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                self.assertFalse(tuple(paths.job.outbox.iterdir()))
                self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                # A later owner may retry the unsent ID, never the three
                # independently settled STARTs. Common assertions below check
                # the exact final call set and terminal readiness.
                fault.unlink()
            elif supplement_stall is not None:
                child = """\
import os
from pathlib import Path
import sys
import threading
import time
from contextlib import ExitStack
from unittest.mock import patch
from backup_runtime import error_kind, main
import manual_reconcile as mr
from runtime_capture import Docker
root, failed, settled = Path(sys.argv[1]), sys.argv[2], bool(int(sys.argv[3]))
sys.argv = ["backup_runtime.py", *sys.argv[4:]]
sync, start = os.fsync, Docker.start
def stalled_optional(fd):
    if os.readlink(f"/proc/self/fd/{fd}").endswith(f".clean-stop-{failed}.evidence"):
        (root / "optional-sync-entered").touch()
        if settled:
            time.sleep(5)
        else:
            threading.Event().wait()  # a genuinely nonreturning optional read
    return sync(fd)
def observed_start(driver, rows, *, deadline, evidence, admission=None):
    assert all(row.id != failed for row in rows)
    if (root / "optional-collector-finished").exists():
        (root / "known-start-waited-for-optional").touch()
    return start(driver, rows, deadline=deadline, evidence=evidence, admission=admission)
with ExitStack() as stack:
    if hasattr(mr, "clean_stop_supplements"):
        collect = mr.clean_stop_supplements
        def observed_collect(*args):
            result = collect(*args)
            (root / "optional-collector-finished").touch()
            return result
        stack.enter_context(patch.object(mr, "clean_stop_supplements", observed_collect))
    stack.enter_context(patch.object(Docker, "start", autospec=True, side_effect=observed_start))
    stack.enter_context(patch.object(os, "fsync", side_effect=stalled_optional))
    stack.enter_context(patch.object(mr, "MANUAL_BUDGET_NS", 3_000_000_000))
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
"""
                begun = time.monotonic()
                result = subprocess.run((sys.executable, "-B", "-c", child, str(root), previous.id,
                                         str(int(supplement_stall)), *command[3:]),
                                        cwd=Path(__file__).parent, capture_output=True, text=True, timeout=7)
                peers = {row.id for row in self.authors[:-1]}
                self.assertLess(time.monotonic() - begun, 4.5, result.stderr)
                self.assertCountEqual((root / "start-calls").read_text().splitlines(), peers)
                self.assertTrue(all(not (root / id_).exists() for id_ in peers))
                self.assertTrue(all(evidence.start_state(id_) == "settled" for id_ in peers))
                self.assertFalse((root / "known-start-waited-for-optional").exists())
                self.assertEqual((root / "optional-sync-entered").exists(), not supplement_stall)
                if supplement_stall:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout)["phase"], "watchdog_restored")
                    self.assertEqual(evidence.start_state(previous.id), "settled")
                    subprocess.run(maintenance, capture_output=True, timeout=8, check=True)
                else:
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("writer not running despite prior recovery proof", result.stderr)
                    self.assertTrue((root / previous.id).exists())
                    self.assertEqual(evidence.start_state(previous.id), "unsent")
                    self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                self.assertFalse(tuple(paths.job.outbox.iterdir()))
                return
            fault_result = None
            if receipt_fault is not None:
                persistent, created = receipt_fault
                child = '''
import os
import sys
import threading
from unittest.mock import patch
from backup_runtime import error_kind, main
from docker_stop_authority import dispatch_when_ready
persistent, created = bool(int(sys.argv[1])), bool(int(sys.argv[2]))
sys.argv = ["backup_runtime.py", *sys.argv[3:]]
start = threading.Thread.start
calls = 0
def fail_receipt_start(thread):
    global calls
    calls += 1
    if persistent or calls == 1:
        if created:
            start(thread)
        raise RuntimeError("local receipt thread unavailable")
    start(thread)
def serial_start(items, action, **kwargs):
    if items and all(isinstance(item, tuple) and item[0] == "start" for item in items):
        return None  # outer group has positively not dispatched
    return dispatch_when_ready(items, action, **kwargs)
with (patch("runtime_capture.dispatch_when_ready", side_effect=serial_start),
      patch.object(threading.Thread, "start", fail_receipt_start)):
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
'''
                fault_result = subprocess.run((sys.executable, "-B", "-c", child, str(int(persistent)),
                                               str(int(created)), *command[3:]),
                                              cwd=Path(__file__).parent, capture_output=True, text=True, timeout=12)
                if persistent:
                    self.assertEqual(fault_result.returncode, 1, fault_result.stderr)
                    self.assertFalse((root / "start-calls").exists(), "no START without ready receipt writer")
                    self.assertTrue(all((root / row.id).exists() for row in missing))
                    self.assertTrue(all(evidence.start_state(row.id) == "unsent" for row in missing))
                    if archive_revoke:
                        self.assertEqual(daemon.calls, [], "no irreversible DELETE without receipt capacity")
                        self.assertEqual(evidence.reader_state("archive"), ("unknown", ARCHIVE))
                    self.assertEqual(subprocess.run(maintenance, capture_output=True, timeout=8).returncode, 1)
                    self.assertEqual(last.read_bytes(), b"previous-good-point\n")
                    self.assertFalse(tuple(paths.job.outbox.iterdir()))
                    fault_result = None  # repeat after local resource recovers
                else:
                    self.assertEqual(fault_result.returncode, 0, fault_result.stderr)
            if post_start_sync:
                child = '''
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch
from backup_runtime import error_kind, main
from runtime_capture import Docker
root, failed = Path(sys.argv[1]), sys.argv[2]
sys.argv = ["backup_runtime.py", *sys.argv[3:]]
start, sync = Docker.start, os.fsync
returned = False
def observe_real_start(driver, rows, *, deadline, evidence):
    global returned
    result = start(driver, rows, deadline=deadline, evidence=evidence)
    if result:
        assert len(rows) == 4
        returned = True
        (root / "durable-start-returned").touch()
    return result
def delayed_redundant_sync(fd):
    # The earlier, required START-intent and receipt fsyncs remain real.
    # Delay only another read/sync of a START slot AFTER true success.
    if returned and os.readlink(f"/proc/self/fd/{fd}").endswith(f".start-{failed}.evidence"):
        (root / "redundant-start-sync").touch()
        time.sleep(5)
    return sync(fd)
with (patch.object(Docker, "start", autospec=True, side_effect=observe_real_start),
      patch("recovery_evidence.os.fsync", side_effect=delayed_redundant_sync),
      patch("manual_reconcile.MANUAL_BUDGET_NS", 3_000_000_000)):
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
'''
                begun = time.monotonic()
                fault_result = subprocess.run((sys.executable, "-B", "-c", child, str(root), missing[0].id,
                                               *command[3:]), cwd=Path(__file__).parent, capture_output=True,
                                              text=True, timeout=8)
                self.assertTrue((root / "durable-start-returned").is_file())
                self.assertCountEqual((root / "start-calls").read_text().splitlines(),
                                      [row.id for row in self.authors])
                self.assertTrue(all(evidence.start_state(row.id) == "settled" for row in self.authors))
                self.assertTrue(all(not (root / row.id).exists() for row in self.authors))
                self.assertTrue((root / "ready-calls").is_file(), fault_result.stderr)
                self.assertEqual(fault_result.returncode, 0, fault_result.stderr)
                self.assertFalse((root / "redundant-start-sync").exists())
                self.assertLess(time.monotonic() - begun, 4.5)
                measured = json.loads(fault_result.stdout)
                self.assertFalse(measured["sla_exceeded"])
                self.assertGreaterEqual(measured["ready_ms"], prior_age // 1_000_000)
                self.assertLess(measured["ready_ms"], plan.budget_ns // 1_000_000)
            if blocked:
                for _ in range(2):
                    refused = subprocess.run(command, capture_output=True, text=True, timeout=12)
                    self.assertEqual(refused.returncode, 1, refused.stderr)
                    self.assertIn("writer not running despite prior recovery proof", refused.stderr)
                    self.assertFalse(refused.stdout)
                    self.assertTrue((root / previous.id).exists())
                    self.assertTrue(all(not (root / row.id).exists() for row in missing))
                    with private_directory(plan.state_dir) as journal:
                        self.assertEqual(read_journal_entry(journal, record.state_file)["phase"], "recovering")
                    held = subprocess.run(maintenance, capture_output=True, text=True, timeout=8)
                    self.assertEqual(held.returncode, 1)
                (root / previous.id).unlink()  # service independently becomes running again
            result = fault_result if fault_result is not None else subprocess.run(
                command, capture_output=True, text=True, timeout=12)
            self.assertEqual(result.returncode, 0, result.stderr)
            again = subprocess.run(command, capture_output=True, text=True, timeout=8, check=True)
            subprocess.run(maintenance, capture_output=True, text=True, timeout=8, check=True)
            if rollback is not None:
                subprocess.run(rollback, capture_output=True, text=True, timeout=8, check=True)
        if archive_revoke:
            self.assertEqual(daemon.calls, [ROOT + f"/containers/{ARCHIVE}?force=true&v=true"])
            self.assertEqual(evidence.reader_state("archive"), ("settled", ARCHIVE))
        self.assertCountEqual([path.name for path in root.glob("start-called-*")],
                              ["start-called-" + row.id for row in missing])
        calls = root / "start-calls"
        self.assertCountEqual(calls.read_text().splitlines() if calls.exists() else [],
                              [row.id for row in missing])
        expected_phase = "watchdog_untouched" if pre_batch_crash else "watchdog_restored"
        self.assertEqual(json.loads(result.stdout)["phase"], expected_phase)
        self.assertEqual(json.loads(again.stdout)["outcome"], "already-terminal")
        self.assertTrue(all(not (root / row.id).exists() for row in missing))
        expected_start = "unsent" if pre_batch_crash else "settled"
        self.assertTrue(all(evidence.start_state(row.id) == expected_start for row in self.authors))
        if pg_revoke_crash:
            self.assertEqual(evidence.reader_state("postgres"), ("settled", EXEC))
            self.assertFalse(gate.with_suffix(".revoked").exists())
        self.assertEqual(len(set((root / "ready-calls").read_text().splitlines())), 4)
        self.assertEqual(last.read_bytes(), b"previous-good-point\n")
        self.assertEqual(partial.read_bytes(), b"partial database bytes")
        self.assertFalse(tuple(paths.job.outbox.iterdir()))
        with private_directory(plan.state_dir) as journal:
            entry = read_journal_entry(journal, record.state_file)
            self.assertFalse(entry.get("capture_ok", False))
        if runbook_cleanup:
            self.assert_documented_terminal_cleanup(config, plan, installation, command, rollback)

    def assert_documented_terminal_cleanup(self, config, plan, installation, reconcile_cli, rollback):
        runbook = Path(__file__).with_name("operations.md").read_text(encoding="utf-8")
        program = next(block for block in re.findall(r"```bash\n(.*?)```", runbook, re.S)
                       if "prune_terminal_evidence" in block)
        args = shlex.split(textwrap.dedent(program).replace(chr(92) + "\n", ""))
        args = [arg.replace("/usr/bin/python3", sys.executable)
                .replace("/opt/tiding-backup", str(installation))
                .replace("/etc/tiding-backup/source.json", str(config)) for arg in args]
        args.insert(args.index("--"), "--lab")
        args[-1] = args[-1].replace("load_source(DEFAULT_CONFIG, lab=False)",
                                    "load_source(" + repr(str(config)) + ", lab=True)")
        evidence_paths = tuple(plan.state_dir.glob(f"{ID}.*.evidence"))
        self.assertEqual(len(evidence_paths), RECOVERY_SLOTS)
        sock = config.with_name("docker.sock")
        sock.unlink(missing_ok=True)  # replace the closed socket of this local fixture
        with self.private_cli_daemon(sock, False):
            sock.chmod(0o600)
            with shared_lock(plan.shared_lock):
                denied = subprocess.run(args, capture_output=True, timeout=8)
                self.assertNotEqual(denied.returncode, 0)
                self.assertEqual(set(plan.state_dir.glob(f"{ID}.*.evidence")), set(evidence_paths))
            orphan = plan.state_dir / f"{ID[:-1]}0.clean-stop-{self.authors[0].id}.evidence"
            orphan.write_bytes(b"not authorized for cleanup")
            fenced = subprocess.run(args, capture_output=True, timeout=8)
            self.assertNotEqual(fenced.returncode, 0)
            self.assertIn(b"new recovery receipts remain; do not downgrade", fenced.stderr)
            self.assertEqual(orphan.read_bytes(), b"not authorized for cleanup")
            self.assertFalse(tuple(plan.state_dir.glob(f"{ID}.*.evidence")))
            orphan.unlink()  # synthetic negative control, never a runbook step
            subprocess.run(args, capture_output=True, timeout=8, check=True)
            if rollback is not None:
                subprocess.run(rollback, capture_output=True, timeout=8, check=True)
            observed = subprocess.run(reconcile_cli, capture_output=True, timeout=8, check=True)
            self.assertEqual(json.loads(observed.stdout)["outcome"], "already-terminal")

    def test_prune_reclaims_terminal_bank_even_after_staging_gone(self):
        self.initialize("recovering")
        self.stops()
        reconcile(self.source, ID)
        clear_recovered_stage(self.plan.staging_dir.parent, self.plan.state_dir, ID)
        self.assertFalse(self.plan.staging_dir.exists())
        self.assertEqual(len(tuple(self.plan.state_dir.glob(f"{ID}.*.evidence"))), RECOVERY_SLOTS)
        # Simulate another owner losing its process midway through cleanup.
        already_freed = self.plan.state_dir / f"{ID}.started-{self.authors[0].id}.evidence"
        already_freed.unlink()
        with shared_lock(self.plan.shared_lock):
            prune_terminal_evidence(self.plan)
            prune_terminal_evidence(self.plan)
        self.assertEqual(self.state()["phase"], "watchdog_restored")
        self.assertFalse(tuple(self.plan.state_dir.glob(f"{ID}.*.evidence")))
        self.assertEqual(reconcile(self.source, ID)["outcome"], "already-terminal")
        self.ordinary_fence()

    def test_prune_preserves_unresolved_unjournalled_and_other_project_banks(self):
        self.initialize("stopping")
        self.stops()
        for i, (project, terminal) in enumerate(((PROJECT, False), ("other-project", True)), 1):
            stage_id = ID[:-1] + str(i)
            plan = replace(self.plan, project=project, backup_id=stage_id,
                           staging_dir=self.plan.staging_dir.parent / stage_id)
            record = replace(self.record, backup_id=stage_id, project=project, staging_dir=plan.staging_dir,
                             state_file=plan.state_dir / f"{stage_id}.json")
            Evidence(plan.state_dir, stage_id).scope(record, plan, self.authors, self.ingress, self.postgres, PG_GATE)
            if terminal:
                with private_directory(plan.state_dir) as journal:
                    mark_phase(journal, record, "watchdog_untouched", initial=True)
        before = tuple(sorted(self.plan.state_dir.iterdir()))
        with shared_lock(self.plan.shared_lock):
            prune_terminal_evidence(self.plan)
        self.assertEqual(tuple(sorted(self.plan.state_dir.iterdir())), before)
        with self.assertRaises(CaptureError):
            self.ordinary_fence()

    def test_prune_does_not_follow_untrusted_slot(self):
        self.initialize("armed")
        reconcile(self.source, ID)
        cid = self.authors[0].id
        path = self.plan.state_dir / f"{ID}.started-{cid}.evidence"
        path.unlink()
        path.symlink_to(self.last)
        with (shared_lock(self.plan.shared_lock),
              self.assertRaisesRegex(CaptureError, "unsafe terminal recovery evidence")):
            prune_terminal_evidence(self.plan)
        self.assertTrue(path.is_symlink())
        self.assertEqual(self.last.read_bytes(), b"previous-good-point\n")

    def test_process_exit_releases_lock_but_keeps_reader_fence(self):
        self.initialize("capturing")
        self.stops()
        # Real abrupt exit in a local child, no system service or Docker.
        child = '''
import os
from pathlib import Path
import sys
from capture_coordinator import shared_lock
from recovery_evidence import Evidence
with shared_lock(Path(sys.argv[1])):
    Evidence(Path(sys.argv[2]), sys.argv[3]).reader_intent("postgres", sys.argv[4])
    os._exit(23)
'''
        result = subprocess.run((sys.executable, "-B", "-c", child, str(self.plan.shared_lock),
                                 str(self.plan.state_dir), ID, EXEC),
                                cwd=Path(__file__).parent, check=False, timeout=5)
        self.assertEqual(result.returncode, 23)
        with self.assertRaises(CaptureError):
            self.ordinary_fence()
        self.docker.pg_settled = True
        self.assertEqual(reconcile(self.source, ID)["phase"], "watchdog_restored")
        self.ordinary_fence()


if __name__ == "__main__":
    unittest.main()
