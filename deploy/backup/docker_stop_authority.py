"""Independent completion evidence for scoped local Docker STOP operations.

A disconnected HTTP peer does not cancel Moby's daemon-side STOP. Before
dispatch, establish a live, non-replaying event stream and observe a newly
created exec marker on the independently verified ingress. Only a terminal
Engine response, positive nondispatch, or the matching live terminal event
can clear a STOP. Inspect alone is never clearance.
"""
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
import http.client
import json
import os
import secrets
import socket
import threading
import time
from urllib.parse import urlencode

from capture_coordinator import CaptureError
from production_adapter import FULL_ID


ROOT = "/v1.44"
NS = 1_000_000_000
MAX_EVENT = 65536
MAX_REPLY = 16384
STOP_RECEIPT_WAIT_NS = NS
# The tested Linux daemons emit the terminal event after the last stop/kill action:
# https://github.com/moby/moby/blob/docker-v29.1.3/daemon/stop.go#L45-L77
# https://github.com/moby/moby/blob/06db1734267bf7770914b417bff6556d835bf8cc/daemon/stop.go#L45-L82
EVENT_COMPATIBLE_DAEMONS = {"29.1.3", "29.10.0"}
TRANSPORT_ERRORS = (OSError, EOFError, http.client.HTTPException)


def dispatch_when_ready(items, action, *, on_worker_error, deadline=None, await_results=None):
    """Run a bounded group only after every worker has actually started.

    ThreadPoolExecutor.submit first enqueues, then may fail to start a thread.
    Partial submission can therefore issue real requests without returning
    their futures. With this gate, startup failure proves nothing in the
    group was dispatched, even if a thread was created just before failure.
    Return None for this positive non-dispatch case. A scoped caller may
    impose an absolute wait deadline; None entries then mean UNKNOWN, not
    non-dispatch. Its action must independently enforce its admission cutoff.
    A scoped collector may close its own admission gates and return earlier.
    """
    gate = threading.Event()
    dispatched = False
    results = [None] * len(items)
    threads = []

    def worker(index, item):
        gate.wait()
        if dispatched:
            try:
                results[index] = action(item)
            except Exception:
                results[index] = on_worker_error(item)

    try:
        for index, item in enumerate(items):
            options = {"daemon": True} if deadline is not None else {}
            thread = threading.Thread(target=worker, args=(index, item), **options)
            thread.start()
            threads.append(thread)
        dispatched = True
    except (RuntimeError, OSError):
        pass
    finally:
        gate.set()
        if dispatched and await_results is not None:
            await_results(results)
        else:
            for thread in threads:
                thread.join(None if deadline is None else max(0, deadline - time.monotonic_ns()) / NS)
    return tuple(results) if dispatched else None


class ReceiptWriter:
    """Prestarted, one-use worker for exact-attempt local evidence only.

    Do not admit a daemon mutation and then try to allocate its receipt
    worker. A transient start failure after a real thread was created
    leaves that thread's gate closed to all writes. A successful worker
    receives at most one action, even when its bounded wait expires.
    """

    def __init__(self):
        self._gate = threading.Event()
        self._action = None
        self._saved = False
        self._thread = threading.Thread(target=self._write, daemon=True)

    @classmethod
    def arm(cls, deadline):
        # One immediate retry of positive local non-dispatch. A persistent
        # resource shortage is not permission to issue an unrecordable
        # request or consume all remaining peers' recovery budget.
        for _ in range(2):
            if time.monotonic_ns() >= deadline:
                return None
            writer = None
            try:
                writer = cls()
                writer._thread.start()
            except (OSError, RuntimeError):
                if writer is not None:
                    writer.close()
                continue
            if time.monotonic_ns() >= deadline:
                writer.close()
                return None
            return writer
        return None

    def _write(self):
        self._gate.wait()
        if self._action is not None:
            try:
                self._action()
                self._saved = True
            except Exception:
                # The authoritative outcome is missing, never fabricated.
                pass

    def submit(self, action):
        # The caller owns this one-use worker (STOP serializes callbacks
        # under its condition lock). close never overwrites submitted work.
        if self._gate.is_set():
            return False
        self._action = action
        self._gate.set()
        return True

    def persist(self, action, deadline):
        if not self.submit(action):
            return False
        return self.wait(deadline)

    def wait(self, deadline):
        # A submitted action may finish even after the deadline: retain a
        # definite result if possible, but never extend the caller's wait.
        until = min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
        self._thread.join(max(0, until - time.monotonic_ns()) / NS)
        return not self._thread.is_alive() and self._saved

    def close(self):
        self._gate.set()  # cancel an unsubmitted worker only

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        self.close()


