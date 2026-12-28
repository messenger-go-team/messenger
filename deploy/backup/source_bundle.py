#!/usr/bin/env python3
"""Validate a capture pair and prepare its deterministic #287 tar stream.

The production caller writes the tar directly to age. The standalone command
writes plaintext only for isolated offline use on approved protected storage.
"""

import argparse
import contextlib
import datetime
import gzip
import hashlib
import io
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import stat
import subprocess
import sys
import tarfile
import zlib

CHUNK = 1024 * 1024
META_LIMIT = 64 * 1024
PG_RESTORE_TIMEOUT = 1800
# USTAR cannot represent individual payloads of 8 GiB or more.
OUTER_ARCHIVE_FORMAT = tarfile.PAX_FORMAT
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
BACKUP_ID = re.compile(r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}")
SNAPSHOT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
RELEASE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
PG_VERSION = re.compile(r"[1-9][0-9]{0,2}(?:\.[0-9]{1,4}){0,2}")
CONFIG_PATH = re.compile(r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:conf|yaml|yml|toml|json)")


class BundleError(ValueError):
    """Validation failed; no plaintext point was accepted."""


def require(condition, message):
    if not condition:
        raise BundleError(message)


def exact(value, *fields):
    require(type(value) is dict and set(value) == set(fields), "unexpected metadata fields")


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def unique_object(items):
    result = {}
    for key, value in items:
        require(key not in result, "duplicate metadata field")
        result[key] = value
    return result


@contextlib.contextmanager
def private_directory(path):
    # Ancestors are the operator's trusted scratch workspace. Pin the
    # immediate containing directory; reject links at it and at the input.
    require(".." not in Path(path).parts, "parent directory traversal is not allowed")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        require(st.st_uid == os.geteuid() and not (st.st_mode & 0o077),
                "plaintext directories must be private and user-owned")
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def regular_file(path):
    path = Path(path)
    with private_directory(path.parent) as directory:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            require(stat.S_ISREG(st.st_mode), "input is not a regular file")
            require(st.st_uid == os.geteuid() and not (st.st_mode & 0o077),
                    "plaintext inputs must be private and user-owned")
            yield f


