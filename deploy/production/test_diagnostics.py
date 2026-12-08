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


if __name__ == "__main__":
    unittest.main()
