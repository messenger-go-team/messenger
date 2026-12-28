#!/usr/bin/env python3
"""Encrypt a validated private source bundle and implement the receiver wire format.

No connections are opened here. Until confirmed, retain and replay the exact
ciphertext (never re-encrypt an existing backup ID).
"""

import argparse
import datetime
import errno
import hashlib
import json
import math
import os
import re
import secrets
import selectors
import stat
import subprocess
import sys
import tarfile
import time
from dataclasses import dataclass
from pathlib import Path


BLOCK = 1024 * 1024
RECEIPT_LIMIT = 1024
MANIFEST_LIMIT = 128 * 1024
CANONICAL_ENTRIES = ("postgres.dump", "attachments.tar.gz", "manifest.json")
AGE_PREFIX = b"age-encryption.org/v1\n"
BACKUP_ID = re.compile(r"([0-9]{8}T[0-9]{6}Z)-[0-9a-f]{16}")
DIGEST = re.compile(r"[0-9a-f]{64}")
AGE_RECIPIENT = re.compile(r"age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}")


# https://age-encryption.org/v1 (binary payload; native X25519 recipient type).
# Two native X25519 stanzas, each with a 32-byte share and wrapped key, produce
# a 266-byte header in the supported CLI. Allow up to 4 KiB for the header,
# independently of the 16-byte payload nonce and tags per 64 KiB chunk.
# This bound is for the two native recipients required below, not plugins.
AGE_HEADER_BOUND = 4096
AGE_NONCE_BYTES = 16
AGE_PAYLOAD_CHUNK = 64 * 1024
AGE_TAG_BYTES = 16


