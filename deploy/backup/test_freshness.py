from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import freshness as f


BASE = datetime(2026, 12, 21, 12, 0, 0, tzinfo=timezone.utc)


def backup_id(snapshot, suffix="1234567890abcdef"):
    return snapshot.strftime("%Y%m%dT%H%M%SZ") + "-" + suffix


def accepted_fields(snapshot=BASE, accepted=None, suffix="1234567890abcdef"):
    return {
        "backup_id": backup_id(snapshot, suffix),
        "snapshot_at": snapshot,
        "accepted_at": accepted or snapshot + timedelta(minutes=10),
        "size_bytes": 100,
        "sha256": "a" * 64,
        "release_id": "release-1",
        "release_manifest_sha256": "b" * 64,
    }


class FreshnessTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def publish(self, **fields):
        return f.publish_usable(self.directory, **(accepted_fields() | fields))

    def attempt(self, state="succeeded", started=BASE, updated=None):
        return f.record_attempt(
            self.directory, state=state, started_at=started, updated_at=updated or started + timedelta(minutes=10)
        )

    def status(self, now):
        return f.check(self.directory, now=now)

    def test_exact_snapshot_thresholds_not_acceptance_age(self):
        self.publish(accepted_at=BASE + timedelta(hours=5))
        self.attempt(updated=BASE + timedelta(hours=5))
        for delta, expected in (
            (timedelta(hours=17, minutes=59, seconds=59), 0),
            (timedelta(hours=18), 1),
            (timedelta(hours=23, minutes=59, seconds=59), 1),
            (timedelta(hours=24), 2),
        ):
            with self.subTest(delta=delta):
                level, result = self.status(BASE + delta)
                self.assertEqual(level, expected)
                self.assertEqual(result["age_seconds"], int(delta.total_seconds()))

    def test_missing_and_partial_are_never_usable(self):
        self.assertIn("no-usable-point", self.status(BASE)[1]["findings"])
        self.attempt("started", updated=BASE)
        level, result = self.status(BASE + timedelta(minutes=2))
        self.assertEqual(level, 2)
        self.assertIsNone(result["snapshot_at"])
        self.attempt("failed")
        self.assertIn("latest-attempt-failed", self.status(BASE + timedelta(minutes=20))[1]["findings"])
        self.assertFalse((self.directory / f.ACCEPTED).exists())

    def test_failure_after_good_point_warns_without_erasing_it(self):
        self.publish()
        self.attempt()
        self.attempt("failed", BASE + timedelta(hours=1))
        level, result = self.status(BASE + timedelta(hours=2))
        self.assertEqual(level, 1)
        self.assertEqual(result["findings"], ["latest-attempt-failed"])
        self.assertEqual(result["age_seconds"], 7200)
        self.assertEqual(self.status(BASE + timedelta(hours=24))[0], 2)

    def test_known_attempt_must_finish_and_claimed_success_needs_marker(self):
        self.publish()
        self.attempt()
        next_time = BASE + timedelta(hours=1)
        self.attempt("started", next_time, next_time)
        level, result = self.status(next_time + timedelta(hours=2))
        self.assertEqual(level, 1)
        self.assertIn("latest-attempt-stalled", result["findings"])
        self.attempt("succeeded", next_time)
        self.assertIn("success-without-usable-point", self.status(next_time + timedelta(hours=2))[1]["findings"])

    def test_recent_missing_telemetry_warns_even_when_copy_is_fresh(self):
        self.publish()
        result = self.status(BASE + timedelta(hours=1))
        self.assertEqual(result[0], 1)
        self.assertEqual(result[1]["findings"], ["no-attempt-telemetry"])

    def test_skew_warns_at_small_offset_and_fails_closed_at_large_offset(self):
        self.publish()
        self.attempt()
        self.assertIn("usable-clock-skew", self.status(BASE + timedelta(minutes=7))[1]["findings"])
        self.assertEqual(self.status(BASE + timedelta(minutes=7))[0], 1)
        self.assertEqual(self.status(BASE)[0], 2)
        self.assertEqual(self.status(BASE + timedelta(minutes=11))[0], 0)

    def test_only_newer_usable_point_can_advance(self):
        self.assertTrue(self.publish())
        status = self.directory / f.ACCEPTED
        data = status.read_bytes()
        original = status.stat()
        self.assertTrue(self.publish(accepted_at=BASE + timedelta(hours=1)))
        self.assertEqual(status.read_bytes(), data)
        self.assertEqual(status.stat().st_ino, original.st_ino)
        self.assertEqual(status.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(f.StateError):
            self.publish(sha256="c" * 64)
        self.assertEqual(status.read_bytes(), data)
        self.assertFalse(f.publish_usable(self.directory, **accepted_fields(BASE - timedelta(hours=1))))
        self.assertFalse(f.publish_usable(self.directory, **accepted_fields(BASE, suffix="a" * 16)))
        later = BASE + timedelta(hours=1)
        self.assertTrue(f.publish_usable(self.directory, **accepted_fields(later)))
        self.assertEqual(json.loads(status.read_text())["backup_id"], backup_id(later))

    def test_superseded_proof_only_uses_a_different_valid_usable_point(self):
        older = BASE - timedelta(hours=1)
        verification = BASE + timedelta(minutes=20)
        self.assertFalse(f.is_superseded(
            self.directory, backup_id=backup_id(older), snapshot_at=older, now=verification))
        self.publish()
        for snapshot, suffix, expected in (
            (older, "1234567890abcdef", True),
            (BASE, "a" * 16, True),
            (BASE, "1234567890abcdef", False),
            (BASE + timedelta(hours=1), "1234567890abcdef", False),
        ):
            with self.subTest(snapshot=snapshot, suffix=suffix):
                self.assertEqual(f.is_superseded(
                    self.directory, backup_id=backup_id(snapshot, suffix), snapshot_at=snapshot,
                    now=verification), expected)
        self.assertFalse(f.is_superseded(
            self.directory, backup_id=backup_id(older), snapshot_at=older, now=BASE))
        with self.assertRaises(f.StateError):
            f.is_superseded(self.directory, backup_id=backup_id(older), snapshot_at=BASE, now=verification)

    def test_superseded_attempt_is_terminal_but_not_failed_or_success_claim(self):
        self.publish()
        later = BASE + timedelta(minutes=20)
        self.attempt("started", later, later)
        self.assertTrue(self.attempt("superseded", later, later + timedelta(seconds=2)))
        level, result = self.status(later + timedelta(seconds=3))
        self.assertEqual(level, 0)
        self.assertEqual(result["findings"], [])
        self.assertEqual(result["snapshot_at"], "2026-12-21T12:00:00Z")

    def test_older_attempt_and_terminal_rollback_do_not_replace_new_state(self):
        self.attempt("started", BASE, BASE)
        self.attempt("failed")
        self.assertFalse(self.attempt("started", BASE, BASE + timedelta(minutes=11)))
        self.assertFalse(self.attempt("succeeded", BASE - timedelta(hours=1)))
        self.assertEqual(json.loads((self.directory / f.ATTEMPT).read_text())["state"], "failed")

    def test_same_second_retry_after_terminal_attempt(self):
        self.assertTrue(self.attempt("started", BASE, BASE))
        self.assertTrue(self.attempt("failed", BASE, BASE))
        self.assertTrue(self.attempt("started", BASE, BASE))
        self.assertTrue(self.attempt("succeeded", BASE, BASE))
        self.assertEqual(json.loads((self.directory / f.ATTEMPT).read_text())["state"], "succeeded")

    def test_validates_metadata_without_promoting_raw_receiver_ack(self):
        for changed in (
            {"backup_id": backup_id(BASE + timedelta(seconds=1))},
            {"snapshot_at": "2026-12-21T12:00:00+00:00"},
            {"accepted_at": BASE - timedelta(seconds=1)},
            {"size_bytes": True},
            {"sha256": "123"},
            {"release_manifest_sha256": "G" * 64},
            {"release_id": "../releases"},
        ):
            with self.subTest(changed=changed), self.assertRaises(f.StateError):
                self.publish(**changed)
        state = self.directory / f.ACCEPTED
        state.write_text(json.dumps({
            "version": 1, "state": "stored", "backup_id": backup_id(BASE),
            "size_bytes": 100, "sha256": "a" * 64,
        }))
        state.chmod(0o600)
        with self.assertRaises(f.StateError):
            self.status(BASE)

    def test_rejects_bad_permissions_no_leaf_or_hard_links(self):
        self.publish()
        self.attempt()
        state = self.directory / f.ACCEPTED
        state.chmod(0o644)
        with self.assertRaises(f.StateError):
            self.status(BASE)
        state.chmod(0o600)
        extra = self.directory / "additional-hardlink"
        os.link(state, extra)
        with self.assertRaises(f.StateError):
            self.status(BASE)
        extra.unlink()
        actual = self.directory / "actual.json"
        state.rename(actual)
        state.symlink_to(actual)
        with self.assertRaises(OSError):
            self.status(BASE)
        alias = self.directory / "alias"
        alias.symlink_to(self.directory, target_is_directory=True)
        with self.assertRaises(OSError):
            f.check(alias, now=BASE)
        self.directory.chmod(0o750)
        with self.assertRaises(f.StateError):
            self.status(BASE)

    def test_rejects_duplicate_fields_invalid_types_and_oversize(self):
        state = self.directory / f.ACCEPTED
        for raw in ('{"version":1,"version":1}', '{"state":[]}', "x" * (f.MAX_RECORD_BYTES + 1)):
            with self.subTest(raw_len=len(raw)):
                state.write_text(raw)
                state.chmod(0o600)
                with self.assertRaises(f.StateError):
                    self.status(BASE)

    def test_cli_critical_without_status_and_private_path_not_logged(self):
        command = [sys.executable, "-B", str(Path(f.__file__).resolve()), "check", "--state-dir", str(self.directory)]
        r = subprocess.run(command, capture_output=True, check=False, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn("no-usable-point", json.loads(r.stdout)["findings"])
        self.assertFalse(any(self.directory.iterdir()))
        self.directory.chmod(0o755)
        r = subprocess.run(command, capture_output=True, check=False, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertNotIn(str(self.directory), r.stdout + r.stderr)
        self.assertEqual(json.loads(r.stdout)["findings"], ["untrusted-or-invalid-monitor-state"])


if __name__ == "__main__":
    unittest.main()