class StopAuthorityError(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise StopAuthorityError(reason)


def remaining(deadline):
    seconds = (deadline - time.monotonic_ns()) / NS
    if seconds <= 0:
        raise TimeoutError("Docker operation deadline expired")
    return seconds


class UnixConnection(http.client.HTTPConnection):
    """No proxies, retries, or remote endpoints; only the pinned local socket."""
    def __init__(self, path, timeout):
        super().__init__("localhost", timeout=timeout)
        self.path = os.fspath(path)

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        self.close()

    def connect(self):
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            client.settimeout(self.timeout)
            client.connect(self.path)
        except BaseException:
            client.close()
            raise
        self.sock = client


class _CompleteLines:
    """Reject EOF instead of the real terminating newline of an HTTP line."""

    def __init__(self, stream):
        self.stream = stream

    def readline(self, *args):
        line = self.stream.readline(*args)
        if not line.endswith(b"\n"):
            raise http.client.IncompleteRead(line)
        self.last_line = line
        return line

    def close(self):
        self.stream.close()


class StopResponse(http.client.HTTPResponse):
    """Validate terminal STOP framing more strictly than HTTPConnection.

    stdlib intentionally accepts EOF in place of a header/trailer blank
    line and discards a chunk separator without checking its bytes. These
    concessions are unsafe for a response used as a durable STOP proof.
    Keep the stricter parser scoped to STOP requests, not the event reader.
    """

    @contextmanager
    def _complete_lines(self):
        original = self.fp
        checked = _CompleteLines(original)
        self.fp = checked
        try:
            yield checked
        finally:
            # The stdlib may have closed its own file on a parser error.
            if self.fp is checked:
                self.fp = original

    def begin(self):
        if self.headers is not None:
            return
        with self._complete_lines():
            super().begin()
        require(not self.headers.defects, "invalid Docker STOP response headers")
        transfer = self.headers.get_all("Transfer-Encoding", ())
        raw_lengths = self.headers.get_all("Content-Length", ())
        if transfer:
            require(len(transfer) == 1 and transfer[0].strip().lower() == "chunked"
                    and self.chunked and not raw_lengths and self.status not in {204, 304},
                    "invalid Docker STOP transfer framing")
        if raw_lengths:
            # Do not let an invalid or conflicting length silently fall
            # back to EOF framing, including on older CPython versions.
            lengths = [item.strip(" \t") for raw in raw_lengths for item in raw.split(",")]
            require(all(item.isascii() and item.isdigit() for item in lengths),
                    "invalid Docker STOP content length")
            normalized = {item.lstrip("0") or "0" for item in lengths}
            require(len(normalized) == 1, "conflicting Docker STOP content length")
            length = normalized.pop()
            if self.status == 204:
                require(length == "0", "body forbidden for Docker STOP 204")
            elif self.status != 304:
                require(len(length) <= len(str(MAX_REPLY)) and int(length) <= MAX_REPLY,
                        "oversize Docker STOP response")
                self.length = int(length)

    def _read_next_chunk_size(self):
        with self._complete_lines() as checked:
            size = super()._read_next_chunk_size()
            token = checked.last_line.split(b";", 1)[0].strip(b" \t\r\n")
            # int(..., 16) also accepts signs, prefixes and underscores.
            # A negative size could turn the bounded read into read(-1).
            require(token and all(byte in b"0123456789abcdefABCDEF" for byte in token),
                    "invalid Docker STOP chunk size")
            return size

    def _get_chunk_left(self):
        if self.chunk_left == 0:
            # Validate the preceding chunk's delimiter, then let stdlib
            # read the next size and the final trailer normally.
            require(self._safe_read(2) == b"\r\n", "invalid Docker STOP chunk delimiter")
            self.chunk_left = None
        return super()._get_chunk_left()

    def _read_and_discard_trailer(self):
        with self._complete_lines():
            super()._read_and_discard_trailer()


@dataclass(frozen=True)
class StopProof:
    target: str
    via: str  # "http", "event", "not-sent", "unresolved"
    status: int | None = None

    @property
    def settled(self):
        return self.via != "unresolved"

    @property
    def clean_stop(self):
        # A 304 means the writer was already stopped, not that our STOP
        # stopped it. A matching live event without HTTP is recovery-only.
        return self.via == "http" and self.status == 204

    @property
    def permits_start(self):
        return self.clean_stop or self.via == "event"


def bounded_body(response):
    body = response.read(MAX_REPLY + 1)
    require(len(body) <= MAX_REPLY and response.isclosed(), "invalid Docker response length")
    return body


class StopAuthority:
    def __init__(self, socket_path, targets, ingress, postgres=None):
        require(bool(targets) and len(targets) == len(set(targets))
                and all(FULL_ID.fullmatch(target) for target in (*targets, ingress))
                and ingress not in targets and (postgres is None or (
                    FULL_ID.fullmatch(postgres) and postgres not in (*targets, ingress))),
                "invalid Docker STOP scope")
        self.path = socket_path
        self.targets = tuple(targets)
        self.ingress = ingress
        self.postgres = postgres
        self._watched_exec = None
        self._exec_die = False
        self._pg_generation_since = None
        self._pg_die_at = None
        self._pg_restart = None
        self._changed = threading.Condition()
        self._markers = set()
        self._sent_at = {}
        self._events = set()
        self._observed_stops = {}
        self._stop_workers = set()
        self._pending_stops = set()
        self._pending_clean_receipts = set()
        self._durable_stops = set()
        self._failed_stops = set()
        self._receipt_writers = {}
        self._open = False
        self._fault = False
        self._closing = False
        self._event_socket = None
        self._thread = None
        self._armed = False
        self._stop_batch_started = False
        self._stop_request_deadline = None
        self._stop_dispatch_closed = False
        self._start_vetoes = set()
        self.capture_cancelled = None
        self.evidence = None
        self.evidence_fault = False

    def _engine_call(self, method, uri, deadline, body=None):
        with UnixConnection(self.path, remaining(deadline)) as conn:
            conn.request(method, uri, body=body,
                         headers={"Content-Type": "application/json"} if body is not None else {})
            with conn.getresponse() as response:
                return response.status, bounded_body(response)

    def _receive_events(self, deadline):
        containers = [*self.targets, self.ingress]
        if self.postgres is not None:
            containers.append(self.postgres)
        filters = {"type": ["container"], "container": containers}
        uri = ROOT + "/events?" + urlencode({"filters": json.dumps(filters, separators=(",", ":"))})
        try:
            with ExitStack() as cleanup:
                try:
                    conn = cleanup.enter_context(UnixConnection(self.path, remaining(deadline)))
                    # Bound connect by preflight; the connected stream must
                    # outlive that deadline. Only this reader owns the HTTP
                    # connection/response, including their context-manager close.
                    conn.connect()
                    conn.timeout = 150.0
                    conn.sock.settimeout(conn.timeout)
                    with self._changed:
                        if self._closing:
                            return
                        self._event_socket = conn.sock
                    # No 'since': current live channel, never replay historical events.
                    conn.request("GET", uri)
                    response = cleanup.enter_context(conn.getresponse())
                    require(response.status == 200, "Docker event stream refused")
                    with self._changed:
                        if self._closing:
                            return
                        self._open = True
                        self._changed.notify_all()
                    while True:
                        raw = response.readline(MAX_EVENT + 1)
                        if not raw:
                            break
                        require(len(raw) <= MAX_EVENT and raw.endswith(b"\n"), "invalid Docker event frame")
                        event = json.loads(raw)
                        if type(event) is dict:
                            self.feed_event(event)
                finally:
                    with self._changed:
                        # Revoke admission when the reader detects termination,
                        # before response or connection cleanup can delay it.
                        # Keep evidence for already admitted STOP operations.
                        self._event_socket = None
                        self._open = False
                        self._fault = True
                        self._changed.notify_all()
        except (StopAuthorityError, ValueError, UnicodeError, *TRANSPORT_ERRORS):
            pass

    def feed_event(self, event):
        """Consume ordered events from the one authenticated live channel."""
        actor = event.get("Actor")
        timestamp = event.get("timeNano")
        if (event.get("Type") != "container" or type(actor) is not dict
                or type(timestamp) is not int or timestamp <= 0):
            return
        target, action = actor.get("ID"), event.get("Action")
        if type(target) is not str:
            return
        with self._changed:
            if self._closing:
                return
            if target == self.ingress and isinstance(action, str) and action.startswith("exec_create: /bin/true tiding-backup-event-"):
                attributes = actor.get("Attributes")
                exec_id = attributes.get("execID") if type(attributes) is dict else None
                if isinstance(exec_id, str) and FULL_ID.fullmatch(exec_id) and len(self._markers) < 16:
                    self._markers.add((exec_id, action))
            elif target in self.targets and action in ("start", "restart"):
                # The stream is live (no replay). A different generation
                # is never made startable by its subsequent 'die' or 'stop'.
                self._veto_start_locked(target)
            elif target in self._sent_at and action == "stop" and timestamp >= self._sent_at[target]:
                if target not in self._events:
                    self._observe_stop_locked(StopProof(target, "event"))
                    self._events.add(target)
            elif (target == self.postgres and self._pg_generation_since is not None
                  and timestamp >= self._pg_generation_since and action in ("die", "start")):
                if action == "die" and (self._pg_die_at is None or timestamp > self._pg_die_at):
                    if self._pg_restart is None or timestamp > self._pg_restart[1]:
                        self._pg_die_at = timestamp
                        self._pg_restart = None
                elif action == "start" and self._pg_restart is None and (
                        self._pg_die_at is not None and timestamp > self._pg_die_at):
                    self._pg_restart = self._pg_die_at, timestamp
            elif (target == self.postgres and action == "exec_die" and self._watched_exec is not None):
                attributes = actor.get("Attributes")
                watched, since = self._watched_exec
                # An externally signaled wrapper may orphan pg_dump. Only
                # normal statuses reserved by the fixed wrapper prove it
                # waited for the reader, or refused before launching one.
                # https://github.com/moby/moby/blob/docker-v29.1.3/daemon/monitor.go
                if (type(attributes) is dict and attributes.get("execID") == watched and timestamp >= since
                        and attributes.get("exitCode") in ("0", "78", "79")):
                    self._exec_die = True
            self._changed.notify_all()

    def watch_exec(self, target, exec_id):
        with self._changed:
            require(self._armed and target == self.postgres and FULL_ID.fullmatch(exec_id)
                    and self._watched_exec is None, "invalid PostgreSQL exec evidence scope")
            self._watched_exec = (exec_id, time.time_ns())

    def watch_postgres_generation(self):
        with self._changed:
            require(self._armed and self.postgres is not None and self._pg_generation_since is None,
                    "invalid PostgreSQL generation proof scope")
            self._pg_generation_since = time.time_ns()

    def postgres_restart(self):
        with self._changed:
            return self._pg_restart

    def completed_exec(self, exec_id, deadline):
        return self._wait(lambda: self._watched_exec is not None and
                          self._watched_exec[0] == exec_id and self._exec_die, deadline)

    def _wait(self, predicate, deadline):
        with self._changed:
            while not predicate() and not self._fault:
                try:
                    self._changed.wait(remaining(deadline))
                except TimeoutError:
                    break
            return predicate()

    def arm(self, deadline):
        with self._changed:
            require(not self._closing, "Docker event authority is closed")
        status, body = self._engine_call("GET", ROOT + "/version", deadline)
        version = json.loads(body)
        require(status == 200 and type(version) is dict and version.get("Os") == "linux"
                and version.get("Version") in EVENT_COMPATIBLE_DAEMONS,
                "Docker version lacks verified STOP-event completion semantics")
        with self._changed:
            require(not self._closing, "Docker event authority is closed")
            require(self._thread is None, "Docker event authority already used")
            self._thread = threading.Thread(target=self._receive_events, args=(deadline,), daemon=True)
            self._thread.start()
        require(self._wait(lambda: self._open and not self._closing, deadline),
                "Docker event stream did not open")
        for _ in range(3):
            token = "tiding-backup-event-" + secrets.token_hex(16)
            body = json.dumps({"Cmd": ["/bin/true", token]}, separators=(",", ":"))
            status, raw = self._engine_call("POST", ROOT + f"/containers/{self.ingress}/exec", deadline, body)
            response = json.loads(raw)
            exec_id = response.get("Id") if type(response) is dict else None
            require(status == 201 and isinstance(exec_id, str) and FULL_ID.fullmatch(exec_id),
                    "Docker event subscription probe was refused")
            marker = (exec_id, "exec_create: /bin/true " + token)
            # Moby flushes HTTP headers before SubscribeToEvents. The matching
            # unique new exec-create acknowledgement, not headers, is the fence.
            if self._wait(lambda: marker in self._markers,
                          min(deadline, time.monotonic_ns() + 400_000_000)):
                with self._changed:
                    self._armed = not self._fault
                if self._armed:
                    return
            if self._fault:
                break
        raise StopAuthorityError("no matching live Docker event subscription marker; STOP refused")

    def _write_stop_receipt(self, proof):
        # Only immutable, exact-attempt local evidence may outlive this
        # owner's bounded wait. This worker cannot call Docker or publish,
        # and a pending slot prevents readers and terminalization.
        durable = False
        try:
            self.evidence.stop_done(proof)
            durable = True
        except (OSError, CaptureError):
            pass
        finally:
            with self._changed:
                if durable:
                    self._durable_stops.add(proof.target)
                else:
                    self._failed_stops.add(proof.target)
                    self.evidence_fault = True
                    self._stop_dispatch_closed = True
                self._pending_stops.remove(proof.target)
                self._changed.notify_all()

    def _write_stop_receipts(self, first):
        self._write_stop_receipt(first)
        if first.via != "event":
            return
        target = first.target
        clean = saved = False
        try:
            # The primary event is already independently settled for live
            # recovery. This same worker can record later positive HTTP
            # without delaying any sibling or allocating a new thread.
            with self._changed:
                while (not self._closing and target in self._stop_workers
                       and self._observed_stops[target].via == "event"):
                    self._changed.wait()
                final = self._observed_stops[target]
                clean = target in self._durable_stops and final.clean_stop
            if clean:
                self.evidence.record_clean_stop(final)
                saved = True
        finally:
            with self._changed:
                if clean and not saved:
                    self.evidence_fault = True  # no capture; primary live proof survives
                self._pending_clean_receipts.discard(target)
                self._changed.notify_all()

    def confirm_clean_stops(self, deadline):
        """Bound only the capture's wait for event-first supplemental receipts."""
        with self._changed:
            until = min(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
            while self._pending_clean_receipts and not self.evidence_fault:
                try:
                    self._changed.wait(remaining(until))
                except TimeoutError:
                    break
            return not self._pending_clean_receipts and not self.evidence_fault

    def _veto_start_locked(self, target):
        self._start_vetoes.add(target)
        self._stop_dispatch_closed = True
        self._changed.notify_all()

    def capture_not_vetoed(self):
        with self._changed:
            return not self._start_vetoes

    @contextmanager
    def start_admission(self, target):
        """Hold the live evidence gate through the last local launch boundary."""
        with self._changed:
            proof = self._observed_stops.get(target)
            vetoed = target in self._start_vetoes
            yield not self._closing and not vetoed and proof is not None and proof.permits_start, vetoed

    def _observe_stop_locked(self, proof):
        # Every terminal transport confirmation is immediately visible to
        # the owner. Never block HTTP or the ordered event stream on fsync.
        target = proof.target
        previous = self._observed_stops.get(target)
        if previous is None or proof.via == "http":
            self._observed_stops[target] = proof
        # The collector need not have run yet. Reject new admission in
        # the same critical section that first makes capture impossible.
        # An event alone does not exclude a still-active clean HTTP reply.
        if proof.via == "http" and not proof.clean_stop:
            self._veto_start_locked(target)
        elif proof.via == "not-sent":
            self._stop_dispatch_closed = True
        if (self.evidence is None or target in self._pending_stops
                or target in self._durable_stops or target in self._failed_stops):
            return

        # The receipt writer was armed before the batch could reach the
        # wire. HTTP and live events must use the same immutable first
        # receipt, never allocate another worker after a terminal result.
        writer = self._receipt_writers.get(target)
        self._pending_stops.add(target)
        if proof.via == "event":
            self._pending_clean_receipts.add(target)
        if writer is None or not writer.submit(lambda: self._write_stop_receipts(proof)):
            self._pending_stops.remove(target)
            self._pending_clean_receipts.discard(target)
            self._failed_stops.add(target)
            self.evidence_fault = True
            self._stop_dispatch_closed = True

    def _observe_stop(self, proof):
        with self._changed:
            self._observe_stop_locked(proof)
            self._changed.notify_all()

    def _not_sent(self, target):
        with self._changed:
            require(target not in self._sent_at, "cannot declare non-dispatch for admitted Docker STOP")
        proof = StopProof(target, "not-sent")
        self._observe_stop(proof)
        return proof

    def _stop_admission_open_locked(self):
        if not self._stop_dispatch_closed and self.capture_cancelled is not None and self.capture_cancelled():
            self._stop_dispatch_closed = True
            self._changed.notify_all()
        return (self._armed and not self._fault and not self._closing
                and not self._stop_dispatch_closed)

    def _stop(self, target, grace, request_deadline):
        # Only the owning process can call this method. Do not retry even when
        # HTTP fails; a second admitted STOP could outlive our one event.
        with self._changed:
            live = self._stop_admission_open_locked()
        if not live:
            return self._not_sent(target)

        conn = None
        try:
            conn = UnixConnection(self.path, remaining(request_deadline))
            conn.response_class = StopResponse
            conn.connect()
        except TRANSPORT_ERRORS:
            if conn is not None:
                conn.close()
            return self._not_sent(target)
        with conn:
            admitted = False
            with self._changed:
                require(target not in self._sent_at, "duplicate Docker STOP")
                # The reader marks stream loss under this same condition.
                # A connected worker is still unsent until admission here;
                # a later fault does not retract an admitted operation.
                if self._stop_admission_open_locked():
                    try:
                        # Preparation, socket connect or lock contention may
                        # have used this writer's complete dispatch window.
                        conn.sock.settimeout(remaining(request_deadline))
                    except OSError:
                        pass  # no HTTP bytes have been given to the socket
                    else:
                        self._sent_at[target] = time.time_ns()
                        admitted = True
            if not admitted:
                return self._not_sent(target)
            try:
                conn.request("POST", ROOT + f"/containers/{target}/stop?t={grace}",
                             headers={"Content-Length": "0"})
                conn.sock.settimeout(remaining(request_deadline))
                with conn.getresponse() as response:
                    status = response.status
                    if status != 204:
                        # A strictly parsed negative final status already
                        # vetoes a START, even with a stalled/truncated body.
                        # It is not a terminal STOP receipt by itself.
                        with self._changed:
                            self._veto_start_locked(target)
                    sock = conn.sock
                    expected = response.length
                    # A strictly framed bodyless response is complete as
                    # soon as its final header line arrives. Do not lose
                    # that independent proof just because a keep-alive
                    # socket still exists after the request deadline.
                    if sock is not None and (expected != 0 or response.chunked):
                        sock.settimeout(remaining(request_deadline))
                    body = bounded_body(response)
                    require(expected is None or len(body) == expected,
                            "truncated Docker STOP response body")
                if status in {204, 304, 400, 401, 403, 404, 409, 500}:
                    # Even a complete 500 proves this synchronous handler
                    # returned, not that the intended container actually stopped.
                    proof = StopProof(target, "http", status)
                    self._observe_stop(proof)
                    return proof
            except (StopAuthorityError, *TRANSPORT_ERRORS):
                pass
        return StopProof(target, "unresolved")

    def stop(self, grace, request_deadline, proof_deadline):
        with self._changed:
            require(self._armed and not self._stop_batch_started
                    and 1 <= grace <= 15 and request_deadline <= proof_deadline,
                    "invalid or repeated Docker STOP request authority")
            self._stop_batch_started = True
            # This one batch owns an immutable dispatch cutoff. Recovery
            # proof windows never grant new STOP admission.
            self._stop_request_deadline = request_deadline

        if self.evidence is not None:
            # No STOP batch is sealed until EVERY potential terminal proof
            # has a ready local recipient. If any worker cannot start,
            # no daemon mutation occurred, even if a thread was created.
            for target in self.targets:
                writer = ReceiptWriter.arm(request_deadline)
                if writer is None:
                    return self._batch_not_sent(proof_deadline)
                self._receipt_writers[target] = writer

        with self._changed:
            live = self._stop_admission_open_locked()
        if not live:
            return self._batch_not_sent(proof_deadline)

        if self.evidence is not None:
            def prepare(target):
                if time.monotonic_ns() >= request_deadline:
                    return False
                self.evidence.stop_intent(target)
                return True

            # An intent fsync can stall indefinitely. Commit all four intents
            # while every writer still runs; no worker can issue STOP until
            # the entire preparation is complete within the dispatch window.
            prepared = dispatch_when_ready(self.targets, prepare, on_worker_error=lambda _target: False)
            if prepared is None or not all(prepared):
                return self._batch_not_sent(proof_deadline)
            with self._changed:
                # The intent fsyncs may have outlived the event stream.
                # If loss is already known, never authorize the durable
                # seal: a crash before non-dispatch receipts must leave
                # a recoverably unsealed batch.
                seal_allowed = (self._stop_admission_open_locked()
                                and time.monotonic_ns() < request_deadline)
            if not seal_allowed:
                return self._batch_not_sent(proof_deadline)
            try:
                # The durable batch seal, not a combination of inspect states,
                # is the permission for workers to cross the dispatch boundary.
                self.evidence.seal_stops(self.targets)
            except (CaptureError, OSError):
                # If the write may have happened, preserve the per-ID local
                # non-dispatch proofs. No HTTP worker has been launched.
                return self._batch_not_sent(proof_deadline)
            with self._changed:
                # Never hold the event condition across disk I/O. If the
                # stream died during sealing, retain the seal and settle
                # nondispatch per target, before starting transport workers.
                live = (self._stop_admission_open_locked()
                        and time.monotonic_ns() < request_deadline)
            if not live:
                return self._batch_not_sent(proof_deadline)

        def transport_worker(target):
            try:
                return self._stop(target, grace, request_deadline)
            except Exception:
                with self._changed:
                    attempted = target in self._sent_at
                return StopProof(target, "unresolved") if attempted else self._not_sent(target)
            finally:
                # A worker may still deliver independent HTTP or positive
                # nondispatch evidence after the group join reaches its
                # request deadline. Announce completion after its proof.
                with self._changed:
                    self._stop_workers.remove(target)
                    observed = self._observed_stops.get(target)
                    if observed is None or not observed.clean_stop:
                        # A completed transport cannot produce clean HTTP
                        # later, even if a matching live event already
                        # proves or eventually proves safe recovery.
                        self._stop_dispatch_closed = True
                    self._changed.notify_all()

        def await_transport(_results):
            # A terminal nonclean STOP or a completed transport without
            # clean HTTP irrevocably excludes capture. Do not join the
            # other transports until their request deadline in that case:
            # collect their independent proofs in late recovery instead.
            # Close only new STOP admission, under the same condition as
            # the admission check; keep Events and admitted workers alive.
            with self._changed:
                while self._stop_workers:
                    if self._capture_ruled_out_locked(self.targets):
                        self._stop_dispatch_closed = True
                        break
                    try:
                        self._wait_capture_locked(request_deadline)
                    except TimeoutError:
                        break

        with self._changed:
            self._stop_workers.update(self.targets)
        results = dispatch_when_ready(
            self.targets, transport_worker,
            on_worker_error=lambda target: StopProof(target, "unresolved"),
            deadline=request_deadline, await_results=await_transport,
        )
        if results is None:
            # Positive group non-dispatch: the startup gate stayed closed,
            # so none of these workers can run even if a thread was created.
            with self._changed:
                self._stop_workers.clear()
                self._changed.notify_all()
            return self._batch_not_sent(proof_deadline)
        # A paused transport worker cannot participate in capture unless
        # its exact response or matching terminal event proves settlement.
        proofs = tuple(row if row is not None else StopProof(target, "unresolved")
                       for target, row in zip(self.targets, results))
        return self.reconcile(proofs, proof_deadline, for_capture=True)

    def _batch_not_sent(self, deadline):
        # No worker reached the daemon. A stale mutation deadline should
        # not curtail this independent, bounded local confirmation.
        proofs = tuple(self._not_sent(target) for target in self.targets)
        return self.reconcile(proofs, max(deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS),
                              for_capture=True)

    def _capture_ruled_out_locked(self, missing, *, nonclean=False):
        # Only clean HTTP 204 permits capture. A terminal HTTP
        # error or positive nondispatch cannot become clean, even
        # while the event subscription is healthy. An event-only
        # observation may still be upgraded by an active HTTP worker;
        # a completed worker without clean HTTP cannot do so.
        admission_closed = (not self._stop_admission_open_locked()
                            or self._stop_request_deadline is not None
                            and time.monotonic_ns() >= self._stop_request_deadline)
        if nonclean or self.evidence_fault or self._stop_dispatch_closed:
            return True
        for target in missing:
            observed = self._observed_stops.get(target)
            if observed is not None and observed.clean_stop:
                continue
            if (observed is not None and observed.via in {"http", "not-sent"}
                    or target not in self._stop_workers
                    or admission_closed and target not in self._sent_at):
                # An unadmitted worker cannot send STOP after its
                # gate closes. Only exclude capture here; the actual
                # worker still owes any durable nondispatch proof.
                return True
        return False

    def _wait_capture_locked(self, deadline):
        seconds = remaining(deadline)
        self._changed.wait(min(seconds, .05) if self.capture_cancelled is not None else seconds)

    def reconcile(self, results, proof_deadline, *, for_capture=False, pending_receipts_while=None):
        missing = {row.target for row in results if not row.settled}
        nonclean = any(row.settled and not row.clean_stop for row in results)

        def recovery_progress():
            # A settled proof returned to an earlier recovery wave is not
            # new progress. A pending durable receipt cannot yet be used.
            return not for_capture and any(target in self._observed_stops
                                           and target not in self._pending_stops for target in missing)

        with self._changed:
            if for_capture:
                # A live event is sufficient for recovery, not for capture.
                # Even when every target has an observed proof, an event-
                # only observation can still become clean HTTP before the
                # cutoff while its exact transport worker is active.
                while awaiting_clean := {target for target in missing if target not in self._observed_stops
                                         or not self._observed_stops[target].clean_stop}:
                    if self._capture_ruled_out_locked(missing, nonclean=nonclean):
                        break  # capture is impossible; restore proven peers now
                    until = proof_deadline
                    if (self._stop_request_deadline is not None
                            and not awaiting_clean.issubset(self._sent_at)):
                        # If inspected before the dispatch join finishes,
                        # reevaluate at request expiry as well as cutoff.
                        # Admission is checked under this same condition.
                        until = min(until, self._stop_request_deadline)
                    try:
                        self._wait_capture_locked(until)
                    except TimeoutError:
                        if time.monotonic_ns() >= proof_deadline:
                            break
            else:
                while unobserved := missing.difference(self._observed_stops):
                    if recovery_progress():
                        break  # return newly safe peers before waiting on their siblings
                    if self._fault and unobserved.isdisjoint(self._stop_workers):
                        break
                    try:
                        self._changed.wait(remaining(proof_deadline))
                    except TimeoutError:
                        break
            until = min(proof_deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
            # During late recovery a slow independent START may still be
            # returning while another exact STOP receipt is pending. A
            # receipt timeout is only a provisional lack of progress while
            # these already scheduled waves are active. Never extend the
            # absolute recovery deadline or wait indefinitely on a stalled
            # disk after those waves have completed.
            active = (not for_capture and pending_receipts_while is not None
                      and pending_receipts_while())
            while self._pending_stops and not recovery_progress():
                try:
                    self._changed.wait(remaining(until))
                except TimeoutError:
                    if (for_capture or pending_receipts_while is None
                            or time.monotonic_ns() >= proof_deadline):
                        break
                    still_active = pending_receipts_while()
                    if not active and not still_active:
                        break
                    # If a previously active wave just completed, allow
                    # one final short receipt pass. Condition notification
                    # returns immediately on new durable proof, even while
                    # START replies are still outstanding.
                    active = still_active
                    until = min(proof_deadline, time.monotonic_ns() + STOP_RECEIPT_WAIT_NS)
            # A still-pending receipt is unresolved for THIS pass. A
            # completed I/O error retains the pre-existing live-only proof,
            # while evidence_fault forbids any resulting capture.
            return tuple(
                StopProof(row.target, "unresolved") if row.target in self._pending_stops
                else row if row.settled else self._observed_stops.get(row.target, row)
                for row in results
            )

    def close(self):
        with self._changed:
            # Close admission before taking the socket snapshot: a reader
            # that connects later must not publish a new live subscription.
            self._closing = True
            self._fault = True
            self._armed = False
            sock = self._event_socket
            thread = self._thread
            self._changed.notify_all()
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        # HTTPResponse.readline() may itself close its file at chunk EOF.
        # Closing the HTTPConnection here would race with that cleanup and
        # clear response.fp in the reader thread. Shutdown wakes the reader;
        # its own context managers close the response and connection.
        if (thread is not None and thread.ident is not None
                and thread is not threading.current_thread()):
            thread.join(timeout=1)
        with self._changed:
            for writer in self._receipt_writers.values():
                writer.close()
