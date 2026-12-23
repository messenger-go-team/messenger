"""Independent completion evidence for scoped local Docker STOP operations.

A disconnected HTTP peer does not cancel Moby's daemon-side STOP. Before
dispatch, establish a live, non-replaying event stream and observe a newly
created exec marker on the independently verified ingress. Only a terminal
Engine response, positive nondispatch, or the matching live terminal event
can clear a STOP. Inspect alone is never clearance.
"""
from dataclasses import dataclass
import http.client
import json
import os
import secrets
import socket
import threading
import time
from urllib.parse import urlencode

from production_adapter import FULL_ID


ROOT = "/v1.44"
NS = 1_000_000_000
MAX_EVENT = 65536
MAX_REPLY = 16384
# The tested daemon emits the terminal event after its last stop/kill action:
# https://github.com/moby/moby/blob/docker-v29.1.3/daemon/stop.go#L45-L77
EVENT_COMPATIBLE_DAEMONS = {"29.1.3"}
TRANSPORT_ERRORS = (OSError, EOFError, http.client.HTTPException)


def dispatch_when_ready(items, action, *, on_worker_error):
    """Run a bounded group only after every worker has actually started.

    ThreadPoolExecutor.submit first enqueues, then may fail to start a thread.
    Partial submission can therefore issue real requests without returning
    their futures. With this gate, startup failure proves nothing in the
    group was dispatched, even if a thread was created just before failure.
    Return None for this positive non-dispatch case.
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
            thread = threading.Thread(target=worker, args=(index, item))
            thread.start()
            threads.append(thread)
        dispatched = True
    except (RuntimeError, OSError):
        pass
    finally:
        gate.set()
        for thread in threads:
            thread.join()
    return tuple(results) if dispatched else None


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
        # Recovery-only if the original command reply was lost.
        return self.via == "http" and self.status in {204, 304}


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
        self._open = False
        self._fault = False
        self._event_client = None
        self._event_socket = None
        self._thread = None
        self._armed = False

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
            with UnixConnection(self.path, remaining(deadline)) as conn:
                # The event transport must outlive the preflight deadline.
                conn.timeout = 150.0
                self._event_client = conn
                conn.connect()
                self._event_socket = conn.sock
                # No 'since': current live channel, never replay historical events.
                conn.request("GET", uri)
                with conn.getresponse() as response:
                    require(response.status == 200, "Docker event stream refused")
                    with self._changed:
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
        except (StopAuthorityError, ValueError, UnicodeError, *TRANSPORT_ERRORS):
            pass
        finally:
            with self._changed:
                self._fault = True
                self._changed.notify_all()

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
            if target == self.ingress and isinstance(action, str) and action.startswith("exec_create: /bin/true tiding-backup-event-"):
                attributes = actor.get("Attributes")
                exec_id = attributes.get("execID") if type(attributes) is dict else None
                if isinstance(exec_id, str) and FULL_ID.fullmatch(exec_id) and len(self._markers) < 16:
                    self._markers.add((exec_id, action))
            elif target in self._sent_at and action == "stop" and timestamp >= self._sent_at[target]:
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
        status, body = self._engine_call("GET", ROOT + "/version", deadline)
        version = json.loads(body)
        require(status == 200 and type(version) is dict and version.get("Os") == "linux"
                and version.get("Version") in EVENT_COMPATIBLE_DAEMONS,
                "Docker version lacks verified STOP-event completion semantics")
        self._thread = threading.Thread(target=self._receive_events, args=(deadline,), daemon=True)
        self._thread.start()
        require(self._wait(lambda: self._open, deadline), "Docker event stream did not open")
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

    def _stop(self, target, grace, request_deadline):
        # Only the owning process can call this method. Do not retry even when
        # HTTP fails; a second admitted STOP could outlive our one event.
        conn = None
        try:
            conn = UnixConnection(self.path, remaining(request_deadline))
            conn.connect()
            conn.sock.settimeout(remaining(request_deadline))
        except TRANSPORT_ERRORS:
            if conn is not None:
                conn.close()
            return StopProof(target, "not-sent")
        with conn:
            with self._changed:
                require(self._armed and target not in self._sent_at,
                        "duplicate or unarmed Docker STOP")
                self._sent_at[target] = time.time_ns()
            try:
                conn.request("POST", ROOT + f"/containers/{target}/stop?t={grace}",
                             headers={"Content-Length": "0"})
                with conn.getresponse() as response:
                    status = response.status
                    bounded_body(response)
                if status in {204, 304, 400, 401, 403, 404, 409, 500}:
                    # Even a complete 500 proves this synchronous handler
                    # returned, not that the intended container actually stopped.
                    return StopProof(target, "http", status)
            except (StopAuthorityError, *TRANSPORT_ERRORS):
                pass
        return StopProof(target, "unresolved")

    def stop(self, grace, request_deadline, proof_deadline):
        require(self._armed and 1 <= grace <= 15 and request_deadline <= proof_deadline,
                "invalid Docker STOP request authority")
        def failed_worker(target):
            with self._changed:
                attempted = target in self._sent_at
            return StopProof(target, "unresolved" if attempted else "not-sent")

        results = dispatch_when_ready(
            self.targets, lambda target: self._stop(target, grace, request_deadline),
            on_worker_error=failed_worker,
        )
        if results is None:
            return tuple(StopProof(target, "not-sent") for target in self.targets)
        return self.reconcile(results, proof_deadline)

    def reconcile(self, results, proof_deadline):
        missing = {row.target for row in results if not row.settled}
        if missing:
            self._wait(lambda: missing.issubset(self._events), proof_deadline)
            with self._changed:
                return tuple(StopProof(row.target, "event") if row.target in missing and row.target in self._events
                             else row for row in results)
        return results

    def close(self):
        sock = self._event_socket
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        if self._event_client is not None:
            self._event_client.close()
        if self._thread is not None:
            self._thread.join(timeout=1)
