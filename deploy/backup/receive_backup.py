#!/usr/bin/env python3
"""Store one verified opaque backup archive under a receiver-owned directory."""

import argparse
import datetime
import errno
import fcntl
import hashlib
import json
import os
import re
import signal
import stat
import sys
from typing import BinaryIO

import freshness
import receiver_state


HEADER_LIMIT = 1024
CHUNK_SIZE = 1024 * 1024
LOCK = ".receive.lock"
PART = ".receive.part"
BACKUP_ID = re.compile(r"([0-9]{8}T[0-9]{6}Z)-[0-9a-f]{16}")
DIGEST = re.compile(r"[0-9a-f]{64}")
RECEIVE = "tiding-backup-receive-v1"
VERIFY_RELEASE = "tiding-backup-verify-release-v1"
FINALIZE = "tiding-backup-finalize-v1"
ATTEMPT = "tiding-backup-attempt-v1"
SUPERSEDED = "tiding-backup-is-superseded-v1"
CONTROL_OPERATIONS = frozenset({VERIFY_RELEASE, FINALIZE, ATTEMPT, SUPERSEDED})


class ReceiveError(Exception):
    pass


def unique_object(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ReceiveError("duplicate header field")
        result[key] = value
    return result


def read_header(source: BinaryIO, max_bytes: int):
    raw = source.readline(HEADER_LIMIT + 1)
    if not raw.endswith(b"\n") or len(raw) > HEADER_LIMIT:
        raise ReceiveError("missing or oversized header")
    try:
        header = json.loads(raw.decode("ascii"), object_pairs_hook=unique_object)
    except (UnicodeError, ValueError, RecursionError):
        raise ReceiveError("invalid header JSON") from None
    if type(header) is not dict or set(header) != {"version", "backup_id", "size_bytes", "sha256"}:
        raise ReceiveError("unexpected header fields")
    if type(header["version"]) is not int or header["version"] != 1:
        raise ReceiveError("unsupported protocol version")
    backup_id = header["backup_id"]
    match = BACKUP_ID.fullmatch(backup_id) if isinstance(backup_id, str) else None
    if not match:
        raise ReceiveError("invalid backup ID")
    try:
        datetime.datetime.strptime(match[1], "%Y%m%dT%H%M%SZ")
    except ValueError:
        raise ReceiveError("invalid backup timestamp") from None
    size_bytes = header["size_bytes"]
    if type(size_bytes) is not int or not 1 <= size_bytes <= max_bytes:
        raise ReceiveError("archive size outside configured bounds")
    checksum = header["sha256"]
    if not isinstance(checksum, str) or not DIGEST.fullmatch(checksum):
        raise ReceiveError("invalid SHA-256")
    return backup_id, size_bytes, checksum


def remove_partial(directory: int):
    try:
        os.unlink(PART, dir_fd=directory)
    except FileNotFoundError:
        pass


def verify_stream(source: BinaryIO, size_bytes: int, checksum: str, destination=None, label="archive",
                  *, require_age=False):
    digest = hashlib.sha256()
    remaining = size_bytes
    if require_age:
        expected = receiver_state.AGE_PREFIX
        if remaining <= len(expected) or source.read(len(expected)) != expected:
            raise ReceiveError("archive must be binary age ciphertext")
        digest.update(expected)
        remaining -= len(expected)
        if destination is not None:
            destination.write(expected)
    while remaining:
        data = source.read(min(CHUNK_SIZE, remaining))
        if not data:
            raise ReceiveError(f"short {label}")
        if destination is not None:
            destination.write(data)
        digest.update(data)
        remaining -= len(data)
    if source.read(1):
        raise ReceiveError(f"trailing bytes after {label}")
    if digest.hexdigest() != checksum:
        raise ReceiveError(f"{label} checksum mismatch")


def replay_existing(source: BinaryIO, directory: int, final: str, size_bytes: int, checksum: str,
                    *, require_age=False) -> bool:
    try:
        fd = os.open(final, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    except FileNotFoundError:
        return False

    with os.fdopen(fd, "rb") as published:
        info = os.fstat(published.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o027:
            raise ReceiveError("untrusted stored archive")
        if info.st_size != size_bytes:
            raise ReceiveError("backup ID already exists with different size")
        verify_stream(published, size_bytes, checksum, label="stored archive", require_age=require_age)
        # A retry cannot claim success from its headers alone. Check the full
        # input under the same deadline, but never write it again.
        verify_stream(source, size_bytes, checksum, label="replayed archive", require_age=require_age)
        os.fsync(published.fileno())
    os.fsync(directory)
    return True


def store_archive(source: BinaryIO, directory: int, max_bytes: int, reserve: int, *, require_age=False):
    backup_id, size_bytes, checksum = read_header(source, max_bytes)
    final = backup_id + ".tar.age"

    lock = os.open(LOCK, os.O_CREAT | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_RDWR, 0o600, dir_fd=directory)
    try:
        lock_info = os.fstat(lock)
        if (not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != os.geteuid()
                or lock_info.st_mode & 0o077 or lock_info.st_nlink != 1):
            raise ReceiveError("untrusted receiver lock")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ReceiveError("another upload is active") from None
        # The lock covers cleanup and publication; only a crashed prior writer
        # can have left this temporary name behind.
        remove_partial(directory)
        receipt = {"version": 1, "state": "stored", "backup_id": backup_id, "size_bytes": size_bytes, "sha256": checksum}
        if replay_existing(source, directory, final, size_bytes, checksum, require_age=require_age):
            return receipt

        # Best effort against this upload alone. On a shared VPS, a receiver
        # quota or separate partition must enforce isolation from other writers.
        space = os.fstatvfs(directory)
        block = space.f_frsize or space.f_bsize
        minimum_blocks = (size_bytes + reserve + block - 1) // block
        if space.f_bavail < minimum_blocks:
            raise ReceiveError("upload would exceed free-space reserve")

        fd = os.open(PART, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as destination:
                verify_stream(source, size_bytes, checksum, destination, require_age=require_age)
                destination.flush()
                os.fchmod(destination.fileno(), 0o640)
                os.fsync(destination.fileno())
            # link(2), unlike rename(2), will never replace an existing name.
            try:
                os.link(PART, final, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            except FileExistsError:
                raise ReceiveError("backup ID already exists") from None
            os.fsync(directory)
        finally:
            remove_partial(directory)

        return receipt
    finally:
        os.close(lock)


def transfer_timeout(_signum, _frame):
    raise ReceiveError("transfer deadline exceeded")


def control_request(source, operation, args):
    raw = source.readline(freshness.MAX_RECORD_BYTES + 1)
    if not raw.endswith(b"\n") or len(raw) > freshness.MAX_RECORD_BYTES or source.read(1):
        raise ReceiveError("invalid bounded control request")
    data = receiver_state.read_json(raw, freshness.MAX_RECORD_BYTES)
    if type(data) is not dict:
        raise ReceiveError("control request must be an object")
    if operation == VERIFY_RELEASE and set(data) == {"release_id", "release_manifest_sha256"}:
        ok = receiver_state.verify_release(args.release_dir, data["release_id"], data["release_manifest_sha256"])
    elif operation == FINALIZE:
        ok = receiver_state.finalize(args.directory, args.state_dir, args.release_dir, data,
                                     max_bytes=args.max_archive_bytes)
    elif operation == ATTEMPT and set(data) == {"state", "started_at", "updated_at"}:
        updated = freshness.parse_timestamp(data["updated_at"])
        if updated > receiver_state.now_utc() + freshness.CLOCK_TOLERANCE:
            raise ReceiveError("attempt timestamp too far ahead")
        ok = freshness.record_attempt(args.state_dir, **data)
    elif operation == SUPERSEDED and set(data) == {"backup_id", "snapshot_at"}:
        ok = freshness.is_superseded(args.state_dir, **data)
        if ok:
            usable, _ = freshness.read_status(args.state_dir)
            ok = usable is not None and receiver_state.audit_current(args.directory, args.release_dir, usable, full=True)
    else:
        raise ReceiveError("unsupported operation or invalid control fields")
    return {"ok": ok}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", required=True, help="Absolute receiver-owned storage directory.")
    parser.add_argument("--max-archive-bytes", type=int, required=True)
    parser.add_argument("--reserve-bytes", type=int, required=True, help="Best-effort floor; not a replacement for an isolated quota.")
    parser.add_argument("--timeout-seconds", type=int, required=True)
    parser.add_argument("--state-dir", help="Enable restricted SSH control commands with this owner-private state directory.")
    parser.add_argument("--release-dir", help="Operator-enrolled immutable release material directory.")
    args = parser.parse_args()
    if not os.path.isabs(args.directory):
        parser.error("--directory must be absolute")
    if min(args.max_archive_bytes, args.reserve_bytes, args.timeout_seconds) < 1:
        parser.error("limits and timeout must be positive")
    if bool(args.state_dir) != bool(args.release_dir):
        parser.error("--state-dir and --release-dir must be used together")
    managed = bool(args.state_dir)
    operation = os.environ.get("SSH_ORIGINAL_COMMAND")
    if managed:
        if operation != RECEIVE and operation not in CONTROL_OPERATIONS:
            parser.exit(1, "receive failed: unsupported SSH operation\n")
    elif operation is not None and operation != RECEIVE:
        parser.exit(1, "receive failed: unsupported SSH operation\n")

    try:
        signal.signal(signal.SIGALRM, transfer_timeout)
        signal.alarm(args.timeout_seconds)
        if operation in CONTROL_OPERATIONS:
            receipt = control_request(sys.stdin.buffer, operation, args)
        else:
            directory = os.open(args.directory, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
            try:
                info = os.fstat(directory)
                if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                    raise ReceiveError("storage must be owned and writable only by the receiver")
                receipt = store_archive(sys.stdin.buffer, directory, args.max_archive_bytes, args.reserve_bytes,
                                        require_age=managed)
            finally:
                os.close(directory)
        # No successful receipt before the archive and its directory entry are synced.
        print(json.dumps(receipt, sort_keys=True), flush=True)
        return 0
    except ReceiveError as exc:
        print(f"receive failed: {exc}", file=sys.stderr)
        return 1
    except (freshness.StateError, receiver_state.ReceiverStateError):
        print("receive failed: invalid or unavailable state", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"receive failed: {errno.errorcode.get(exc.errno, 'I/O error')}", file=sys.stderr)
        return 1
    finally:
        signal.alarm(0)


if __name__ == "__main__":
    sys.exit(main())
