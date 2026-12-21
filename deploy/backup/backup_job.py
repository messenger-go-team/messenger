"""Orchestrate one backup or retry without adding a live execution entry point.

A caller wires the independently verified capture, packaging, encryption,
pinned SSH transport and private freshness journal. All hooks are required.
Capture must return only after writer recovery/readiness; metadata must use the
immutable release/runtime identity pinned by that capture, not reread mutable
production state after the deployment lock is released. Release verification
must prove the named manifest and its assets are currently retained externally.
This module owns only its private outbox replay journal and packaging temporaries.
"""

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat
from tempfile import TemporaryDirectory
from typing import Callable, Literal, Protocol


PENDING_FILE = "backup-pending.json"
JOB_LOCK = ".backup-job.lock"
PENDING_LIMIT = 4096
ID = re.compile(r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}")
DIGEST = re.compile(r"[0-9a-f]{64}")
RELEASE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


class JobError(RuntimeError):
    """The job must not be advertised as accepted; a retry may be possible."""


class Pair(Protocol):
    dump: Path
    attachments: Path
    backup_id: str | None
    snapshot_at: str | None


class Sealed(Protocol):
    path: Path
    backup_id: str
    size_bytes: int
    sha256: str

    def confirm(self, receipt: bytes) -> None: ...


@dataclass(frozen=True)
class JobPaths:
    state: Path
    staging: Path
    outbox: Path


@dataclass(frozen=True)
class JobHooks:
    capture: Callable[[], Pair]
    metadata: Callable[[Pair], dict]
    verify_release: Callable[[str, str], bool]
    build: Callable[[Path, Path, Path, Path], dict]
    encrypt: Callable[[Path, Path, str], Sealed]
    reopen: Callable[[Path, str, int, str], Sealed]
    transmit: Callable[[Sealed], bytes]
    publish_usable: Callable[..., bool]
    is_superseded: Callable[..., bool]
    record_attempt: Callable[..., bool]


@dataclass(frozen=True)
class Pending:
    backup_id: str
    snapshot_at: str
    size_bytes: int
    sha256: str
    release_id: str
    release_manifest_sha256: str
    accepted_at: str | None = None

    def fields(self) -> dict:
        return {
            "backup_id": self.backup_id,
            "snapshot_at": self.snapshot_at,
            "size_bytes": self.size_bytes,
            "sha256": self.sha256,
            "release_id": self.release_id,
            "release_manifest_sha256": self.release_manifest_sha256,
            "accepted_at": self.accepted_at,
        }


@dataclass(frozen=True)
class JobResult:
    disposition: Literal["accepted", "superseded"]
    point: Pending


def require(condition, message):
    if not condition:
        raise JobError(message)


def matches(regex, value):
    return isinstance(value, str) and regex.fullmatch(value) is not None


def parse_time(value):
    require(matches(TIME, value), "invalid UTC backup timestamp")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError as exc:
        raise JobError("invalid UTC backup timestamp") from exc


def validate_snapshot(backup_id, snapshot_at):
    stamp = parse_time(snapshot_at)
    require(matches(ID, backup_id) and backup_id[:16] == stamp.strftime("%Y%m%dT%H%M%SZ"),
            "backup ID does not match snapshot time")
    return stamp


def validate_release(release_id, manifest):
    require(matches(RELEASE, release_id) and matches(DIGEST, manifest), "invalid release reference")


def validate_pending(item):
    snapshot = validate_snapshot(item.backup_id, item.snapshot_at)
    require(type(item.size_bytes) is int and item.size_bytes > 0 and matches(DIGEST, item.sha256),
            "invalid retained ciphertext metadata")
    validate_release(item.release_id, item.release_manifest_sha256)
    if item.accepted_at is not None:
        require(parse_time(item.accepted_at) >= snapshot, "acceptance predates snapshot")
    return item


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@contextmanager
def private_directory(path):
    path = Path(path)
    require(path.is_absolute() and ".." not in path.parts, "job directories must be absolute")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "job directories must be private and user-owned")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def private_lock(directory):
    fd = os.open(JOB_LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                 0o600, dir_fd=directory)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "untrusted backup job lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise JobError("another backup job is running") from exc
        yield
    finally:
        os.close(fd)


def unique_object(items):
    result = {}
    for key, value in items:
        require(key not in result, "duplicate pending field")
        result[key] = value
    return result


def read_pending(directory):
    try:
        fd = os.open(PENDING_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "untrusted pending journal")
        raw = stream.read(PENDING_LIMIT + 1)
    require(len(raw) <= PENDING_LIMIT, "pending journal is oversized")
    try:
        data = json.loads(raw.decode("ascii"), object_pairs_hook=unique_object)
        require(type(data) is dict and type(data.get("version")) is int and data["version"] == 1,
                "invalid pending journal version")
        del data["version"]
        item = Pending(**data)
        require("accepted_at" in data, "missing acceptance field")
        return validate_pending(item)
    except (UnicodeError, ValueError, TypeError, RecursionError) as exc:
        raise JobError("invalid pending journal") from exc


def write_pending(directory, item):
    validate_pending(item)
    raw = json.dumps({"version": 1, **item.fields()}, sort_keys=True).encode("ascii") + b"\n"
    require(len(raw) <= PENDING_LIMIT, "pending journal is oversized")
    temp = ".backup-job-" + secrets.token_hex(16) + ".part"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, PENDING_FILE, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temp, dir_fd=directory)
        except FileNotFoundError:
            pass


