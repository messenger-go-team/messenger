"""One explicit local daemon for the entire disposable #443 rehearsal."""
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location(
    "unification_fixture", Path(__file__).with_name("test-compose-unification.py"))
FIXTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIXTURE)


class FixtureSocketTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="t443-"))).resolve()
        self.a, self.b = self.root / "a.sock", self.root / "b.sock"
        for path in (self.a, self.b):
            server = self.enterContext(socket.socket(socket.AF_UNIX))
            server.bind(str(path))
            server.listen()
        self.artifact = self.root / "regular-file"
        self.artifact.touch()
        self.env = {"PATH": os.defpath, "HOME": str(self.root)}
        self.argv = ["fixture", "--isolated-fixture", "--compose", str(self.artifact),
                     "--backend", str(self.artifact), "--web", str(self.artifact)]

    def rejected(self, selection, ambient, reason):
        stderr = io.StringIO()
        with (mock.patch.object(sys, "argv", self.argv + selection),
              mock.patch.dict(os.environ, self.env | ambient, clear=True),
              mock.patch.object(FIXTURE.subprocess, "run") as child,
              mock.patch.object(FIXTURE.tempfile, "TemporaryDirectory") as workspace,
              contextlib.redirect_stderr(stderr),
              self.assertRaises(SystemExit) as exc):
            FIXTURE.main()
        self.assertEqual(exc.exception.code, 2)
        self.assertIn(reason, stderr.getvalue())
        workspace.assert_not_called()
        child.assert_not_called()

    def test_requires_socket_even_when_environment_selects_a_daemon(self):
        self.rejected([], {"DOCKER_HOST": "unix://" + str(self.a)}, "--socket")

    def test_two_distinct_local_addresses_conflict_before_any_command(self):
        self.rejected(["--socket", str(self.b)], {"DOCKER_HOST": "unix://" + str(self.a)},
                      "DOCKER_HOST conflicts with --socket")

    def test_remote_and_context_overrides_fail_closed(self):
        for host in ("ssh://example.invalid", "tcp://127.0.0.1:2375", "unix://relative"):
            with self.subTest(host=host):
                self.rejected(["--socket", str(self.b)], {"DOCKER_HOST": host},
                              "DOCKER_HOST conflicts with --socket")
        self.rejected(["--socket", str(self.b)], {"DOCKER_CONTEXT": "another-daemon"},
                      "unset DOCKER_CONTEXT")

    def test_requires_existing_local_socket_not_regular_file(self):
        for path in (Path("relative"), self.artifact, self.root / "missing.sock"):
            with self.subTest(path=path):
                self.rejected(["--socket", str(path)], {}, "local Docker")

    def test_matching_alias_and_all_three_docker_entry_points_use_original_socket(self):
        alias = self.root / "alias.sock"
        alias.symlink_to(self.b)
        endpoint = "unix://" + str(self.b)
        ambient = self.env | {"DOCKER_HOST": "unix://" + str(alias), "DOCKER_TLS_VERIFY": "1",
                              "DOCKER_CERT_PATH": "/not-used", "COMPOSE_PROJECT_NAME": "not-used"}
        with mock.patch.dict(os.environ, ambient, clear=True):
            chosen = FIXTURE.select_socket(alias, os.environ)
            args = SimpleNamespace(socket=chosen, compose=self.artifact)
            docker, compose, guard, env = FIXTURE.docker_target(args, "isolated-project")
        self.assertEqual(chosen, self.b)
        self.assertEqual(docker, ["docker", "--host", endpoint])
        self.assertEqual(compose, [str(self.artifact), "-p", "isolated-project"])
        self.assertEqual(guard, ["--socket", str(self.b), "--compose-bin", str(self.artifact)])
        self.assertEqual(env, self.env | {"LC_ALL": "C", "DOCKER_HOST": endpoint})

    def test_cli_preflight_uses_explicit_nondefault_socket(self):
        # Fail at the first Docker query. No actual daemon is needed, and a
        # regression back to the system socket fails even before any setup.
        with (mock.patch.object(sys, "argv", self.argv + ["--socket", str(self.b)]),
              mock.patch.dict(os.environ, self.env, clear=True),
              mock.patch.object(Path, "home", return_value=self.root),
              mock.patch.object(FIXTURE.os, "geteuid", return_value=1000),
              mock.patch.object(FIXTURE.subprocess, "run", return_value=subprocess.CompletedProcess(
                  ["docker"], 11, stdout=b"", stderr=b"")) as child,
              self.assertRaisesRegex(RuntimeError, r"fixture command failed: docker exit 11")):
            FIXTURE.main()
        child.assert_called_once()
        argv = child.call_args.args[0]
        self.assertEqual(argv[:6], ["docker", "--host", "unix://" + str(self.b), "ps", "-aq", "--filter"])
        self.assertRegex(argv[6], r"^label=com.docker.compose.project=messenger443-[a-f0-9]{12}$")
        self.assertEqual(child.call_args.kwargs["env"]["DOCKER_HOST"], "unix://" + str(self.b))


if __name__ == "__main__":
    unittest.main()
