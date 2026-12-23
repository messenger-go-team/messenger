#!/usr/bin/env python3
"""Independent freshness check for locally trusted Tiding backup state.

This module does not authenticate bytes supplied by untrusted callers. Only a
trusted finalizer may write state, after its pinned transport confirmed receipt
and all referenced recovery materials were verified at the destination. A
receiver's raw "stored" receipt or an in-progress attempt is not a usable point.
"""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat


WARNING_AGE = timedelta(hours=18)
CRITICAL_AGE = timedelta(hours=24)
DEFAULT_ATTEMPT_LIMIT = timedelta(hours=2)
CLOCK_TOLERANCE = timedelta(minutes=5)
MAX_RECORD_BYTES = 4096
ACCEPTED = "last-usable.json"
ATTEMPT = "last-attempt.json"
FAILURE = "last-failed-attempt.json"
LOCK = ".freshness.lock"
BACKUP_ID = re.compile(r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{16}")
RELEASE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
DIGEST = re.compile(r"[0-9a-f]{64}")
TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")

ACCEPTED_FIELDS = {
    "version", "state", "backup_id", "snapshot_at", "accepted_at", "size_bytes",
    "sha256", "release_id", "release_manifest_sha256",
}
ATTEMPT_FIELDS = {"version", "state", "started_at", "updated_at"}
STATES = {"started", "failed", "succeeded", "superseded"}


class StateError(ValueError):
    """State is absent, malformed, or not protected for this process."""


def parse_timestamp(value):
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        raise StateError("expected canonical UTC timestamp")
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        raise StateError("invalid UTC timestamp") from None


def canonical_timestamp(value):
    if isinstance(value, datetime):
        if value.utcoffset() != timedelta(0) or value.microsecond:
            raise StateError("require UTC whole seconds")
        value = value.isoformat(timespec="seconds").replace("+00:00", "Z")
    parse_timestamp(value)
    return value


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def validate_snapshot_identity(backup_id, snapshot_at):
    snapshot = parse_timestamp(snapshot_at)
    compact = "%04d%02d%02dT%02d%02d%02dZ" % (
        snapshot.year, snapshot.month, snapshot.day, snapshot.hour, snapshot.minute, snapshot.second
    )
    if not matches(BACKUP_ID, backup_id) or not backup_id.startswith(compact + "-"):
        raise StateError("backup ID does not match snapshot time")
    return snapshot


def validate_accepted(record):
    if type(record) is not dict or set(record) != ACCEPTED_FIELDS:
        raise StateError("invalid usable-point fields")
    if type(record["version"]) is not int or record["version"] != 1 or record["state"] != "usable":
        raise StateError("no complete usable-point status")
    snapshot = validate_snapshot_identity(record["backup_id"], record["snapshot_at"])
    accepted = parse_timestamp(record["accepted_at"])
    if accepted < snapshot:
        raise StateError("acceptance precedes snapshot")
    if type(record["size_bytes"]) is not int or not 1 <= record["size_bytes"] < 2**63:
        raise StateError("invalid ciphertext size")
    if not matches(DIGEST, record["sha256"]) or not matches(DIGEST, record["release_manifest_sha256"]):
        raise StateError("invalid digest")
    if not matches(RELEASE_ID, record["release_id"]):
        raise StateError("invalid release ID")
    return snapshot, accepted


def validate_attempt(record):
    if type(record) is not dict or set(record) != ATTEMPT_FIELDS:
        raise StateError("invalid attempt fields")
    if type(record["version"]) is not int or record["version"] != 1:
        raise StateError("invalid attempt version")
    if not isinstance(record["state"], str) or record["state"] not in STATES:
        raise StateError("invalid attempt state")
    started = parse_timestamp(record["started_at"])
    updated = parse_timestamp(record["updated_at"])
    if updated < started:
        raise StateError("attempt update precedes start")
    return started, updated


def unique_object(items):
    result = {}
    for key, value in items:
        if key in result:
            raise StateError("duplicate state field")
        result[key] = value
    return result


@contextmanager
def private_dir(state_dir):
    path = Path(state_dir)
    if not path.is_absolute():
        raise StateError("state directory must be absolute")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise StateError("state directory is not owner-private")
        yield fd
    finally:
        os.close(fd)


def check_private_file(fd, *, allow_replaced=False):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise StateError("state file is not owner-private")
    if info.st_nlink != 1 and not (allow_replaced and info.st_nlink == 0):
        raise StateError("state file has unexpected links")


def load_state(directory, name, validator):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        check_private_file(stream.fileno(), allow_replaced=True)
        raw = stream.read(MAX_RECORD_BYTES + 1)
    if len(raw) > MAX_RECORD_BYTES:
        raise StateError("state file too large")
    try:
        result = json.loads(raw.decode("ascii"), object_pairs_hook=unique_object)
    except (UnicodeError, ValueError, RecursionError):
        raise StateError("invalid state JSON") from None
    validator(result)
    return result


@contextmanager
def write_lock(directory):
    fd = os.open(
        LOCK, os.O_CREAT | os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW,
        0o600, dir_fd=directory,
    )
    try:
        check_private_file(fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


@contextmanager
def read_lock(directory):
    try:
        fd = os.open(LOCK, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    except FileNotFoundError:
        # A first reader must not create even a lock. Existing durable state
        # can only have been published while this lock name was present.
        yield
        return
    try:
        check_private_file(fd)
        fcntl.flock(fd, fcntl.LOCK_SH)
        yield
    finally:
        os.close(fd)


def store_state(directory, name, record):
    raw = json.dumps(record, sort_keys=True, separators=(",", ":")).encode("ascii") + b"\n"
    if len(raw) > MAX_RECORD_BYTES:
        raise StateError("state file too large")
    temporary = ".freshness-" + secrets.token_hex(16) + ".tmp"
    fd = os.open(
        temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600, dir_fd=directory,
    )
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def publish_usable(
    state_dir, *, backup_id, snapshot_at, accepted_at, size_bytes, sha256,
    release_id, release_manifest_sha256,
):
    """Publish a verified complete point. Never calls a transport or verifier.

    Caller must authenticate its matching stored receipt and verify the
    referenced release material is available before calling. Retention must
    keep the archive and referenced material for the current usable point.
    Return False if a different equally old or older point cannot advance it.
    """
    record = {
        "version": 1, "state": "usable", "backup_id": backup_id,
        "snapshot_at": canonical_timestamp(snapshot_at), "accepted_at": canonical_timestamp(accepted_at),
        "size_bytes": size_bytes, "sha256": sha256, "release_id": release_id,
        "release_manifest_sha256": release_manifest_sha256,
    }
    snapshot, _ = validate_accepted(record)
    with private_dir(state_dir) as directory, write_lock(directory):
        old = load_state(directory, ACCEPTED, validate_accepted)
        if old is not None:
            if old["backup_id"] == backup_id:
                if any(old[key] != value for key, value in record.items() if key != "accepted_at"):
                    raise StateError("same backup ID refers to different materials")
                return True
            if snapshot <= parse_timestamp(old["snapshot_at"]):
                return False
        store_state(directory, ACCEPTED, record)
    return True


def is_superseded(state_dir, *, backup_id, snapshot_at, now=None):
    """Prove a different usable point is at least as fresh as a pending point.

    Use only after the pending ciphertext receipt and its release proof are
    verified by the job. A dangling upload or an unreliable future marker
    cannot authorize disposing of a pending local archive.
    """
    snapshot = validate_snapshot_identity(backup_id, canonical_timestamp(snapshot_at))
    if now is None:
        now = datetime.now(timezone.utc)
    if not isinstance(now, datetime) or now.utcoffset() != timedelta(0):
        raise StateError("monitor clock must be UTC")
    with private_dir(state_dir) as directory, read_lock(directory):
        current = load_state(directory, ACCEPTED, validate_accepted)
    if current is None or current["backup_id"] == backup_id:
        return False
    current_snapshot, accepted = validate_accepted(current)
    return current_snapshot >= snapshot and accepted - now <= CLOCK_TOLERANCE


def record_attempt(state_dir, *, state, started_at, updated_at):
    """Write telemetry without changing the last usable point.

    The caller serializes complete attempts (start through terminal status)
    under its external job lock so terminal writes cannot arrive out of order.
    """
    record = {
        "version": 1, "state": state,
        "started_at": canonical_timestamp(started_at), "updated_at": canonical_timestamp(updated_at),
    }
    started, updated = validate_attempt(record)
    with private_dir(state_dir) as directory, write_lock(directory):
        old = load_state(directory, ATTEMPT, validate_attempt)
        if old is not None:
            previous_start, previous_update = validate_attempt(old)
            if started < previous_start or updated < previous_update:
                return False
            if started == previous_start:
                if old == record:
                    return True
                if old["state"] != "started":
                    # With second-resolution UTC, a serialized retry may
                    # start in the very same second a quick attempt ended.
                    same_second_retry = state == "started" and started == updated == previous_update
                    if not same_second_retry:
                        return False
        if state == "failed":
            # The independent timer can report a failed attempt even if a
            # subsequent retry succeeds before its next poll.
            store_state(directory, FAILURE, record)
        store_state(directory, ATTEMPT, record)
    return True


def evaluate(usable, attempt, *, now, attempt_limit=DEFAULT_ATTEMPT_LIMIT):
    """Pure check; timestamps treat any large future skew as cannot-verify."""
    if not isinstance(now, datetime) or now.utcoffset() != timedelta(0):
        raise StateError("monitor clock must be UTC")
    if not isinstance(attempt_limit, timedelta) or not timedelta(0) < attempt_limit < WARNING_AGE:
        raise StateError("attempt limit must be positive and below warning age")
    findings = []
    level = 0

    def add(severity, finding):
        nonlocal level
        level = max(level, severity)
        findings.append(finding)

    snapshot = accepted = age = None
    if usable is None:
        add(2, "no-usable-point")
    else:
        snapshot, accepted = validate_accepted(usable)
        skew = max(snapshot, accepted) - now
        if skew > CLOCK_TOLERANCE:
            add(2, "usable-clock-skew")
        elif skew > timedelta(0):
            add(1, "usable-clock-skew")
        age = max(timedelta(0), now - snapshot)
        if age >= CRITICAL_AGE:
            add(2, "point-too-old")
        elif age >= WARNING_AGE:
            add(1, "point-aging")
    if attempt is None:
        add(1, "no-attempt-telemetry")
    else:
        started, updated = validate_attempt(attempt)
        skew = updated - now
        if skew > CLOCK_TOLERANCE:
            add(2, "attempt-clock-skew")
        elif skew > timedelta(0):
            add(1, "attempt-clock-skew")
        current_attempt = accepted is None or updated >= accepted
        if current_attempt and attempt["state"] == "failed":
            add(1, "latest-attempt-failed")
        elif current_attempt and attempt["state"] == "started" and now - started >= attempt_limit:
            add(1, "latest-attempt-stalled")
        elif attempt["state"] == "succeeded" and (accepted is None or started > accepted):
            add(1, "success-without-usable-point")

    return level, {
        "severity": ("ok", "warning", "critical")[level],
        "findings": findings,
        "snapshot_at": usable["snapshot_at"] if snapshot is not None else None,
        "age_seconds": int(age.total_seconds()) if age is not None else None,
    }


def read_monitor_status(state_dir):
    with private_dir(state_dir) as directory, read_lock(directory):
        usable = load_state(directory, ACCEPTED, validate_accepted)
        attempt = load_state(directory, ATTEMPT, validate_attempt)
        failure = load_state(directory, FAILURE, validate_attempt)
        if failure is not None and failure["state"] != "failed":
            raise StateError("invalid failure journal")
    return usable, attempt, failure


def read_status(state_dir):
    with private_dir(state_dir) as directory, read_lock(directory):
        usable = load_state(directory, ACCEPTED, validate_accepted)
        attempt = load_state(directory, ATTEMPT, validate_attempt)
    return usable, attempt


def check(state_dir, *, now, attempt_limit=DEFAULT_ATTEMPT_LIMIT):
    usable, attempt = read_status(state_dir)
    return evaluate(usable, attempt, now=now, attempt_limit=attempt_limit)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_subparsers(dest="action", required=True)
    check_command = action.add_parser("check", help="Read status without writing state.")
    check_command.add_argument("--state-dir", required=True)
    check_command.add_argument("--attempt-limit-seconds", type=int, default=7200)
    args = parser.parse_args()
    try:
        level, result = check(
            args.state_dir, now=datetime.now(timezone.utc),
            attempt_limit=timedelta(seconds=args.attempt_limit_seconds),
        )
    except (OSError, StateError, OverflowError):
        # Do not leak local paths or details from malformed state into alerts.
        level, result = 2, {"severity": "critical", "findings": ["untrusted-or-invalid-monitor-state"]}
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return level


if __name__ == "__main__":
    raise SystemExit(main())
