import json
from pathlib import Path
import socketserver
from http.server import BaseHTTPRequestHandler
import tempfile
import threading
import time
import unittest

from docker_stop_authority import ROOT, StopAuthority
from postgres_reader import PostgresReader, SETTLED


PG = "a" * 64
EXEC = "b" * 64
WRITER = "c" * 64
INGRESS = "d" * 64


def deadline(seconds=.5):
    return time.monotonic_ns() + int(seconds * 1_000_000_000)


def packet(kind, data):
    return bytes((kind, 0, 0, 0)) + len(data).to_bytes(4, "big") + data


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class Engine(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, status, body=b"", length=None):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body) if length is None else length))
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append((self.path, json.loads(raw)))
        if self.path == ROOT + f"/containers/{PG}/exec":
            if self.server.mode == "create-refused":
                self.reply(409, b'{"message":"postgres restarted"}')
            else:
                self.reply(201, json.dumps({"Id": EXEC}).encode())
            return
        assert self.path == ROOT + f"/exec/{EXEC}/start"
        assert self.headers["Upgrade"] == "tcp"
        if self.server.mode == "refused":
            self.reply(400, b'{"message":"refused"}')
        elif self.server.mode == "truncated-refusal":
            self.reply(400, b"", length=29)
        elif self.server.mode == "missing-response":
            self.close_connection = True
        else:
            self.send_response(101)
            self.send_header("Connection", "Upgrade")
            self.send_header("Upgrade", "tcp")
            self.send_header("Content-Type", "application/vnd.docker.multiplexed-stream")
            self.end_headers()
            self.wfile.write(packet(1, b"private dump"))
            if self.server.mode not in {"no-marker", "frame-truncated"}:
                self.wfile.write(packet(2, SETTLED[:8]) + packet(2, SETTLED[8:]))
            if self.server.mode == "frame-truncated":
                self.wfile.write(packet(2, SETTLED)[:-1])
            self.close_connection = True

    def do_GET(self):
        self.server.requests.append((self.path, None))
        self.reply(200, json.dumps({"ID": EXEC, "ContainerID": PG, "Running": False,
                                   "ExitCode": self.server.exit_code}).encode())


