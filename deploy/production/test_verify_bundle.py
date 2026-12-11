import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile


VERIFY = Path(__file__).with_name("verify-bundle.py")
REVISION = "a" * 40


def digest(path):
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


class VerifyBundleTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.backend = root / "backend.zip"
        self.web = root / "web.zip"
        binaries = {"migrate": b"migrate", "staging-wss-probe": b"probe"}
        manifest = {
            "revision": REVISION,
            "images": {name: "sha256:" + str(index) * 64 for index, name in enumerate(("auth", "chat", "history"), 1)},
            "binaries": {name: hashlib.sha256(data).hexdigest() for name, data in binaries.items()},
        }
        with ZipFile(self.backend, "w") as archive:
            archive.writestr("manifest.json", json.dumps(manifest))
            for name, data in binaries.items():
                archive.writestr(name, data)
        with ZipFile(self.web, "w") as archive:
            archive.writestr("index.html", "test")
        self.arguments = [REVISION, str(self.backend), digest(self.backend), str(self.web), digest(self.web)]

    def verify(self):
        return subprocess.run([sys.executable, str(VERIFY), *self.arguments], capture_output=True, text=True)

    def test_valid_bundle_returns_pinned_images(self):
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ghcr.io/messenger-go-team/messenger-auth@sha256:", result.stdout)

    def test_wrong_revision_is_rejected(self):
        self.arguments[0] = "b" * 40
        result = self.verify()
        self.assertEqual(result.returncode, 13)
        self.assertIn("revision mismatch", result.stderr)

    def test_unpack_diagnostics_do_not_repeat_untrusted_archive_names(self):
        with ZipFile(self.backend, "w") as archive:
            archive.writestr("secret-token", "test")
        self.arguments[2] = digest(self.backend)
        result = self.verify()
        self.assertEqual(result.returncode, 13)
        self.assertIn("unexpected archive contents", result.stderr)
        self.assertNotIn("secret-token", result.stderr)

    def test_wrong_web_artifact_digest_is_rejected(self):
        self.arguments[4] = "sha256:" + "0" * 64
        self.assertNotEqual(self.verify().returncode, 0)

    def test_wrong_backend_artifact_digest_is_rejected(self):
        self.arguments[2] = "sha256:" + "0" * 64
        self.assertNotEqual(self.verify().returncode, 0)

    def test_extracts_only_verified_binaries_to_new_directory(self):
        target = Path(self.directory.name) / "verified"
        self.arguments.extend(["--output", str(target)])
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((target / "migrate").read_bytes(), b"migrate")
        self.assertEqual((target / "migrate").stat().st_mode & 0o777, 0o500)
        self.assertNotEqual(self.verify().returncode, 0)

    def test_invalid_archive_creates_no_output(self):
        target = Path(self.directory.name) / "verified"
        self.arguments[0] = "b" * 40
        self.arguments.extend(["--output", str(target)])
        self.assertNotEqual(self.verify().returncode, 0)
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
