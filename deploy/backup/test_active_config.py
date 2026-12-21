import hashlib
import json
import os
from pathlib import Path
import socket
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import active_config as ac


EDGE_ID = "e" * 64
INGRESS_ID = "1" * 64
IMAGE_ID = "sha256:" + ("f" * 64)
STARTED = "2026-12-21T11:02:24.344523824Z"
BASE = (ac.NGINX_HEADER + b"events {}\nhttp { include /etc/nginx/messenger/snippets/limit.conf; }\n\n"
        b"# configuration file /etc/nginx/messenger/snippets/limit.conf:\nclient_max_body_size 10m;\n\n")


class ComposeFixture:
    def __init__(self, base):
        self.root = base / "production"
        self.root.mkdir()
        self.base = self.root / "compose.yaml"
        self.base.write_text("services:\n  ingress: {image: nginx}\n")
        self.extra = self.root / "override.yaml"
        self.extra.write_text("services:\n  ingress: {restart: always}\n")
        self.env = base / "secrets.env"
        self.env.write_text("JWT_SECRET=fixture-secret-never-returned\n")
        self.rows = {name: (SimpleNamespace(id=f"{i:064x}", image=IMAGE_ID),) for i, name in enumerate(sorted(ac.SERVICES), 1)}
        self.rows["chat"] += (SimpleNamespace(id=f"{33:064x}", image=IMAGE_ID),)
        self.model = dict.fromkeys(ac.SERVICES, "a" * 64)
        self.activated = dict(self.model)
        self.effective = {
            "auth": ["JWT_SECRET", "AUTH_DATABASE_URL"],
            "history": ["AUTH_BASE_URL=http://auth:8080", "HISTORY_WEBPUSH_SUBJECT=",
                        "HISTORY_ATTACHMENTS_UPLOADS_ENABLED=false", "HISTORY_ATTACHMENTS_QUOTA_BYTES=1610612736",
                        "HISTORY_ATTACHMENTS_MIN_FREE_BYTES=2147483648", "HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE=3",
                        "HISTORY_ATTACHMENTS_MAX_FILE_BYTES=10485760", "HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES=31457280",
                        "HISTORY_DATABASE_URL", "AUTH_INTERNAL_TOKEN", "HISTORY_WEBPUSH_PRIVATE_KEY"],
            "postgres": ["POSTGRES_DB=messenger_production", "POSTGRES_USER=postgres", "POSTGRES_PASSWORD"],
            "chat": ["CHAT_BROKER=redis", "HISTORY_GRPC_ADDR=history:9090", "WS_ALLOWED_ORIGINS=https://tidingm.ru",
                     "REDIS_URL", "JWT_SECRET"],
            "redis": ["REDIS_PASSWORD"],
            "ingress": [],
        }
        self.changed_input = None
        self.commands = []

    def run(self, args, _deadline, _limit=ac.MAX_REPLY):
        self.commands.append(args)
        if ac.ENV_TEMPLATE in args:
            return ("\n".join("\t".join((item.id, "[]", *(json.dumps(v) for v in self.effective[name])))
                               for name, items in self.rows.items() for item in items) + "\n").encode()
        if ac.IMAGE_NAMES_TEMPLATE in args:
            return (IMAGE_ID + "\t\"PATH\"\n").encode()
        if "inspect" in args:
            return ("\n".join("\t".join((
                item.id, "true", ac.PROJECT, name, str(self.root),
                str(self.base) + "," + str(self.changed_input if name == "redis" and self.changed_input
                                            else self.extra), str(self.env), self.activated[name], "2.41.0",
            )) for name, items in self.rows.items() for item in items) + "\n").encode()
        if "version" in args:
            return b"v2.41.0+ds1-0ubuntu1~24.04.1\n"
        assert args[-3:] == ("config", "--hash", "*")
        assert self.extra.read_text()
        return "".join(f"{name} {value}\n" for name, value in self.model.items()).encode()