def output_path(outbox, backup_id):
    require(matches(ID, backup_id), "invalid output archive ID")
    return outbox / (backup_id + ".tar.age")


def verify_sealed(item, path, ciphertext):
    require(ciphertext.path == path and ciphertext.backup_id == item.backup_id
            and type(ciphertext.size_bytes) is int and ciphertext.size_bytes == item.size_bytes
            and ciphertext.sha256 == item.sha256, "retained ciphertext changed")


def new_pending(paths, hooks):
    pair = hooks.capture()
    validate_snapshot(pair.backup_id, pair.snapshot_at)
    data = hooks.metadata(pair)
    require(type(data) is dict and data.get("backup_id") == pair.backup_id
            and data.get("snapshot_at") == pair.snapshot_at, "metadata does not match capture")
    release = data.get("release")
    require(type(release) is dict and set(release) == {"id", "manifest_sha256"}, "missing release reference")
    release_id, manifest = release["id"], release["manifest_sha256"]
    validate_release(release_id, manifest)
    require(hooks.verify_release(release_id, manifest) is True, "release is not externally retained")
    with TemporaryDirectory(prefix="backup-job-", dir=paths.staging) as stage:
        root = Path(stage)
        metadata_path = root / "metadata.json"
        bundle_path = root / "bundle.tar"
        fd = os.open(metadata_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, allow_nan=False)
        built = hooks.build(metadata_path, pair.dump, pair.attachments, bundle_path)
        require(type(built) is dict and built.get("backup_id") == pair.backup_id
                and built.get("snapshot_at") == pair.snapshot_at
                and built.get("release") == release, "packaged manifest does not match capture metadata")
        ciphertext = hooks.encrypt(bundle_path, paths.outbox, pair.backup_id)
    item = validate_pending(Pending(pair.backup_id, pair.snapshot_at, ciphertext.size_bytes,
                                    ciphertext.sha256, release_id, manifest))
    verify_sealed(item, output_path(paths.outbox, item.backup_id), ciphertext)
    return item, ciphertext


def run_job(paths: JobPaths, hooks: JobHooks, *, now=utc_now) -> JobResult:
    """Finish a snapshot, classify a confirmed supersession, or retain exact replay.

    A retained ambiguous upload is always retried before a new capture. When a
    subsequent failure occurs after an external acceptance, the same receipt
    can be recovered and the exact durable acceptance published idempotently.
    If a trusted freshness reread confirms a different equally new or newer
    point, unblock future captures without promoting this archive. Caller-owned
    capture outputs and ciphertext retention are not pruned here.
    Root-controlled trusted directory ancestors are a deployment prerequisite.
    """
    require(len({paths.state, paths.staging, paths.outbox}) == 3, "job directories must be distinct")
    require(all(callable(value) for value in vars(hooks).values()), "all safe job hooks are required")
    with (private_directory(paths.state) as directory, private_directory(paths.staging) as stage_dir,
          private_directory(paths.outbox) as outbox_dir, private_lock(directory)):
        pinned = [os.fstat(fd) for fd in (directory, stage_dir, outbox_dir)]
        require(len({(st.st_dev, st.st_ino) for st in pinned}) == 3, "job directories alias")
        started = now()
        parse_time(started)
        require(hooks.record_attempt(state="started", started_at=started, updated_at=started) is True,
                "backup attempt could not be recorded")
        try:
            item = read_pending(directory)
            if item is None:
                item, ciphertext = new_pending(paths, hooks)
                # Record authoritative ciphertext metadata before sending any bytes.
                write_pending(directory, item)
            else:
                path = output_path(paths.outbox, item.backup_id)
                ciphertext = hooks.reopen(path, item.backup_id, item.size_bytes, item.sha256)
                verify_sealed(item, path, ciphertext)
            require(hooks.verify_release(item.release_id, item.release_manifest_sha256) is True,
                    "release is not externally retained")
            receipt = hooks.transmit(ciphertext)
            require(type(receipt) is bytes and receipt, "missing validated receiver receipt")
            ciphertext.confirm(receipt)
            require(hooks.verify_release(item.release_id, item.release_manifest_sha256) is True,
                    "release became unavailable before acceptance")
            if item.accepted_at is None:
                item = Pending(**(item.fields() | {"accepted_at": now()}))
                write_pending(directory, item)
            published = hooks.publish_usable(**item.fields())
            if published is True:
                result = JobResult("accepted", item)
                state = "succeeded"
            else:
                require(published is False and hooks.is_superseded(
                    backup_id=item.backup_id, snapshot_at=item.snapshot_at,
                ) is True, "usable snapshot was not published; exact replay retained")
                result = JobResult("superseded", item)
                state = "superseded"
            require(hooks.record_attempt(state=state, started_at=started, updated_at=now()) is True,
                    "backup attempt result could not be recorded")
            os.unlink(PENDING_FILE, dir_fd=directory)
            os.fsync(directory)
            return result
        except Exception as exc:
            try:
                require(hooks.record_attempt(state="failed", started_at=started, updated_at=now()) is True,
                        "backup attempt failure could not be recorded")
            except Exception:
                exc.add_note("could not persist job failure; inspect freshness and pending journal")
            raise
