import base64
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
import unittest

from source_delivery import AGE_PREFIX, DeliveryError
from ssh_delivery import FINALIZE, SSH_KEY_BLOB_HEAD, control, deliver, load_retained_ciphertext, ssh_argv


BACKUP_ID = "20261221T140000Z-0000000000000001"
ARCHIVE = AGE_PREFIX + b"synthetic ciphertext" * 64000


class SshDeliveryTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.archive_path = self.root / (BACKUP_ID + ".tar.age")
        self.archive_path.write_bytes(ARCHIVE)
        self.archive_path.chmod(0o600)
        self.known_hosts = self.root / "hostkey"
        self.pin_for("[backup.example.test]:2222")
        self.identity = self.root / "identity"
        self.identity.write_text("synthetic identity placeholder, not a key")
        self.identity.chmod(0o600)
        self.fake = self.root / "fake-ssh"
        self.configure_fake(
            "import hashlib, json, os, sys\n"
            "assert sys.argv[-2:] == ['backup.example.test', 'tiding-backup-receive-v1']\n"
            "assert 'SSH_AUTH_SOCK' not in os.environ and os.environ['SSH_ASKPASS_REQUIRE'] == 'never'\n"
            "header = json.loads(sys.stdin.buffer.readline())\n"
            "data = sys.stdin.buffer.read()\n"
            "assert hashlib.sha256(data).hexdigest() == header['sha256']\n"
            "assert len(data) == header['size_bytes']\n"
            "print(json.dumps(header | {'state': 'stored'}))\n"
        )

    def pin_for(self, hostspec):
        blob = base64.b64encode(SSH_KEY_BLOB_HEAD + bytes(32)).decode("ascii")
        self.known_hosts.write_text(f"{hostspec} ssh-ed25519 {blob}\n")
        self.known_hosts.chmod(0o600)

    def configure_fake(self, body):
        self.fake.write_text("#!/usr/bin/env python3\n" + body)
        self.fake.chmod(0o700)

    def load(self, **overrides):
        args = {
            "backup_id": BACKUP_ID,
            "size_bytes": len(ARCHIVE),
            "sha256": hashlib.sha256(ARCHIVE).hexdigest(),
            "max_bytes": 4 * 1024 * 1024,
        } | overrides
        return load_retained_ciphertext(self.archive_path, **args)

    def target(self):
        return {
            "host": "backup.example.test", "user": "tiding-submit", "port": 2222,
            "identity": self.identity, "known_hosts": self.known_hosts, "executable": str(self.fake),
        }

    def send(self, timeout=5):
        return deliver(self.load(), **self.target(), timeout_seconds=timeout)

    def test_strict_host_key_identity_and_fixed_remote_marker_argv(self):
        argv = ssh_argv(**self.target())
        for option in (
            "BatchMode=yes", "PreferredAuthentications=publickey", "IdentitiesOnly=yes", "IdentityAgent=none",
            "StrictHostKeyChecking=yes", "GlobalKnownHostsFile=none", "ClearAllForwardings=yes",
            "ForwardAgent=no", "ForwardX11=no", "ControlPath=none", "ProxyCommand=none", "UpdateHostKeys=no",
            f"UserKnownHostsFile={self.known_hosts}", "HostKeyAlgorithms=ssh-ed25519",
        ):
            self.assertIn(option, argv)
        self.assertIn(str(self.identity), argv)
        self.assertEqual(argv[1:4], ["-F", "/dev/null", "-T"])
        self.assertEqual(argv[-2:], ["backup.example.test", "tiding-backup-receive-v1"])

    def test_bad_pins_and_ambiguous_destinations_never_spawn(self):
        for hostspec in ("backup.example.test", "[backup.example.test]:22", "*", "@cert-authority"):
            with self.subTest(hostspec=hostspec):
                self.pin_for(hostspec)
                with self.assertRaisesRegex(DeliveryError, "exact host and port"):
                    self.send()
        self.pin_for("[backup.example.test]:2222")
        for raw in ("-oProxyCommand=oops", "bad host", "user@backup.example.test"):
            with self.subTest(raw=raw):
                with self.assertRaisesRegex(DeliveryError, "invalid SSH host"):
                    ssh_argv(**(self.target() | {"host": raw}))
        with self.assertRaisesRegex(DeliveryError, "invalid SSH user"):
            ssh_argv(**(self.target() | {"user": "-oBatchMode=no"}))
        self.known_hosts.write_bytes(self.known_hosts.read_bytes() * 2)
        with self.assertRaisesRegex(DeliveryError, "exactly one"):
            self.send()

    def test_untrusted_files_and_changed_ciphertext_rejected(self):
        self.identity.chmod(0o644)
        with self.assertRaisesRegex(DeliveryError, "untrusted SSH key"):
            self.send()
        self.identity.chmod(0o600)
        self.archive_path.write_bytes(ARCHIVE[:-1] + b"!")
        with self.assertRaisesRegex(DeliveryError, "saved checksum"):
            self.load()
        with self.assertRaisesRegex(DeliveryError, "retained backup ID"):
            self.load(backup_id="20261221T140000Z-0000000000000002")

    def test_large_frame_exact_receipt_and_reconstruct_retained_retry(self):
        first = self.send()
        reopened = self.send()
        self.assertEqual(json.loads(first), json.loads(reopened))
        self.assertEqual(self.archive_path.read_bytes(), ARCHIVE)

    def test_ack_is_required_even_after_successful_local_exit(self):
        for bad in (
            "print('{}')",
            "print('x' * 1025)",
            "print(json.dumps(header | {'state': 'stored', 'size_bytes': 1}))",
            "print(json.dumps(header | {'state': 'stored'})); sys.exit(1)",
        ):
            with self.subTest(bad=bad):
                self.configure_fake("import json, sys\nheader = json.loads(sys.stdin.buffer.readline())\nsys.stdin.buffer.read()\n" + bad + "\n")
                with self.assertRaises(DeliveryError):
                    self.send()

    def test_control_uses_pinned_transport_and_strict_response(self):
        for response, expected in (('{"ok": true}', True), ('{"ok": false}', False),
                                   ('{"ok": 1}', None), ('{"ok": true, "ok": false}', None)):
            self.configure_fake(
                "import json, sys\n"
                "assert sys.argv[-2:] == ['backup.example.test', 'tiding-backup-finalize-v1']\n"
                "assert json.load(sys.stdin) == {'backup_id': 'example'}\n"
                f"print({response!r})\n"
            )
            if expected is None:
                with self.assertRaisesRegex(DeliveryError, "control response"):
                    control(FINALIZE, {"backup_id": "example"}, **self.target(), timeout_seconds=5)
            else:
                self.assertIs(control(FINALIZE, {"backup_id": "example"}, **self.target(), timeout_seconds=5),
                              expected)
        with self.assertRaisesRegex(DeliveryError, "invalid receiver control"):
            control("unapproved-operation", {}, **self.target(), timeout_seconds=5)

    def test_blocked_pipe_and_early_remote_exit_do_not_hang(self):
        self.configure_fake("import time\ntime.sleep(10)\n")
        started = time.monotonic()
        with self.assertRaisesRegex(DeliveryError, "deadline"):
            self.send(timeout=0.25)
        self.assertLess(time.monotonic() - started, 3)
        self.configure_fake("raise SystemExit(7)\n")
        with self.assertRaisesRegex(DeliveryError, "closed before full frame"):
            self.send()


if __name__ == "__main__":
    unittest.main()
