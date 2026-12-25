"""Scoped local Engine exec protocol for an attached PostgreSQL backup reader."""

import json
import time

from docker_stop_authority import ROOT, StopAuthorityError, TRANSPORT_ERRORS, UnixConnection, bounded_body, remaining
from production_adapter import FULL_ID


REJECTIONS = {400, 401, 403, 404, 409, 500}
SETTLED = b"tiding-capture-command-completed\n"


def complete_body(response):
    length = response.length
    if length is None and not response.chunked:
        raise StopAuthorityError("unframed Docker response")
    body = bounded_body(response)
    if length is not None and len(body) != length:
        raise StopAuthorityError("truncated Docker response")
    return body


def request(path, method, uri, deadline, payload=None):
    raw = json.dumps(payload, separators=(",", ":")).encode() if payload is not None else None
    headers = {"Content-Type": "application/json"} if raw is not None else {}
    with UnixConnection(path, remaining(deadline)) as conn:
        conn.connect()
        conn.sock.settimeout(remaining(deadline))
        conn.request(method, ROOT + uri, body=raw, headers=headers)
        conn.sock.settimeout(remaining(deadline))
        with conn.getresponse() as response:
            if conn.sock is not None:
                conn.sock.settimeout(remaining(deadline))
            return response.status, complete_body(response)


class PostgresReader:
    def __init__(self, path, target):
        if not FULL_ID.fullmatch(target):
            raise ValueError("invalid PostgreSQL container identity")
        self.path, self.target = path, target

    def prepare(self, command, deadline):
        try:
            status, body = request(self.path, "POST", f"/containers/{self.target}/exec", deadline, {
                "Cmd": command, "Tty": False, "AttachStdout": True, "AttachStderr": True,
            })
            result = json.loads(body)
            target = result.get("Id") if type(result) is dict else None
            if status == 201 and isinstance(target, str) and FULL_ID.fullmatch(target):
                return target
        except (ValueError, StopAuthorityError, *TRANSPORT_ERRORS):
            pass
        # CREATE never starts an exec, even when its reply is lost.
        return None

    def stream(self, target, deadline, event_deadline, consume, event_proof, *, admission_deadline=None):
        """Return (reader settled, clean exit with complete output).

        An uncertain START is settled by the exact wrapper marker or caller's
        independent proof (admission revocation or the live terminal event).
        A post-error inspect snapshot does not constitute that proof.
        """
        if not FULL_ID.fullmatch(target):
            raise ValueError("invalid PostgreSQL backup exec identity")
        tail = b""
        complete = False
        admitted = False
        admission = deadline if admission_deadline is None else min(admission_deadline, deadline)
        try:
            with UnixConnection(self.path, remaining(admission)) as conn:
                conn.connect()
                sock = conn.sock
                sock.settimeout(remaining(admission))
                admitted = True  # a failed write may have sent the request
                conn.request("POST", ROOT + f"/exec/{target}/start", body=b'{"Detach":false,"Tty":false}',
                             headers={"Content-Type": "application/json", "Connection": "Upgrade", "Upgrade": "tcp"})
                sock.settimeout(remaining(deadline))
                with conn.getresponse() as response:
                    if response.status != 101:
                        # Pinned Moby validates the payload and exec's scope
                        # before hijacking; it calls ContainerExecStart only
                        # after sending 101. A complete rejection is not the
                        # same as a lost reply or an error inside the stream.
                        # https://github.com/moby/moby/blob/docker-v29.1.3/daemon/server/router/container/exec.go
                        if conn.sock is not None:
                            sock.settimeout(remaining(deadline))
                        complete_body(response)
                        if response.status in REJECTIONS:
                            return True, False
                    elif (response.getheader("Upgrade", "").lower() == "tcp"
                          and response.getheader("Content-Type") == "application/vnd.docker.multiplexed-stream"):
                        def read(size):
                            sock.settimeout(remaining(deadline))
                            return response.fp.read1(size)

                        while True:
                            header = read(8)
                            if not header:
                                complete = True
                                break
                            while len(header) < 8:
                                part = read(8 - len(header))
                                if not part:
                                    raise EOFError("short Docker reader frame")
                                header += part
                            if header[0] not in (1, 2) or header[1:4] != b"\0\0\0":
                                raise ValueError("unexpected Docker reader frame")
                            size = int.from_bytes(header[4:], "big")
                            while size:
                                block = read(min(size, 65536))
                                if not block:
                                    raise EOFError("short Docker reader payload")
                                size -= len(block)
                                if header[0] == 1:
                                    consume(block)
                                else:
                                    tail = (tail + block)[-len(SETTLED):]
        except (ValueError, StopAuthorityError, *TRANSPORT_ERRORS):
            pass

        if not admitted:
            return True, False
        if tail != SETTLED:
            return event_proof(target, event_deadline), False
        if not complete:
            return True, False

        # Inspect is only an exit-status check after the independent wrapper
        # has already established quiescence. Moby can report a numeric
        # status after an attach failure even if its process continues.
        until = min(deadline, time.monotonic_ns() + 1_000_000_000)
        while time.monotonic_ns() < until:
            try:
                status, raw = request(self.path, "GET", f"/exec/{target}/json", until)
                state = json.loads(raw)
                if (status != 200 or type(state) is not dict or state.get("ID") != target
                        or state.get("ContainerID") != self.target):
                    break
                code = state.get("ExitCode")
                if state.get("Running") is False and type(code) is int:
                    return True, code == 0
            except (ValueError, StopAuthorityError, *TRANSPORT_ERRORS):
                break
            time.sleep(.025)
        return True, False
