import contextlib
import importlib.util
import io
from pathlib import Path
import subprocess
import unittest
from unittest import mock

import diagnostics


class OperationDiagnosticsTest(unittest.TestCase):
    def test_subprocess_failure_reports_stage_and_exit_without_stderr(self):
        failure = subprocess.CalledProcessError(42, ["command"], stderr="secret-token")
        with mock.patch.object(diagnostics.subprocess, "run", side_effect=failure):
            with self.assertRaises(diagnostics.OperationError) as caught:
                diagnostics.run_checked("inspect PostgreSQL", ["command"], capture_output=True)
        self.assertEqual(str(caught.exception), "inspect PostgreSQL failed (exit 42)")

    def test_spawn_failure_reports_type_without_path(self):
        with mock.patch.object(diagnostics.subprocess, "run", side_effect=FileNotFoundError("secret-path")):
            with self.assertRaises(diagnostics.OperationError) as caught:
                diagnostics.run_checked("list containers", ["command"])
        self.assertEqual(str(caught.exception), "list containers could not start (FileNotFoundError)")

    def test_cli_reports_explicit_validation_errors_but_not_untrusted_errors(self):
        cases = (
            ("migrate-empty.py", "database is not empty; inspect its state and use the update procedure"),
            ("prepare-images.py", "artifact digest differs from verified CI metadata"),
            ("prepare-images.py", "CI or artifact metadata changed during preparation"),
        )
        for filename, message in cases:
            with self.subTest(filename=filename, message=message):
                spec = importlib.util.spec_from_file_location("tested_cli", Path(__file__).with_name(filename))
                module = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(module)
                for error, expected in ((diagnostics.ValidationError(message), message),
                                        (ValueError("secret-value"), "invalid release data or file access"),
                                        (OSError("secret-path"), "invalid release data or file access")):
                    stderr = io.StringIO()
                    with mock.patch.object(module, "main", side_effect=error), contextlib.redirect_stderr(stderr):
                        with self.assertRaises(SystemExit) as caught:
                            module.cli()
                    self.assertEqual(caught.exception.code, 1)
                    self.assertIn(expected, stderr.getvalue())
                    self.assertNotIn("secret-", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
