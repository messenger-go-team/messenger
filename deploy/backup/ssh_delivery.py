#!/usr/bin/env python3
"""Send one retained ciphertext to a restricted, pinned SSH receiver.

Provision separately: dedicated key and user, authorized_keys with restrict and
a forced command that checks SSH_ORIGINAL_COMMAND == tiding-backup-receive-v1.
Never enable an interactive shell/file transfer for the sending credential.
"""

import argparse
import base64
import hashlib
import ipaddress
import json
import math
import os
import re
import selectors
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

from source_delivery import AGE_PREFIX, BLOCK, RECEIPT_LIMIT, Ciphertext, DeliveryError, checked_header


REMOTE_MARKER = "tiding-backup-receive-v1"
VERIFY_RELEASE = "tiding-backup-verify-release-v1"
FINALIZE = "tiding-backup-finalize-v1"
ATTEMPT = "tiding-backup-attempt-v1"
SUPERSEDED = "tiding-backup-is-superseded-v1"
CONTROL_OPERATIONS = frozenset({VERIFY_RELEASE, FINALIZE, ATTEMPT, SUPERSEDED})
SAFE_PATH = re.compile(r"/[A-Za-z0-9._/-]+")
SSH_USER = re.compile(r"[a-z_][a-z0-9_-]{0,31}")
DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
SSH_PUBLIC_KEY = "ssh-ed25519"
SSH_KEY_BLOB_HEAD = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"


def _target_host(raw):
    if not isinstance(raw, str) or "%" in raw:
        raise DeliveryError("invalid SSH host")
    try:
        return str(ipaddress.ip_address(raw))
    except ValueError:
        host = raw.lower()
        if len(host) > 253 or not all(DNS_LABEL.fullmatch(label) for label in host.split(".")):
            raise DeliveryError("invalid SSH host") from None
        return host


def _configuration_file(path, *, private):
    path = Path(path)
    if not SAFE_PATH.fullmatch(str(path)) or ".." in path.parts or path.resolve(strict=True) != path:
        raise DeliveryError("SSH configuration paths must be simple absolute non-symlink paths")
    info = path.stat()
    parent = path.parent.stat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid not in (0, os.geteuid())
        or info.st_mode & (0o077 if private else 0o022)
        or parent.st_uid not in (0, os.geteuid())
        or parent.st_mode & 0o022
    ):
        raise DeliveryError("untrusted SSH key or pin file permissions")
    return path


def ssh_argv(*, host, user, port, identity, known_hosts, connect_timeout=10, executable="ssh",
             operation=REMOTE_MARKER):
    if operation != REMOTE_MARKER and operation not in CONTROL_OPERATIONS:
        raise DeliveryError("unsupported fixed SSH operation")
    host = _target_host(host)
    if not isinstance(user, str) or not SSH_USER.fullmatch(user):
        raise DeliveryError("invalid SSH user")
    if type(port) is not int or not 1 <= port <= 65535:
        raise DeliveryError("invalid SSH port")
    if type(connect_timeout) is not int or not 1 <= connect_timeout <= 60:
        raise DeliveryError("invalid SSH connect timeout")
    identity = _configuration_file(identity, private=True)
    if Path(str(identity) + "-cert.pub").exists():
        raise DeliveryError("SSH identity must not have an implicit certificate")
    pin = _configuration_file(known_hosts, private=False)
    expected_host = host if port == 22 else f"[{host}]:{port}"
    with pin.open("rb") as stream:
        raw = stream.read(1025)
    if len(raw) > 1024 or len(raw.splitlines()) != 1:
        raise DeliveryError("known_hosts must contain exactly one dedicated host key")
    fields = raw.split()
    if len(fields) != 3 or fields[:2] != [expected_host.encode("ascii"), SSH_PUBLIC_KEY.encode("ascii")]:
        raise DeliveryError("known_hosts does not pin the exact host and port")
    try:
        blob = base64.b64decode(fields[2], validate=True)
    except ValueError:
        raise DeliveryError("invalid SSH host-key data") from None
    if not blob.startswith(SSH_KEY_BLOB_HEAD) or len(blob) != len(SSH_KEY_BLOB_HEAD) + 32:
        raise DeliveryError("invalid SSH host-key data")
    return [
        executable, "-F", "/dev/null", "-T", "-l", user, "-p", str(port), "-i", str(identity),
        "-o", "BatchMode=yes",
        "-o", "NumberOfPasswordPrompts=0",
        "-o", "PreferredAuthentications=publickey",
        "-o", "PasswordAuthentication=no",
        "-o", "KbdInteractiveAuthentication=no",
        "-o", "PubkeyAuthentication=yes",
        "-o", "IdentitiesOnly=yes",
        "-o", "IdentityAgent=none",
        "-o", "ForwardAgent=no",
        "-o", "ForwardX11=no",
        "-o", "ClearAllForwardings=yes",
        "-o", "PermitLocalCommand=no",
        "-o", "ProxyCommand=none",
        "-o", "ProxyJump=none",
        "-o", "ControlPath=none",
        "-o", "ControlMaster=no",
        "-o", "CanonicalizeHostname=no",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "CheckHostIP=no",
        "-o", "VerifyHostKeyDNS=no",
        "-o", "GlobalKnownHostsFile=none",
        "-o", f"UserKnownHostsFile={pin}",
        "-o", "UpdateHostKeys=no",
        "-o", f"HostKeyAlgorithms={SSH_PUBLIC_KEY}",
        "-o", "ConnectionAttempts=1",
        "-o", f"ConnectTimeout={connect_timeout}",
        "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=2",
        host, operation,
    ]