def age_ciphertext_bound(plaintext_bytes):
    chunks = max(1, (plaintext_bytes + AGE_PAYLOAD_CHUNK - 1) // AGE_PAYLOAD_CHUNK)
    return plaintext_bytes + AGE_HEADER_BOUND + AGE_NONCE_BYTES + chunks * AGE_TAG_BYTES


def archive_limits(max_capture_bytes):
    """The same per-capture tar/ciphertext cap for sealing and disk preflight."""
    max_tar = 2 * max_capture_bytes + BLOCK
    # Keep the old allowance as a floor so retained ciphertext remains
    # replayable; the old fixed MiB ceiling fails for sufficiently large tar.
    return max_tar, max(max_tar + BLOCK, age_ciphertext_bound(max_tar))


class DeliveryError(Exception):
    pass


def checked_header(backup_id: str, size_bytes: int, sha256: str) -> dict:
    match = BACKUP_ID.fullmatch(backup_id) if isinstance(backup_id, str) else None
    if not match:
        raise DeliveryError("invalid backup ID")
    try:
        datetime.datetime.strptime(match[1], "%Y%m%dT%H%M%SZ")
    except ValueError:
        raise DeliveryError("invalid backup timestamp") from None
    if type(size_bytes) is not int or size_bytes < 1:
        raise DeliveryError("invalid ciphertext size")
    if not isinstance(sha256, str) or not DIGEST.fullmatch(sha256):
        raise DeliveryError("invalid ciphertext SHA-256")
    return {"version": 1, "backup_id": backup_id, "size_bytes": size_bytes, "sha256": sha256}


def frame_header(backup_id: str, size_bytes: int, sha256: str) -> bytes:
    return json.dumps(checked_header(backup_id, size_bytes, sha256), sort_keys=True).encode("ascii") + b"\n"


def _unique_object(items):
    result = {}
    for key, value in items:
        if key in result:
            raise DeliveryError("duplicate JSON field")
        result[key] = value
    return result


def validate_receipt(raw: bytes, backup_id: str, size_bytes: int, sha256: str) -> None:
    expected = checked_header(backup_id, size_bytes, sha256) | {"state": "stored"}
    if not isinstance(raw, bytes) or len(raw) > RECEIPT_LIMIT or not raw.endswith(b"\n") or raw.count(b"\n") != 1:
        raise DeliveryError("missing or oversized receipt")
    try:
        receipt = json.loads(raw.decode("ascii"), object_pairs_hook=_unique_object)
    except (UnicodeError, ValueError, RecursionError):
        raise DeliveryError("invalid receipt JSON") from None
    if type(receipt) is not dict or set(receipt) != set(expected) or any(
        type(receipt[key]) is not type(value) or receipt[key] != value for key, value in expected.items()
    ):
        raise DeliveryError("receipt does not match sent archive")


def _open_private_file(path: Path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise DeliveryError("input must be a private regular file owned by the sender")
        return os.fdopen(fd, "rb", buffering=0)
    except BaseException:
        os.close(fd)
        raise


def _fingerprint(stream):
    info = os.fstat(stream.fileno())
    return info.st_size, info.st_mtime_ns, info.st_ctime_ns


class _TarMetadataReader:
    """Let tarfile seek over payloads, but never allocate unbounded PAX/manifest data."""

    def __init__(self, source, size):
        self.source = source
        self.size = size
        self.budget = MANIFEST_LIMIT + 32 * 1024

    def tell(self):
        return self.source.tell()

    def seek(self, offset, whence=os.SEEK_SET):
        if whence != os.SEEK_SET or not 0 <= offset <= self.size:
            raise DeliveryError("invalid bundle tar offset")
        return self.source.seek(offset)

    def read(self, size=-1):
        if not 0 <= size <= self.budget:
            raise DeliveryError("bundle tar metadata is too large")
        data = self.source.read(size)
        self.budget -= len(data)
        return data


def _check_tar_identity(source, bundle_size, backup_id):
    """Match the closed manifest in the same file descriptor later passed to age."""
    try:
        # source_bundle emits PAX solely for payload size overflow; accept that
        # while disallowing aliases, links, sparse entries and extra names.
        with tarfile.open(fileobj=_TarMetadataReader(source, bundle_size), mode="r:") as archive:
            for name in CANONICAL_ENTRIES:
                member = archive.next()
                if (
                    member is None
                    or member.name != name
                    or member.type != tarfile.REGTYPE
                    or member.sparse is not None
                    or member.mode != 0o600
                    or member.offset_data + member.size > bundle_size
                    or not 1 <= member.size
                    or set(member.pax_headers) - {"size"}
                ):
                    raise DeliveryError("unexpected bundle tar entry")
            if member.size > MANIFEST_LIMIT or member.pax_headers:
                raise DeliveryError("invalid bundle manifest entry")
            with archive.extractfile(member) as manifest_file:
                raw = manifest_file.read(MANIFEST_LIMIT + 1)
            if len(raw) != member.size or archive.next() is not None:
                raise DeliveryError("invalid bundle tar layout")
            manifest = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (UnicodeError, ValueError, RecursionError, tarfile.TarError):
        raise DeliveryError("invalid bundle tar or manifest") from None
    if type(manifest) is not dict or type(manifest.get("version")) is not int or manifest["version"] != 1:
        raise DeliveryError("invalid bundle manifest version")
    if manifest.get("backup_id") != backup_id:
        raise DeliveryError("manifest backup ID does not match requested backup ID")
    # FileIO is unbuffered, so this also rewinds the descriptor inherited by age.
    source.seek(0)


@dataclass(frozen=True)
class Ciphertext:
    path: Path
    backup_id: str
    size_bytes: int
    sha256: str

    def frame(self):
        """Yield one framed copy; caller must consume it through EOF before accepting its receipt."""
        header = frame_header(self.backup_id, self.size_bytes, self.sha256)
        with _open_private_file(self.path) as source:
            before = _fingerprint(source)
            if before[0] != self.size_bytes:
                raise DeliveryError("ciphertext size changed before delivery")
            yield header
            remaining = self.size_bytes
            received_digest = hashlib.sha256()
            while remaining:
                chunk = source.read(min(BLOCK, remaining))
                if not chunk:
                    raise DeliveryError("short ciphertext")
                remaining -= len(chunk)
                received_digest.update(chunk)
                yield chunk
            if source.read(1) or received_digest.hexdigest() != self.sha256 or _fingerprint(source) != before:
                raise DeliveryError("ciphertext changed during delivery")

    def confirm(self, receipt: bytes):
        validate_receipt(receipt, self.backup_id, self.size_bytes, self.sha256)


class _AgeStream:
    """Pump both pipe directions without a producer thread or plaintext file."""
    def __init__(self, process, selector, target, deadline, max_ciphertext, max_plaintext):
        self.input, self.output = process.stdin, process.stdout
        self.selector, self.target, self.deadline = selector, target, deadline
        self.max_ciphertext, self.max_plaintext = max_ciphertext, max_plaintext
        self.total, self.plaintext, self.prefix = 0, 0, b""
        self.digest = hashlib.sha256()
        self.selector.register(self.output, selectors.EVENT_READ)
        self.eof = False

    def _step(self):
        remaining = self.deadline - time.monotonic()
        events = self.selector.select(remaining) if remaining > 0 else ()
        if not events:
            raise DeliveryError("age deadline exceeded")
        writable = False
        for key, _ in events:
            if key.fileobj is self.input:
                writable = True
                continue
            data = os.read(self.output.fileno(), BLOCK)
            if not data:
                self.selector.unregister(self.output)
                self.eof = True
                continue
            self.total += len(data)
            if self.total > self.max_ciphertext:
                raise DeliveryError("ciphertext exceeds configured limit")
            if len(self.prefix) < len(AGE_PREFIX):
                self.prefix += data[: len(AGE_PREFIX) - len(self.prefix)]
            self.target.write(data)
            self.digest.update(data)
        return writable

    def write(self, data):
        """tarfile's synchronous fileobj.write, with bounded pipe backpressure."""
        self.plaintext += len(data)
        if self.plaintext > self.max_plaintext:
            raise DeliveryError("plaintext size outside configured bounds")
        pending = memoryview(data)
        self.selector.register(self.input, selectors.EVENT_WRITE)
        try:
            while pending:
                writable = self._step()
                if self.eof:
                    raise DeliveryError("age closed before receiving the input")
                if writable:
                    try:
                        pending = pending[os.write(self.input.fileno(), pending):]
                    except BlockingIOError:
                        continue
                    except BrokenPipeError:
                        raise DeliveryError("age closed before receiving the input") from None
        finally:
            self.selector.unregister(self.input)
        return len(data)

    def finish(self, process):
        while not self.eof:
            self._step()
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise DeliveryError("age deadline exceeded")
        try:
            status = process.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            raise DeliveryError("age deadline exceeded") from None
        if status != 0:
            raise DeliveryError("age failed")
        if self.prefix != AGE_PREFIX or self.total <= len(AGE_PREFIX):
            raise DeliveryError("age returned no binary archive")
        return self.total, self.digest.hexdigest()


def _encrypt(source, destination, recipients, executable, max_ciphertext_bytes, timeout_seconds,
             *, producer=None, max_plaintext_bytes=None):
    deadline = time.monotonic() + timeout_seconds
    with subprocess.Popen(
        [executable, "-e", "-r", recipients[0], "-r", recipients[1]],
        stdin=source if producer is None else subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
    ) as process:
        try:
            with selectors.DefaultSelector() as selector:
                pipe = _AgeStream(process, selector, destination, deadline, max_ciphertext_bytes,
                                  max_plaintext_bytes)
                if producer is not None:
                    os.set_blocking(process.stdin.fileno(), False)
                    producer(pipe)
                    if not pipe.plaintext:
                        raise DeliveryError("plaintext size outside configured bounds")
                    process.stdin.close()
                return pipe.finish(process)
        finally:
            if process.poll() is None:
                process.kill()


def _seal(output_dir, *, backup_id, recipients, max_plaintext_bytes, max_ciphertext_bytes,
          timeout_seconds, write_ciphertext):
    checked_header(backup_id, 1, "0" * 64)
    if type(recipients) not in (tuple, list) or len(recipients) != 2 or not all(
        isinstance(value, str) and AGE_RECIPIENT.fullmatch(value) for value in recipients
    ) or recipients[0] == recipients[1]:
        raise DeliveryError("exactly two distinct native age public recipients are required")
    if (
        type(max_plaintext_bytes) is not int
        or max_plaintext_bytes < 1
        or type(max_ciphertext_bytes) is not int
        or max_ciphertext_bytes < 1
        or type(timeout_seconds) not in (int, float)
        or not math.isfinite(timeout_seconds)
        or timeout_seconds <= 0
    ):
        raise DeliveryError("invalid size limit or deadline")

    directory = os.open(output_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        mode = os.fstat(directory)
        if mode.st_uid != os.geteuid() or mode.st_mode & 0o077:
            raise DeliveryError("ciphertext directory must be private and sender owned")
        final = backup_id + ".tar.age"
        try:
            os.stat(final, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise DeliveryError("backup ID already has ciphertext; replay the existing artifact")

        part = ".delivery-" + secrets.token_hex(16) + ".part"
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as target:
                size, sha256 = write_ciphertext(target)
                target.flush()
                os.fsync(target.fileno())
            try:
                os.link(part, final, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            except FileExistsError:
                raise DeliveryError("backup ID already has ciphertext; replay the existing artifact") from None
            os.fsync(directory)
        finally:
            os.unlink(part, dir_fd=directory)
        return Ciphertext(output_dir / final, backup_id, size, sha256)
    finally:
        os.close(directory)


def encrypt_bundle(bundle: Path, output_dir: Path, *, backup_id: str, recipients: tuple[str, str],
                   max_plaintext_bytes: int, max_ciphertext_bytes: int, timeout_seconds: float,
                   executable: str = "age") -> Ciphertext:
    """Encrypt an already validated offline source_bundle tar as-is."""
    def write(target):
        with _open_private_file(bundle) as source:
            before = _fingerprint(source)
            if not 1 <= before[0] <= max_plaintext_bytes:
                raise DeliveryError("plaintext size outside configured bounds")
            _check_tar_identity(source, before[0], backup_id)
            if _fingerprint(source) != before:
                raise DeliveryError("validated bundle changed during manifest check")
            result = _encrypt(source, target, recipients, executable, max_ciphertext_bytes, timeout_seconds)
            if _fingerprint(source) != before:
                raise DeliveryError("validated bundle changed during encryption")
            return result
    return _seal(output_dir, backup_id=backup_id, recipients=recipients,
                 max_plaintext_bytes=max_plaintext_bytes, max_ciphertext_bytes=max_ciphertext_bytes,
                 timeout_seconds=timeout_seconds, write_ciphertext=write)


def encrypt_stream(producer, output_dir: Path, *, backup_id: str, recipients: tuple[str, str],
                   max_plaintext_bytes: int, max_ciphertext_bytes: int, timeout_seconds: float,
                   executable: str = "age") -> Ciphertext:
    """Stream a prepared source bundle directly into age; publish only on success."""
    return _seal(
        output_dir, backup_id=backup_id, recipients=recipients,
        max_plaintext_bytes=max_plaintext_bytes, max_ciphertext_bytes=max_ciphertext_bytes,
        timeout_seconds=timeout_seconds,
        write_ciphertext=lambda target: _encrypt(
            None, target, recipients, executable, max_ciphertext_bytes, timeout_seconds,
            producer=producer, max_plaintext_bytes=max_plaintext_bytes,
        ),
    )

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True, help="Validated private source_bundle tar.")
    parser.add_argument("--output-directory", type=Path, required=True)
    parser.add_argument("--backup-id", required=True)
    parser.add_argument("--recipient", action="append", required=True, help="Native age public recipient; use twice.")
    parser.add_argument("--max-plaintext-bytes", type=int, required=True)
    parser.add_argument("--max-ciphertext-bytes", type=int, required=True)
    parser.add_argument("--timeout-seconds", type=float, required=True)
    args = parser.parse_args()
    try:
        archive = encrypt_bundle(
            args.bundle, args.output_directory, backup_id=args.backup_id, recipients=args.recipient,
            max_plaintext_bytes=args.max_plaintext_bytes, max_ciphertext_bytes=args.max_ciphertext_bytes,
            timeout_seconds=args.timeout_seconds,
        )
        print(frame_header(archive.backup_id, archive.size_bytes, archive.sha256).decode("ascii"), end="")
        return 0
    except DeliveryError as exc:
        print(f"delivery preparation failed: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"delivery preparation failed: {errno.errorcode.get(exc.errno, 'I/O error')}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