class NginxFixture:
    def __init__(self, root, *, edge=False):
        self.root = root
        self.edge = edge
        self.ident = EDGE_ID if edge else INGRESS_ID
        self.anchor = ac.EDGE_NAME if edge else self.ident
        self.filename = str(ac.EDGE_MAIN if edge else root / "nginx.conf")
        self.target = root / "activation.json"
        self.dump = BASE
        self.generation = b"m 4050\nw 26 4051\nw 27 4051\n"
        self.commands = []
        self.ready_probes = []
        self.drain_count = 0

    def locate(self, deadline):
        return ac.nginx_instance(("/sbin/mock-docker",), self.anchor, deadline,
                                 edge=self.edge, root=self.root, run=self.run)

    def run(self, args, _deadline, _limit=ac.MAX_REPLY):
        self.commands.append(args)
        if "inspect" in args:
            mounts = [{"Type": "bind", "Destination": ac.NGINX_MAIN, "Source": self.filename, "RW": False}]
            if not self.edge:
                mounts.append({"Type": "bind", "Destination": ac.NGINX_SNIPPETS,
                               "Source": str(self.root.parent / "nginx/snippets"), "RW": False})
            return ("\t".join((self.ident, "/" + self.anchor, "true", STARTED, IMAGE_ID,
                               json.dumps(mounts))) + "\n").encode()
        self.assert_exact_exec(args)
        if args[-1] == ac.GENERATION_SCRIPT:
            if self.drain_count:
                self.drain_count -= 1
                return self.generation + b"d 26 4051\nd 27 4051\n"
            return self.generation
        if args[-1] == "-T":
            return self.dump
        if args[-2:] == ("-s", "reload"):
            self.generation = b"m 4050\nw 29 4052\nw 30 4052\n"
            return b""
        raise AssertionError(args)

    def assert_exact_exec(self, args):
        assert args[1:3] == ("exec", self.ident)

    def activate(self, deadline):
        digest = ac.reload_and_attest(("/sbin/mock-docker",), lambda: self.locate(deadline), self.target,
                                     deadline, run=self.run, health=lambda: self.ready_probes.append(True))
        assert self.ready_probes == [True]
        return digest

    def check(self, deadline):
        return ac.verify_nginx(("/sbin/mock-docker",), lambda: self.locate(deadline), self.target,
                               deadline, run=self.run)


