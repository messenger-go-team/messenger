import fcntl
import importlib.util
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location("disable_route", Path(__file__).with_name("disable-route.py"))
DISABLE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DISABLE)


class DisableRouteTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.config = self.root / "config"
        self.config.mkdir()
        (self.config / "nginx.conf").write_text("include /etc/nginx/messenger-edge/production-https.inc;\n")
        self.route = self.config / "production-route.inc"
        self.route.write_bytes(b"location / { proxy_pass http://127.0.0.1:18081; }\n")

    def run_disable(self, nginx, verify):
        lstat = Path.lstat
        def fake_lstat(path):
            value = lstat(path)
            return SimpleNamespace(st_mode=value.st_mode, st_uid=0)
        with mock.patch.object(DISABLE, "CONFIG", self.config), \
             mock.patch.object(DISABLE, "BACKUPS", self.root), \
             mock.patch.object(DISABLE, "ROUTE", self.route), \
             mock.patch.object(DISABLE.os, "geteuid", return_value=0), \
             mock.patch.object(Path, "lstat", fake_lstat), \
             mock.patch.object(DISABLE, "nginx", side_effect=nginx), \
             mock.patch.object(DISABLE, "verify_maintenance", side_effect=verify):
            DISABLE.main()

    def test_installs_maintenance_and_saves_previous_route(self):
        previous = self.route.read_bytes()
        self.run_disable(lambda *args: None, lambda: None)
        self.assertEqual(self.route.read_bytes(), DISABLE.MAINTENANCE)
        backup = list(self.root.glob("production-route-backup-*/production-route.inc"))
        self.assertEqual(len(backup), 1)
        self.assertEqual(backup[0].read_bytes(), previous)

    def test_legacy_entry_point_does_not_coordinate_backup_maintenance(self):
        # Negative control for the #443 runbook. The legacy command is
        # deliberately NOT the edge phase once #287 is installed.
        source = self.root / "source"
        source.mkdir(mode=0o700)
        lock = source / "maintenance.lock"
        calls = []
        with lock.open("xb") as held:
            lock.chmod(0o600)
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.run_disable(lambda *args: calls.append(args), lambda: None)
        self.assertIn(("-s", "reload"), calls)

    def test_invalid_candidate_restores_previous_route(self):
        previous = self.route.read_bytes()
        calls = []
        def nginx(*args):
            calls.append(args)
            if len(calls) == 1:
                raise subprocess.CalledProcessError(1, args)
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_disable(nginx, lambda: None)
        self.assertEqual(self.route.read_bytes(), previous)

    def test_failed_reload_keeps_maintenance_on_disk(self):
        def nginx(*args):
            if args == ("-s", "reload"):
                raise subprocess.CalledProcessError(1, args)
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_disable(nginx, lambda: None)
        self.assertEqual(self.route.read_bytes(), DISABLE.MAINTENANCE)

    def test_sanitized_validation_error_restores_previous_route(self):
        previous = self.route.read_bytes()
        def nginx(*args):
            raise ValueError("nginx -t failed (exit 1)")
        with self.assertRaises(ValueError):
            self.run_disable(nginx, lambda: None)
        self.assertEqual(self.route.read_bytes(), previous)

    def test_nginx_error_reports_location_without_configuration_contents(self):
        error = 'nginx: [emerg] invalid "secret-password" in /etc/nginx/conf.d/test.conf:42\n'
        with mock.patch.object(DISABLE.subprocess, "run", return_value=SimpleNamespace(returncode=1, stderr=error)):
            with self.assertRaises(ValueError) as caught:
                DISABLE.nginx("-t")
        self.assertIn("/etc/nginx/conf.d/test.conf:42", str(caught.exception))
        self.assertNotIn("secret-password", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
