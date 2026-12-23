"""Receiver-owned restore-point finalization, release proofs and retention."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat

import freshness


ARCHIVE = ".tar.age"
SIDECAR = ".usable.json"
RELEASE_MANIFEST = "manifest.json"
REQUIRED_ARTIFACTS = {"web", "release", "source", "images", "config", "operations"}
ARTIFACT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
GIT_SHA = re.compile(r"[0-9a-f]{40}")
DOCKER_ID = re.compile(r"sha256:[0-9a-f]{64}")
CONFIG_NAME = re.compile(r"[A-Za-z0-9_./-]{1,200}")
RELEASE_IMAGES = {"auth", "history", "chat", "postgres", "redis", "ingress"}
MANIFEST_LIMIT = 128 * 1024
RETENTION = timedelta(days=14)
INTEGRITY = "last-integrity-audit.json"
AGE_PREFIX = b"age-encryption.org/v1\n"


class ReceiverStateError(ValueError):
    """No usable point can be claimed from this input."""


def now_utc():
    return datetime.now(timezone.utc).replace(microsecond=0)


@contextmanager
def directory_fd(path, *, owned=True):
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts or path.resolve(strict=True) != path:
        raise ReceiverStateError("expected canonical absolute directory")
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        info = os.fstat(fd)
        owners = (os.geteuid(),) if owned else (0, os.geteuid())
        if info.st_uid not in owners or info.st_mode & 0o022:
            raise ReceiverStateError("untrusted directory ownership or permissions")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def protected_read(directory, name, *, owned=True):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        owners = (os.geteuid(),) if owned else (0, os.geteuid())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid not in owners or info.st_mode & 0o027
                or info.st_nlink != 1):
            raise ReceiverStateError("untrusted archive, manifest, or artifact")
        yield stream, info


@contextmanager
def receiver_lock(directory):
    fd = os.open(".receive.lock", os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDWR,
                 0o600, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077
                or info.st_nlink != 1):
            raise ReceiverStateError("untrusted receiver lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A writer can die after durable link(2) of a ciphertext and
        # before unlink(2) of its staging name. No writer holds this lock.
        cleaned = False
        for name in os.listdir(directory):
            if name == ".receive.part" or re.fullmatch(r"\.receiver-[0-9a-f]{32}\.part", name):
                os.unlink(name, dir_fd=directory)
                cleaned = True
        if cleaned:
            os.fsync(directory)
        yield
    finally:
        os.close(fd)


def read_json(raw, max_size):
    if len(raw) > max_size:
        raise ReceiverStateError("metadata exceeds size limit")
    try:
        return json.loads(raw.decode("ascii"), object_pairs_hook=freshness.unique_object)
    except (UnicodeError, ValueError, RecursionError):
        raise ReceiverStateError("invalid or duplicate metadata") from None


def write_immutable_json(directory, name, record):
    raw = json.dumps(record, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii") + b"\n"
    if len(raw) > freshness.MAX_RECORD_BYTES:
        raise ReceiverStateError("metadata exceeds size limit")
    temporary = ".receiver-" + secrets.token_hex(16) + ".part"
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fchmod(stream.fileno(), 0o640)
            os.fsync(stream.fileno())
        # The receiver lock serializes all sidecar writers. Use an atomic
        # rename after confirming absence; unlike hardlink/unlink this leaves
        # no two-link final file if the process dies between those steps.
        try:
            os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            os.rename(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        else:
            raise ReceiverStateError("finalized metadata already exists")
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def decode_release_manifest(raw, release_id, digest):
    if (len(raw) > MANIFEST_LIMIT or not freshness.matches(freshness.RELEASE_ID, release_id)
            or not freshness.matches(freshness.DIGEST, digest) or hashlib.sha256(raw).hexdigest() != digest):
        raise ReceiverStateError("release manifest identity mismatch")
    manifest = read_json(raw, MANIFEST_LIMIT)
    if (type(manifest) is not dict or set(manifest) != {
            "version", "release_id", "app_sha", "config_sha", "images", "config_checksums", "schemas", "artifacts"
        } or type(manifest["version"]) is not int or manifest["version"] != 1
            or manifest["release_id"] != release_id
            or not all(freshness.matches(GIT_SHA, manifest[key]) for key in ("app_sha", "config_sha"))):
        raise ReceiverStateError("invalid release manifest")
    images = manifest["images"]
    if (type(images) is not dict or set(images) != RELEASE_IMAGES
            or not all(freshness.matches(DOCKER_ID, value) for value in images.values())):
        raise ReceiverStateError("invalid release runtime image IDs")
    schemas = manifest["schemas"]
    if (type(schemas) is not dict or set(schemas) != {"auth", "history"}
            or any(type(value) is not int or not 1 <= value < 2**31 for value in schemas.values())):
        raise ReceiverStateError("invalid release schema versions")
    config = manifest["config_checksums"]
    if (type(config) is not dict or not 1 <= len(config) <= 128 or any(
        not freshness.matches(CONFIG_NAME, name)
        or any(part in {"", ".", ".."} for part in name.split("/"))
        or re.search(r"secret|private|\.env|\.key|keyring", name, re.IGNORECASE)
        or not freshness.matches(freshness.DIGEST, value) for name, value in config.items()
    )):
        raise ReceiverStateError("invalid release configuration checksums")
    return manifest


def verify_release(root, release_id, digest, *, full=True):
    """Read an operator-enrolled, out-of-band release manifest and its assets."""
    if not freshness.matches(freshness.RELEASE_ID, release_id) or not freshness.matches(freshness.DIGEST, digest):
        raise ReceiverStateError("invalid release reference")
    try:
        with directory_fd(root, owned=False), directory_fd(Path(root) / release_id, owned=False) as directory:
            with protected_read(directory, RELEASE_MANIFEST, owned=False) as (stream, _):
                raw = stream.read(MANIFEST_LIMIT + 1)
            if len(raw) > MANIFEST_LIMIT or hashlib.sha256(raw).hexdigest() != digest:
                return False
            manifest = decode_release_manifest(raw, release_id, digest)
            assets = manifest["artifacts"]
            if type(assets) is not dict or set(assets) != REQUIRED_ARTIFACTS:
                raise ReceiverStateError("incomplete release artifacts")
            seen = set()
            for item in assets.values():
                if type(item) is not dict or set(item) != {"file", "size_bytes", "sha256"}:
                    raise ReceiverStateError("invalid release artifact metadata")
                name, size, checksum = item["file"], item["size_bytes"], item["sha256"]
                if (not freshness.matches(ARTIFACT_NAME, name) or name == RELEASE_MANIFEST or name in seen
                        or type(size) is not int or not 1 <= size < 2**63
                        or not freshness.matches(freshness.DIGEST, checksum)):
                    raise ReceiverStateError("invalid release artifact identity")
                seen.add(name)
                with protected_read(directory, name, owned=False) as (stream, info):
                    if info.st_size != size:
                        return False
                    if full and hashlib.file_digest(stream, "sha256").hexdigest() != checksum:
                        return False
    except FileNotFoundError:
        return False
    return True


def validate_sidecar(record, backup_id):
    if type(record) is not dict or set(record) != freshness.ACCEPTED_FIELDS | {"pre_migration"}:
        raise ReceiverStateError("invalid finalized point")
    if type(record["pre_migration"]) is not bool or record["backup_id"] != backup_id:
        raise ReceiverStateError("invalid finalized point identity")
    publication = {key: value for key, value in record.items() if key != "pre_migration"}
    return freshness.validate_accepted(publication)


def read_sidecar(directory, backup_id):
    if not freshness.matches(freshness.BACKUP_ID, backup_id):
        raise ReceiverStateError("invalid backup ID")
    with protected_read(directory, backup_id + SIDECAR) as (stream, _):
        record = read_json(stream.read(freshness.MAX_RECORD_BYTES + 1), freshness.MAX_RECORD_BYTES)
    validate_sidecar(record, backup_id)
    return record


def archive_matches(directory, record, *, full=True):
    with protected_read(directory, record["backup_id"] + ARCHIVE) as (stream, info):
        if info.st_size != record["size_bytes"] or stream.read(len(AGE_PREFIX)) != AGE_PREFIX:
            return False
        if not full:
            return True
        stream.seek(0)
        return hashlib.file_digest(stream, "sha256").hexdigest() == record["sha256"]


def finalize(storage, state, releases, fields, *, max_bytes, now=None):
    """Publish only a checked stored archive with a verified release; exact retry is safe."""
    expected = freshness.ACCEPTED_FIELDS - {"state", "version"} | {"pre_migration"}
    if type(fields) is not dict or set(fields) != expected:
        raise ReceiverStateError("unexpected finalization fields")
    backup_id = fields["backup_id"]
    now = now or now_utc()
    submitted = {**fields, "state": "usable", "version": 1}
    snapshot, accepted = validate_sidecar(submitted, backup_id)
    if (submitted["size_bytes"] > max_bytes or snapshot > now + freshness.CLOCK_TOLERANCE
            or accepted > now + freshness.CLOCK_TOLERANCE):
        raise ReceiverStateError("finalized point timestamp or size out of bounds")
    if not verify_release(releases, fields["release_id"], fields["release_manifest_sha256"]):
        raise ReceiverStateError("release is absent, incomplete, or altered")
    record = {**submitted, "accepted_at": freshness.canonical_timestamp(max(now, snapshot))}
    with directory_fd(storage) as directory, receiver_lock(directory):
        if not archive_matches(directory, record):
            raise ReceiverStateError("stored archive no longer matches")
        try:
            old = read_sidecar(directory, backup_id)
        except FileNotFoundError:
            write_immutable_json(directory, backup_id + SIDECAR, record)
        else:
            if any(old[key] != value for key, value in record.items() if key != "accepted_at"):
                raise ReceiverStateError("backup ID already finalized with other metadata")
            record = old
        # Publication may be a retry after the previous writer renamed the
        # sidecar but died before syncing its parent directory. Commit the
        # sidecar directory unconditionally before publishing usable state in
        # a different directory.
        os.fsync(directory)
        return freshness.publish_usable(state, **{
            key: value for key, value in record.items() if key not in {"version", "state", "pre_migration"}
        })


def audit_current(storage, releases, usable, *, full=False):
    """Check that the previously published point has not lost needed files."""
    if usable is None:
        return True
    try:
        with directory_fd(storage) as directory:
            record = read_sidecar(directory, usable["backup_id"])
            if any(record[key] != value for key, value in usable.items()):
                return False
            return archive_matches(directory, record, full=full) and verify_release(
                releases, record["release_id"], record["release_manifest_sha256"], full=full,
            )
    except (OSError, ValueError):
        return False


def validate_integrity(record):
    if (type(record) is not dict or set(record) != {"version", "backup_id", "checked_at", "valid"}
            or type(record["version"]) is not int or record["version"] != 1
            or not freshness.matches(freshness.BACKUP_ID, record["backup_id"])
            or type(record["valid"]) is not bool):
        raise ReceiverStateError("invalid integrity audit record")
    freshness.parse_timestamp(record["checked_at"])


def read_integrity(state):
    with freshness.private_dir(state) as directory, freshness.read_lock(directory):
        return freshness.load_state(directory, INTEGRITY, validate_integrity)


def record_integrity(state, usable, valid, *, now):
    record = {"version": 1, "backup_id": usable["backup_id"],
              "checked_at": freshness.canonical_timestamp(now.replace(microsecond=0)), "valid": valid}
    validate_integrity(record)
    with freshness.private_dir(state) as directory, freshness.write_lock(directory):
        freshness.store_state(directory, INTEGRITY, record)


def old_enough(stamp, now):
    return now - stamp >= RETENTION


def retention(storage, state, releases, *, now=None, apply=False):
    """Retain the newest usable point and all pre-migration points, fail closed."""
    now = now or now_utc()
    with directory_fd(storage) as directory, receiver_lock(directory):
        usable, _ = freshness.read_status(state)
        if usable is not None:
            valid = audit_current(storage, releases, usable, full=True)
            record_integrity(state, usable, valid, now=now)
            if not valid:
                raise ReceiverStateError("latest usable point is missing or damaged; retention stopped")
        names = set(os.listdir(directory))
        expired = []
        sidecars = {}
        for file in names:
            if not file.endswith(SIDECAR):
                continue
            backup_id = file[:-len(SIDECAR)]
            if freshness.matches(freshness.BACKUP_ID, backup_id) and backup_id + ARCHIVE in names:
                record = read_sidecar(directory, backup_id)
                sidecars[backup_id] = record
            elif freshness.matches(freshness.BACKUP_ID, backup_id):
                # Deletion can crash between removing the sidecar and archive.
                # Remove the sidecar first, so any remaining sidecar without an
                # archive is damage from outside this routine.
                raise ReceiverStateError("a finalized point lost its ciphertext; retention stopped")
        if sidecars and usable is None:
            raise ReceiverStateError("freshness pointer absent; retention stopped")
        newest = max(sidecars.values(), key=lambda row: (row["snapshot_at"], row["backup_id"]), default=None)
        for backup_id, record in sidecars.items():
            if (record is newest or (usable is not None and backup_id == usable["backup_id"])
                    or record["pre_migration"]):
                continue
            # The 14-day storage obligation starts on the receiver's
            # authoritative acceptance, independently of source snapshot age.
            if old_enough(freshness.parse_timestamp(record["accepted_at"]), now):
                expired.append((backup_id, True))
        # Unfinalized uploads cannot advance freshness. Their retention age is
        # based on receiver arrival, not a sender-supplied snapshot timestamp.
        for file in names:
            if not file.endswith(ARCHIVE):
                continue
            backup_id = file[:-len(ARCHIVE)]
            if not freshness.matches(freshness.BACKUP_ID, backup_id) or backup_id in sidecars:
                continue
            try:
                with protected_read(directory, file) as (_, info):
                    arrived = datetime.fromtimestamp(info.st_mtime, timezone.utc)
            except ValueError:
                raise ReceiverStateError("untrusted unfinalized upload") from None
            if old_enough(arrived, now):
                expired.append((backup_id, False))
        if apply:
            for backup_id, finalized in sorted(expired):
                if finalized:
                    os.unlink(backup_id + SIDECAR, dir_fd=directory)
                    os.fsync(directory)
                os.unlink(backup_id + ARCHIVE, dir_fd=directory)
                os.fsync(directory)
        # Release GC is deliberately not automatic. Referenced material must
        # never be discarded just because a new point is published.
        return [backup_id for backup_id, _ in sorted(expired)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--release-dir", type=Path, required=True)
    parser.add_argument("--apply", action="store_true", help="Delete candidates. Default: dry run.")
    args = parser.parse_args()
    try:
        expired = retention(args.directory, args.state_dir, args.release_dir, apply=args.apply)
    except (OSError, ValueError):
        parser.exit(1, "receiver retention failed; no further removals attempted\n")
    print(json.dumps({"applied": args.apply, "expired": expired}, sort_keys=True))


if __name__ == "__main__":
    main()