def load_metadata(path):
    with regular_file(path) as f:
        raw = f.read(META_LIMIT + 1)
    require(len(raw) <= META_LIMIT, "metadata is too large")
    try:
        meta = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        raise BundleError("invalid metadata JSON") from None
    exact(meta, "backup_id", "snapshot_at", "app_sha", "config_sha", "runtime",
          "release", "config_checksums")
    require(matches(BACKUP_ID, meta["backup_id"]), "invalid backup ID")
    require(matches(SNAPSHOT, meta["snapshot_at"]), "invalid snapshot timestamp")
    try:
        snapshot = datetime.datetime.strptime(meta["snapshot_at"], "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        raise BundleError("invalid snapshot timestamp") from None
    require(meta["backup_id"].split("-")[0] == snapshot.strftime("%Y%m%dT%H%M%SZ"),
            "backup ID timestamp differs from snapshot")
    require(all(matches(SHA, meta[key]) for key in ("app_sha", "config_sha")),
            "app and config revisions must be full SHA values")
    runtime = meta["runtime"]
    exact(runtime, "postgres_version", "auth_schema", "history_schema", "component_shas")
    require(matches(PG_VERSION, runtime["postgres_version"]), "invalid PostgreSQL version")
    require(all(type(runtime[key]) is int and 1 <= runtime[key] <= 999999
                for key in ("auth_schema", "history_schema")), "invalid schema version")
    components = runtime["component_shas"]
    exact(components, "auth", "history", "chat", "web")
    chat = components["chat"]
    require(type(chat) is list and 1 <= len(chat) <= 16, "invalid Chat replica inventory")
    installed = [components["auth"], components["history"], components["web"], *chat]
    require(all(matches(SHA, sha) and sha == meta["app_sha"] for sha in installed),
            "runtime components do not match the recorded application release")
    release = meta["release"]
    exact(release, "id", "manifest_sha256")
    require(matches(RELEASE_ID, release["id"]) and matches(DIGEST, release["manifest_sha256"]),
            "invalid release reference")
    configs = meta["config_checksums"]
    require(type(configs) is dict and 1 <= len(configs) <= 128, "invalid configuration inventory")
    for path, digest in configs.items():
        require(len(path) <= 240 and matches(CONFIG_PATH, path) and matches(DIGEST, digest),
                "invalid configuration hash reference")
    return meta


def validate_attachments(f):
    entries = {}
    required_dirs = set()
    try:
        with gzip.GzipFile(fileobj=f) as uncompressed:
            with tarfile.open(fileobj=uncompressed, mode="r:") as archive:
                for member in archive:
                    path = PurePosixPath(member.name)
                    acceptable = (member.isdir() or member.type in (tarfile.REGTYPE, tarfile.AREGTYPE))
                    require(
                        acceptable and not path.is_absolute() and ".." not in path.parts
                        and "\\" not in member.name and (path.parts or member.isdir()),
                        "invalid attachment archive entry",
                    )
                    require(path not in entries, "duplicate attachment archive entry")
                    require(
                        not any(parent in entries and not entries[parent] for parent in path.parents)
                        and (member.isdir() or path not in required_dirs),
                        "attachment archive treats a file as a directory",
                    )
                    required_dirs.update(path.parents)
                    entries[path] = member.isdir()
                end_offset = archive.offset
            uncompressed.seek(end_offset)
            require(uncompressed.read(1024) == bytes(1024), "missing tar end marker")
            while chunk := uncompressed.read(CHUNK):
                require(not any(chunk), "unexpected data after attachment tar end marker")
    except (EOFError, OSError, tarfile.TarError, ValueError, zlib.error) as exc:
        if isinstance(exc, BundleError):
            raise
        raise BundleError("invalid gzip tar attachment archive") from None
    f.seek(0)


def fingerprint(f):
    st = os.fstat(f.fileno())
    return st.st_size, st.st_mtime_ns, st.st_ctime_ns


class HashingReader:
    def __init__(self, source):
        self.source = source
        self.sha256 = hashlib.sha256()

    def read(self, size):
        chunk = self.source.read(size)
        self.sha256.update(chunk)
        return chunk


def info(name, size):
    entry = tarfile.TarInfo(name)
    entry.mode = 0o600
    entry.size = size
    return entry


def payload(archive, name, f, initial):
    reader = HashingReader(f)
    archive.addfile(info(name, initial[0]), reader)
    require(fingerprint(f) == initial, "input changed during packaging")
    return {"size_bytes": initial[0], "sha256": reader.sha256.hexdigest()}


def validate_dump(db, *, pg_restore, timeout_seconds):
    require(type(timeout_seconds) in (int, float) and math.isfinite(timeout_seconds)
            and timeout_seconds > 0, "invalid pg_restore deadline")
    require(db.read(5) == b"PGDMP", "missing PostgreSQL custom-format header")
    fd = db.fileno()
    # Open the pinned inode but use an independent offset. --list only checks
    # the TOC, not compressed table data. Generate the complete SQL script to
    # /dev/null without a database connection or writing plaintext elsewhere.
    # Do not log pg_restore errors that could include private object names.
    try:
        result = subprocess.run(
            [pg_restore, "--exit-on-error", "--file=/dev/null", f"/proc/self/fd/{fd}"],
            pass_fds=(fd,), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=timeout_seconds, check=False,
        )
    except subprocess.TimeoutExpired:
        raise BundleError("PostgreSQL dump validation exceeded its deadline") from None
    except OSError:
        raise BundleError("PostgreSQL pg_restore could not be started") from None
    require(result.returncode == 0, "PostgreSQL custom-format archive could not be read completely")
    db.seek(0)


@contextlib.contextmanager
def prepare_bundle(metadata, dump, attachments, *, pg_restore="pg_restore",
                   validation_timeout_seconds=PG_RESTORE_TIMEOUT):
    """Validate before opening the age pipe and hold the exact inputs open."""
    meta = load_metadata(metadata)
    with regular_file(dump) as db, regular_file(attachments) as files:
        db_pre, files_pre = fingerprint(db), fingerprint(files)
        validate_dump(db, pg_restore=pg_restore, timeout_seconds=validation_timeout_seconds)
        require(fingerprint(db) == db_pre, "database input changed during validation")
        validate_attachments(files)
        require(fingerprint(files) == files_pre, "attachment input changed during validation")

        def write(target):
            with tarfile.open(fileobj=target, mode="w|", format=OUTER_ARCHIVE_FORMAT) as archive:
                entries = {
                    "postgres.dump": payload(archive, "postgres.dump", db, db_pre),
                    "attachments.tar.gz": payload(archive, "attachments.tar.gz", files, files_pre),
                }
                manifest = {"version": 1, **meta, "payloads": entries}
                data = (json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n").encode()
                archive.addfile(info("manifest.json", len(data)), io.BytesIO(data))
            return manifest

        yield write


def build(metadata, dump, attachments, output, *, pg_restore="pg_restore",
          validation_timeout_seconds=PG_RESTORE_TIMEOUT):
    """Offline-only atomic plaintext export; never used by the source job."""
    output = Path(output)
    with contextlib.ExitStack() as stack:
        write = stack.enter_context(prepare_bundle(
            metadata, dump, attachments, pg_restore=pg_restore,
            validation_timeout_seconds=validation_timeout_seconds,
        ))
        directory = stack.enter_context(private_directory(output.parent))
        # Dirfd-relative creation and atomic publication; hard-link does not overwrite.
        temp_name = ".source-bundle-" + secrets.token_hex(16)
        os.mkdir(temp_name, mode=0o700, dir_fd=directory)
        stack.callback(os.rmdir, temp_name, dir_fd=directory)
        private = os.open(temp_name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
        stack.callback(os.close, private)
        fd = os.open("plain.tar", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=private)
        stack.callback(os.unlink, "plain.tar", dir_fd=private)
        with os.fdopen(fd, "wb") as target:
            manifest = write(target)
            target.flush()
            os.fsync(target.fileno())
        os.link("plain.tar", output.name, src_dir_fd=private, dst_dir_fd=directory,
                follow_symlinks=False)
        os.fsync(directory)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--metadata", required=True, help="Closed UTF-8 snapshot metadata JSON.")
    parser.add_argument("--dump", required=True, help="Private PostgreSQL custom-format dump.")
    parser.add_argument("--attachments", required=True, help="Private gzip tar of the attachment volume.")
    parser.add_argument("--output", required=True, help="New plaintext tar path in a private directory.")
    parser.add_argument("--pg-restore", default="pg_restore", help="Trusted local pg_restore executable.")
    parser.add_argument("--validation-timeout-seconds", type=float, default=PG_RESTORE_TIMEOUT)
    args = parser.parse_args()
    try:
        build(args.metadata, args.dump, args.attachments, args.output, pg_restore=args.pg_restore,
              validation_timeout_seconds=args.validation_timeout_seconds)
    except (BundleError, OSError, tarfile.TarError) as exc:
        print(f"source bundle rejected: {exc if isinstance(exc, BundleError) else type(exc).__name__}",
              file=sys.stderr)
        return 1
    print("Private plaintext bundle prepared; encrypt before transfer.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
