import hashlib
import io
import json
import shutil
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

from source_delivery import (AGE_PREFIX, AGE_HEADER_BOUND, AGE_NONCE_BYTES, AGE_PAYLOAD_CHUNK, AGE_TAG_BYTES,
                             Ciphertext, DeliveryError, age_ciphertext_bound, archive_limits, encrypt_bundle,
                             encrypt_stream, frame_header, validate_receipt)


BACKUP_ID = "20261221T140000Z-0000000000000001"
# Synthetic fixtures pass local format validation only. The double does not
# encrypt and these are NOT established age recipients.
RECIPIENTS = ("age1" + "q" * 58, "age1" + "p" * 58)
RECEIVER = Path(__file__).with_name("receive_backup.py")
COMPONENTS = {
    "postgres.dump": b"synthetic pg_dump bytes",
    "attachments.tar.gz": b"synthetic attachment archive bytes",
    "manifest.json": json.dumps({"version": 1, "backup_id": BACKUP_ID}).encode(),
}


class SourceDeliveryTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.output = self.root / "encrypted"
        self.output.mkdir(mode=0o700)
        self.input = self.root / "prepared.tar"
        self.make_tar(COMPONENTS)
        self.age = self.root / "fake-age"
        self.age.write_text(
            "#!/usr/bin/env python3\n"
            "import shutil, sys\n"
            f"assert sys.argv[1:] == {['-e', '-r', RECIPIENTS[0], '-r', RECIPIENTS[1]]!r}\n"
            f"sys.stdout.buffer.write({AGE_PREFIX!r})\n"
            "shutil.copyfileobj(sys.stdin.buffer, sys.stdout.buffer)\n"
        )
        self.age.chmod(0o700)

    def make_tar(self, components):
        with tarfile.open(self.input, "w", format=tarfile.PAX_FORMAT) as archive:
            for name, data in components.items():
                entry = tarfile.TarInfo(name)
                entry.mode = 0o600
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
        self.input.chmod(0o600)

    def encrypt(self, **overrides):
        limits = {
            "backup_id": BACKUP_ID,
            "recipients": RECIPIENTS,
            "max_plaintext_bytes": 100_000,
            "max_ciphertext_bytes": 100_000,
            "timeout_seconds": 5,
            "executable": str(self.age),
        } | overrides
        return encrypt_bundle(self.input, self.output, **limits)

    def test_age_is_invoked_with_two_recipients_and_existing_tar_is_not_repacked(self):
        archive = self.encrypt()
        expected = AGE_PREFIX + self.input.read_bytes()
        self.assertEqual(archive.path.name, BACKUP_ID + ".tar.age")
        self.assertEqual(archive.path.read_bytes(), expected)
        self.assertEqual(stat.S_IMODE(archive.path.stat().st_mode), 0o600)
        self.assertEqual(archive.size_bytes, len(expected))
        self.assertEqual(archive.sha256, hashlib.sha256(expected).hexdigest())
        self.assertEqual(list(self.output.iterdir()), [archive.path])
        duplicate = archive.path.stat()
        with self.assertRaisesRegex(DeliveryError, "replay the existing artifact"):
            self.encrypt()
        self.assertEqual(archive.path.read_bytes(), expected)
        self.assertEqual(archive.path.stat().st_ino, duplicate.st_ino)

    def test_rejects_manifest_id_mismatch_before_invoking_age(self):
        self.age.unlink()
        with self.assertRaisesRegex(DeliveryError, "manifest backup ID does not match"):
            self.encrypt(backup_id="20261221T140000Z-0000000000000002")
        self.assertEqual(list(self.output.iterdir()), [])

    def test_rejects_noncanonical_or_oversized_manifest(self):
        for components in (
            COMPONENTS | {"manifest.json": b" " * (128 * 1024 + 1)},
            COMPONENTS | {"surplus": b"extra"},
            COMPONENTS | {"manifest.json": b'{"version":1,"backup_id":"A","backup_id":"B"}'},
        ):
            with self.subTest(entries=len(components)):
                self.make_tar(components)
                with self.assertRaises(DeliveryError):
                    self.encrypt(max_plaintext_bytes=300_000)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_rejects_duplicate_wrong_count_or_nonpublic_recipients(self):
        for recipients in (RECIPIENTS[:1], (RECIPIENTS[0], RECIPIENTS[0]), (RECIPIENTS[0], "not-a-public-key")):
            with self.subTest(count=len(recipients)):
                with self.assertRaisesRegex(DeliveryError, "distinct native age public"):
                    self.encrypt(recipients=recipients)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_rejects_nonprivate_or_symlink_input(self):
        self.input.chmod(0o640)
        with self.assertRaisesRegex(DeliveryError, "private regular file"):
            self.encrypt()
        self.input.chmod(0o600)
        real = self.input.with_name("real.tar")
        self.input.rename(real)
        self.input.symlink_to(real)
        with self.assertRaises(OSError):
            self.encrypt()
        self.assertEqual(list(self.output.iterdir()), [])

    def test_size_limits_failure_and_deadline_publish_nothing(self):
        with self.assertRaisesRegex(DeliveryError, "plaintext size"):
            self.encrypt(max_plaintext_bytes=100)
        with self.assertRaisesRegex(DeliveryError, "ciphertext exceeds"):
            self.encrypt(max_ciphertext_bytes=100)
        self.age.write_text("#!/usr/bin/env python3\nimport sys\nsys.exit(1)\n")
        with self.assertRaisesRegex(DeliveryError, "age failed"):
            self.encrypt()
        self.age.write_text("#!/usr/bin/env python3\nimport time\ntime.sleep(10)\n")
        with self.assertRaisesRegex(DeliveryError, "age deadline exceeded"):
            self.encrypt(timeout_seconds=0.1)
        self.age.write_text("#!/usr/bin/env python3\nprint('not an age archive')\n")
        with self.assertRaisesRegex(DeliveryError, "no binary archive"):
            self.encrypt()
        self.assertEqual(list(self.output.iterdir()), [])

    def stream(self, producer, **overrides):
        limits = {
            "backup_id": BACKUP_ID,
            "recipients": RECIPIENTS,
            "max_plaintext_bytes": 1_000_000,
            "max_ciphertext_bytes": 1_000_000,
            "timeout_seconds": 5,
            "executable": str(self.age),
        } | overrides
        return encrypt_stream(producer, self.output, **limits)

    def test_age_ciphertext_ceiling_covers_the_last_chunk_and_old_replay_allowance(self):
        chunk = AGE_PAYLOAD_CHUNK
        fixed = AGE_HEADER_BOUND + AGE_NONCE_BYTES
        for size, chunks in ((0, 1), (1, 1), (chunk - 1, 1), (chunk, 1),
                             (chunk + 1, 2), (2 * chunk, 2), (2 * chunk + 1, 3)):
            with self.subTest(size=size):
                self.assertEqual(age_ciphertext_bound(size), size + fixed + chunks * AGE_TAG_BYTES)
        # Regression at realistic sizes, using integer arithmetic only.
        mb = 1024 * 1024
        max_tar, new_cap = archive_limits(4 * 1024**3)
        self.assertEqual(max_tar, 8 * 1024**3 + mb)
        # Measured 8-GiB tar encrypted with two native X25519 recipients.
        measured_ciphertext = 8_592_044_330
        self.assertGreater(measured_ciphertext, max_tar + mb)  # old fixed ceiling
        self.assertLessEqual(measured_ciphertext, new_cap)
        for capture_cap in (1, 3 * 1024**3, 4 * 1024**3, 2**40):
            with self.subTest(capture_cap=capture_cap):
                plain, cipher = archive_limits(capture_cap)
                self.assertGreaterEqual(cipher, plain + mb)  # existing retained archive still admissible
                self.assertGreaterEqual(cipher, age_ciphertext_bound(plain))

    def test_enlarged_ciphertext_bound_uses_the_existing_receiver_wire_format(self):
        from receive_backup import ReceiveError, read_header
        _, cipher = archive_limits(4 * 1024**3)
        header = frame_header(BACKUP_ID, cipher, "0" * 64)
        self.assertEqual(read_header(io.BytesIO(header), cipher), (BACKUP_ID, cipher, "0" * 64))
        with self.assertRaisesRegex(ReceiveError, "archive size outside configured bounds"):
            read_header(io.BytesIO(header), cipher - 1)

    def test_pipe_drains_ciphertext_while_accepting_large_plaintext(self):
        data = b"x" * 650_000
        def producer(pipe):
            self.assertFalse((self.output / (BACKUP_ID + ".tar.age")).exists())
            self.assertEqual(pipe.write(data), len(data))

        archive = self.stream(producer)
        self.assertEqual(archive.path.read_bytes(), AGE_PREFIX + data)
        self.assertEqual(list(self.output.iterdir()), [archive.path])

    def test_incomplete_stream_ciphertext_never_publishes(self):
        def partial(pipe):
            pipe.write(b"x" * 100_000)
            raise DeliveryError("producer failed")

        for producer, limits, diagnostic in (
            (partial, {}, "producer failed"),
            (lambda pipe: pipe.write(b"x" * 300), {"max_plaintext_bytes": 200}, "plaintext size"),
            (lambda pipe: pipe.write(b"x" * 200_000), {"max_ciphertext_bytes": 100}, "ciphertext exceeds"),
        ):
            with self.subTest(diagnostic=diagnostic), self.assertRaisesRegex(DeliveryError, diagnostic):
                self.stream(producer, **limits)
            self.assertEqual(list(self.output.iterdir()), [])

    def test_stream_deadline_and_early_age_exit_leave_no_part(self):
        self.age.write_text("#!/usr/bin/env python3\nimport time\ntime.sleep(10)\n")
        with self.assertRaisesRegex(DeliveryError, "age deadline exceeded"):
            self.stream(lambda pipe: pipe.write(b"x" * 100_000), timeout_seconds=.2)
        self.assertEqual(list(self.output.iterdir()), [])
        self.age.write_text("#!/usr/bin/env python3\nraise SystemExit(1)\n")
        with self.assertRaisesRegex(DeliveryError, "age closed before receiving"):
            self.stream(lambda pipe: pipe.write(b"x" * 100_000))
        self.assertEqual(list(self.output.iterdir()), [])

    @unittest.skipUnless(shutil.which("age") and shutil.which("age-keygen"), "native age CLI unavailable")
    def test_native_age_size_bound_at_empty_and_exact_chunk_boundaries(self):
        identities = [self.root / name for name in ("boundary-a", "boundary-b")]
        for identity in identities:
            subprocess.run(["age-keygen", "-o", identity], check=True, capture_output=True, timeout=5)
        recipients = [subprocess.check_output(["age-keygen", "-y", identity],
                                              text=True, timeout=5).strip() for identity in identities]
        chunk = AGE_PAYLOAD_CHUNK
        for size, chunks in ((0, 1), (1, 1), (chunk - 1, 1), (chunk, 1),
                             (chunk + 1, 2), (2 * chunk, 2), (2 * chunk + 1, 3)):
            with self.subTest(size=size):
                raw = b"x" * size
                completed = subprocess.run(["age", "-e", "-r", recipients[0], "-r", recipients[1]],
                                           input=raw, capture_output=True, check=True, timeout=5)
                envelope = len(completed.stdout) - size - chunks * AGE_TAG_BYTES - AGE_NONCE_BYTES
                self.assertGreater(envelope, 0)
                self.assertLessEqual(envelope, AGE_HEADER_BOUND)
                self.assertLessEqual(len(completed.stdout), age_ciphertext_bound(size))
                self.assertEqual(raw, subprocess.run(["age", "-d", "-i", identities[0]],
                                                      input=completed.stdout, capture_output=True,
                                                      check=True, timeout=5).stdout)

    @unittest.skipUnless(shutil.which("age") and shutil.which("age-keygen"), "native age CLI unavailable")
    def test_stream_with_native_age_and_two_ephemeral_recipients(self):
        identities = [self.root / name for name in ("identity-a", "identity-b")]
        for identity in identities:
            subprocess.run(["age-keygen", "-o", identity], check=True, capture_output=True, timeout=5)
        recipients = tuple(subprocess.check_output(["age-keygen", "-y", identity],
                                                   text=True, timeout=5).strip() for identity in identities)
        data = self.input.read_bytes() * 40  # more than pipe capacity
        archive = self.stream(lambda pipe: pipe.write(data), recipients=recipients, executable="age")
        for identity in identities:
            plain = subprocess.check_output(["age", "-d", "-i", identity, archive.path], timeout=5)
            self.assertEqual(plain, data)

    def test_wrong_truncated_or_additional_receipt_fields_are_rejected(self):
        expected = {"version": 1, "state": "stored", "backup_id": BACKUP_ID, "size_bytes": 1, "sha256": "0" * 64}
        validate_receipt(json.dumps(expected).encode() + b"\n", BACKUP_ID, 1, "0" * 64)
        for modification in (
            {"size_bytes": 2},
            {"size_bytes": True},
            {"version": 1.0},
            {"backup_id": "other"},
            {"state": "accepted"},
            {"sha256": "1" * 64},
            {"extra": True},
        ):
            with self.subTest(modification=modification):
                receipt = json.dumps(expected | modification).encode() + b"\n"
                with self.assertRaisesRegex(DeliveryError, "does not match"):
                    validate_receipt(receipt, BACKUP_ID, 1, "0" * 64)
        for bad in (b"", b"{}{}\n", b'{"version":1,"version":1}\n', b"{}\n{}\n", b" " * 1024 + b"\n"):
            with self.assertRaises(DeliveryError):
                validate_receipt(bad, BACKUP_ID, 1, "0" * 64)

    def test_changed_ciphertext_does_not_finish_framing(self):
        archive = self.encrypt()
        archive.path.write_bytes(b"x" * archive.size_bytes)
        with self.assertRaisesRegex(DeliveryError, "changed during delivery"):
            b"".join(archive.frame())
        with self.assertRaisesRegex(DeliveryError, "changed before delivery"):
            b"".join(Ciphertext(archive.path, BACKUP_ID, archive.size_bytes + 1, archive.sha256).frame())

    def test_synthetic_round_trip_and_retry_with_receiver(self):
        archive = self.encrypt()
        receiver_dir = self.root / "remote-fixture"
        receiver_dir.mkdir(mode=0o700)
        for _ in range(2):
            framed = list(archive.frame())
            self.assertEqual(framed[0], frame_header(BACKUP_ID, archive.size_bytes, archive.sha256))
            completed = subprocess.run(
                [sys.executable, str(RECEIVER), "--directory", str(receiver_dir), "--max-archive-bytes", "100000",
                 "--reserve-bytes", "1", "--timeout-seconds", "5"],
                input=b"".join(framed),
                capture_output=True,
                timeout=8,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            archive.confirm(completed.stdout)
        self.assertEqual((receiver_dir / archive.path.name).read_bytes(), archive.path.read_bytes())


if __name__ == "__main__":
    unittest.main()
