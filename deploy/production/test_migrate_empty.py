import importlib.util
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location("migrate_empty", Path(__file__).with_name("migrate-empty.py"))
MIGRATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MIGRATE)


class InitialMigrationGuardTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.release = Path(self.temporary.name) / "release"
        (self.release / "binaries").mkdir(parents=True)
        (self.release / "binaries/migrate").touch()
        (self.release / "REVISION").write_text("a" * 40)
        for service in ("auth", "history"):
            (self.release / "services" / service / "migrations").mkdir(parents=True)
        images = "".join(f"{name.upper()}_IMAGE=ghcr.io/messenger-go-team/messenger-{name}@sha256:{digit * 64}\n"
                         for name, digit in (("auth", "1"), ("chat", "2"), ("history", "3")))
        (self.release / "images.env").write_text(images)
        hashes = {path.relative_to(self.release).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
                  for path in self.release.rglob("*") if path.is_file()}
        (self.release / "release-manifest.json").write_text(json.dumps({"revision": "a" * 40, "files": hashes}))
        self.running = "abc postgres"
        self.table_count = "0"

    def command(self, args, **kwargs):
        if "inspect" in args:
            output = "linux/amd64 " + "a" * 40
        elif "ps" in args:
            output = self.running
        elif "psql" in args:
            output = self.table_count
        else:
            raise AssertionError(f"unexpected command: {args}")
        return subprocess.CompletedProcess(args, 0, stdout=output)

    def run_migration(self):
        with mock.patch.object(sys, "argv", ["migrate-empty.py", str(self.release)]), \
             mock.patch.object(MIGRATE.pwd, "getpwuid", return_value=SimpleNamespace(pw_name="messenger-production")), \
             mock.patch.object(MIGRATE.subprocess, "run", side_effect=self.command), \
             mock.patch.object(MIGRATE.subprocess, "Popen") as producer:
            with self.assertRaises(ValueError):
                MIGRATE.main()
            producer.assert_not_called()

    def test_refuses_nonempty_database(self):
        self.table_count = "1"
        self.run_migration()

    def test_refuses_running_application(self):
        self.running = "abc postgres\ndef auth"
        self.run_migration()

    def test_refuses_multiple_postgres_containers(self):
        self.running = "abc postgres\ndef postgres"
        self.run_migration()

    def test_refuses_modified_release(self):
        (self.release / "binaries/migrate").write_bytes(b"changed")
        self.run_migration()


if __name__ == "__main__":
    unittest.main()
