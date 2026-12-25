from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from diagnostics import ValidationError

spec = importlib.util.spec_from_file_location("active_release", Path(__file__).with_name("verify-active-release.py"))
active_release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(active_release)


class ActiveReleaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.sha = "a" * 40
        self.release = root / "release"
        self.release.mkdir()
        (self.release / "REVISION").write_text(self.sha)
        (self.release / "web.zip").write_bytes(b"verified bundle")
        env = self.release / "images.env"
        env.write_text("".join(f"{name.upper()}_IMAGE=ghcr.io/messenger-go-team/messenger-{name}@sha256:{'a' * 64}\n"
                               for name in ("auth", "history", "chat")))
        hashes = {name: hashlib.sha256((self.release / name).read_bytes()).hexdigest()
                  for name in ("images.env", "web.zip")}
        self.digest = hashes["web.zip"]
        (self.release / "release-manifest.json").write_text(json.dumps({"revision": self.sha, "files": hashes}))
        self.web = root / "web"
        self.active = self.web / "releases" / f"{self.sha}-{self.digest}"
        (self.active / "app").mkdir(parents=True)
        (self.active / "app" / "index.html").touch()
        (self.active / "REVISION").write_text(self.sha)
        (self.active / "ARTIFACT_SHA256").write_text("sha256:" + self.digest)
        (self.web / "current").symlink_to(self.active)
        self.image = dict(auth="auth.id", history="history.id", chat="chat.id")
        self.running = dict(auth="auth", history="history", chat="chat\nchat2")
        self.container_image = dict(auth="auth.id", history="history.id", chat="chat.id", chat2="chat.id")
        self.revisions = dict.fromkeys(self.image, self.sha)
        self.all_chat = None
        self.frame_gate = "f"
        self.privacy_gate = "f"
        self.privacy_mode = "f"
        self.frame_mode = "f"
        self.docker = self.enterContext(patch.object(active_release, "docker", side_effect=self.inspect))

    def inspect(self, *args):
        if args[:2] == ("image", "inspect"):
            name = next(name for name in self.image if f"messenger-{name}@" in args[-1])
            return f"{self.image[name]} {self.revisions[name]}"
        if args[0] == "compose":
            if "exec" in args:
                if "auth." in args[-1]:
                    return self.privacy_gate if "to_regclass" in args[-1] else self.privacy_mode
                return self.frame_gate if "to_regclass" in args[-1] else self.frame_mode
            if args[-4:] == ("ps", "-a", "-q", "chat") and self.all_chat is not None:
                return self.all_chat
            return self.running[args[-1]]
        self.assertEqual(args[0], "inspect")
        return self.container_image[args[-1]]

    def verify(self, chat_check=None):
        active_release.verify(self.sha, self.digest, self.release, self.web, chat_check)

    def cli(self, *flags):
        argv = ["verify-active-release.py", self.sha, self.digest, str(self.release), *flags]
        with patch.object(active_release, "WEB_ROOT", self.web), patch.object(sys, "argv", argv):
            with redirect_stdout(StringIO()) as output, redirect_stderr(StringIO()):
                active_release.main()
        return output.getvalue()

    def test_exact_active_bundle(self):
        self.verify()
        self.verify("two")

    def test_old_active_web_or_different_artifact_stops_before_docker(self):
        for file in ("REVISION", "ARTIFACT_SHA256"):
            with self.subTest(file=file):
                path = self.active / file
                previous = path.read_text()
                path.write_text("old")
                with self.assertRaisesRegex(ValidationError, "active web release"):
                    self.verify()
                path.write_text(previous)
        self.docker.assert_not_called()

    def test_active_web_outside_releases_is_rejected(self):
        other = self.active.rename(self.web / "not-a-release")
        (self.web / "current").unlink()
        (self.web / "current").symlink_to(other)
        with self.assertRaisesRegex(ValidationError, "active web release"):
            self.verify()

    def test_bundle_image_digest_file_changed(self):
        (self.release / "images.env").write_text("CHAT_IMAGE=other")
        with self.assertRaisesRegex(ValidationError, "images.env differs"):
            self.verify()

    def test_fails_on_old_running_auth_even_if_target_image_is_current(self):
        self.container_image["auth"] = "old.id"
        with self.assertRaisesRegex(ValidationError, "auth: running container differs"):
            self.verify()

    def test_pinned_history_revision_mismatch(self):
        self.revisions["history"] = "b" * 40
        with self.assertRaisesRegex(ValidationError, "history: OCI image revision"):
            self.verify()

    def test_final_check_requires_both_chat_replicas_from_bundle(self):
        self.container_image["chat2"] = "old.id"
        self.verify()
        with self.assertRaisesRegex(ValidationError, "chat: running container differs"):
            self.verify("two")
        self.running["chat"] = "chat"
        with self.assertRaisesRegex(ValidationError, "chat: expected 2"):
            self.verify("two")


    def test_rollback_preflight_accepts_either_survivor_or_both_replicas(self):
        for running in ("chat", "chat2", "chat\nchat2"):
            with self.subTest(running=running):
                self.running["chat"] = running
                self.verify("rollback-preflight")
        self.running["chat"] = "chat2"
        self.assertIn("before rollback", self.cli("--rollback-chat-preflight"))
        with self.assertRaisesRegex(SystemExit, "chat: expected 2"):
            self.cli("--include-chat")

    def test_rollback_preflight_rejects_no_survivor_or_extra_running_replicas(self):
        for running in ("", "chat\nchat2\nchat3"):
            with self.subTest(running=running):
                self.running["chat"] = running
                with self.assertRaisesRegex(ValidationError, "chat: expected 1 or 2"):
                    self.verify("rollback-preflight")

    def test_rollback_checks_every_surviving_image_and_pinned_revision(self):
        self.container_image["chat2"] = "old.id"
        for running, mode in (("chat2", "rollback-preflight"), ("chat\nchat2", "rollback-preflight"),
                              ("chat2", "rollback-postflight")):
            with self.subTest(running=running, mode=mode):
                self.running["chat"] = running
                with self.assertRaisesRegex(ValidationError, "chat: running container differs"):
                    self.verify(mode)
        self.revisions["chat"] = "b" * 40
        with self.assertRaisesRegex(ValidationError, "chat: OCI image revision"):
            self.verify("rollback-preflight")

    def test_rollback_requires_legacy_and_matching_common_release(self):
        for mode in ("rollback-preflight", "rollback-postflight"):
            self.running["chat"] = "chat"
            for installed, enabled in (("t", "t"), ("t", ""), ("", "f")):
                with self.subTest(mode=mode, installed=installed, enabled=enabled):
                    self.frame_gate, self.frame_mode = installed, enabled
                    with self.assertRaisesRegex(ValidationError, "guarded or unknown message transport mode"):
                        self.verify(mode)
            self.frame_gate, self.frame_mode = "t", "f"
            self.verify(mode)
            self.container_image["history"] = "old.id"
            with self.assertRaisesRegex(ValidationError, "history: running container differs"):
                self.verify(mode)
            self.container_image["history"] = self.image["history"]

    def test_rollback_postflight_requires_exactly_one_and_no_leftover_container(self):
        for running in ("", "chat\nchat2"):
            with self.subTest(running=running):
                self.running["chat"] = running
                with self.assertRaisesRegex(ValidationError, "chat: expected 1 running"):
                    self.verify("rollback-postflight")
        self.running["chat"] = "chat"
        self.all_chat = "chat\nchat2"
        with self.assertRaisesRegex(ValidationError, "only the one running container"):
            self.verify("rollback-postflight")
        self.all_chat = "chat"
        self.assertIn("one Chat replica after rollback", self.cli("--rollback-chat-postflight"))

    def test_chat_modes_are_mutually_exclusive(self):
        with self.assertRaises(SystemExit) as error:
            self.cli("--include-chat", "--rollback-chat-preflight")
        self.assertEqual(error.exception.code, 2)
        self.docker.assert_not_called()

    def test_ordinary_verification_refuses_guarded_or_unknown_mode(self):
        for installed, enabled in (("t", "t"), ("t", ""), ("", "f")):
            with self.subTest(installed=installed, enabled=enabled):
                self.frame_gate, self.frame_mode = installed, enabled
                with self.assertRaisesRegex(ValidationError, "guarded or unknown message transport mode"):
                    self.verify()
        self.frame_gate = "t"
        self.frame_mode = "f"
        self.verify()

    def test_ordinary_verification_refuses_active_or_unknown_dm_policy(self):
        for installed, enabled in (("t", "t"), ("t", ""), ("", "f")):
            with self.subTest(installed=installed, enabled=enabled):
                self.privacy_gate, self.privacy_mode = installed, enabled
                with self.assertRaisesRegex(ValidationError, "active or unknown DM policy"):
                    self.verify()
        self.privacy_gate = "t"
        self.privacy_mode = "f"
        self.verify()