def _file_fingerprint(stream):
    info = os.fstat(stream.fileno())
    return info.st_size, info.st_mtime_ns, info.st_ctime_ns


def load_retained_ciphertext(path, *, backup_id, size_bytes, sha256, max_bytes) -> Ciphertext:
    """Recover exact ciphertext using trusted, separately retained source metadata."""
    checked_header(backup_id, size_bytes, sha256)
    if type(max_bytes) is not int or not 1 <= size_bytes <= max_bytes:
        raise DeliveryError("ciphertext size outside configured bounds")
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts or path.name != backup_id + ".tar.age":
        raise DeliveryError("ciphertext path must match the retained backup ID")
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        dir_info = os.fstat(directory)
        if dir_info.st_uid != os.geteuid() or dir_info.st_mode & 0o077:
            raise DeliveryError("retained ciphertext directory must be private")
        fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise DeliveryError("retained ciphertext must be a private regular file")
            before = _file_fingerprint(stream)
            if info.st_size != size_bytes or stream.read(len(AGE_PREFIX)) != AGE_PREFIX:
                raise DeliveryError("retained ciphertext size or format changed")
            stream.seek(0)
            digest = hashlib.sha256()
            remaining = size_bytes
            while remaining:
                data = stream.read(min(BLOCK, remaining))
                if not data:
                    raise DeliveryError("retained ciphertext became short")
                remaining -= len(data)
                digest.update(data)
            if stream.read(1) or digest.hexdigest() != sha256 or _file_fingerprint(stream) != before:
                raise DeliveryError("retained ciphertext no longer matches its saved checksum")
    finally:
        os.close(directory)
    return Ciphertext(path, backup_id, size_bytes, sha256)


def _deadline_left(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DeliveryError("SSH transfer deadline exceeded; keep the exact ciphertext for retry")
    return remaining


def _close_failed(process):
    # A reaped PID can be reused. Before wait/poll, this process's unreaped
    # child pins the process-group ID even if the SSH leader has exited.
    if process.returncode is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=1)
    except subprocess.TimeoutExpired:
        # Never wait indefinitely for a kernel-blocked local SSH process.
        pass


