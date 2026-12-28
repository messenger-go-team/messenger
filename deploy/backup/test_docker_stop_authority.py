from http.client import HTTPConnection, HTTPResponse
from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import queue
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from docker_stop_authority import NS, StopAuthority, StopAuthorityError, StopProof, UnixConnection
from recovery_evidence import Evidence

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
            return self.reply(200, {
                "Os": getattr(self.server, "engine_os", "linux"),
                "Version": getattr(self.server, "engine_version", "29.1.3"),
            })
        if "/events?" not in self.path:
            return self.reply(404)
        self.server.event_path = self.path
        self.send_response(200)
        chunked = getattr(self.server, "chunked_events", False)
        if chunked:
            # Moby streams HTTP/1.1 chunked events; the default fixture
            # continues to exercise the existing close-delimited transport.
            self.send_header("Transfer-Encoding", "chunked")
        else:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True
        while True:
            payload = self.server.channel.get(timeout=5)
            if payload is None:
                if chunked:
                    try:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    except OSError:
                        pass  # client intentionally shut down the stream
                break
            data = json.dumps(payload).encode("ascii") + b"\n"
            if chunked:
                self.wfile.write(f"{len(data):x}\r\n".encode("ascii") + data + b"\r\n")
            else:
                self.wfile.write(data)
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
        barrier = getattr(self.server, "stop_barrier", None)
        if barrier is not None:
            barrier.wait()
        raw = getattr(self.server, "raw_stop_responses", {}).get(target)
        if raw is not None:
            self.close_connection = True
            if callable(raw):
                raw(self)
            else:
                self.wfile.write(raw)
                self.wfile.flush()
            return
        mode = self.server.stop_modes.get(target, "clean")
        if mode == "hold-http":
            self.server.stop_entered[target].set()
            assert self.server.stop_first[target].wait(timeout=5)
            return self.reply(204)
        if mode == "fail":
            return self.reply(500, {"message": "definitive test response"})
        if mode == "event-before-http":
            self.event(target, "stop")
            assert self.server.stop_first[target].wait(timeout=3)
            return self.reply(204)
        if mode == "event-after-http":
            self.reply(204)
            assert self.server.stop_first[target].wait(timeout=3)
            return self.event(target, "stop")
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
        server.stop_first = {target: threading.Event() for target in TARGETS}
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

    def after_transport(self, owner, proofs):
        # These tests assert the final transport evidence, not the initial
        # capture pass. An irrevocable capture failure now returns before
        # all already admitted transports have finished. Wait for actual
        # completion and receipt writes, then use the real late collector.
        deadline = time.monotonic_ns() + 3 * NS
        with owner._changed:
            while owner._stop_workers or owner._pending_stops:
                left = (deadline - time.monotonic_ns()) / NS
                self.assertGreater(left, 0, "transport or receipt did not finish")
                owner._changed.wait(left)
        return owner.reconcile(proofs, time.monotonic_ns())

    def stop(self):
        # Exercises below concern replies from all four admitted peers.
        # Pin that wire ordering rather than relying on thread scheduling.
        self.fixture.stop_barrier = threading.Barrier(len(TARGETS), timeout=4)
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        results = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
        results = self.after_transport(self.owner, results)
        self.assertCountEqual(self.fixture.calls, TARGETS)
        self.assertNotIn("since=", self.fixture.event_path)
        return results

    def test_shared_fixture_arms_without_version_overrides(self):
        # Other backup suites create their own Client/Engine, without this test class.
        self.assertNotIn("engine_os", vars(self.fixture))
        self.assertNotIn("engine_version", vars(self.fixture))
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        self.assertTrue(self.owner._armed)
        self.assertEqual(self.fixture.calls, [])

    def test_verified_29_10_0_arms_and_stops_with_live_evidence(self):
        self.fixture.engine_version = "29.10.0"
        self.fixture.stop_modes[TARGETS[0]] = "drop-valid"
        result = self.stop()
        if not result[0].settled:
            result = self.owner.reconcile(result, time.monotonic_ns() + 2 * NS)
        self.assertCountEqual(self.fixture.calls, TARGETS)
        self.assertEqual(result[0], StopProof(TARGETS[0], "event"))
        self.assertTrue(all(row.clean_stop for row in result[1:]))

    def test_unverified_version_or_os_fails_before_event_subscription_and_stop(self):
        cases = (("linux", "29.1.4"), ("linux", "29.9.3"), ("linux", "29.10.0-rc.1"),
                 ("linux", "29.10.1"), ("linux", "29.10.2"), ("linux", "30.0.0"),
                 ("linux", None), ("windows", "29.10.0"))
        for engine_os, version in cases:
            with self.subTest(engine_os=engine_os, version=version):
                self.fixture.engine_os = engine_os
                self.fixture.engine_version = version
                with self.assertRaisesRegex(StopAuthorityError, "version lacks verified STOP-event"):
                    self.owner.arm(time.monotonic_ns() + 3 * NS)
                self.assertIsNone(self.fixture.event_path)
                self.assertEqual(self.fixture.calls, [])
                self.assertEqual(self.owner._sent_at, {})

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
        if not result[0].settled:
            result = self.owner.reconcile(result, time.monotonic_ns() + 2 * NS)
        self.assertCountEqual(self.fixture.calls, TARGETS)
        self.assertEqual(result[0], StopProof(TARGETS[0], "event"))
        self.assertTrue(all(row.settled for row in result))
        self.assertFalse(result[0].clean_stop)

    def test_wrong_event_stale_event_or_die_cannot_clear_dropped_stop(self):
        self.fixture.stop_modes[TARGETS[0]] = "drop-wrong"
        seen = threading.Event()
        feed_event = self.owner.feed_event

        def watched(event):
            feed_event(event)
            # The stale STOP is queued last, after the unrelated STOP
            # and target die. All three have now been processed.
            if event["Action"] == "stop" and event["timeNano"] == 1:
                seen.set()

        with patch.object(self.owner, "feed_event", side_effect=watched):
            result = self.stop()
            self.assertEqual(result[0], StopProof(TARGETS[0], "unresolved"))
            self.assertTrue(all(row.clean_stop for row in result[1:]))
            self.assertTrue(seen.wait(2))
            self.assertFalse(self.owner._fault)
            # A bounded live recovery wait is still allowed to collect a
            # genuine event. None of these wrong events can grant it.
            began = time.monotonic_ns()
            late = self.owner.reconcile(result, began + 200_000_000)
            self.assertGreaterEqual(time.monotonic_ns() - began, 190_000_000)
            self.assertFalse(self.owner._fault)
        self.assertEqual(late, result)
        self.assertCountEqual(self.fixture.calls, TARGETS)

    def test_complete_stop_response_framing_is_terminal(self):
        cases = {
            "204 without length": (b"HTTP/1.1 204 No Content\r\n\r\n", 204),
            "204 with zero length": (b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n", 204),
            "304 no body": (b"HTTP/1.1 304 Not Modified\r\n\r\n", 304),
            "304 hypothetical length": (b"HTTP/1.1 304 Not Modified\r\nContent-Length: 300\r\n\r\n", 304),
            "500 explicit zero length": (b"HTTP/1.1 500 Error\r\nContent-Length: 0\r\n\r\n", 500),
            "500 fixed length": (b"HTTP/1.1 500 Error\r\nContent-Length: 3\r\n\r\nabc", 500),
            "500 repeated compatible length": (
                b"HTTP/1.1 500 Error\r\nContent-Length: 3\r\nContent-Length: 3\r\n\r\nabc", 500),
            "500 empty close-delimited": (b"HTTP/1.1 500 Error\r\nConnection: close\r\n\r\n", 500),
            "500 chunked": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                            b"3\r\nabc\r\n0\r\n\r\n", 500),
            "500 chunk extension": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                     b"3;note=yes\r\nabc\r\n0\r\n\r\n", 500),
            "500 chunked with trailer": (
                b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                b"1\r\na\r\n2\r\nbc\r\n0\r\nX-End: yes\r\n\r\n", 500),
        }
        self.assert_stop_response_cases(cases)

    def test_incomplete_or_conflicting_stop_framing_never_creates_receipt(self):
        cases = {
            "204 status only": (b"HTTP/1.1 204 No Content\r\n", None),
            "204 header without blank": (b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n", None),
            "204 truncated header": (b"HTTP/1.1 204 No Content\r\nX-Header: value", None),
            "304 missing blank": (b"HTTP/1.1 304 Not Modified\r\nContent-Length: 0\r\n", None),
            "500 body entirely absent": (b"HTTP/1.1 500 Error\r\nContent-Length: 3\r\n\r\n", None),
            "500 partial fixed length": (b"HTTP/1.1 500 Error\r\nContent-Length: 3\r\n\r\na", None),
            # Preserve the conservative pre-existing policy for a nonempty
            # close-delimited body: no exact length, no completed bounded
            # read proof. In particular do not add another read on EOF.
            "500 nonempty close-delimited": (b"HTTP/1.1 500 Error\r\nConnection: close\r\n\r\nabc", None),
            "500 invalid length": (b"HTTP/1.1 500 Error\r\nContent-Length: x\r\n\r\nabc", None),
            "500 conflicting lengths": (b"HTTP/1.1 500 Error\r\nContent-Length: 2\r\n"
                                        b"Content-Length: 3\r\n\r\nabc", None),
            "500 malformed header": (b"HTTP/1.1 500 Error\r\nContent-Length 3\r\n\r\nabc", None),
            "204 prohibited positive length": (b"HTTP/1.1 204 No Content\r\nContent-Length: 3\r\n\r\nabc", None),
            "204 prohibited chunked": (b"HTTP/1.1 204 No Content\r\nTransfer-Encoding: chunked\r\n\r\n"
                                       b"0\r\n\r\n", None),
            "500 ambiguous transfer plus length": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n"
                                                  b"Content-Length: 3\r\n\r\n3\r\nabc\r\n0\r\n\r\n", None),
            "500 unsupported transfer": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: gzip\r\n\r\nabc", None),
            "500 short chunk": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n3\r\na", None),
            "500 no final chunk": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                    b"3\r\nabc\r\n", None),
            "500 truncated trailer": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                       b"3\r\nabc\r\n0\r\nX-End: yes\r\n", None),
            "500 missing final blank": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                        b"3\r\nabc\r\n0\r\n", None),
            "500 signed chunk size": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                        b"+3\r\nabc\r\n0\r\n\r\n", None),
            "500 prefixed chunk size": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                          b"0x3\r\nabc\r\n0\r\n\r\n", None),
            "500 negative chunk size": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                           b"-1\r\nabc\r\n0\r\n\r\n", None),
            "500 invalid chunk delimiter": (b"HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n"
                                           b"3\r\nabcXX0\r\n\r\n", None),
            "202 not a terminal STOP": (b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n", None),
        }
        self.assert_stop_response_cases(cases)

    def assert_stop_response_cases(self, cases):
        target, *other = TARGETS
        self.fixture.chunked_events = True
        number = 0
        for label, (payload, status) in cases.items():
            with self.subTest(framing=label):
                self.fixture.calls.clear()
                self.fixture.raw_stop_responses = {target: payload}
                self.fixture.stop_barrier = threading.Barrier(
                    len(TARGETS), action=lambda: self.fixture.channel.put(None), timeout=4)
                number += 1
                attempt = f"20261222T123456Z-{number:016x}"
                owner = StopAuthority(self.socket, TARGETS, INGRESS)
                evidence = Evidence(self.socket.parent, attempt)
                evidence.reserve(TARGETS)
                owner.evidence = evidence
                try:
                    owner.arm(time.monotonic_ns() + 3 * NS)
                    now = time.monotonic_ns()
                    proofs = owner.stop(3, now + 3 * NS, now + 4 * NS)
                    owner._thread.join(2)
                    self.assertFalse(owner._thread.is_alive())
                    proofs = self.after_transport(owner, proofs)
                    self.assertCountEqual(self.fixture.calls, TARGETS)
                    self.assertTrue(all(row.clean_stop for row in proofs[1:]))
                    fresh = Evidence(self.socket.parent, attempt)
                    self.assertTrue(all(fresh.stop_state(t) == "settled" for t in other))
                    if status is None:
                        self.assertEqual(proofs[0], StopProof(target, "unresolved"))
                        self.assertIsNone(fresh.get("stopped-" + target))
                        self.assertEqual(fresh.stop_state(target), "unknown")
                    else:
                        self.assertEqual(proofs[0], StopProof(target, "http", status))
                        self.assertEqual(fresh.get("stopped-" + target),
                                         {"id": target, "via": "http", "status": status})
                        self.assertEqual(fresh.stop_state(target), "settled")
                    self.assertFalse(owner.evidence_fault)
                finally:
                    owner.close()
                    self.fixture.stop_barrier = None

    def test_late_keepalive_headers_with_required_body_do_not_extend_request_deadline(self):
        self.assert_late_keepalive_stop_response(status=500, content_length=3, terminal=False)

    def test_late_keepalive_304_has_complete_bodyless_proof(self):
        self.assert_late_keepalive_stop_response(status=304, content_length=None, terminal=True)

    def test_late_keepalive_zero_length_error_has_complete_terminal_proof(self):
        self.assert_late_keepalive_stop_response(status=500, content_length=0, terminal=True)

    def assert_late_keepalive_stop_response(self, *, status, content_length, terminal):
        target, *other = TARGETS
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        completed = []

        def late_headers(handler):
            handler.wfile.write(f"HTTP/1.1 {status} Response\r\n".encode("ascii"))
            if content_length is not None:
                handler.wfile.write(f"Content-Length: {content_length}\r\n".encode("ascii"))
            handler.wfile.flush()
            body = b"abc" if content_length == 3 else b""
            for piece in (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n" + body):
                time.sleep(.72)
                handler.wfile.write(piece)
                handler.wfile.flush()
            completed.append(time.monotonic_ns())

        self.fixture.chunked_events = True
        self.fixture.raw_stop_responses = {target: late_headers}
        self.fixture.stop_barrier = threading.Barrier(
            len(TARGETS), action=lambda: self.fixture.channel.put(None), timeout=4)
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        request_deadline, proof_deadline = now + 2 * NS, now + 4 * NS
        proofs = self.owner.stop(3, request_deadline, proof_deadline)
        self.assertCountEqual(self.fixture.calls, TARGETS)
        self.assertEqual(len(completed), 1)
        self.assertLessEqual(request_deadline, completed[0])
        self.assertLess(completed[0], proof_deadline)
        self.assertTrue(all(row.clean_stop for row in proofs[1:]))
        fresh = Evidence(self.socket.parent, attempt)
        if terminal:
            self.assertEqual(proofs[0], StopProof(target, "http", status))
            self.assertEqual(fresh.stop_state(target), "settled")
            self.assertEqual(fresh.get("stopped-" + target),
                             {"id": target, "via": "http", "status": status})
        else:
            self.assertEqual(proofs[0], StopProof(target, "unresolved"))
            self.assertIsNone(fresh.get("stopped-" + target))

    def test_keepalive_204_not_complete_by_proof_deadline_remains_unknown_for_that_pass(self):
        target, *other = TARGETS
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        release, completed = threading.Event(), threading.Event()

        def held_headers(handler):
            handler.wfile.write(b"HTTP/1.1 204 No Content\r\n")
            handler.wfile.flush()
            # Keep each socket I/O within its timeout while withholding
            # the real header terminator beyond the first proof deadline.
            for _ in range(20):
                if release.wait(.2):
                    break
                handler.wfile.write(b"X-Pad: ok\r\n")
                handler.wfile.flush()
            else:
                raise AssertionError("bounded owner did not return")
            handler.wfile.write(b"\r\n")
            handler.wfile.flush()
            completed.set()

        self.fixture.chunked_events = True
        self.fixture.raw_stop_responses = {target: held_headers}
        self.fixture.stop_barrier = threading.Barrier(
            len(TARGETS), action=lambda: self.fixture.channel.put(None), timeout=4)
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        try:
            proofs = self.owner.stop(3, now + 1500_000_000, now + 2500_000_000)
            self.assertFalse(completed.is_set())
            self.assertEqual(proofs[0], StopProof(target, "unresolved"))
            self.assertTrue(all(row.clean_stop for row in proofs[1:]))
            fresh = Evidence(self.socket.parent, attempt)
            self.assertEqual(fresh.stop_state(target), "unknown")
        finally:
            release.set()
        # A separately bounded *later* reconciliation can use the actual
        # reply once it exists; this may not retroactively clear the first
        # unresolved result or dispatch a second STOP.
        self.assertTrue(completed.wait(2))
        late = self.owner.reconcile(proofs, time.monotonic_ns() + 2 * NS)
        self.assertTrue(all(row.clean_stop for row in late))
        self.assertCountEqual(self.fixture.calls, TARGETS)
        self.assertEqual(fresh.stop_state(target), "settled")

    def test_real_transport_writes_per_target_durable_proofs(self):
        attempt = "20261222T123456Z-1111222233334444"
        self.owner.evidence = Evidence(self.socket.parent, attempt)
        self.owner.evidence.reserve(TARGETS)
        self.fixture.stop_modes[TARGETS[0]] = "drop-valid"
        self.fixture.stop_modes[TARGETS[1]] = "drop-wrong"
        self.fixture.stop_modes[TARGETS[2]] = "fail"
        proofs = self.stop()
        if not proofs[0].settled:
            proofs = self.owner.reconcile(proofs, time.monotonic_ns() + 2 * NS)
        self.assertEqual(proofs, (StopProof(TARGETS[0], "event"),
                                  StopProof(TARGETS[1], "unresolved"),
                                  StopProof(TARGETS[2], "http", 500),
                                  StopProof(TARGETS[3], "http", 204)))
        self.assertCountEqual(self.fixture.calls, TARGETS)
        # Read through a new instance, the original driver's memory is not
        # part of a manual caller's authority.
        evidence = Evidence(self.socket.parent, attempt)
        self.assertEqual(tuple(evidence.stop_state(t) for t in TARGETS),
                         ("settled", "unknown", "settled", "settled"))

    def test_lost_http_stop_is_already_durable_while_other_target_is_unresolved(self):
        attempt = "20261222T123456Z-1111222233334444"
        self.owner.evidence = Evidence(self.socket.parent, attempt)
        self.owner.evidence.reserve(TARGETS)
        self.fixture.stop_modes.update({TARGETS[0]: "drop-valid", TARGETS[1]: "drop-wrong"})
        self.fixture.stop_barrier = threading.Barrier(len(TARGETS), timeout=4)
        seen = {target: threading.Event() for target in TARGETS[:2]}
        durable, initial_done = threading.Event(), threading.Event()
        feed_event, stop_done = self.owner.feed_event, self.owner.evidence.stop_done
        result = queue.Queue()

        def persisted(proof):
            stop_done(proof)
            if proof.target == TARGETS[0]:
                durable.set()

        def watched(event):
            feed_event(event)
            target = event["Actor"]["ID"]
            if event["Action"] == "stop" and target in seen:
                seen[target].set()

        with (patch.object(self.owner, "feed_event", side_effect=watched),
              patch.object(self.owner.evidence, "stop_done", side_effect=persisted)):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
            now = time.monotonic_ns()
            def collect():
                proofs = self.owner.stop(3, now + 3 * NS, now + 7 * NS)
                initial_done.set()
                # The capture pass must not wait for a sibling that can
                # no longer produce clean HTTP. Keep the original absolute
                # deadline for the separate live-event recovery collector.
                while any(not proof.settled for proof in proofs):
                    late = self.owner.reconcile(proofs, now + 7 * NS)
                    if late == proofs:
                        break
                    proofs = late
                result.put(proofs)

            thread = threading.Thread(target=collect, daemon=True)
            thread.start()
            try:
                self.assertTrue(all(event.wait(2) for event in seen.values()))
                self.assertTrue(durable.wait(2), "the exact receipt must reach disk")
                self.assertTrue(initial_done.wait(2), "capture pass waited for an impossible clean STOP")
                self.assertTrue(thread.is_alive(), "late recovery must still wait for the unresolved sibling")
                self.assertFalse(self.owner._fault)
                fresh = Evidence(self.socket.parent, attempt)
                self.assertEqual(fresh.stop_state(TARGETS[0]), "settled")
                self.assertEqual(fresh.stop_state(TARGETS[1]), "unknown")
                self.assertEqual(fresh.get("stopped-" + TARGETS[0])["via"], "event")
            finally:
                self.fixture.channel.put(None)
                thread.join(4)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result.get_nowait()[:2],
                         (StopProof(TARGETS[0], "event"), StopProof(TARGETS[1], "unresolved")))
        self.assertCountEqual(self.fixture.calls, TARGETS)

    def test_live_event_before_late_clean_http_is_not_irrevocable_capture_failure(self):
        self.assert_live_event_before_late_http(terminal_error=False)

    def test_live_late_terminal_http_error_does_not_wait_for_other_active_transport(self):
        self.assert_live_event_before_late_http(terminal_error=True)

    def assert_live_event_before_late_http(self, *, terminal_error):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        event_first, still_waiting = TARGETS[:2]
        complete = []
        self.fixture.chunked_events = True

        def late_http(send_event):
            def transmit(handler):
                if send_event:
                    handler.event(event_first, "stop")
                status = (b"HTTP/1.1 500 Error\r\nContent-Length: 0\r\n"
                          if send_event and terminal_error else b"HTTP/1.1 204 No Content\r\n")
                handler.wfile.write(status + b"Connection: close\r\n")
                handler.wfile.flush()
                # Both exact HTTP transports remain active after the 2 s
                # dispatch window. One has an event-only observation; the
                # other stays unobserved, so initial reconcile is waiting.
                # Neither lost its opportunity to return clean HTTP.
                for part in (b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"X-Pad: ok\r\n", b"\r\n"):
                    time.sleep(.65 if send_event else (.95 if terminal_error else .7))
                    if part == b"\r\n":
                        complete.append((send_event, time.monotonic_ns()))
                    handler.wfile.write(part)
                    handler.wfile.flush()
            return transmit

        self.fixture.stop_barrier = threading.Barrier(len(TARGETS), timeout=4)
        self.fixture.raw_stop_responses = {
            event_first: late_http(True),
            still_waiting: late_http(False),
        }
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        request_deadline = now + 2 * NS
        proof_deadline = now + (4_500_000_000 if terminal_error else 4 * NS)
        proofs = self.owner.stop(3, request_deadline, proof_deadline)
        expected = tuple(StopProof(target, "http", 500 if terminal_error and target == event_first else 204)
                         for target in TARGETS)
        if terminal_error:
            # Final error headers can end capture before the complete
            # 500 is observed. The earlier real durable event already
            # authorizes recovery for this exact ID.
            self.assertIn(proofs[0], (expected[0], StopProof(event_first, "event")))
            self.assertEqual(proofs[1], StopProof(still_waiting, "unresolved"))
            self.assertLess(time.monotonic_ns() - now, 3_400_000_000,
                            "observed terminal HTTP error held the first recovery pass")
            # A later clean HTTP response is still evidence for independent
            # recovery, not authority to change the terminal error or retry.
            proofs = self.owner.reconcile(proofs, proof_deadline)
        self.assertEqual(len(complete), 2)
        self.assertTrue(all(request_deadline < when < proof_deadline for _, when in complete))
        self.assertFalse(self.owner._fault)
        if terminal_error:
            self.assertIn(proofs[0], (expected[0], StopProof(event_first, "event")))
            self.assertEqual(proofs[1:], expected[1:])
            with self.owner._changed:
                self.assertEqual(self.owner._observed_stops[event_first], expected[0])
        else:
            self.assertEqual(proofs, expected)
        self.assertEqual(evidence.get("stopped-" + event_first)["via"], "event")
        self.assertEqual(evidence.get("stopped-" + still_waiting)["via"], "http")
        self.assertCountEqual(self.fixture.calls, TARGETS)

    def test_three_event_first_clean_http_receipts_survive_rejected_sibling(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        peers, rejected = TARGETS[:3], TARGETS[3]
        self.fixture.stop_barrier = threading.Barrier(len(TARGETS), timeout=4)
        self.fixture.stop_modes = dict.fromkeys(peers, "event-before-http")
        self.fixture.raw_stop_responses = {rejected: b"HTTP/1.1 304 Not Modified\r\n\r\n"}
        stop_done = evidence.stop_done

        def primary(proof):
            stop_done(proof)
            if proof.via == "event":
                self.fixture.stop_first[proof.target].set()

        with patch.object(evidence, "stop_done", side_effect=primary):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
            now = time.monotonic_ns()
            proofs = self.owner.stop(3, now + 3 * NS, now + 4 * NS)
            proofs = self.after_transport(self.owner, proofs)
            self.assertTrue(self.owner.confirm_clean_stops(now + 4 * NS))
        self.assertEqual(proofs[-1], StopProof(rejected, "http", 304))
        reopened = Evidence(self.socket.parent, attempt)
        self.assertTrue(all(reopened.stop_state(t, retain_authority=True) == "event-only" for t in peers))
        self.assertTrue(all(reopened.has_clean_stop(t) for t in peers))
        self.assertFalse(reopened.has_clean_stop(rejected))

    def test_event_and_http_race_use_one_immutable_proof_without_losing_clean_reply(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        before, after = TARGETS[:2]
        self.fixture.stop_modes.update({before: "event-before-http", after: "event-after-http"})
        event_after_http = threading.Event()
        feed_event, stop_done = self.owner.feed_event, evidence.stop_done

        def watched(event):
            feed_event(event)
            if event["Action"] == "stop" and event["Actor"]["ID"] == after:
                event_after_http.set()

        def persisted(proof):
            stop_done(proof)
            if (proof.target, proof.via) in ((before, "event"), (after, "http")):
                self.fixture.stop_first[proof.target].set()

        with (patch.object(self.owner, "feed_event", side_effect=watched),
              patch.object(evidence, "stop_done", side_effect=persisted) as writes):
            self.assertTrue(all(row.clean_stop for row in self.stop()))
            self.assertTrue(event_after_http.wait(2))
        self.assertFalse(self.owner.evidence_fault)
        self.assertEqual(writes.call_count, len(TARGETS))
        self.assertEqual(evidence.get("stopped-" + before)["via"], "event")
        self.assertEqual(evidence.get("stopped-" + after)["via"], "http")

    def test_disk_failure_keeps_live_positive_stop_proof_without_inventing_receipt(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        with patch.object(evidence, "stop_done", side_effect=OSError("test fsync failure")):
            result = self.stop()
        self.assertTrue(all(row.clean_stop for row in result))
        self.assertTrue(self.owner.evidence_fault)
        self.assertTrue(all(evidence.stop_state(t) == "unknown" for t in TARGETS))

    def test_transient_receipt_thread_failure_does_not_lose_stop(self):
        self.assert_receipt_thread_capacity(persistent=False)

    def test_partial_receipt_thread_capacity_refuses_entire_stop_batch(self):
        self.assert_receipt_thread_capacity(persistent=True)

    def assert_receipt_thread_capacity(self, *, persistent):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        self.owner.arm(time.monotonic_ns() + 3 * NS)
        start = threading.Thread.start
        receipt_starts = 0

        def fail_receipt(thread):
            nonlocal receipt_starts
            name = getattr(thread._target, "__qualname__", "")
            if name in {"ReceiptWriter._write", "StopAuthority._observe_stop_locked.<locals>.write"}:
                receipt_starts += 1
                # Fail while some peers have capacity. In the persistent
                # case, launch the rejected thread too: it must stay gated.
                if (persistent and receipt_starts >= 3) or (not persistent and receipt_starts == 1):
                    if persistent:
                        start(thread)
                    raise RuntimeError("local receipt thread unavailable")
            start(thread)

        now = time.monotonic_ns()
        with patch.object(threading.Thread, "start", fail_receipt):
            proofs = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
        self.assertGreaterEqual(receipt_starts, 4)
        if persistent:
            self.assertEqual(self.fixture.calls, [])
            self.assertEqual(proofs, tuple(StopProof(t, "not-sent") for t in TARGETS))
            self.assertFalse(evidence.stops_admitted(TARGETS))
            self.assertTrue(all(evidence.stop_state(t) == "unsent" for t in TARGETS))
        else:
            self.assertCountEqual(self.fixture.calls, TARGETS)
            self.assertTrue(all(proof.clean_stop for proof in proofs))
            self.assertFalse(self.owner.evidence_fault)
            self.assertTrue(all(evidence.stop_state(t) == "settled" for t in TARGETS))

    def test_only_one_stalled_intent_prevents_every_wire_stop(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        delayed = TARGETS[0]
        all_intents_on_disk, release, spent = (threading.Event() for _ in range(3))
        prepared = set()
        lock, now = threading.Lock(), time.monotonic_ns
        stop_intent = evidence.stop_intent
        returns = queue.Queue()

        def delayed_intent(target):
            stop_intent(target)
            with lock:
                prepared.add(target)
                if len(prepared) == len(TARGETS):
                    all_intents_on_disk.set()
            if target == delayed:
                assert release.wait(4)

        self.owner.arm(now() + 3 * NS)
        t = now()
        with (patch.object(evidence, "stop_intent", side_effect=delayed_intent),
              patch("docker_stop_authority.time.monotonic_ns",
                    side_effect=lambda: now() + (10 * NS if spent.is_set() else 0))):
            worker = threading.Thread(target=lambda: returns.put(self.owner.stop(3, t + 3 * NS, t + 4 * NS)),
                                      daemon=True)
            worker.start()
            try:
                self.assertTrue(all_intents_on_disk.wait(2))
                self.assertTrue(worker.is_alive())
                self.assertEqual(self.fixture.calls, [])
                fresh = Evidence(self.socket.parent, attempt)
                self.assertTrue(all(fresh.stop_state(target) == "unknown" for target in TARGETS))
            finally:
                spent.set()
                release.set()
                worker.join(4)
        self.assertFalse(worker.is_alive())
        self.assertEqual(returns.get_nowait(), tuple(StopProof(target, "not-sent") for target in TARGETS))
        self.assertEqual(self.fixture.calls, [])
        self.assertEqual(self.owner._sent_at, {})
        self.assertTrue(all(fresh.stop_state(target) == "unsent" for target in TARGETS))
        with self.assertRaisesRegex(StopAuthorityError, "repeated"):
            self.owner.stop(3, now() + NS, now() + 2 * NS)

    def test_one_worker_expires_at_send_after_common_prepare_but_peers_retain_receipts(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        delayed, *peers = TARGETS
        clock, now = threading.local(), time.monotonic_ns
        connect, worker = UnixConnection.connect, self.owner._stop
        on_wire = threading.Event()
        self.fixture.stop_barrier = threading.Barrier(len(peers), action=on_wire.set, timeout=4)

        def selected(target, grace, request_deadline):
            clock.delayed = target == delayed
            return worker(target, grace, request_deadline)

        def connect_then_spend(connection):
            connect(connection)
            if getattr(clock, "delayed", False):
                assert on_wire.wait(2), "other writers must already have been admitted"
                clock.additional = 10 * NS

        self.owner.arm(now() + 3 * NS)
        t = now()
        with (patch.object(self.owner, "_stop", side_effect=selected),
              patch.object(UnixConnection, "connect", autospec=True, side_effect=connect_then_spend),
              patch("docker_stop_authority.time.monotonic_ns", side_effect=lambda: now() + getattr(clock, "additional", 0))):
            result = self.owner.stop(3, t + 3 * NS, t + 4 * NS)
            result = self.after_transport(self.owner, result)
        self.assertCountEqual(self.fixture.calls, peers)
        self.assertEqual(result[0], StopProof(delayed, "not-sent"))
        self.assertTrue(all(row.clean_stop for row in result[1:]))
        self.assertNotIn(delayed, self.owner._sent_at)
        self.assertFalse(self.owner.evidence_fault)
        fresh = Evidence(self.socket.parent, attempt)
        self.assertTrue(fresh.stops_admitted(TARGETS))
        self.assertEqual(fresh.get("stop-" + delayed), {"id": delayed})
        self.assertEqual(fresh.get("stopped-" + delayed)["via"], "not-sent")
        self.assertEqual(fresh.stop_state(delayed), "unsent")
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in peers))

    def test_seal_spends_dispatch_budget_cannot_send_any_stop(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        seal = evidence.seal_stops
        now = time.monotonic_ns
        spent = threading.Event()

        def slow_seal(targets):
            seal(targets)
            spent.set()

        self.owner.arm(now() + 3 * NS)
        t = now()
        with (patch.object(evidence, "seal_stops", side_effect=slow_seal),
              patch("docker_stop_authority.time.monotonic_ns",
                    side_effect=lambda: now() + (10 * NS if spent.is_set() else 0))):
            self.assertEqual(self.owner.stop(3, t + 3 * NS, t + 4 * NS),
                             tuple(StopProof(target, "not-sent") for target in TARGETS))
        self.assertTrue(evidence.stops_admitted(TARGETS))
        self.assertTrue(all(evidence.stop_state(target) == "unsent" for target in TARGETS))
        self.assertFalse(self.fixture.calls)
        self.assertFalse(self.owner._sent_at)

    def test_event_eof_during_intent_prepare_refuses_seal_and_every_stop(self):
        self.fixture.chunked_events = True
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        intent = evidence.stop_intent

        def lose_stream():
            self.fixture.channel.put(None)
            self.owner._thread.join(2)
            self.assertFalse(self.owner._thread.is_alive())
            self.assertTrue(self.owner._fault)

        ready = threading.Barrier(len(TARGETS), action=lose_stream, timeout=4)

        def prepare(target):
            intent(target)
            ready.wait()  # every durable intent predates observed stream loss

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        with patch.object(evidence, "stop_intent", side_effect=prepare):
            proofs = self.owner.stop(3, now + 5 * NS, now + 6 * NS)
        self.assertTrue(self.owner._fault)
        self.assertEqual(self.fixture.calls, [])
        self.assertEqual(proofs, tuple(StopProof(t, "not-sent") for t in TARGETS))
        fresh = Evidence(self.socket.parent, attempt)
        self.assertFalse(fresh.stops_admitted(TARGETS))
        for target in TARGETS:
            self.assertEqual(fresh.get("stop-" + target), {"id": target})
            self.assertEqual(fresh.get("stopped-" + target)["via"], "not-sent")
            self.assertEqual(fresh.stop_state(target), "unsent")
        self.assertFalse(self.owner.evidence_fault)

    def test_event_eof_during_seal_retains_seal_and_settles_non_dispatch(self):
        self.fixture.chunked_events = True
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        seal = evidence.seal_stops

        def lose_stream_during_seal(targets):
            # The seal was allowed while live, but fsync can outlive that
            # decision. Retain the seal and obtain positive non-dispatch.
            # Joining the reader here also detects holding its condition
            # across durable storage operations.
            self.fixture.channel.put(None)
            self.owner._thread.join(2)
            self.assertFalse(self.owner._thread.is_alive())
            self.assertTrue(self.owner._fault)
            seal(targets)

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        with (patch.object(evidence, "seal_stops", side_effect=lose_stream_during_seal),
              patch.object(self.owner, "_stop", wraps=self.owner._stop) as worker):
            proofs = self.owner.stop(3, now + 5 * NS, now + 6 * NS)
        self.assertEqual(self.fixture.calls, [])
        worker.assert_not_called()
        self.assertEqual(proofs, tuple(StopProof(t, "not-sent") for t in TARGETS))
        fresh = Evidence(self.socket.parent, attempt)
        self.assertTrue(fresh.stops_admitted(TARGETS))
        self.assertTrue(all(fresh.stop_state(target) == "unsent" for target in TARGETS))
        self.assertFalse(self.owner.evidence_fault)

    def test_owner_crash_after_prepare_leaves_unsealed_batch_without_wire_stop(self):
        attempt = "20261222T123456Z-1111222233334444"
        fresh = Evidence(self.socket.parent, attempt)
        fresh.reserve(TARGETS)
        child = """
import os
from pathlib import Path
import sys
import threading
import time
from unittest.mock import patch
from docker_stop_authority import NS, StopAuthority
from recovery_evidence import Evidence
from test_docker_stop_authority import TARGETS, INGRESS
path = Path(sys.argv[1])
owner = StopAuthority(path, TARGETS, INGRESS)
owner.evidence = Evidence(path.parent, sys.argv[2])
intent = owner.evidence.stop_intent
ready = threading.Barrier(len(TARGETS), action=lambda: os._exit(39), timeout=4)
def prepare(target):
    intent(target)
    ready.wait()
owner.arm(time.monotonic_ns() + 3 * NS)
with patch.object(owner.evidence, "stop_intent", side_effect=prepare):
    now = time.monotonic_ns()
    owner.stop(3, now + 5 * NS, now + 6 * NS)
"""
        result = subprocess.run((sys.executable, "-B", "-c", child, str(self.socket), attempt),
                                cwd=Path(__file__).parent, check=False, timeout=9)
        self.assertEqual(result.returncode, 39)
        self.assertEqual(self.fixture.calls, [])
        self.assertTrue(all(fresh.stop_state(target) == "unknown" for target in TARGETS))
        self.assertFalse(fresh.stops_admitted(TARGETS))

    def test_paused_transport_worker_is_unknown_then_refuses_late_wire_stop(self):
        target, *other = TARGETS
        action = self.owner._stop
        paused, release, completed = (threading.Event() for _ in range(3))

        def stall(target_id, grace, request_deadline):
            if target_id != target:
                return action(target_id, grace, request_deadline)
            paused.set()
            assert release.wait(3)
            try:
                return action(target_id, grace, request_deadline)
            finally:
                completed.set()

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        began = time.monotonic_ns()
        with patch.object(self.owner, "_stop", side_effect=stall):
            try:
                proofs = self.owner.stop(3, began + 400_000_000, began + 750_000_000)
                self.assertTrue(paused.is_set())
                self.assertFalse(completed.is_set())
                self.assertEqual(proofs[0], StopProof(target, "unresolved"))
                self.assertTrue(all(row.clean_stop for row in proofs[1:]))
                self.assertCountEqual(self.fixture.calls, other)
            finally:
                release.set()
                self.assertTrue(completed.wait(2))
        self.assertCountEqual(self.fixture.calls, other)
        late = self.owner.reconcile(proofs, time.monotonic_ns() + NS)
        self.assertEqual(late[0], StopProof(target, "not-sent"))
        self.assertNotIn(target, self.owner._sent_at)

    def test_event_fault_waits_for_late_positive_nondispatch_within_proof_window(self):
        self.assert_pending_worker_after_event_loss(release_within_proof=True)

    def test_event_fault_leaves_worker_pending_at_proof_deadline_unresolved(self):
        self.assert_pending_worker_after_event_loss(release_within_proof=False)

    def assert_pending_worker_after_event_loss(self, *, release_within_proof):
        self.fixture.chunked_events = True
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        delayed, *peers = TARGETS
        paused, peer_receipts, reconciling, release, initial_done, finished, delayed_done = (
            threading.Event() for _ in range(7))
        published = set()
        original_stop, original_reconcile, original_receipt = (
            self.owner._stop, self.owner.reconcile, evidence.stop_done)
        initial_result, result = queue.Queue(), queue.Queue()
        deadlines = []
        lock = threading.Lock()

        def paused_worker(target, grace, request_deadline):
            if target == delayed:
                paused.set()
                if not release.wait(6):
                    raise AssertionError("pending worker was not released")
            try:
                return original_stop(target, grace, request_deadline)
            finally:
                if target == delayed:
                    delayed_done.set()

        def receipt(proof):
            original_receipt(proof)
            with lock:
                published.add(proof.target)
                if set(peers).issubset(published):
                    peer_receipts.set()

        def reconcile_after_join(*args, **kwargs):
            reconciling.set()
            return original_reconcile(*args, **kwargs)

        def run():
            now = time.monotonic_ns()
            deadlines.extend((now + 2 * NS, now + 3 * NS))
            try:
                proofs = self.owner.stop(3, *deadlines)
                initial_result.put(proofs)
                initial_done.set()
                # Admission is already impossible, but the original
                # absolute late recovery window can still collect the
                # worker's genuine nondispatch receipt.
                result.put(self.owner.reconcile(proofs, now + 3 * NS))
            except Exception as exc:
                result.put(exc)
            finally:
                finished.set()

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        with (patch.object(self.owner, "_stop", side_effect=paused_worker),
              patch.object(self.owner, "reconcile", side_effect=reconcile_after_join),
              patch.object(evidence, "stop_done", side_effect=receipt)):
            worker = threading.Thread(target=run, daemon=True)
            worker.start()
            try:
                self.assertTrue(paused.wait(2))
                self.assertTrue(peer_receipts.wait(2))
                self.fixture.channel.put(None)
                self.owner._thread.join(2)
                self.assertTrue(self.owner._fault)
                self.assertTrue(reconciling.wait(1), "EOF must release the initial transport collector")
                self.assertTrue(initial_done.wait(.5), "an unadmitted STOP cannot keep capture waiting")
                self.assertLess(time.monotonic_ns(), deadlines[0])
                initial = initial_result.get_nowait()
                self.assertEqual(initial[0], StopProof(delayed, "unresolved"))
                self.assertTrue(all(proof.clean_stop for proof in initial[1:]))
                self.assertEqual(Evidence(self.socket.parent, attempt).stop_state(delayed), "unknown")
                self.assertNotIn(delayed, self.owner._sent_at)
                self.assertFalse(finished.wait(.1), "late recovery must still collect genuine nondispatch")
                if release_within_proof:
                    release.set()
                self.assertTrue(finished.wait(4), "the proof wait must remain bounded")
                self.assertLess(time.monotonic_ns(), deadlines[1] + NS)
                if not release_within_proof:
                    self.assertGreaterEqual(time.monotonic_ns(), deadlines[1])
                proofs = result.get_nowait()
                if isinstance(proofs, Exception):
                    raise proofs
                expected = "not-sent" if release_within_proof else "unresolved"
                self.assertEqual(proofs[0], StopProof(delayed, expected))
                self.assertTrue(all(proof.clean_stop for proof in proofs[1:]))
                self.assertCountEqual(self.fixture.calls, peers)
                self.assertNotIn(delayed, self.owner._sent_at)
                fresh = Evidence(self.socket.parent, attempt)
                self.assertEqual(fresh.stop_state(delayed), "unsent" if release_within_proof else "unknown")
                self.assertTrue(all(fresh.stop_state(target) == "settled" for target in peers))
            finally:
                release.set()
                worker.join(4)
                self.assertTrue(delayed_done.wait(2))
        self.assertFalse(worker.is_alive())
        self.assertCountEqual(self.fixture.calls, peers)

    def test_early_capture_collector_preserves_open_admission_before_request_deadline(self):
        self.assert_early_capture_collector(release_before_deadline=True)

    def test_early_capture_collector_reevaluates_at_exact_request_deadline(self):
        self.assert_early_capture_collector(release_before_deadline=False)

    def assert_early_capture_collector(self, *, release_before_deadline):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        delayed, *peers = TARGETS
        paused, release, entered, finished = (threading.Event() for _ in range(4))
        peer_receipts = threading.Event()
        peer_proofs = set()
        lock = threading.Lock()
        stop = self.owner._stop
        stop_done = evidence.stop_done
        actual, early = queue.Queue(), queue.Queue()

        def paused_worker(target, grace, request_deadline):
            if target == delayed:
                paused.set()
                if not release.wait(5):
                    raise AssertionError("test never released transport")
            return stop(target, grace, request_deadline)

        def receipt(proof):
            stop_done(proof)
            with lock:
                peer_proofs.add(proof.target)
                if set(peers).issubset(peer_proofs):
                    peer_receipts.set()

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        request_deadline, proof_deadline = now + 2 * NS, now + 4 * NS
        initial = (StopProof(delayed, "unresolved"), *(StopProof(t, "http", 204) for t in peers))

        def run():
            try:
                actual.put(self.owner.stop(3, request_deadline, proof_deadline))
            except Exception as exc:
                actual.put(exc)

        def collect():
            entered.set()
            try:
                early.put(self.owner.reconcile(initial, proof_deadline, for_capture=True))
            except Exception as exc:
                early.put(exc)
            finally:
                finished.set()

        with (patch.object(self.owner, "_stop", side_effect=paused_worker),
              patch.object(evidence, "stop_done", side_effect=receipt)):
            main = threading.Thread(target=run, daemon=True)
            watcher = threading.Thread(target=collect, daemon=True)
            main.start()
            try:
                self.assertTrue(paused.wait(1))
                self.assertTrue(peer_receipts.wait(1))
                self.assertLess(time.monotonic_ns(), request_deadline)
                self.assertTrue(self.owner._armed and not self.owner._fault)
                self.assertEqual(self.owner._stop_request_deadline, request_deadline)
                self.assertNotIn(delayed, self.owner._sent_at)
                watcher.start()
                self.assertTrue(entered.wait(.5))
                self.assertFalse(finished.wait(.1), "open admission may still produce clean HTTP")
                if release_before_deadline:
                    release.set()
                self.assertTrue(finished.wait(3))
                observed = early.get_nowait()
                main.join(3)
                initial_result = actual.get_nowait()
                if release_before_deadline:
                    clean = tuple(StopProof(t, "http", 204) for t in TARGETS)
                    self.assertEqual(observed, clean)
                    self.assertEqual(initial_result, clean)
                    self.assertCountEqual(self.fixture.calls, TARGETS)
                    self.assertIn(delayed, self.owner._sent_at)
                else:
                    self.assertGreaterEqual(time.monotonic_ns(), request_deadline)
                    self.assertLess(time.monotonic_ns(), proof_deadline - NS)
                    self.assertEqual(observed, initial)
                    self.assertEqual(initial_result, initial)
                    self.assertEqual(Evidence(self.socket.parent, attempt).stop_state(delayed), "unknown")
                    self.assertCountEqual(self.fixture.calls, peers)
                    self.assertNotIn(delayed, self.owner._sent_at)
                    release.set()
                    late = self.owner.reconcile(initial, time.monotonic_ns() + 2 * NS)
                    self.assertEqual(late[0], StopProof(delayed, "not-sent"))
                    self.assertEqual(Evidence(self.socket.parent, attempt).stop_state(delayed), "unsent")
                    self.assertCountEqual(self.fixture.calls, peers)
                    self.assertNotIn(delayed, self.owner._sent_at)
                self.assertEqual(self.owner._stop_request_deadline, request_deadline)
            finally:
                release.set()
                main.join(5)
                if watcher.ident is not None:
                    watcher.join(5)
        self.assertFalse(main.is_alive() or watcher.is_alive())

    def test_late_pending_receipt_wait_is_bounded_by_start_activity_and_absolute_deadline(self):
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        delayed, *peers = TARGETS
        waiting, release, recorded = (threading.Event() for _ in range(3))
        original_receipt = evidence.stop_done

        def hold_receipt(proof):
            if proof.target == delayed:
                waiting.set()
                if not release.wait(5):
                    raise OSError("test never released receipt")
            original_receipt(proof)
            if proof.target == delayed:
                recorded.set()

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        with patch.object(evidence, "stop_done", side_effect=hold_receipt):
            try:
                now = time.monotonic_ns()
                proofs = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
                self.assertTrue(waiting.is_set())
                self.assertFalse(recorded.is_set())
                self.assertEqual(proofs[0], StopProof(delayed, "unresolved"))
                self.assertTrue(all(proof.clean_stop for proof in proofs[1:]))
                self.assertCountEqual(self.fixture.calls, TARGETS)
                # Scale only the per-pass local receipt interval. The
                # monotonic clock and the absolute final deadline are real.
                with patch("docker_stop_authority.STOP_RECEIPT_WAIT_NS", 50_000_000):
                    counts = []

                    def active():
                        counts.append(time.monotonic_ns())
                        self.assertLess(len(counts), 20, "receipt wait is busy-spinning")
                        return True

                    began = time.monotonic_ns()
                    deadline = began + 240_000_000
                    self.assertEqual(self.owner.reconcile(
                        proofs, deadline, pending_receipts_while=active,
                    ), proofs)
                    elapsed = time.monotonic_ns() - began
                    self.assertGreaterEqual(elapsed, 230_000_000)
                    self.assertLess(elapsed, 600_000_000)
                    self.assertGreaterEqual(len(counts), 3)
                    self.assertFalse(recorded.is_set())

                    # No active wave: preserve the old short disk bound
                    # even though the absolute deadline is much later.
                    began = time.monotonic_ns()
                    self.assertEqual(self.owner.reconcile(
                        proofs, began + 2 * NS, pending_receipts_while=lambda: False,
                    ), proofs)
                    self.assertLess(time.monotonic_ns() - began, 400_000_000)
                    self.assertFalse(recorded.is_set())

                    # A wave observed active during the first interval
                    # settles at its next check; the final short pass
                    # admits receipt completion, not a new long deadline.
                    first_active = True

                    def settled_wave():
                        nonlocal first_active
                        old = first_active
                        first_active = False
                        if not old:
                            release.set()
                        return old

                    late = self.owner.reconcile(
                        proofs, time.monotonic_ns() + NS, pending_receipts_while=settled_wave,
                    )
                    self.assertTrue(recorded.is_set())
                    self.assertTrue(all(proof.clean_stop for proof in late))
                    self.assertCountEqual(self.fixture.calls, TARGETS)
            finally:
                release.set()
                self.assertTrue(recorded.wait(2))
        fresh = Evidence(self.socket.parent, attempt)
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in TARGETS))

    def test_definitive_http_error_closes_connected_stop_gate_before_collector(self):
        self.assert_gate_before_collector(mode="terminal")

    def test_lost_http_closes_connected_stop_gate_before_collector(self):
        self.assert_gate_before_collector(mode="lost")

    def test_completed_event_only_transport_closes_connected_stop_gate(self):
        self.assert_gate_before_collector(mode="lost-with-event")

    def test_active_event_only_transport_does_not_close_connected_stop_gate(self):
        self.assert_gate_before_collector(mode="event-active")

    def test_clean_http_preserves_connected_stop_gate_before_collector(self):
        self.assert_gate_before_collector(mode="clean")

    def test_failed_stop_receipt_closes_connected_stop_gate_before_collector(self):
        self.assert_gate_before_collector(mode="receipt-failed")

    def test_positive_local_nondispatch_closes_connected_stop_gate_before_collector(self):
        self.assert_gate_before_collector(mode="not-sent")

    def test_final_error_headers_close_gate_before_body_and_collector(self):
        self.assert_gate_before_collector(mode="headers")

    def test_truncated_error_body_remains_unknown_after_headers_close_gate(self):
        self.assert_gate_before_collector(mode="headers-truncated")

    def assert_gate_before_collector(self, *, mode):
        import docker_stop_authority as transport_module

        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        delayed, trigger, *others = TARGETS
        expect_open = mode in {"clean", "event-active"}
        connected, release, completed, collector_paused, on_wire = (threading.Event() for _ in range(5))
        current = threading.local()
        stop, connect, stop_done = self.owner._stop, UnixConnection.connect, evidence.stop_done
        dispatch = transport_module.dispatch_when_ready
        observed_gate = []
        header_seen, release_body = threading.Event(), threading.Event()
        headers_mode = mode.startswith("headers")
        read_body = transport_module.bounded_body

        def held_error(handler):
            handler.wfile.write(b"HTTP/1.1 500 Error\r\nContent-Length: 3\r\nConnection: close\r\n\r\n")
            handler.wfile.flush()
            assert release_body.wait(4)
            if mode != "headers-truncated":
                handler.wfile.write(b"abc")
                handler.wfile.flush()

        def watched_body(response):
            if headers_mode and response.status == 500:
                # The real strict parser has consumed final headers.
                # No body/receipt is available yet.
                with self.owner._changed:
                    header_seen.set()
                    self.owner._changed.notify_all()
            return read_body(response)

        if headers_mode:
            self.fixture.raw_stop_responses = {trigger: held_error}

        def initial_wire():
            assert connected.wait(2), "the final peer must be connected before admission"
            assert collector_paused.wait(2), "collector must be descheduled"
            # One-use wire barrier: the final peer may later be admitted
            # in the positive controls, without waiting for another group.
            self.fixture.stop_barrier = None
            on_wire.set()

        self.fixture.stop_barrier = threading.Barrier(
            len(TARGETS) - (2 if mode == "not-sent" else 1), action=initial_wire, timeout=4)
        self.fixture.stop_modes[trigger] = {
            "terminal": "fail", "lost": "drop-wrong", "lost-with-event": "drop-valid",
            "event-active": "event-before-http",
        }.get(mode, "clean")

        def watched_stop(target, grace, request_deadline):
            current.target = target
            if target == trigger and mode == "not-sent":
                assert on_wire.wait(2)
                raise RuntimeError("local STOP transport never admitted")
            try:
                return stop(target, grace, request_deadline)
            finally:
                if target == delayed:
                    completed.set()

        def held_connect(conn):
            connect(conn)
            if getattr(current, "target", None) == delayed:
                connected.set()
                assert release.wait(4), "test must release the connected peer"

        def persisted(proof):
            if mode == "receipt-failed" and proof.target == trigger:
                raise OSError("test receipt write failed")
            stop_done(proof)

        def descheduled(*args, **kwargs):
            collect = kwargs.get("await_results")
            if collect is not None:
                def collect_later(results):
                    # Pause the real collector until the decisive
                    # transport/receipt transition has occurred. The
                    # connected peer then crosses its actual admission
                    # check before the original collector runs at all.
                    collector_paused.set()
                    until = time.monotonic_ns() + 3 * NS
                    with self.owner._changed:
                        def decisive():
                            if headers_mode:
                                return header_seen.is_set()
                            if mode == "receipt-failed":
                                return trigger in self.owner._failed_stops
                            if mode == "lost":
                                return trigger not in self.owner._stop_workers
                            if mode == "lost-with-event":
                                return (trigger not in self.owner._stop_workers
                                        and trigger in self.owner._durable_stops)
                            return trigger in self.owner._durable_stops
                        while not decisive():
                            left = (until - time.monotonic_ns()) / NS
                            self.assertGreater(left, 0)
                            self.owner._changed.wait(left)
                        self.assertTrue(connected.is_set())
                        self.assertIn(delayed, self.owner._stop_workers)
                        self.assertNotIn(delayed, self.owner._sent_at)
                        if mode == "event-active":
                            self.assertIn(trigger, self.owner._stop_workers)
                            self.assertEqual(self.owner._observed_stops[trigger], StopProof(trigger, "event"))
                        self.assertFalse(self.owner._fault)
                        if headers_mode:
                            self.assertNotIn(trigger, self.owner._observed_stops)
                            self.assertIn(trigger, self.owner._stop_workers)
                        observed_gate.append(self.owner._stop_admission_open_locked())
                    self.assertEqual(Evidence(self.socket.parent, attempt).stop_state(delayed), "unknown")
                    release.set()
                    self.assertTrue(completed.wait(2))
                    if headers_mode:
                        self.assertEqual(Evidence(self.socket.parent, attempt).stop_state(trigger), "unknown")
                        release_body.set()
                    if mode == "event-active":
                        self.fixture.stop_first[trigger].set()
                    return collect(results)
                kwargs["await_results"] = collect_later
            return dispatch(*args, **kwargs)

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        now = time.monotonic_ns()
        try:
            with (patch.object(self.owner, "_stop", side_effect=watched_stop),
                  patch.object(UnixConnection, "connect", held_connect),
                  patch.object(evidence, "stop_done", side_effect=persisted),
                  patch.object(transport_module, "bounded_body", side_effect=watched_body),
                  patch.object(transport_module, "dispatch_when_ready", side_effect=descheduled)):
                proofs = self.owner.stop(3, now + 5 * NS, now + 6 * NS)
                proofs = self.after_transport(self.owner, proofs)
        finally:
            release.set()
            release_body.set()
            self.fixture.stop_first[trigger].set()
        fresh = Evidence(self.socket.parent, attempt)
        self.assertEqual(observed_gate, [expect_open])
        expected = list(TARGETS)
        if not expect_open:
            expected.remove(delayed)
            self.assertNotIn(delayed, self.owner._sent_at)
            self.assertEqual(proofs[0], StopProof(delayed, "not-sent"))
            self.assertEqual(fresh.stop_state(delayed), "unsent")
            self.assertEqual(fresh.get("stopped-" + delayed),
                             {"id": delayed, "via": "not-sent", "status": None})
        else:
            self.assertTrue(all(proof.clean_stop for proof in proofs))
            self.assertEqual(fresh.stop_state(delayed), "settled")
        if mode == "not-sent":
            expected.remove(trigger)
            self.assertEqual(proofs[1], StopProof(trigger, "not-sent"))
            self.assertEqual(fresh.stop_state(trigger), "unsent")
        elif mode in {"lost", "headers-truncated"}:
            self.assertEqual(proofs[1], StopProof(trigger, "unresolved"))
            self.assertEqual(fresh.stop_state(trigger), "unknown")
        elif mode == "lost-with-event":
            self.assertEqual(proofs[1], StopProof(trigger, "event"))
            self.assertEqual(fresh.stop_state(trigger), "settled")
        elif mode in {"terminal", "headers"}:
            self.assertEqual(proofs[1], StopProof(trigger, "http", 500))
            self.assertEqual(fresh.stop_state(trigger), "settled")
        else:
            self.assertEqual(proofs[1], StopProof(trigger, "http", 204))
        if mode == "receipt-failed":
            self.assertTrue(self.owner.evidence_fault)
            self.assertEqual(fresh.stop_state(trigger), "unknown")
        else:
            self.assertFalse(self.owner.evidence_fault)
        self.assertCountEqual(self.fixture.calls, expected)
        self.assertTrue(all(proof.clean_stop for proof in proofs[2:]))
        self.assertTrue(all(fresh.stop_state(target) == "settled" for target in others))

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
        on_wire = threading.Event()
        self.fixture.stop_barrier = threading.Barrier(len(TARGETS) - 1, action=on_wire.set, timeout=4)

        def one_local_error(target, grace, request_deadline):
            if target == TARGETS[0]:
                assert on_wire.wait(2), "other writers must already have been admitted"
                raise RuntimeError("no local request dispatched")
            return original(target, grace, request_deadline)

        now = time.monotonic_ns()
        with patch.object(self.owner, "_stop", side_effect=one_local_error):
            result = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
            result = self.after_transport(self.owner, result)
        self.assertEqual(result[0], StopProof(TARGETS[0], "not-sent"))
        self.assertEqual(result[1:], tuple(StopProof(t, "http", 204) for t in TARGETS[1:]))
        self.assertCountEqual(self.fixture.calls, TARGETS[1:])

    def test_chunked_event_connection_has_one_close_owner_after_positive_stop(self):
        # Reproduce the actual CPython shutdown interleaving deterministically:
        # the event reader detects truncated chunk framing after socket shutdown,
        # and a competing HTTPConnection.close() would clear response.fp before
        # the reader's own _close_conn() runs. No synthetic HTTP response objects.
        self.fixture.chunked_events = True
        reading, closing, reader_at_close, release, foreign_close = (
            threading.Event() for _ in range(5))
        event_conn = []
        errors = []
        original_connect = UnixConnection.connect
        original_connection_close = HTTPConnection.close
        original_response_close = HTTPResponse._close_conn
        original_read_chunk = HTTPResponse._read_next_chunk_size

        def connect(conn):
            original_connect(conn)
            if threading.current_thread() is self.owner._thread:
                event_conn.append(conn)

        def read_chunk(response):
            if (threading.current_thread() is self.owner._thread
                    and self.owner._markers):
                reading.set()
            return original_read_chunk(response)

        def response_close(response):
            if (threading.current_thread() is self.owner._thread
                    and response.chunked and closing.is_set()
                    and not reader_at_close.is_set()):
                reader_at_close.set()
                if not release.wait(4):
                    raise AssertionError("event-reader close interleaving was not released")
            return original_response_close(response)

        def connection_close(conn):
            if (event_conn and conn is event_conn[0]
                    and threading.current_thread() is not self.owner._thread):
                foreign_close.set()
                try:
                    if not reader_at_close.wait(3):
                        raise AssertionError("event reader did not reach its EOF close")
                    return original_connection_close(conn)
                finally:
                    release.set()
            return original_connection_close(conn)

        original_hook = threading.excepthook

        def hook(args):
            if args.thread is self.owner._thread:
                errors.append((args.exc_type.__name__, str(args.exc_value)))
            else:
                original_hook(args)

        with (patch.object(UnixConnection, "connect", connect),
              patch.object(HTTPConnection, "close", connection_close),
              patch.object(HTTPResponse, "_close_conn", response_close),
              patch.object(HTTPResponse, "_read_next_chunk_size", read_chunk),
              patch.object(threading, "excepthook", hook)):
            self.assertTrue(all(row.clean_stop for row in self.stop()))
            self.assertTrue(reading.wait(2), "reader must be blocked on a real HTTP chunk")
            self.assertEqual(len(event_conn), 1)
            closing.set()
            closer = threading.Thread(target=self.owner.close, daemon=True)
            closer.start()
            try:
                self.assertTrue(reader_at_close.wait(2), "reader must encounter chunk EOF")
                # The broken implementation enters connection_close from the
                # closing thread and releases the reader only after clearing fp.
                # The fixed implementation has no second connection owner.
                foreign_close.wait(0.2)
            finally:
                release.set()
                closer.join(4)
                self.owner._thread.join(2)

        self.assertFalse(closer.is_alive(), "close must have a bounded wait")
        self.assertFalse(self.owner._thread.is_alive(), "reader must release its socket")
        self.assertEqual(errors, [], "uncaught event-thread exception after close")
        self.assertFalse(foreign_close.is_set(), "closing thread must not close HTTP response")
        self.assertTrue(self.owner._fault)
        self.assertCountEqual(self.fixture.calls, TARGETS)

    def test_post_marker_eof_refuses_every_stop_before_http_cleanup_finishes(self):
        self.fixture.chunked_events = True
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        cleanup_entered, release_cleanup = threading.Event(), threading.Event()
        response_exit = HTTPResponse.__exit__

        def stall_exit(response, *exc):
            if threading.current_thread() is self.owner._thread:
                cleanup_entered.set()
                if not release_cleanup.wait(6):
                    raise AssertionError("event response cleanup was not released")
            return response_exit(response, *exc)

        with patch.object(HTTPResponse, "__exit__", stall_exit):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
            self.fixture.channel.put(None)  # real, successful chunked EOF after the marker
            try:
                self.assertTrue(cleanup_entered.wait(3))
                now = time.monotonic_ns()
                proofs = self.owner.stop(3, now + 2 * NS, now + 3 * NS)
                self.assertTrue(self.owner._thread.is_alive(), "response cleanup must still be blocked")
            finally:
                release_cleanup.set()
                self.owner._thread.join(2)
        self.assertEqual(self.fixture.calls, [])
        self.assertEqual(self.owner._sent_at, {})
        self.assertEqual(proofs, tuple(StopProof(t, "not-sent") for t in TARGETS))
        fresh = Evidence(self.socket.parent, attempt)
        self.assertFalse(fresh.stops_admitted(TARGETS))
        for target in TARGETS:
            self.assertIsNone(fresh.get("stop-" + target))
            self.assertEqual(fresh.get("stopped-" + target)["via"], "not-sent")
            self.assertEqual(fresh.stop_state(target), "unsent")
        with self.assertRaisesRegex(StopAuthorityError, "repeated"):
            self.owner.stop(3, now + 2 * NS, now + 3 * NS)

    def test_eof_during_stop_preserves_admitted_proofs_and_fences_connected_peer(self):
        self.fixture.chunked_events = True
        attempt = "20261222T123456Z-1111222233334444"
        evidence = Evidence(self.socket.parent, attempt)
        evidence.reserve(TARGETS)
        self.owner.evidence = evidence
        via_event, via_http, unknown, unsent = TARGETS
        http_entered, event_durable, unknown_returned, connect_paused, release_connect = (
            threading.Event() for _ in range(5))
        self.fixture.stop_entered = {via_http: http_entered}
        self.fixture.stop_modes.update({via_event: "drop-valid", via_http: "hold-http", unknown: "drop-wrong"})
        def all_admitted():
            assert connect_paused.wait(2), "the fourth peer must be connected, not admitted"
        self.fixture.stop_barrier = threading.Barrier(3, action=all_admitted, timeout=4)
        current = threading.local()
        stop, connect, stop_done = self.owner._stop, UnixConnection.connect, evidence.stop_done
        result = queue.Queue()
        finished = threading.Event()

        def watched_stop(target, grace, request_deadline):
            current.target = target
            proof = stop(target, grace, request_deadline)
            if target == unknown:
                unknown_returned.set()
            return proof

        def delayed_connect(conn):
            connect(conn)
            if getattr(current, "target", None) == unsent:
                connect_paused.set()
                if not release_connect.wait(5):
                    raise AssertionError("connected STOP worker was not released")

        def watched_receipt(proof):
            stop_done(proof)
            if proof == StopProof(via_event, "event"):
                event_durable.set()

        def run_stop():
            now = time.monotonic_ns()
            try:
                result.put(self.owner.stop(3, now + 5 * NS, now + 6 * NS))
            except Exception as exc:
                result.put(exc)
            finally:
                finished.set()

        self.owner.arm(time.monotonic_ns() + 3 * NS)
        with (patch.object(self.owner, "_stop", side_effect=watched_stop),
              patch.object(UnixConnection, "connect", delayed_connect),
              patch.object(evidence, "stop_done", side_effect=watched_receipt)):
            worker = threading.Thread(target=run_stop, daemon=True)
            worker.start()
            try:
                self.assertTrue(connect_paused.wait(2), "peer must be paused after connect, before admission")
                self.assertTrue(http_entered.wait(2), "one admitted STOP must still wait on HTTP")
                self.assertTrue(event_durable.wait(2), "correlated event must already be durable")
                self.assertTrue(unknown_returned.wait(2), "lost HTTP without a matching event must return")
                self.assertCountEqual(self.fixture.calls, [via_event, via_http, unknown])
                self.fixture.channel.put(None)
                self.owner._thread.join(2)
                self.assertFalse(self.owner._thread.is_alive())
                self.assertTrue(self.owner._fault)
            finally:
                release_connect.set()
                self.fixture.stop_first[via_http].set()
                prompt = finished.wait(2)
                worker.join(7)

        self.assertTrue(prompt, "no remaining transport proof may arrive for the unknown STOP")
        self.assertFalse(worker.is_alive())
        self.assertCountEqual(self.fixture.calls, [via_event, via_http, unknown])
        self.assertEqual(set(self.owner._sent_at), {via_event, via_http, unknown})
        proofs = result.get_nowait()
        if isinstance(proofs, Exception):
            raise proofs
        proofs = self.after_transport(self.owner, proofs)
        self.assertEqual(proofs, (StopProof(via_event, "event"), StopProof(via_http, "http", 204),
                                  StopProof(unknown, "unresolved"), StopProof(unsent, "not-sent")))
        fresh = Evidence(self.socket.parent, attempt)
        self.assertTrue(fresh.stops_admitted(TARGETS))
        self.assertEqual(tuple(fresh.stop_state(t) for t in TARGETS),
                         ("settled", "settled", "unknown", "unsent"))
        self.assertEqual(fresh.get("stopped-" + via_event)["via"], "event")
        self.assertEqual(fresh.get("stopped-" + via_http)["via"], "http")
        self.assertIsNone(fresh.get("stopped-" + unknown))
        self.assertEqual(fresh.get("stopped-" + unsent)["via"], "not-sent")
        self.assertFalse(self.owner.evidence_fault)

    def test_close_before_arm_refuses_events_and_stop(self):
        self.owner.close()
        with self.assertRaisesRegex(StopAuthorityError, "closed"):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
        with self.assertRaises(StopAuthorityError):
            now = time.monotonic_ns()
            self.owner.stop(3, now + NS, now + 2 * NS)
        self.assertIsNone(self.fixture.event_path)
        self.assertEqual(self.fixture.calls, [])

    def test_close_during_connect_prevents_late_event_subscription(self):
        connected, release = threading.Event(), threading.Event()
        connect = UnixConnection.connect
        result = queue.Queue()

        def pause(conn):
            connect(conn)
            if threading.current_thread() is self.owner._thread:
                connected.set()
                if not release.wait(4):
                    raise AssertionError("connection interleaving not released")

        def arm():
            try:
                self.owner.arm(time.monotonic_ns() + 3 * NS)
            except StopAuthorityError as exc:
                result.put(str(exc))
            else:
                result.put("unexpectedly armed")

        with patch.object(UnixConnection, "connect", pause):
            worker = threading.Thread(target=arm, daemon=True)
            worker.start()
            try:
                self.assertTrue(connected.wait(2))
                self.owner.close()
            finally:
                release.set()
                worker.join(4)
                if self.owner._thread is not None:
                    self.owner._thread.join(2)
        self.assertFalse(worker.is_alive())
        self.assertFalse(self.owner._thread.is_alive())
        self.assertNotEqual(result.get_nowait(), "unexpectedly armed")
        self.assertIsNone(self.fixture.event_path)
        self.assertEqual(self.fixture.calls, [])

    def test_chunked_stream_loss_before_marker_still_fails_closed(self):
        self.fixture.chunked_events = True
        self.fixture.send_probe = False
        # End the real event stream before any marker can arrive.
        self.fixture.channel.put(None)
        with self.assertRaises(StopAuthorityError):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
        self.assertFalse(self.owner._armed)
        self.assertEqual(self.fixture.calls, [])
        self.assertEqual(self.owner._sent_at, {})

    def test_http_headers_alone_cannot_authorize_stop(self):
        self.fixture.send_probe = False
        with self.assertRaisesRegex(StopAuthorityError, "no matching live"):
            self.owner.arm(time.monotonic_ns() + 3 * NS)
        self.assertEqual(self.fixture.calls, [])


if __name__ == "__main__":
    unittest.main()
