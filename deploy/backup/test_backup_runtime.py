from hashlib import sha256
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import socket
import struct
import sys
import unittest
from unittest.mock import Mock, patch

import backup_runtime as runtime
from capture_coordinator import CaptureError


class SourceRuntimeWiring(unittest.TestCase):
    def peer(self, uid):
        peer = Mock()
        peer.getsockopt.return_value = struct.pack("3i", 1, uid, uid)
        return peer

    def test_systemd_listener_root_only_accepted_by_production_client(self):
        with patch("backup_runtime.os.geteuid", return_value=1001):
            runtime.source_peer(self.peer(1001))
            runtime.source_peer(self.peer(0), client_to_systemd=True)
            with self.assertRaises(CaptureError):
                runtime.source_peer(self.peer(0))
            with self.assertRaises(CaptureError):
                runtime.source_peer(self.peer(1002), client_to_systemd=True)

    def test_production_source_config_requires_the_explicit_volume_uuid(self):
        template = json.loads(Path(__file__).with_name("source-config.example.json").read_text())
        self.assertIn("capture_luks_uuid", template)
        without_pin = {key: value for key, value in template.items() if key != "capture_luks_uuid"}
        with (patch("backup_runtime.os.geteuid", return_value=1001),
              patch("backup_runtime.pwd.getpwuid", return_value=SimpleNamespace(pw_name=runtime.USER)),
              patch("backup_runtime.trusted_path")):
            for cfg, message in ((without_pin, "configuration fields differ"),
                                 (template, "canonical LUKS2 UUID"),
                                 (template | {"capture_luks_uuid": None}, "canonical LUKS2 UUID"),
                                 (template | {"capture_luks_uuid": "ffffffff-ffff-ffff-ffff-ffffffffffff",
                                              "uid": 0}, "source identity pin differs")):
                with self.subTest(message=message):
                    with (patch("backup_runtime.private_file",
                                return_value=io.BytesIO(json.dumps(cfg).encode())),
                          self.assertRaisesRegex(CaptureError, message)):
                        runtime.load_source(runtime.DEFAULT_CONFIG, lab=False)

    def test_watchdog_request_uses_exact_authoritative_attempt_start(self):
        started = "2026-12-21T17:20:01Z"
        original = "2026-12-21T17:20:00Z"
        source = SimpleNamespace(
            cfg={"max_capture_bytes": 17, "archive_timeout_seconds": 5, "retry_max_age_seconds": 10},
            restore_tool=Path("/bin/false"), verify_release=Mock(), mirror_attempt=Mock(),
            paths=SimpleNamespace(job=object(), attempts=object()), ssh_opts={},
        )

        def job(_paths, hooks, **_kwargs):
            hooks.record_attempt(state="started", started_at=started, updated_at=started)
            self.assertEqual(hooks.capture.__self__.started_at, started)
            return SimpleNamespace(
                disposition="accepted", point=SimpleNamespace(backup_id="test", snapshot_at=started),
            )

        with patch("backup_runtime.utc_now", return_value=original), \
                patch("backup_runtime.freshness.record_attempt", return_value=True), \
                patch("backup_runtime.run_job", side_effect=job), \
                patch("builtins.print"):
            self.assertEqual(runtime.run_source(source, False, None), 0)
        source.mirror_attempt.assert_called_once_with("started", started, started)

    def test_receiver_verification_commands_use_measured_control_timeout(self):
        source = SimpleNamespace(
            cfg={"max_capture_bytes": 17, "archive_timeout_seconds": 5, "retry_max_age_seconds": 10,
                 "control_timeout_seconds": 120},
            restore_tool=Path("/bin/false"), verify_release=Mock(), mirror_attempt=Mock(),
            paths=SimpleNamespace(job=object(), attempts=object()), ssh_opts={"timeout_seconds": 9},
        )

        def job(_paths, hooks, **_kwargs):
            self.assertTrue(hooks.publish_usable(backup_id="test"))
            self.assertTrue(hooks.is_superseded(backup_id="test", snapshot_at="test-clock"))
            return SimpleNamespace(
                disposition="accepted", point=SimpleNamespace(backup_id="test", snapshot_at="test-clock"),
            )

        with patch("backup_runtime.control", return_value=True) as control, \
                patch("backup_runtime.run_job", side_effect=job), patch("builtins.print"):
            self.assertEqual(runtime.run_source(source, False, None), 0)
        self.assertEqual([entry.kwargs["timeout_seconds"] for entry in control.call_args_list], [120, 120])
        self.assertEqual(control.call_args_list[0].args[1]["pre_migration"], False)

    def test_mismatched_runtime_cannot_use_another_valid_archived_release(self):
        manifest = {
            "version": 1, "release_id": "release-a", "app_sha": "a" * 40, "config_sha": "b" * 40,
            "images": {name: "sha256:" + "c" * 64 for name in runtime.INVENTORY},
            "config_checksums": {"compose.yaml": "d" * 64},
            "schemas": {"auth": 3, "history": 11},
            "artifacts": {role: {"file": role + ".archive", "size_bytes": 1, "sha256": "e" * 64}
                          for role in ("web", "release", "source", "images", "config", "operations")},
        }
        raw = json.dumps(manifest).encode("ascii")
        release = {"id": "release-a", "manifest_sha256": sha256(raw).hexdigest()}
        cfg = {key: manifest[key] for key in ("app_sha", "config_sha", "images")}
        config = manifest["config_checksums"]
        self.assertEqual(runtime.verify_local_manifest(raw, release, cfg, config), manifest)
        for key in ("app_sha", "config_sha"):
            with self.subTest(key=key), self.assertRaisesRegex(CaptureError, "do not match archived release"):
                runtime.verify_local_manifest(raw, release, cfg | {key: "f" * 40}, config)
        with self.assertRaisesRegex(CaptureError, "do not match archived release"):
            runtime.verify_local_manifest(raw, release, cfg, {"compose.yaml": "f" * 64})
        changed = cfg["images"] | {"history": "sha256:" + "f" * 64}
        with self.assertRaisesRegex(CaptureError, "do not match archived release"):
            runtime.verify_local_manifest(raw, release, cfg | {"images": changed}, config)

    def test_web_activation_must_match_known_artifact(self):
        with tempfile.TemporaryDirectory() as work:
            app, digest = "a" * 40, "b" * 64
            root = Path(work)
            archived = root / "releases" / f"{app}-{digest}"
            (archived / "app").mkdir(parents=True)
            (archived / "app/index.html").touch()
            (archived / "REVISION").write_text(app + "\n")
            (archived / "ARTIFACT_SHA256").write_text("sha256:" + digest + "\n")
            (root / "current").symlink_to(archived)
            runtime.verify_active_web(root, app, digest)
            (archived / "ARTIFACT_SHA256").write_text("sha256:" + "c" * 64 + "\n")
            with self.assertRaisesRegex(CaptureError, "runtime marker changed"):
                runtime.verify_active_web(root, app, digest)

    def test_operator_entry_holds_same_exclusive_lock_during_command(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            paths = runtime.Paths(root)
            paths.initialize()
            source = SimpleNamespace(
                paths=paths, plan=lambda _id: SimpleNamespace(
                    state_dir=paths.journal, project="test", shared_lock=paths.lock,
                ),
            )
            # A separate process tries exactly the same inode while the
            # supported maintenance entrypoint waits for it.
            child = (
                "import errno, fcntl, os, sys\n"
                "fd=os.open(sys.argv[1], os.O_RDWR)\n"
                "try:\n fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                "except BlockingIOError:\n sys.exit(0)\n"
                "sys.exit(1)\n"
            )
            self.assertEqual(runtime.maintenance(source, [sys.executable, "-c", child, str(paths.lock)]), 0)

    def test_source_server_rejects_non_capture_socket_data_without_mutation(self):
        source = SimpleNamespace(lab=True)
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with a, b, patch("backup_runtime.take_snapshot") as capture:
            runtime.send_packet(a, {"op": "unknown"})
            self.assertFalse(runtime.handle(b, source))
            self.assertEqual(runtime.read_packet(a), {"ok": False})
            capture.assert_not_called()


if __name__ == "__main__":
    unittest.main()
