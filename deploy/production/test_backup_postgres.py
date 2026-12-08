import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location("backup_postgres", Path(__file__).with_name("backup-postgres.py"))
BACKUP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BACKUP)


class BackupTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name) / "backups"

    def command(self, operation, host):
        if operation == "dump":
            script = "import sys; sys.stdout.buffer.write(b'test archive')"
        else:
            script = "import sys; sys.exit(sys.stdin.buffer.read() != b'test archive')"
        return [sys.executable, "-c", script]

    def test_backup_saves_private_dump_and_checksum(self):
        with mock.patch.object(BACKUP, "ssh_command", self.command):
            result = BACKUP.backup(self.directory)
        self.assertEqual((result / "postgres.dump").read_bytes(), b"test archive")
        metadata = json.loads((result / "manifest.json").read_text())
        self.assertEqual(metadata["sha256"], hashlib.sha256(b"test archive").hexdigest())
        self.assertEqual(os.stat(result / "postgres.dump").st_mode & 0o777, 0o600)

    def test_failed_validation_removes_incomplete_backup(self):
        def command(operation, host):
            if operation == "dump":
                return self.command(operation, host)
            return [sys.executable, "-c", "raise SystemExit(1)"]

        with mock.patch.object(BACKUP, "ssh_command", command):
            with self.assertRaises(subprocess.CalledProcessError):
                BACKUP.backup(self.directory)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_nonprivate_directory_rejected(self):
        self.directory.mkdir(mode=0o755)
        self.directory.chmod(0o755)
        with self.assertRaises(ValueError):
            BACKUP.backup(self.directory)

    def test_ssh_uses_host_alias_and_strict_host_key_checking(self):
        command = BACKUP.ssh_command("dump", "production-vps")
        self.assertIn("production-vps", command)
        self.assertIn("StrictHostKeyChecking=yes", command)
        self.assertFalse(any(value.startswith(("HostName=", "HostKeyAlias=")) for value in command))


if __name__ == "__main__":
    unittest.main()
