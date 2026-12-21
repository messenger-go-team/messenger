from pathlib import Path
import fcntl
import hashlib
import json
import stat
import subprocess
import sys
import tempfile
import unittest


RECEIVER = Path(__file__).with_name("receive_backup.py")
ARCHIVE = b"synthetic ciphertext fixture"
BACKUP_ID = "20261221T140000Z-0000000000000001"


def header_for(archive=ARCHIVE, **overrides):
    metadata = {
        "version": 1,
        "backup_id": BACKUP_ID,
        "size_bytes": len(archive),
        "sha256": hashlib.sha256(archive).hexdigest(),
    }
    return json.dumps(metadata | overrides).encode("ascii") + b"\n"


class BackupReceiverTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.archive = self.directory / (BACKUP_ID + ".tar.age")
        self.partial = self.directory / ".receive.part"

    def command(self, reserve=1, timeout=5, directory=None):
        return [
            sys.executable,
            str(RECEIVER),
            "--directory",
            str(directory or self.directory),
            "--max-archive-bytes",
            "4096",
            "--reserve-bytes",
            str(reserve),
            "--timeout-seconds",
            str(timeout),
        ]

    def upload(self, payload, **config):
        return subprocess.run(self.command(**config), input=payload, capture_output=True, timeout=8)

    def test_verified_archive_committed_and_old_copy_cannot_be_replaced(self):
        received = self.upload(header_for() + ARCHIVE)
        self.assertEqual(received.returncode, 0, received.stderr)
        self.assertEqual(self.archive.read_bytes(), ARCHIVE)
        self.assertEqual(stat.S_IMODE(self.archive.stat().st_mode), 0o640)
        self.assertEqual(json.loads(received.stdout)["state"], "stored")

        replacement = ARCHIVE + b"x"
        denied = self.upload(header_for(replacement) + replacement)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn(b"already exists", denied.stderr)
        same_size = b"x" * len(ARCHIVE)
        denied = self.upload(header_for(same_size) + same_size)
        self.assertIn(b"stored archive checksum mismatch", denied.stderr)
        self.assertFalse(denied.stdout)
        self.assertEqual(self.archive.read_bytes(), ARCHIVE)
        self.assertFalse(self.partial.exists())

    def test_retry_after_lost_receipt_verifies_full_stream_without_rewriting(self):
        first = self.upload(header_for() + ARCHIVE)
        self.assertEqual(first.returncode, 0, first.stderr)
        before = self.archive.stat()
        # The sender did not see the first receipt. Replay exactly the same ID
        # and bytes. A retry is still allowed when new uploads lack capacity.
        retry = self.upload(header_for() + ARCHIVE, reserve=10**30)
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertEqual(json.loads(retry.stdout), json.loads(first.stdout))
        after = self.archive.stat()
        self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))
        self.assertEqual(self.archive.read_bytes(), ARCHIVE)
        self.assertFalse(self.partial.exists())

        for incoming in (b"x" * len(ARCHIVE), ARCHIVE[:-1], ARCHIVE + b"x"):
            with self.subTest(bytes=len(incoming)):
                rejected = self.upload(header_for() + incoming)
                self.assertNotEqual(rejected.returncode, 0, rejected.stdout)
                self.assertFalse(rejected.stdout)
                self.assertEqual(self.archive.read_bytes(), ARCHIVE)

    def test_retry_rejects_corrupted_or_symlinked_archive(self):
        original = self.upload(header_for() + ARCHIVE)
        self.assertEqual(original.returncode, 0, original.stderr)
        broken = b"x" * len(ARCHIVE)
        self.archive.write_bytes(broken)
        retry = self.upload(header_for() + ARCHIVE)
        self.assertIn(b"stored archive checksum mismatch", retry.stderr)
        self.assertFalse(retry.stdout)
        self.assertEqual(self.archive.read_bytes(), broken)

        # An existing link is not a trusted published regular file.
        self.archive.unlink()
        unrelated = self.directory / "another-file"
        unrelated.write_bytes(ARCHIVE)
        self.archive.symlink_to(unrelated)
        retry = self.upload(header_for() + ARCHIVE)
        self.assertNotEqual(retry.returncode, 0, retry.stdout)
        self.assertFalse(retry.stdout)
        self.assertTrue(self.archive.is_symlink())
        self.assertEqual(unrelated.read_bytes(), ARCHIVE)

    def test_corruption_incomplete_upload_and_overflow_never_publish(self):
        for label, payload in (
            ("checksum mismatch", header_for() + b"x" * len(ARCHIVE)),
            ("short", header_for() + ARCHIVE[:-1]),
            ("trailing", header_for() + ARCHIVE + b"x"),
            ("oversized", header_for(size_bytes=4097) + ARCHIVE),
        ):
            with self.subTest(label=label):
                rejected = self.upload(payload)
                self.assertNotEqual(rejected.returncode, 0, rejected.stdout)
                self.assertFalse(rejected.stdout)
                self.assertFalse(self.archive.exists())
                self.assertFalse(self.partial.exists())

    def test_invalid_headers_cannot_choose_paths_or_bypass_size_checks(self):
        for raw in (
            header_for(backup_id="../escape"),
            header_for(backup_id="20261321T140000Z-0000000000000001"),
            header_for(size_bytes=True),
            header_for(sha256="not-a-checksum"),
            header_for(action="delete"),
            header_for().replace(b"{", b'{"version":1,', 1),
            b" " * 1024 + b"\n",
        ):
            rejected = self.upload(raw + ARCHIVE)
            self.assertNotEqual(rejected.returncode, 0, rejected.stdout)
            self.assertEqual(list(self.directory.iterdir()), [])

    def test_reserve_and_storage_permissions(self):
        rejected = self.upload(header_for() + ARCHIVE, reserve=10**30)
        self.assertIn(b"free-space reserve", rejected.stderr)
        self.assertFalse(self.archive.exists())
        self.directory.chmod(0o770)
        try:
            rejected = self.upload(header_for() + ARCHIVE)
            self.assertIn(b"writable only by the receiver", rejected.stderr)
            self.assertFalse(self.archive.exists())
        finally:
            self.directory.chmod(0o700)

    def test_partial_cleanup_uses_upload_lock(self):
        self.partial.write_bytes(b"partial upload")
        lock = self.directory / ".receive.lock"
        lock.touch(mode=0o600)
        with lock.open("r+") as locked_file:
            fcntl.flock(locked_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            rejected = self.upload(header_for() + ARCHIVE)
            self.assertIn(b"another upload is active", rejected.stderr)
            self.assertTrue(self.partial.exists())
        received = self.upload(header_for() + ARCHIVE)
        self.assertEqual(received.returncode, 0, received.stderr)
        self.assertFalse(self.partial.exists())
        self.assertEqual(self.archive.read_bytes(), ARCHIVE)

    def test_client_cannot_hold_incomplete_upload_past_deadline(self):
        with subprocess.Popen(
            self.command(timeout=1),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as process:
            process.stdin.write(header_for() + ARCHIVE[:-1])
            process.stdin.flush()
            # Keep stdin open so the receiver cannot infer EOF independently.
            try:
                self.assertEqual(process.wait(timeout=5), 1)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
            self.assertIn(b"transfer deadline exceeded", process.stderr.read())
            self.assertFalse(process.stdout.read())
        self.assertFalse(self.partial.exists())
        self.assertFalse(self.archive.exists())


if __name__ == "__main__":
    unittest.main()
