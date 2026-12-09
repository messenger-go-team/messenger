import hashlib
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location("prepare_images", Path(__file__).with_name("prepare-images.py"))
PREPARE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PREPARE)
REVISION = "a" * 40


class PrepareImagesTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.backend, self.web, self.output = root / "backend.zip", root / "web.zip", root / "result"
        self.backend.write_bytes(b"backend")
        self.web.write_bytes(b"web")
        digest = "sha256:" + hashlib.sha256(b"web").hexdigest()
        self.arguments = ["prepare-images.py", REVISION, str(self.backend), "sha256:" + "b" * 64,
                          str(self.web), digest, str(self.output)]
        self.ci = ["1 1 2 1", "11 sha256:" + "b" * 64 + " 10", "22 " + digest + " 10"]
        self.ci_states = None
        self.mismatch = False
        self.fail_inspect = False

    def run_command(self, command, **kwargs):
        if "ls-tree" in command:
            return subprocess.CompletedProcess(command, 0, stdout=(
                b"services/auth/migrations/000001_initial.up.sql\0"
                b"services/history/migrations/000001_initial.up.sql\0"))
        if "show" in command:
            return subprocess.CompletedProcess(command, 0, stdout=b"SELECT 1;\n")
        if "--output" in command:
            binaries = Path(command[command.index("--output") + 1])
            binaries.mkdir()
            (binaries / "migrate").write_bytes(b"test")
            refs = [f"{name} ghcr.io/messenger-go-team/messenger-{name}@sha256:{digit * 64}"
                    for name, digit in (("auth", "1"), ("chat", "2"), ("history", "3"))]
            return subprocess.CompletedProcess(command, 0, stdout="\n".join(refs))
        if "inspect" in command:
            if self.fail_inspect:
                raise subprocess.CalledProcessError(17, command, stderr="secret-token")
            return subprocess.CompletedProcess(command, 0, stdout="linux/amd64 " + ("b" * 40 if self.mismatch else REVISION))
        return subprocess.CompletedProcess(command, 0)

    def run_prepare(self):
        with mock.patch.object(sys, "argv", self.arguments), \
             mock.patch.object(PREPARE.pwd, "getpwuid", return_value=SimpleNamespace(pw_name="messenger-production")), \
             mock.patch.object(PREPARE, "ci_metadata", side_effect=self.ci_states, return_value=self.ci), \
             mock.patch.object(PREPARE.subprocess, "run", side_effect=self.run_command):
            PREPARE.main()

    def test_publishes_only_complete_verified_release(self):
        self.run_prepare()
        self.assertEqual((self.output / "REVISION").read_text().strip(), REVISION)
        self.assertEqual((self.output / "web.zip").read_bytes(), b"web")
        self.assertFalse((self.output / "backend.zip").exists())
        self.assertTrue((self.output / "services/auth/migrations/000001_initial.up.sql").is_file())
        self.assertIn("AUTH_IMAGE=ghcr.io/", (self.output / "images.env").read_text())

    def test_revision_mismatch_leaves_no_release(self):
        self.mismatch = True
        with self.assertRaises(ValueError):
            self.run_prepare()
        self.assertFalse(self.output.exists())
        self.assertEqual(list(self.output.parent.glob(".production-release-*")), [])

    def test_changed_ci_metadata_is_rejected(self):
        self.ci_states = [self.ci, ["3 1 2 1", *self.ci[1:]]]
        with self.assertRaises(ValueError):
            self.run_prepare()
        self.assertFalse(self.output.exists())

    def test_image_inspect_failure_reports_stage_without_stderr(self):
        self.fail_inspect = True
        with self.assertRaises(PREPARE.OperationError) as caught:
            self.run_prepare()
        self.assertIn("inspect auth image failed (exit 17)", str(caught.exception))
        self.assertNotIn("secret-token", str(caught.exception))
        self.assertFalse(self.output.exists())

    def test_ci_failure_identifies_selection_stage_without_stderr(self):
        error = subprocess.CalledProcessError(23, ["helper"], stderr="secret-token")
        with mock.patch.object(PREPARE.subprocess, "run", side_effect=error):
            with self.assertRaises(PREPARE.OperationError) as caught:
                PREPARE.ci_metadata(REVISION)
        self.assertIn("backend artifact metadata failed (exit 23)", str(caught.exception))
        self.assertNotIn("secret-token", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