def _exchange(frame, command, timeout_seconds):
    if type(timeout_seconds) not in (int, float) or not math.isfinite(timeout_seconds) or timeout_seconds <= 0:
        raise DeliveryError("invalid SSH deadline")
    deadline = time.monotonic() + timeout_seconds
    environment = dict(os.environ)
    environment.pop("SSH_AUTH_SOCK", None)
    environment.pop("SSH_AGENT_PID", None)
    environment["SSH_ASKPASS_REQUIRE"] = "never"
    process = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env=environment, start_new_session=True, bufsize=0,
    )
    try:
        receipt = bytearray()
        pending = memoryview(b"")
        input_finished = False
        os.set_blocking(process.stdin.fileno(), False)
        os.set_blocking(process.stdout.fileno(), False)
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdin, selectors.EVENT_WRITE, "write")
            selector.register(process.stdout, selectors.EVENT_READ, "read")
            while selector.get_map():
                events = selector.select(_deadline_left(deadline))
                if not events:
                    _deadline_left(deadline)
                for key, _event in events:
                    _deadline_left(deadline)
                    if key.data == "read":
                        try:
                            reply = os.read(key.fd, RECEIPT_LIMIT - len(receipt) + 1)
                        except BlockingIOError:
                            continue
                        if reply:
                            receipt.extend(reply)
                            if len(receipt) > RECEIPT_LIMIT:
                                raise DeliveryError("oversized SSH receipt")
                        else:
                            selector.unregister(key.fileobj)
                            if not input_finished:
                                raise DeliveryError("SSH receiver closed before full frame")
                    else:
                        if not pending:
                            try:
                                pending = memoryview(next(frame))
                            except StopIteration:
                                input_finished = True
                                selector.unregister(key.fileobj)
                                process.stdin.close()  # Receiver must see EOF before acknowledging.
                                continue
                        try:
                            written = os.write(key.fd, pending)
                        except BlockingIOError:
                            continue
                        except BrokenPipeError:
                            raise DeliveryError("SSH receiver closed before full frame") from None
                        pending = pending[written:]
        try:
            status = process.wait(timeout=_deadline_left(deadline))
        except subprocess.TimeoutExpired:
            raise DeliveryError("SSH transfer deadline exceeded; keep the exact ciphertext for retry") from None
        if status != 0:
            raise DeliveryError("SSH transfer failed; keep the exact ciphertext for retry")
        return bytes(receipt)
    except BaseException:
        _close_failed(process)
        raise
    finally:
        process.stdin.close()
        process.stdout.close()


def deliver(
    archive: Ciphertext, *, host, user, port, identity, known_hosts, timeout_seconds,
    connect_timeout=10, executable="ssh",
) -> bytes:
    """Deliver one frame over SSH and require the exact verified receiver receipt."""
    command = ssh_argv(host=host, user=user, port=port, identity=identity, known_hosts=known_hosts,
                       connect_timeout=connect_timeout, executable=executable)
    frame = archive.frame()
    try:
        receipt = _exchange(frame, command, timeout_seconds)
        archive.confirm(receipt)
        return receipt
    finally:
        frame.close()


def control(operation, payload, *, host, user, port, identity, known_hosts, timeout_seconds,
            connect_timeout=10, executable="ssh") -> bool:
    """Perform a bounded control operation over the same pinned SSH transport."""
    if operation not in CONTROL_OPERATIONS or type(payload) is not dict:
        raise DeliveryError("invalid receiver control request")
    try:
        frame = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii") + b"\n"
    except (ValueError, TypeError, RecursionError):
        raise DeliveryError("invalid receiver control request") from None
    if len(frame) > 4096:
        raise DeliveryError("receiver control request is too large")
    command = ssh_argv(host=host, user=user, port=port, identity=identity, known_hosts=known_hosts,
                       connect_timeout=connect_timeout, executable=executable, operation=operation)
    reply = _exchange(iter((frame,)), command, timeout_seconds)
    if reply == b'{"ok": true}\n':
        return True
    if reply == b'{"ok": false}\n':
        return False
    raise DeliveryError("unexpected receiver control response")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ciphertext", type=Path, required=True)
    parser.add_argument("--backup-id", required=True)
    parser.add_argument("--size-bytes", type=int, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--max-bytes", type=int, required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--user", required=True)
    parser.add_argument("--identity", type=Path, required=True)
    parser.add_argument("--known-hosts", type=Path, required=True)
    parser.add_argument("--connect-timeout", type=int, default=10)
    parser.add_argument("--timeout-seconds", type=float, required=True)
    args = parser.parse_args()
    try:
        archive = load_retained_ciphertext(
            args.ciphertext, backup_id=args.backup_id, size_bytes=args.size_bytes,
            sha256=args.sha256, max_bytes=args.max_bytes,
        )
        receipt = deliver(
            archive, host=args.host, user=args.user, port=args.port, identity=args.identity,
            known_hosts=args.known_hosts, timeout_seconds=args.timeout_seconds,
            connect_timeout=args.connect_timeout,
        )
        sys.stdout.buffer.write(receipt)
        return 0
    except DeliveryError as exc:
        print(f"SSH backup delivery failed: {exc}", file=sys.stderr)
        return 1
    except OSError:
        print("SSH backup delivery failed: local file or SSH could not be opened", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
