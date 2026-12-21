from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import queue
import socket
import socketserver
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from docker_stop_authority import NS, StopAuthority, StopAuthorityError, StopProof

TARGETS = tuple(f"{value:064x}" for value in (1, 2, 3, 4))
INGRESS = f"{5:064x}"
EXEC_ID = "e" * 64


class Client(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class Engine(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, status, body=None):
        data = b"" if body is None else json.dumps(body).encode("ascii")
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def event(self, target, action, attrs=None, at=None):
        self.server.channel.put({
            "Type": "container", "Action": action, "Actor": {"ID": target, "Attributes": attrs or {}},
            "timeNano": time.time_ns() if at is None else at,
        })

    def do_GET(self):
        if self.path.endswith("/version"):
            return self.reply(200, {"Os": "linux", "Version": "29.1.3"})
        if "/events?" not in self.path:
            return self.reply(404)
        self.server.event_path = self.path
        self.send_response(200)
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True
        while True:
            payload = self.server.channel.get(timeout=5)
            if payload is None:
                break
            self.wfile.write(json.dumps(payload).encode("ascii") + b"\n")
            self.wfile.flush()

    def do_POST(self):
        if self.path.endswith("/exec"):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.server.send_probe:
                self.event(INGRESS, "exec_create: " + " ".join(data["Cmd"]), {"execID": EXEC_ID})
            return self.reply(201, {"Id": EXEC_ID})
        target = self.path.split("/")[3]
        assert target in TARGETS and self.path.endswith("/stop?t=3")
        self.server.calls.append(target)
        mode = self.server.stop_modes.get(target, "clean")
        if mode == "fail":
            return self.reply(500, {"message": "definitive test response"})
        if mode == "drop-valid":
            self.event(target, "stop")
        elif mode == "drop-wrong":
            self.event(INGRESS, "stop")
            self.event(target, "die")
            self.event(target, "stop", at=1)  # pre-issuing wall epoch
        if mode.startswith("drop-"):
            self.close_connection = True
            self.connection.shutdown(socket.SHUT_RDWR)
            return
        return self.reply(204)


class TestStopAuthority(unittest.TestCase):
    def setUp(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        self.socket = Path(storage.name) / "engine.sock"
        server = Client(str(self.socket), Engine)
        server.channel = queue.Queue()
        server.stop_modes = {}
        server.send_probe = True
        server.calls = []
        server.event_path = None
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.fixture = server
        def cleanup():
            server.channel.put(None)
            server.shutdown()
            server.server_close()
            thread.join(1)
        self.addCleanup(cleanup)
        self.owner = StopAuthority(self.socket, TARGETS, INGRESS)
        self.addCleanup(self.owner.close)

    def stop(self):
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        results = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
        self.assertCountEqual(self.fixture.calls, TARGETS)
        self.assertNotIn("since=", self.fixture.event_path)
        return results

    def test_complete_engine_error_is_terminal_not_success(self):
        self.fixture.stop_modes[TARGETS[0]] = "fail"
        result = self.stop()
        self.assertEqual(result[0], StopProof(TARGETS[0], "http", 500))
        self.assertTrue(all(result_row.settled for result_row in result))
        self.assertFalse(result[0].clean_stop)
        self.assertTrue(all(row.clean_stop for row in result[1:]))

    def test_dropped_stop_uses_correlated_live_terminal_event(self):
        self.fixture.stop_modes[TARGETS[0]] = "drop-valid"
        result = self.stop()
        self.assertEqual(result[0], StopProof(TARGETS[0], "event"))
        self.assertTrue(all(row.settled for row in result))
        self.assertFalse(result[0].clean_stop)

    def test_wrong_event_stale_event_or_die_cannot_clear_dropped_stop(self):
        self.fixture.stop_modes[TARGETS[0]] = "drop-wrong"
        result = self.stop()
        self.assertEqual(result[0], StopProof(TARGETS[0], "unresolved"))
        self.assertTrue(all(row.clean_stop for row in result[1:]))

    def test_partial_thread_start_failure_dispatches_no_engine_stop(self):
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        original_start = threading.Thread.start
        launches = 0

        def start_then_fail_second(thread):
            nonlocal launches
            launches += 1
            original_start(thread)
            if launches == 2:
                # Model a startup API failure after enqueuing/launching.
                raise RuntimeError("thread capacity exhausted")

        now = time.monotonic_ns()
        with patch.object(threading.Thread, "start", start_then_fail_second):
            result = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
        self.assertEqual(launches, 2)
        self.assertEqual(result, tuple(StopProof(t, "not-sent") for t in TARGETS))
        self.assertEqual(self.fixture.calls, [])
        self.assertEqual(self.owner._sent_at, {})

    def test_one_worker_failure_does_not_discard_peer_stop_proofs(self):
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        original = self.owner._stop

        def one_local_error(target, grace, request_deadline):
            if target == TARGETS[0]:
                raise RuntimeError("no local request dispatched")
            return original(target, grace, request_deadline)

        now = time.monotonic_ns()
        with patch.object(self.owner, "_stop", side_effect=one_local_error):
            result = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
        self.assertEqual(result[0], StopProof(TARGETS[0], "not-sent"))
        self.assertEqual(result[1:], tuple(StopProof(t, "http", 204) for t in TARGETS[1:]))
        self.assertCountEqual(self.fixture.calls, TARGETS[1:])

    def test_http_headers_alone_cannot_authorize_stop(self):
        self.fixture.send_probe = False
        with self.assertRaisesRegex(StopAuthorityError, "no matching live"):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
        self.assertEqual(self.fixture.calls, [])


if __name__ == "__main__":
    unittest.main()