class TestEffectiveConfig(unittest.TestCase):
    def setUp(self):
        # /tmp is intentionally not an acceptable production trust ancestor.
        self.tmp = tempfile.TemporaryDirectory(dir=Path.home())
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.deadline = time.monotonic_ns() + 20 * ac.NS

    def test_running_compose_labels_select_ordered_overrides_and_own_model_hash(self):
        fx = ComposeFixture(self.root)
        digest, directory = ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)
        self.assertEqual(directory, fx.root)
        self.assertEqual(digest, {
            "compose/01.yaml": hashlib.sha256(fx.base.read_bytes()).hexdigest(),
            "compose/02.yaml": hashlib.sha256(fx.extra.read_bytes()).hexdigest(),
        })
        command = next(arg for arg in fx.commands if "--hash" in arg)
        self.assertLess(command.index(str(fx.base)), command.index(str(fx.extra)))
        self.assertNotIn("fixture-secret", repr(digest) + repr(fx.commands))
        # Uncommitted override tuning can invalidate an unchanged image.
        fx.extra.write_text("services:\n  ingress: {restart: never}\n")
        fx.model["ingress"] = "b" * 64
        with self.assertRaisesRegex(ac.ConfigError, "effective source"):
            ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)

    def test_model_hash_never_masks_raw_override_change_or_external_fragments(self):
        fx = ComposeFixture(self.root)
        before, _ = ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)
        fx.extra.write_text(fx.extra.read_text() + "# a host-only edit\n")
        after, _ = ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)
        self.assertNotEqual(before, after)
        for unsupported in ("include: [unsaved.yml]\n", 'services: {ingress: { "extends": hidden }}',
                            "services:\n  ingress:\n    env_file: [local.env]\n",
                            'services:\n  ingress:\n    "exte\\x6eds": hidden\n'):
            with self.subTest(unsupported=unsupported):
                fx.extra.write_text(unsupported)
                with self.assertRaisesRegex(ac.ConfigError, "unsupported external"):
                    ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)

    def test_recreated_service_with_env_file_change_requires_new_release_proof(self):
        fx = ComposeFixture(self.root)
        compose_before, _ = ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)
        public_before = ac.read_effective_settings(("docker",), fx.rows, self.deadline, run=fx.run)
        env_digest = ac.nonsecret_digest(public_before)
        fx.env.write_text(fx.env.read_text() + "HISTORY_ATTACHMENTS_UPLOADS_ENABLED=true\\n")
        fx.effective["history"][2] = "HISTORY_ATTACHMENTS_UPLOADS_ENABLED=true"
        fx.model["history"] = fx.activated["history"] = "b" * 64
        compose_after, _ = ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)
        public_after = ac.read_effective_settings(("docker",), fx.rows, self.deadline, run=fx.run)
        self.assertEqual(compose_before, compose_after)
        self.assertNotEqual(ac.nonsecret_digest(public_after), env_digest)
        self.assertNotIn("JWT_SECRET", repr(public_before) + repr(public_after))
        self.assertNotIn("fixture-secret", repr(public_before) + repr(public_after))
        fx.effective["history"].append("UNAPPROVED_UPLOAD_MODE")
        with self.assertRaisesRegex(ac.ConfigError, "unsupported runtime setting"):
            ac.read_effective_settings(("docker",), fx.rows, self.deadline, run=fx.run)

    def test_mixed_container_override_profiles_are_not_substituted(self):
        fx = ComposeFixture(self.root)
        fx.changed_input = fx.root / "old.yaml"
        with self.assertRaisesRegex(ac.ConfigError, "ordered overrides"):
            ac.compose_sums(("docker",), fx.rows, self.deadline, run=fx.run)

    def test_both_nginx_layers_reject_modified_include_or_unattested_worker_generation(self):
        for edge in (False, True):
            with self.subTest(edge=edge):
                root = self.root / ("edge" if edge else "inner")
                root.mkdir(mode=0o700)
                fx = NginxFixture(root, edge=edge)
                original = fx.activate(self.deadline)
                self.assertEqual(fx.check(self.deadline), original)
                fx.dump = BASE.replace(b"10m", b"16m")
                with self.assertRaisesRegex(ac.ConfigError, "unapproved on-disk changes"):
                    fx.check(self.deadline)
                fx.dump = BASE
                fx.generation = b"m 4050\nw 62 4060\nw 67 4060\n"
                with self.assertRaisesRegex(ac.ConfigError, "unverified worker generation"):
                    fx.check(self.deadline)
                fx.generation = b"m 4050\nw 29 4052\nw 30 4052\n"
                self.assertEqual(fx.check(self.deadline), original)

    def test_wrong_config_mount_and_unknown_include_fail_closed(self):
        fx = NginxFixture(self.root)
        filename = fx.filename
        fx.filename = str(self.root / "copied-nginx.conf")
        with self.assertRaisesRegex(ac.ConfigError, "active Compose checkout"):
            fx.locate(self.deadline)
        fx.filename = filename
        fx.dump = BASE + b"# configuration file /private/server.key:\nnot allowed\n"
        with self.assertRaisesRegex(ac.ConfigError, "outside the approved"):
            fx.activate(self.deadline)

    def test_no_fresh_attestation_if_old_nginx_workers_or_health_failure(self):
        fx = NginxFixture(self.root)
        with patch.object(fx, "ready_probes", []):
            with self.assertRaisesRegex(ac.ConfigError, "failed probe"):
                ac.reload_and_attest(("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline,
                                     run=fx.run, health=lambda: (_ for _ in ()).throw(ac.ConfigError("failed probe")))
        self.assertFalse(fx.target.exists())
        fx.generation = b"m 4050\nw 26 4051\nw 27 4051\n"
        # After the reload one read still sees a draining generation. Do not
        # attest until the old worker has left and the new workers are ready.
        real = fx.run
        def draining_first(args, deadline, limit=ac.MAX_REPLY):
            output = real(args, deadline, limit)
            if args[-1] == "reload":
                fx.drain_count = 1
            return output
        with patch.object(fx, "run", draining_first):
            self.assertEqual(fx.activate(self.deadline), hashlib.sha256(BASE).hexdigest())
        self.assertTrue(fx.target.exists())

    def test_outer_digest_socket_checks_uid_and_ignores_all_client_bytes(self):
        first, second = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with first, second:
            second.send(b"attempted path or shell argument")
            with patch.object(ac, "verify_nginx", return_value=("b" * 64, "f" * 64)) as proof:
                ac.edge_handler(first, self.deadline, uid=os.geteuid())
                self.assertEqual(second.recv(131), b"b" * 64 + b"\n" + b"f" * 64 + b"\n")
                # Bytes remain unread by the actual handler.
                self.assertEqual(first.recv(128), b"attempted path or shell argument")
                self.assertEqual(proof.call_args.args[0], ac.EDGE_DOCKER)
                self.assertIs(proof.call_args.kwargs["include_image"], True)
            with self.assertRaisesRegex(ac.ConfigError, "dedicated user"):
                ac.edge_handler(first, self.deadline, uid=os.geteuid() + 1)


if __name__ == "__main__":
    unittest.main()
