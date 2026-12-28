from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime
from functools import partial
import fcntl
import hashlib
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from backup_job import JOB_LOCK, PENDING_FILE, JobError, JobHooks, JobPaths, run_job


ID = "20261221T140000Z-0123456789abcdef"
SNAPSHOT = "2026-12-21T14:00:00Z"
NOW = "2026-12-21T14:02:00Z"
AGE_BYTES = b"age-encryption.org/v1\nsynthetic sealed backup"
RELEASE_ID = "test-release"
RELEASE_DIGEST = "b" * 64


@dataclass
class FakePair:
    dump: Path
    attachments: Path
    backup_id: str = ID
    snapshot_at: str = SNAPSHOT


@dataclass
class FakeCiphertext:
    path: Path
    backup_id: str
    size_bytes: int
    sha256: str

    def receipt(self):
        return json.dumps({
            "version": 1, "state": "stored", "backup_id": self.backup_id,
            "size_bytes": self.size_bytes, "sha256": self.sha256,
        }, sort_keys=True).encode() + b"\n"

    def confirm(self, receipt):
        if receipt != self.receipt():
            raise JobError("bad fixture receipt")


class BackupJobTest(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.paths = JobPaths(root / "state", root / "stage", root / "outbox")
        for path in vars(self.paths).values():
            path.mkdir(mode=0o700)
        self.events = []
        self.pending = self.paths.state / PENDING_FILE
        self.states = []
        self.accepted = []
        self.remote = {}
        self.release = True
        self.lose_receipt = False
        self.acceptance_ok = True
        self.attempt_result_ok = True
        self.hooks = JobHooks(self.capture, self.metadata, self.verify_release, self.prepare,
                             self.encrypt, self.reopen, self.transmit, self.publish, self.superseded, self.attempt)

    def capture(self):
        self.events.append("capture")
        return FakePair(self.paths.staging / "postgres.dump", self.paths.staging / "attachments.tar.gz")

    def metadata(self, pair):
        self.events.append("metadata")
        return {"backup_id": pair.backup_id, "snapshot_at": pair.snapshot_at,
                "release": {"id": RELEASE_ID, "manifest_sha256": RELEASE_DIGEST}}

    def verify_release(self, release_id, digest):
        self.assertEqual((release_id, digest), (RELEASE_ID, RELEASE_DIGEST))
        self.events.append("release")
        return self.release

    @contextmanager
    def prepare(self, metadata_path, dump, attachments):
        self.events.append("build")
        self.assertEqual(metadata_path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(metadata_path.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(dump.name, "postgres.dump")
        self.assertEqual(attachments.name, "attachments.tar.gz")

        def write(bundle):
            self.assertEqual(list(metadata_path.parent.iterdir()), [metadata_path])
            bundle.write(b"synthetic bundle")
            return json.loads(metadata_path.read_text())

        yield write

    def encrypt(self, write, outbox, backup_id):
        bundle = io.BytesIO()
        write(bundle)
        self.events.append("encrypt")
        self.assertEqual(bundle.getvalue(), b"synthetic bundle")
        path = outbox / (backup_id + ".tar.age")
        self.assertFalse(path.exists())
        path.write_bytes(AGE_BYTES)
        path.chmod(0o600)
        return FakeCiphertext(path, backup_id, len(AGE_BYTES), hashlib.sha256(AGE_BYTES).hexdigest())

    def reopen(self, path, backup_id, size_bytes, sha256):
        self.events.append("reopen")
        payload = path.read_bytes()
        if len(payload) != size_bytes or hashlib.sha256(payload).hexdigest() != sha256:
            raise JobError("retained ciphertext changed")
        return FakeCiphertext(path, backup_id, size_bytes, sha256)

    def transmit(self, ciphertext):
        self.events.append("transmit")
        pending = json.loads(self.pending.read_text())
        self.assertEqual(pending["backup_id"], ciphertext.backup_id)
        self.assertEqual(pending["sha256"], ciphertext.sha256)
        self.assertEqual(self.pending.stat().st_mode & 0o777, 0o600)
        data = ciphertext.path.read_bytes()
        self.assertEqual(self.remote.setdefault(ciphertext.backup_id, data), data)
        if self.lose_receipt:
            raise JobError("receipt lost after storage")
        return ciphertext.receipt()

    def publish(self, **fields):
        self.events.append("publish")
        self.assertTrue(self.pending.exists())
        durable = json.loads(self.pending.read_text())
        self.assertEqual(durable["accepted_at"], fields["accepted_at"])
        if self.acceptance_ok:
            self.accepted.append(fields)
            return True
        return False

    def superseded(self, *, backup_id, snapshot_at):
        return False

    def attempt(self, *, state, started_at, updated_at):
        self.states.append(state)
        if not self.attempt_result_ok and state == "succeeded":
            raise JobError("cannot persist attempt result")
        return True

    def run_it(self, hooks=None):
        return run_job(self.paths, hooks or self.hooks, now=lambda: NOW)

    def test_gate_order_and_snapshot_timestamp_for_freshness(self):
        result = self.run_it()
        self.assertEqual(self.events, ["capture", "metadata", "release", "build", "encrypt", "release",
                                       "transmit", "release", "publish"])
        self.assertEqual(self.states, ["started", "succeeded"])
        self.assertEqual(result.disposition, "accepted")
        self.assertEqual(result.point.snapshot_at, SNAPSHOT)
        self.assertEqual(result.point.accepted_at, NOW)
        self.assertEqual(self.accepted, [result.point.fields()])
        self.assertFalse(self.pending.exists())
        self.assertEqual(list(self.paths.staging.iterdir()), [])
        self.assertEqual(list(self.paths.outbox.iterdir()), [])

    def test_real_private_freshness_admission_only_after_receipt(self):
        import freshness

        hooks = replace(self.hooks, publish_usable=partial(freshness.publish_usable, self.paths.state),
                        is_superseded=partial(freshness.is_superseded, self.paths.state,
                                              now=datetime.fromisoformat(NOW)),
                        record_attempt=partial(freshness.record_attempt, self.paths.state))
        self.lose_receipt = True
        with self.assertRaisesRegex(JobError, "receipt lost"):
            self.run_it(hooks)
        self.assertFalse((self.paths.state / freshness.ACCEPTED).exists())
        self.lose_receipt = False
        self.run_it(hooks)  # A serialized retry can complete in the same UTC second.
        latest = json.loads((self.paths.state / freshness.ACCEPTED).read_text())
        self.assertEqual(latest["backup_id"], ID)
        self.assertEqual(latest["snapshot_at"], SNAPSHOT)
        self.assertEqual(latest["accepted_at"], NOW)
        self.assertEqual(json.loads((self.paths.state / freshness.ATTEMPT).read_text())["state"],
                         "succeeded")

    def test_verified_supersession_clears_old_retry_and_allows_next_capture(self):
        import freshness

        hooks = replace(self.hooks, publish_usable=partial(freshness.publish_usable, self.paths.state),
                        is_superseded=partial(freshness.is_superseded, self.paths.state,
                                              now=datetime.fromisoformat(NOW)),
                        record_attempt=partial(freshness.record_attempt, self.paths.state))
        self.lose_receipt = True
        with self.assertRaises(JobError):
            self.run_it(hooks)
        current_id = "20261221T140000Z-fedcba9876543210"
        self.assertTrue(freshness.publish_usable(
            self.paths.state, backup_id=current_id, snapshot_at=SNAPSHOT,
            accepted_at=NOW, size_bytes=1, sha256="d" * 64, release_id=RELEASE_ID,
            release_manifest_sha256=RELEASE_DIGEST,
        ))
        self.events.clear()
        self.lose_receipt = False
        verdict = self.run_it(hooks)
        self.assertEqual(verdict.disposition, "superseded")
        self.assertEqual(verdict.point.backup_id, ID)
        self.assertNotIn("capture", self.events)
        self.assertIn("transmit", self.events)
        self.assertFalse(self.pending.exists())
        self.assertEqual(json.loads((self.paths.state / freshness.ACCEPTED).read_text())["backup_id"],
                         current_id)
        self.assertEqual(json.loads((self.paths.state / freshness.ATTEMPT).read_text())["state"],
                         "superseded")

        next_id = "20261221T140001Z-fedcba9876543210"
        next_hooks = replace(hooks, capture=lambda: replace(self.capture(), backup_id=next_id,
                                                            snapshot_at="2026-12-21T14:00:01Z"))
        self.assertEqual(self.run_it(next_hooks).disposition, "accepted")
        self.assertEqual(json.loads((self.paths.state / freshness.ACCEPTED).read_text())["backup_id"],
                         next_id)

    def test_rejected_attempt_timestamp_prevents_capture(self):
        with self.assertRaisesRegex(JobError, "attempt could not be recorded"):
            self.run_it(replace(self.hooks, record_attempt=lambda **_kw: False))
        self.assertEqual(self.events, [])

    def test_recovery_failure_never_builds_encrypts_or_transmits(self):
        def not_recovered():
            self.events.append("capture refused")
            raise JobError("writer recovery unconfirmed")

        with self.assertRaisesRegex(JobError, "recovery unconfirmed"):
            self.run_it(replace(self.hooks, capture=not_recovered))
        self.assertEqual(self.events, ["capture refused"])
        self.assertEqual(self.states, ["started", "failed"])
        self.assertFalse(self.pending.exists())

    def test_missing_release_stops_before_packaging(self):
        self.release = False
        with self.assertRaisesRegex(JobError, "not externally retained"):
            self.run_it()
        self.assertEqual(self.events, ["capture", "metadata", "release"])
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.accepted, [])

    def test_receiver_commit_lost_receipt_retry_uses_only_original_bytes(self):
        self.lose_receipt = True
        with self.assertRaisesRegex(JobError, "receipt lost"):
            self.run_it()
        retained = next(self.paths.outbox.iterdir())
        inode = retained.stat().st_ino
        data = retained.read_bytes()
        self.assertEqual(self.accepted, [])
        self.events.clear()
        self.lose_receipt = False
        def exact_replay(sealed):
            self.assertEqual(retained.stat().st_ino, inode)
            self.assertEqual(retained.read_bytes(), data)
            return self.transmit(sealed)

        self.assertEqual(self.run_it(replace(self.hooks, transmit=exact_replay)).point.backup_id, ID)
        self.assertEqual(self.events, ["reopen", "release", "transmit", "release", "publish"])
        self.assertEqual(self.states, ["started", "failed", "started", "succeeded"])
        self.assertFalse(retained.exists())

    def test_modified_retained_ciphertext_fails_closed(self):
        self.lose_receipt = True
        with self.assertRaises(JobError):
            self.run_it()
        next(self.paths.outbox.iterdir()).write_bytes(b"tampered")
        self.events.clear()
        with self.assertRaisesRegex(JobError, "ciphertext changed"):
            self.run_it()
        self.assertEqual(self.events, ["reopen"])
        self.assertTrue(self.pending.exists())
        self.assertEqual(self.accepted, [])

    def test_old_failed_replay_is_retired_without_changing_original_ciphertext(self):
        import freshness

        self.lose_receipt = True
        now = "2026-12-21T20:01:00Z"
        new_id = "20261221T200100Z-fedcba9876543210"
        old_file = self.paths.outbox / (ID + ".tar.age")
        pending_hooks = replace(
            self.hooks, publish_usable=partial(freshness.publish_usable, self.paths.state),
            record_attempt=partial(freshness.record_attempt, self.paths.state),
        )
        with self.assertRaisesRegex(JobError, "receipt lost"):
            self.run_it(pending_hooks)
        inode, cipher = old_file.stat().st_ino, old_file.read_bytes()
        old_journal = self.pending.read_bytes()

        def send(ciphertext):
            if ciphertext.backup_id == ID:
                self.events.append("old retry fails")
                raise JobError("receiver cannot accept previous point")
            self.assertFalse((self.paths.state / freshness.ACCEPTED).exists())
            self.assertEqual((old_file.stat().st_ino, old_file.read_bytes()), (inode, cipher))
            return self.transmit(ciphertext)

        self.lose_receipt = False
        hooks = replace(pending_hooks, transmit=send,
                        capture=lambda: replace(self.capture(), backup_id=new_id, snapshot_at=now))
        result = run_job(self.paths, hooks, now=lambda: now)
        self.assertIn("old retry fails", self.events)
        self.assertEqual(result.retired_backup_id, ID)
        self.assertEqual(result.point.backup_id, new_id)
        archived, = self.paths.state.glob(f"backup-retired-{ID}-*.json")
        self.assertEqual(archived.read_bytes(), old_journal)
        self.assertEqual(archived.stat().st_mode & 0o777, 0o600)
        self.assertFalse(old_file.exists())
        self.assertFalse(self.pending.exists())
        self.assertEqual(json.loads((self.paths.state / freshness.ACCEPTED).read_text())["backup_id"],
                         new_id)

    def test_missing_ciphertext_can_be_replaced_without_waiting(self):
        self.lose_receipt = True
        with self.assertRaises(JobError):
            self.run_it()
        next(self.paths.outbox.iterdir()).unlink()
        now = "2026-12-21T14:05:00Z"
        new_id = "20261221T140500Z-fedcba9876543210"
        hooks = replace(self.hooks,
                        capture=lambda: replace(self.capture(), backup_id=new_id, snapshot_at=now))
        self.lose_receipt = False
        result = run_job(self.paths, hooks, now=lambda: now)
        self.assertEqual(result.retired_backup_id, ID)
        self.assertEqual(result.point.backup_id, new_id)
        self.assertEqual(len(list(self.paths.state.glob(f"backup-retired-{ID}-*.json"))), 1)
        self.assertEqual(self.accepted, [result.point.fields()])

    def test_retirement_keeps_evidence_when_replacement_also_fails(self):
        self.lose_receipt = True
        with self.assertRaises(JobError):
            self.run_it()
        old_journal = self.pending.read_bytes()
        self.release = False

        def failed_capture():
            self.assertFalse(self.pending.exists())
            raise JobError("replacement capture failed")

        hooks = replace(self.hooks, capture=failed_capture)
        with self.assertRaisesRegex(JobError, "replacement capture failed"):
            run_job(self.paths, hooks, now=lambda: "2026-12-21T21:00:00Z")
        archived, = self.paths.state.glob(f"backup-retired-{ID}-*.json")
        self.assertEqual(archived.read_bytes(), old_journal)
        self.assertTrue((self.paths.outbox / (ID + ".tar.age")).exists())
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.accepted, [])
        self.assertEqual(self.states[-1], "failed")

    def test_next_run_cleans_only_its_abandoned_plaintext(self):
        stage = self.paths.staging
        abandoned = stage / "backup-job-a1b2c3d4"
        abandoned.mkdir(mode=0o700)
        (abandoned / "plain.tar").write_bytes(b"fixture plaintext")
        unrelated = stage / "manual"
        unrelated.mkdir(mode=0o700)
        sentinel = unrelated / "keep"
        sentinel.write_bytes(b"untouched")
        (abandoned / "link").symlink_to(unrelated, target_is_directory=True)
        self.run_it()
        self.assertFalse(abandoned.exists())
        self.assertEqual(sentinel.read_bytes(), b"untouched")

    def test_old_successful_retry_does_not_skip_current_scheduled_capture(self):
        self.lose_receipt = True
        with self.assertRaisesRegex(JobError, "receipt lost"):
            self.run_it()
        self.lose_receipt = False
        now = "2026-12-22T02:00:00Z"
        new_id = "20261222T020000Z-fedcba9876543210"
        hooks = replace(self.hooks,
                        capture=lambda: replace(self.capture(), backup_id=new_id, snapshot_at=now))
        result = run_job(self.paths, hooks, now=lambda: now)
        self.assertEqual([x["backup_id"] for x in self.accepted], [ID, new_id])
        self.assertEqual(result.point.backup_id, new_id)
        self.assertIsNone(result.retired_backup_id)
        self.assertEqual(list(self.paths.outbox.iterdir()), [])

    def test_cleanup_reaps_only_owned_orphans_and_prioritizes_active_replay(self):
        self.lose_receipt = True
        with self.assertRaisesRegex(JobError, "receipt lost"):
            self.run_it()
        active = self.paths.outbox / (ID + ".tar.age")
        inode = active.stat().st_ino
        orphan = self.paths.outbox / "20261220T140000Z-0123456789abcdef.tar.age"
        cipher_part = self.paths.outbox / (".delivery-" + "c" * 32 + ".part")
        journal_part = self.paths.state / (".backup-job-" + "a" * 32 + ".part")
        unrelated = self.paths.outbox / "manual-note.txt"
        for path in (orphan, cipher_part, journal_part, unrelated):
            path.touch(mode=0o600)
        self.lose_receipt = False

        def verify_cleanup(sealed):
            self.assertEqual(active.stat().st_ino, inode)
            self.assertFalse(any(path.exists() for path in (orphan, cipher_part, journal_part)))
            self.assertTrue(unrelated.exists())
            return self.transmit(sealed)

        self.run_it(replace(self.hooks, transmit=verify_cleanup))
        self.assertFalse(active.exists())
        self.assertEqual(list(self.paths.outbox.iterdir()), [unrelated])

    def test_pre_migration_intent_survives_regular_retry(self):
        self.lose_receipt = True
        with self.assertRaises(JobError):
            run_job(self.paths, self.hooks, now=lambda: NOW, pre_migration=True)
        self.assertIs(json.loads(self.pending.read_text())["pre_migration"], True)
        self.lose_receipt = False
        result = self.run_it()
        self.assertIs(result.point.pre_migration, True)
        self.assertIs(self.accepted[0]["pre_migration"], True)

    def test_legacy_journal_does_not_inherit_new_pre_migration_intent(self):
        self.lose_receipt = True
        with self.assertRaises(JobError):
            self.run_it()
        legacy = json.loads(self.pending.read_text())
        legacy["version"] = 1
        del legacy["pre_migration"]
        self.pending.write_text(json.dumps(legacy))
        self.lose_receipt = False
        now = "2026-12-21T14:05:00Z"
        new_id = "20261221T140500Z-fedcba9876543210"
        hooks = replace(self.hooks,
                        capture=lambda: replace(self.capture(), backup_id=new_id, snapshot_at=now))
        result = run_job(self.paths, hooks, now=lambda: now, pre_migration=True)
        self.assertNotIn("pre_migration", self.accepted[0])
        self.assertEqual(self.accepted[0]["backup_id"], ID)
        self.assertTrue(result.point.pre_migration)
        self.assertEqual(result.point.backup_id, new_id)

    def test_capture_cleanup_runs_under_lock_on_success_and_metadata_failure(self):
        cleaned = []

        def clean(pair):
            with (self.paths.state / JOB_LOCK).open("rb") as lock:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            cleaned.append(pair.backup_id)

        def metadata_failure(_pair):
            raise JobError("bad capture metadata")

        hooks = replace(self.hooks, metadata=metadata_failure, cleanup_capture=clean)
        with self.assertRaisesRegex(JobError, "bad capture metadata"):
            self.run_it(hooks)
        self.assertEqual(cleaned, [ID])
        self.assertFalse(self.pending.exists())
        self.run_it(replace(self.hooks, cleanup_capture=clean))
        self.assertEqual(cleaned, [ID, ID])

    def test_wrong_receipt_never_advances_usable_snapshot(self):
        def bad(ciphertext):
            self.transmit(ciphertext)
            return b"{}\n"

        with self.assertRaisesRegex(JobError, "bad fixture receipt"):
            self.run_it(replace(self.hooks, transmit=bad))
        self.assertTrue(self.pending.exists())
        self.assertEqual(self.accepted, [])

    def test_release_disappears_after_receipt_never_publishes(self):
        def lost_asset(ciphertext):
            receipt = self.transmit(ciphertext)
            self.release = False
            return receipt

        with self.assertRaisesRegex(JobError, "unavailable before acceptance"):
            self.run_it(replace(self.hooks, transmit=lost_asset))
        self.assertEqual(self.accepted, [])
        self.assertIsNone(json.loads(self.pending.read_text())["accepted_at"])

    def test_pending_acceptance_timestamp_preserved_on_retry(self):
        self.acceptance_ok = False
        with self.assertRaisesRegex(JobError, "not published"):
            self.run_it()
        self.assertEqual(json.loads(self.pending.read_text())["accepted_at"], NOW)
        self.acceptance_ok = True
        later = "2026-12-21T17:00:00Z"
        self.assertEqual(run_job(self.paths, self.hooks, now=lambda: later).point.accepted_at, NOW)

    def test_after_publication_attempt_failure_retries_same_acceptance(self):
        self.attempt_result_ok = False
        with self.assertRaisesRegex(JobError, "cannot persist attempt"):
            self.run_it()
        self.assertTrue(self.pending.exists())
        self.attempt_result_ok = True
        self.run_it()
        self.assertEqual(self.accepted[0], self.accepted[1])
        self.assertFalse(self.pending.exists())

    def test_wrong_manifest_or_snapshot_never_publishes(self):
        with self.subTest("closed manifest changed ID"):
            @contextmanager
            def wrong(*args):
                with self.prepare(*args) as write:
                    yield lambda target: write(target) | {"backup_id": "unrelated"}

            with self.assertRaisesRegex(JobError, "packaged manifest"):
                self.run_it(replace(self.hooks, prepare=wrong))
            self.assertNotIn("transmit", self.events)
            self.assertFalse(self.pending.exists())
            self.assertEqual(list(self.paths.outbox.iterdir()), [])
            self.assertEqual(list(self.paths.staging.iterdir()), [])
        with self.subTest("capture ID UTC mismatch"):
            def wrong_capture():
                return replace(self.capture(), snapshot_at="2026-12-20T14:00:00Z")

            with self.assertRaisesRegex(JobError, "ID does not match"):
                self.run_it(replace(self.hooks, capture=wrong_capture))

    def test_lock_and_untrusted_state_fail_before_capture(self):
        lock = self.paths.state / JOB_LOCK
        lock.touch(mode=0o600)
        with lock.open("rb") as file:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(JobError, "another backup"):
                self.run_it()
            self.assertEqual(self.states, [])
        self.pending.write_text('{"version":1,"version":1}')
        self.pending.chmod(0o600)
        with self.assertRaisesRegex(JobError, "duplicate pending field"):
            self.run_it()
        self.assertEqual(self.events, [])


if __name__ == "__main__":
    unittest.main()