class TestPostgresReader(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.endpoint = Path(tmp.name) / "engine.sock"
        self.engine = Server(str(self.endpoint), Engine)
        self.engine.requests = []
        self.engine.exit_code = 0
        self.addCleanup(self.engine.server_close)
        self.thread = threading.Thread(target=self.engine.serve_forever)
        self.thread.start()
        self.addCleanup(self.thread.join)
        self.addCleanup(self.engine.shutdown)
        self.reader = PostgresReader(self.endpoint, PG)

    def capture(self, mode, can_prove=None):
        self.engine.mode = mode
        ends = []
        outputs = []
        def terminal(target, _deadline):
            ends.append(target)
            return can_prove == target
        prepared = self.reader.prepare(("/bin/sh", "-ec", "true"), deadline())
        if prepared is None:
            return (True, False), outputs, ends
        return self.reader.stream(prepared, deadline(), deadline(), outputs.append, terminal), outputs, ends

    def test_known_create_refusal_can_never_send_start(self):
        self.assertEqual(((True, False), [], []), self.capture("create-refused"))
        self.assertEqual([self.engine.requests[0][0]], [ROOT + f"/containers/{PG}/exec"])
        self.assertEqual(len(self.engine.requests), 1)

    def test_positive_complete_preupgrade_start_refusal_is_nondispatch(self):
        self.assertEqual(((True, False), [], []), self.capture("refused"))
        self.assertEqual([path for path, _ in self.engine.requests],
                         [ROOT + f"/containers/{PG}/exec", ROOT + f"/exec/{EXEC}/start"])

    def test_marker_and_status_are_required_for_valid_dump(self):
        outcome, data, events = self.capture("valid")
        self.assertEqual(((True, True), b"private dump", []), (outcome, b"".join(data), events))
        self.assertEqual(self.engine.requests[-1][0], ROOT + f"/exec/{EXEC}/json")
        self.engine.exit_code = 78
        outcome, data, events = self.capture("guard-refused")
        self.assertEqual((True, False), outcome)

    def test_direct_child_marker_settles_nonzero_but_signaled_outer_wrapper_never_settles_alone(self):
        self.engine.exit_code = 79
        outcome, _, events = self.capture("child-signaled-with-marker")
        self.assertEqual(((True, False), []), (outcome, events))
        self.engine.requests.clear()
        self.engine.exit_code = 137
        outcome, _, events = self.capture("no-marker")
        self.assertEqual(((False, False), [EXEC]), (outcome, events))
        self.assertTrue(all(not path.endswith("/json") for path, _ in self.engine.requests))

    def test_unproven_start_does_not_consult_inspect_even_if_exit_code_zero_null_running_unknown(self):
        for mode, value in (("truncated-refusal", 0), ("no-marker", None), ("frame-truncated", 137),
                            ("missing-response", 1)):
            with self.subTest(mode=mode):
                self.engine.requests.clear()
                self.engine.exit_code = value
                outcome, _, events = self.capture(mode)
                self.assertEqual((False, False), outcome)
                self.assertEqual([EXEC], events)
                self.assertTrue(all(not path.endswith("/json") for path, _ in self.engine.requests))

    def test_lost_start_can_recover_with_exact_terminal_event_but_not_publish(self):
        outcome, _, events = self.capture("missing-response", can_prove=EXEC)
        self.assertEqual(((True, False), [EXEC]), (outcome, events))

    def test_positive_nondispatch_if_socket_never_connected(self):
        reader = PostgresReader(self.endpoint.parent / "missing", PG)
        self.assertEqual((True, False), reader.stream(
            EXEC, deadline(), deadline(), lambda _: self.fail("unexpected data"),
            lambda *_: self.fail("unexpected event request"),
        ))

    def test_expired_admission_cannot_issue_start_during_remaining_drain_window(self):
        self.engine.mode = "valid"
        target = self.reader.prepare(("/bin/sh", "-ec", "true"), deadline())
        self.assertEqual(target, EXEC)
        self.assertEqual((True, False), self.reader.stream(
            target, deadline(), deadline(), lambda _: self.fail("unexpected data"),
            lambda *_: self.fail("unexpected event request"), admission_deadline=time.monotonic_ns() - 1,
        ))
        self.assertEqual([path for path, _ in self.engine.requests], [ROOT + f"/containers/{PG}/exec"])

    def test_container_restart_evidence_is_fresh_exact_and_ordered(self):
        owner = StopAuthority(self.endpoint, (WRITER,), INGRESS, PG)
        owner._armed = True
        owner.watch_postgres_generation()
        now = time.time_ns()

        def feed(action, time_ns, target=PG):
            owner.feed_event({"Type": "container", "Action": action, "Actor": {"ID": target, "Attributes": {}},
                              "timeNano": time_ns})

        feed("die", 1)
        feed("die", now + 10, INGRESS)
        feed("start", now + 20)
        self.assertIsNone(owner.postgres_restart())
        feed("die", now + 30)
        feed("start", now + 25)
        self.assertIsNone(owner.postgres_restart())
        feed("start", now + 40)
        self.assertEqual(owner.postgres_restart(), (now + 30, now + 40))
        feed("die", now + 35)
        self.assertEqual(owner.postgres_restart(), (now + 30, now + 40))
        feed("die", now + 50)
        self.assertIsNone(owner.postgres_restart())
        feed("start", now + 60)
        self.assertEqual(owner.postgres_restart(), (now + 50, now + 60))

    def test_only_exact_live_wrapper_exit_event_can_clear(self):
        owner = StopAuthority(self.endpoint, (WRITER,), INGRESS, PG)
        owner._armed = True
        owner.watch_exec(PG, EXEC)
        def feed(*, target=PG, exec_id=EXEC, code="79", timestamp=None):
            owner.feed_event({"Type": "container", "Action": "exec_die",
                              "Actor": {"ID": target, "Attributes": {"execID": exec_id, "exitCode": code}},
                              "timeNano": time.time_ns() if timestamp is None else timestamp})
        for kwargs in ({"target": INGRESS}, {"exec_id": WRITER}, {"code": "137"}, {"code": "126"}, {"timestamp": 1}):
            feed(**kwargs)
            self.assertFalse(owner.completed_exec(EXEC, time.monotonic_ns()))
        feed()
        self.assertTrue(owner.completed_exec(EXEC, time.monotonic_ns()))
        self.assertFalse(owner.completed_exec(WRITER, time.monotonic_ns()))
