import errno
import fcntl
import hashlib
import json
import os
import signal
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import shutil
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
        self.long_drain = False
        self.retiring = b"d 26 4051\nd 27 4051\n"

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
                return self.generation + self.retiring
            return self.generation + (self.retiring if self.long_drain else b"")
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


class TestEdgeMaintenanceAdmission(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=Path.home())
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.lock = self.root / "maintenance.lock"
        self.lock.touch(mode=0o600)
        self.uid, self.gid = os.geteuid(), os.getegid()

    def run_edge(self, operation, *, journal_status=0, expect_busy=False):
        with patch.object(ac, "SOURCE_ROOT", self.root), \
             patch.object(ac, "EDGE_STATE", self.root), \
             patch.object(ac.sys, "argv", ["active_config.py", operation]), \
             patch.object(ac.pwd, "getpwnam", return_value=SimpleNamespace(
                 pw_uid=self.uid, pw_gid=self.gid)), \
             patch.object(ac.os, "geteuid", return_value=0), \
             patch.object(ac.subprocess, "run") as journal, \
             patch.object(ac, "reload_and_attest") as reload, \
             patch.object(ac, "finish_nginx_activation") as finish:
            def assert_lock_busy():
                with self.lock.open("rb") as competing:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(competing, fcntl.LOCK_EX | fcntl.LOCK_NB)

            def check_journal(command, **_kwargs):
                assert_lock_busy()
                self.assertEqual(command[-1], "check-journal")
                return SimpleNamespace(returncode=journal_status)

            def change_edge(*_args, **_kwargs):
                assert_lock_busy()
                journal.assert_called_once()

            journal.side_effect = check_journal
            reload.side_effect = finish.side_effect = change_edge
            if expect_busy:
                with self.assertRaises(BlockingIOError):
                    ac.main()
                journal.assert_not_called()
                reload.assert_not_called()
                finish.assert_not_called()
            elif journal_status:
                with self.assertRaisesRegex(ac.ConfigError, "source recovery journal not cleared"):
                    ac.main()
                journal.assert_called_once()
                reload.assert_not_called()
                finish.assert_not_called()
            else:
                ac.main()
                journal.assert_called_once()
                (reload if operation == "reload-edge" else finish).assert_called_once()
                (finish if operation == "reload-edge" else reload).assert_not_called()

    def test_busy_shared_lock_rejects_both_edge_phases_before_check_or_reload(self):
        for operation in ("reload-edge", "finish-edge"):
            with self.subTest(operation=operation), self.lock.open("rb") as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.run_edge(operation, expect_busy=True)

    def test_journal_rejected_before_edge_phase_under_shared_lock(self):
        for operation in ("reload-edge", "finish-edge"):
            with self.subTest(operation=operation):
                self.run_edge(operation, journal_status=1)
                with self.lock.open("rb") as released:
                    fcntl.flock(released, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_edge_activation_phases_hold_lock_then_release_for_next_phase(self):
        for operation in ("reload-edge", "finish-edge", "reload-edge"):
            self.run_edge(operation)
            with self.lock.open("rb") as released:
                fcntl.flock(released, fcntl.LOCK_EX | fcntl.LOCK_NB)


class TestEffectiveConfig(unittest.TestCase):
    def setUp(self):
        # /tmp is intentionally not an acceptable production trust ancestor.
        self.tmp = tempfile.TemporaryDirectory(dir=Path.home())
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.deadline = time.monotonic_ns() + 20 * ac.NS

    def test_compose_uses_an_empty_config_in_the_same_clean_environment(self):
        clean = self.root / "docker-cli"
        clean.mkdir()
        # Real subprocess: the fixture rejects the old /dev/null value and
        # can never access the operator's Docker daemon.
        docker = self.root / "docker"
        docker.write_text(
            "#!/usr/bin/python3\nimport os, sys\n"
            f"assert os.environ == {ac.ENV | {'DOCKER_CONFIG': str(clean)}!r}\n"
            "assert sys.argv[1:] == ['--host', 'unix:///not-connected', 'compose', 'version', '--short']\n"
            "print('2.40.3')\n"
        )
        docker.chmod(0o700)
        argv = (str(docker), "--host", "unix:///not-connected", "compose", "version", "--short")
        with patch.object(ac, "DOCKER_CLI_CONFIG", clean), patch.object(ac, "protected") as protected:
            self.assertEqual(ac.subprocess_read(argv, self.deadline), b"2.40.3\n")
            protected.assert_called_once_with(clean, owners={0}, directory=True)
            (clean / "config.json").touch()
            with patch.object(ac.subprocess, "Popen") as process:
                with self.assertRaisesRegex(ac.ConfigError, "must be empty"):
                    ac.subprocess_read(argv, self.deadline)
                process.assert_not_called()

    def test_compose_rejects_untrusted_config_path_before_cli(self):
        clean = self.root / "docker-cli"
        clean.symlink_to(self.root, target_is_directory=True)
        argv = ("docker", "--host", "unix:///not-connected", "compose", "version", "--short")
        with patch.object(ac, "DOCKER_CLI_CONFIG", clean), patch.object(ac.subprocess, "Popen") as process:
            with self.assertRaisesRegex(ac.ConfigError, "ownership or mode"):
                ac.subprocess_read(argv, self.deadline)
            process.assert_not_called()

    def test_real_system_compose_plugin_runs_from_the_clean_environment(self):
        docker = os.getenv("TIDING_TEST_DOCKER_CLI") or shutil.which("docker")
        if not docker:
            self.skipTest("Docker CLI unavailable")
        clean = self.root / "docker-cli"
        clean.mkdir()
        argv = (docker, "--host", "unix:///not-connected", "compose", "version", "--short")
        discovery = subprocess.run(argv, env=ac.ENV | {"DOCKER_CONFIG": str(clean)}, cwd="/",
                                   capture_output=True, timeout=5, check=False)
        if os.getenv("TIDING_TEST_DOCKER_CLI") is None and discovery.returncode:
            self.skipTest("system Compose plugin unavailable")
        self.assertEqual(discovery.returncode, 0)
        # Production directory trust and denial are verified separately.
        with patch.object(ac, "DOCKER_CLI_CONFIG", clean), patch.object(ac, "protected"):
            self.assertRegex(ac.subprocess_read(argv, self.deadline).decode().strip(), ac.VERSION)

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

    def test_edge_activation_needs_real_reservation_before_hup(self):
        for number in (errno.ENOSPC, errno.EDQUOT):
            with self.subTest(errno=number):
                fx = NginxFixture(self.root, edge=True)
                fx.target.write_bytes(b"{}\n")
                fx.target.chmod(0o600)
                before = fx.target.stat().st_ino
                with (patch.object(ac.os, "posix_fallocate", side_effect=OSError(number, "fixture full")),
                      self.assertRaises(OSError) as exc):
                    fx.activate(self.deadline)
                self.assertEqual(exc.exception.errno, number)
                self.assertFalse(any(cmd[-1] == "reload" for cmd in fx.commands))
                self.assertEqual(fx.target.stat().st_ino, before)
                self.assertEqual(fx.target.read_bytes(), b"{}\n")
                self.assertEqual(list(self.root.glob(".tiding-reserve-*")), [])

    def test_edge_attestation_uses_no_new_inode_or_allocation_after_hup(self):
        for drain in (False, True):
            with self.subTest(drain=drain):
                state = self.root / str(drain)
                state.mkdir(mode=0o700)
                fx = NginxFixture(state, edge=True)
                full = False
                real_open, allocate, run = ac.os.open, ac.os.posix_fallocate, fx.run

                def no_new_file(path, flags, *args, **kwargs):
                    if full and flags & os.O_CREAT:
                        raise OSError(errno.ENOSPC, "fixture inode table full")
                    return real_open(path, flags, *args, **kwargs)

                def no_new_blocks(*args):
                    if full:
                        raise OSError(errno.ENOSPC, "fixture block allocation full")
                    return allocate(*args)

                def signal(args, deadline, limit=ac.MAX_REPLY):
                    nonlocal full
                    if args[-1] == "reload":
                        files = list(state.glob(".tiding-reserve-*"))
                        self.assertEqual(len(files), 1)
                        self.assertEqual(fx.target.read_bytes(), b"{}\n")
                        info = files[0].stat()
                        self.assertGreaterEqual(info.st_blocks * 512, info.st_size)
                        self.assertEqual(info.st_dev, fx.target.stat().st_dev)
                        full = True
                        fx.long_drain = drain
                    return run(args, deadline, limit)

                with (patch.object(ac.os, "open", side_effect=no_new_file),
                      patch.object(ac.os, "posix_fallocate", side_effect=no_new_blocks),
                      patch.object(fx, "run", side_effect=signal)):
                    if drain:
                        with self.assertRaisesRegex(ac.ConfigError, "accepted the reload; waiting"):
                            fx.activate(self.deadline)
                    else:
                        fx.activate(self.deadline)
                self.assertTrue(full)
                stamp = json.loads(fx.target.read_bytes())
                self.assertEqual(stamp.get("phase"), "pending-drain" if drain else None)
                self.assertEqual((stamp["activation"] if drain else stamp)["workers"], ["29 4052", "30 4052"])
                self.assertEqual(list(state.glob(".tiding-reserve-*")), [])

    def test_no_fresh_attestation_if_old_nginx_workers_or_health_failure(self):
        fx = NginxFixture(self.root)
        with patch.object(fx, "ready_probes", []):
            with self.assertRaisesRegex(ac.ConfigError, "failed probe"):
                ac.reload_and_attest(("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline,
                                     run=fx.run, health=lambda: (_ for _ in ()).throw(ac.ConfigError("failed probe")))
        self.assertEqual(fx.target.read_bytes(), b"{}\n")
        with self.assertRaisesRegex(ac.ConfigError, "use finish"):
            fx.activate(self.deadline)
        with self.assertRaisesRegex(ac.ConfigError, "no completed activation proof"):
            ac.finish_nginx_activation(
                ("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline, run=fx.run)
        self.assertEqual(sum(cmd[-1] == "reload" for cmd in fx.commands), 1)
        later = self.root / "later"
        later.mkdir(mode=0o700)
        fx = NginxFixture(later)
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

    def test_durable_pending_survives_reload_deadline_and_finishes_without_second_hup(self):
        for edge in (False, True):
            with self.subTest(edge=edge):
                root = self.root / ("long-edge" if edge else "long-inner")
                root.mkdir(mode=0o700)
                fx = NginxFixture(root, edge=edge)
                current = [time.monotonic_ns()]
                original_deadline = current[0] + 90 * ac.NS
                real = fx.run
                def long_websocket(args, deadline, limit=ac.MAX_REPLY):
                    output = real(args, deadline, limit)
                    if args[-1] == "reload":
                        fx.long_drain = True
                    return output
                with patch.object(fx, "run", long_websocket), patch.object(ac.time, "monotonic_ns",
                                                                          side_effect=lambda: current[0]):
                    with self.assertRaisesRegex(ac.ConfigError, "accepted the reload; waiting"):
                        fx.activate(original_deadline)
                    saved_bytes = fx.target.read_bytes()
                    stamp = json.loads(saved_bytes)
                    self.assertEqual(stamp["phase"], "pending-drain")
                    self.assertEqual(stamp["retiring"], ["26 4051", "27 4051"])
                    self.assertEqual(stamp["activation"]["image"], IMAGE_ID)
                    self.assertEqual(stamp["activation"]["started"], STARTED)
                    self.assertEqual(stamp["activation"]["container"], fx.ident)
                    self.assertEqual(stamp["activation"]["master"], "m 4050")
                    self.assertEqual(stamp["activation"]["workers"], ["29 4052", "30 4052"])
                    self.assertEqual(stamp["activation"]["sha256"], hashlib.sha256(BASE).hexdigest())
                    current[0] = original_deadline + ac.NS
                    later = current[0] + 20 * ac.NS
                    with self.assertRaisesRegex(ac.ConfigError, "still serve existing sessions"):
                        fx.check(later)
                    # Retry after the original timeout while older WS sessions
                    # still exist: only attempt finish, never send a second HUP.
                    with self.assertRaisesRegex(ac.ConfigError, "retry finish"):
                        ac.reload_and_attest(("docker",), lambda: fx.locate(later), fx.target,
                                             later, run=fx.run)
                    self.assertEqual(fx.target.read_bytes(), saved_bytes)
                    fx.long_drain = False
                    self.assertEqual(fx.check(later), hashlib.sha256(BASE).hexdigest())
                    self.assertEqual(fx.target.read_bytes(), saved_bytes)  # socket stays read-only
                    self.assertEqual(ac.finish_nginx_activation(
                        ("docker",), lambda: fx.locate(later), fx.target, later, run=fx.run),
                        hashlib.sha256(BASE).hexdigest())
                    self.assertEqual(json.loads(fx.target.read_bytes())["version"], 1)
                    self.assertEqual(sum(cmd[-2:] == ("-s", "reload") for cmd in fx.commands), 1)

    def test_pending_finish_rejects_external_drift_and_new_worker_generation(self):
        fx = NginxFixture(self.root)
        def pending_with_old_worker():
            instance = fx.locate(self.deadline)
            signature = ac.identity(instance, hashlib.sha256(BASE).hexdigest(),
                                    ("m 4050", ("29 4052", "30 4052"), ("26 4051",)))
            ac.write_activation(fx.target, {"version": 2, "phase": "pending-drain",
                                            "activation": signature, "retiring": ["26 4051"]})
        pending_with_old_worker()
        committed = fx.target.read_bytes()
        fx.generation = b"m 4050\nw 29 4052\nw 30 4052\n"
        fx.dump = BASE.replace(b"10m", b"16m")
        with self.assertRaisesRegex(ac.ConfigError, "no longer matches"):
            fx.check(self.deadline)
        with self.assertRaisesRegex(ac.ConfigError, "no longer matches"):
            ac.finish_nginx_activation(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                       self.deadline, run=fx.run)
        fx.dump = BASE
        fx.generation = b"m 4050\nw 62 4060\nw 67 4060\n"
        with self.assertRaisesRegex(ac.ConfigError, "no longer matches"):
            fx.check(self.deadline)
        self.assertEqual(fx.target.read_bytes(), committed)
        self.assertFalse(any(cmd[-1] == "reload" for cmd in fx.commands))

    def test_failed_or_ambiguous_reload_keeps_non_authorizing_intent(self):
        for did_reload in (False, True):
            with self.subTest(did_reload=did_reload):
                root = self.root / str(did_reload)
                root.mkdir(mode=0o700)
                fx = NginxFixture(root)
                real = fx.run

                def failed_signal(args, deadline, limit=ac.MAX_REPLY):
                    if args[-1] == "reload":
                        if did_reload:
                            real(args, deadline, limit)
                        else:
                            fx.commands.append(args)
                        raise ac.ConfigError("reload command failed")
                    return real(args, deadline, limit)

                with patch.object(fx, "run", failed_signal):
                    with self.assertRaisesRegex(ac.ConfigError, "reload command failed"):
                        fx.activate(self.deadline)
                self.assertEqual(fx.target.read_bytes(), b"{}\n")
                path = ac.reload_intent_path(fx.target)
                saved = path.read_bytes()
                intent = json.loads(saved)
                self.assertEqual(intent["before"]["workers"], ["26 4051", "27 4051"])
                with self.assertRaisesRegex(ac.ConfigError, "reload outcome is unresolved"):
                    fx.check(self.deadline)
                for supersede in (False, True):
                    with self.assertRaisesRegex(ac.ConfigError, "reload outcome is unresolved"):
                        ac.reload_and_attest(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                             self.deadline, run=fx.run, supersede_pending=supersede)
                finish = lambda: ac.finish_nginx_activation(
                    ("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline, run=fx.run)
                with self.assertRaisesRegex(ac.ConfigError,
                                            "no completed activation proof" if did_reload else "no matching new generation"):
                    finish()
                self.assertEqual(path.read_bytes(), saved)
                self.assertEqual(fx.target.read_bytes(), b"{}\n")
                self.assertEqual(sum(cmd[-1] == "reload" for cmd in fx.commands), 1)

    def test_unexpected_retiring_worker_is_not_attested_or_reloaded(self):
        fx = NginxFixture(self.root)
        real = fx.run

        def concurrent_reload(args, deadline, limit=ac.MAX_REPLY):
            output = real(args, deadline, limit)
            if args[-1] == "reload":
                fx.long_drain = True
                fx.retiring = b"d 99 4999\n"  # not a worker of the starting generation
            return output

        with patch.object(fx, "run", concurrent_reload):
            with self.assertRaisesRegex(ac.ConfigError, "unexpected Nginx worker retired"):
                fx.activate(self.deadline)
        self.assertEqual(fx.target.read_bytes(), b"{}\n")
        self.assertTrue(ac.reload_intent_path(fx.target).exists())
        with self.assertRaisesRegex(ac.ConfigError, "no matching new generation"):
            ac.finish_nginx_activation(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                       self.deadline, run=fx.run)
        self.assertEqual(sum(cmd[-1] == "reload" for cmd in fx.commands), 1)

    def test_owner_crash_after_hup_without_activation_receipt_remains_fenced(self):
        fx = NginxFixture(self.root, edge=True)
        hup = self.root / "hup-worker-generation"
        real = fx.run

        def kill_after_signal(args, deadline, limit=ac.MAX_REPLY):
            result = real(args, deadline, limit)
            if args[-1] == "reload":
                hup.write_bytes(fx.generation)
                os._exit(79)  # bypass all context-manager cleanup
            return result

        child = os.fork()
        if child == 0:
            try:
                ac.reload_and_attest(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                     self.deadline, run=kill_after_signal)
            finally:
                os._exit(81)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 79)
        fx.generation = hup.read_bytes()
        path = ac.reload_intent_path(fx.target)
        self.assertTrue(path.is_file())
        orphans = tuple(self.root.glob(".tiding-reserve-*"))
        self.assertEqual(len(orphans), 1)
        for _ in range(3):
            with self.assertRaisesRegex(ac.ConfigError, "use finish"):
                fx.activate(self.deadline)
        self.assertEqual(tuple(self.root.glob(".tiding-reserve-*")), orphans)
        with self.assertRaisesRegex(ac.ConfigError, "reload outcome is unresolved"):
            fx.check(self.deadline)
        with self.assertRaisesRegex(ac.ConfigError, "no completed activation proof"):
            ac.finish_nginx_activation(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                       self.deadline, run=fx.run)
        self.assertTrue(path.exists())
        self.assertFalse(any(cmd[-1] == "reload" for cmd in fx.commands))

    def test_owner_crash_before_admit_reclaims_only_deterministic_prepared_slots(self):
        for before_placeholder_link in (False, True):
            with self.subTest(before_placeholder_link=before_placeholder_link):
                root = self.root / str(before_placeholder_link)
                root.mkdir(mode=0o700)
                fx = NginxFixture(root, edge=True)
                def exit_before_admit(*_args, **_kwargs):
                    os._exit(79)
                child = os.fork()
                if child == 0:
                    try:
                        # Both points are before any HUP admission: either
                        # precreated names, or a not-yet-linked placeholder.
                        obj, method = (ac.os, "link") if before_placeholder_link else (ac, "admit_reload")
                        with patch.object(obj, method, side_effect=exit_before_admit):
                            ac.reload_and_attest(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                                 self.deadline, run=fx.run)
                    finally:
                        os._exit(81)
                self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 79)
                self.assertFalse(ac.reload_intent_path(fx.target).exists())
                orphan = root / ac.reload_slots(fx.target)[0]
                self.assertTrue(orphan.exists())
                unrelated = root / (".tiding-reserve-" + "0" * 32)
                unrelated.write_bytes(b"not this reload")
                self.assertEqual(fx.activate(self.deadline), hashlib.sha256(BASE).hexdigest())
                self.assertEqual(sum(cmd[-1] == "reload" for cmd in fx.commands), 1)
                self.assertFalse(orphan.exists())
                self.assertFalse(orphan.with_name(orphan.name + ".placeholder").exists())
                self.assertEqual(unrelated.read_bytes(), b"not this reload")

    def test_owner_crash_after_verified_write_finishes_from_same_reserved_inode(self):
        for already_published in (False, True):
            with self.subTest(already_published=already_published):
                root = self.root / str(already_published)
                root.mkdir(mode=0o700)
                fx = NginxFixture(root, edge=True)
                hup = root / "observed-worker-generation"
                real = fx.run
                def run(args, deadline, limit=ac.MAX_REPLY):
                    result = real(args, deadline, limit)
                    if args[-1] == "reload":
                        hup.write_bytes(fx.generation)
                    return result

                child = os.fork()
                if child == 0:
                    try:
                        def exit_before_replace(*_args, **_kwargs):
                            os._exit(79)  # full payload exists and was fsynced
                        obj, method = (ac, "clear_reload_intent") if already_published else (ac.os, "replace")
                        with patch.object(obj, method, side_effect=exit_before_replace):
                            ac.reload_and_attest(("docker",), lambda: fx.locate(self.deadline), fx.target,
                                                 self.deadline, run=run)
                    finally:
                        os._exit(81)
                self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 79)
                fx.generation = hup.read_bytes()
                intent_path = ac.reload_intent_path(fx.target)
                witness = ac.read_activation(intent_path)["reservation"]
                actual = fx.target if already_published else root / witness["name"]
                original_inode = actual.stat().st_ino
                self.assertEqual(original_inode, witness["slot"][1])
                real_open = ac.os.open

                def full_open(path, flags, *args, **kwargs):
                    if flags & os.O_CREAT:
                        raise OSError(errno.ENOSPC, "fixture inode table full")
                    return real_open(path, flags, *args, **kwargs)

                with (patch.object(ac.os, "open", side_effect=full_open),
                      patch.object(ac.os, "posix_fallocate", side_effect=OSError(errno.ENOSPC, "fixture full"))):
                    self.assertEqual(ac.finish_nginx_activation(
                        ("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline, run=fx.run),
                        hashlib.sha256(BASE).hexdigest())
                self.assertEqual(fx.target.stat().st_ino, original_inode)
                self.assertFalse(intent_path.exists())
                self.assertFalse((root / witness["name"]).exists())
                self.assertFalse(any(cmd[-1] == "reload" for cmd in fx.commands))

    def test_known_no_hup_releases_exact_admitted_reservation(self):
        fx = NginxFixture(self.root, edge=True)
        admit = ac.admit_reload

        def drift(path, temporary, proof):
            admit(path, temporary, proof)
            fx.dump = BASE.replace(b"10m", b"16m")

        with (patch.object(ac, "admit_reload", side_effect=drift),
              self.assertRaisesRegex(ac.ConfigError, "changed before HUP")):
            fx.activate(self.deadline)
        self.assertFalse(ac.reload_intent_path(fx.target).exists())
        self.assertFalse(fx.target.exists())
        self.assertEqual(list(self.root.glob(".tiding-reserve-*")), [])
        self.assertFalse(any(cmd[-1] == "reload" for cmd in fx.commands))

    def test_sigint_preserves_completed_activation_in_exact_reserved_inode(self):
        for drain in (False, True):
            with self.subTest(drain=drain):
                root = self.root / str(drain)
                root.mkdir(mode=0o700)
                fx = NginxFixture(root, edge=True)
                run = fx.run

                def begin_drain(args, deadline, limit=ac.MAX_REPLY):
                    result = run(args, deadline, limit)
                    if args[-1] == "reload":
                        fx.long_drain = drain
                    return result

                def interrupt(*_args, **_kwargs):
                    os.kill(os.getpid(), signal.SIGINT)

                with (patch.object(ac.os, "replace", side_effect=interrupt),
                      patch.object(fx, "run", side_effect=begin_drain),
                      self.assertRaises(KeyboardInterrupt)):
                    fx.activate(self.deadline)
                intent = ac.reload_intent_path(fx.target)
                receipt = ac.read_activation(intent)["reservation"]
                slot = root / receipt["name"]
                self.assertEqual(slot.stat().st_ino, receipt["slot"][1])
                self.assertEqual(fx.target.stat().st_ino, receipt["destination"][1])
                self.assertEqual(ac.read_activation(slot).get("phase"), "pending-drain" if drain else None)
                fx.long_drain = False  # old sessions ended before finish starts

                def finish():
                    return ac.finish_nginx_activation(
                        ("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline, run=fx.run)

                real_open = ac.os.open

                def full_open(path, flags, *args, **kwargs):
                    if flags & os.O_CREAT:
                        raise OSError(errno.ENOSPC, "fixture inode table full")
                    return real_open(path, flags, *args, **kwargs)

                expected = hashlib.sha256(BASE).hexdigest()
                with (patch.object(ac.os, "open", side_effect=full_open),
                      patch.object(ac.os, "posix_fallocate", side_effect=OSError(errno.ENOSPC, "fixture full"))):
                    if drain:
                        with self.assertRaisesRegex(ac.ConfigError, "rerun finish without another HUP"):
                            finish()
                    else:
                        self.assertEqual(finish(), expected)
                self.assertEqual(fx.target.stat().st_ino, receipt["slot"][1])
                self.assertFalse(intent.exists())
                self.assertFalse(slot.exists())
                if drain:
                    self.assertTrue(ac.is_pending(ac.read_activation(fx.target)))
                    self.assertEqual(finish(), expected)
                self.assertFalse(ac.is_pending(ac.read_activation(fx.target)))
                self.assertEqual(fx.check(self.deadline), expected)
                self.assertEqual(sum(cmd[-1] == "reload" for cmd in fx.commands), 1)

    def test_repeated_finish_interruption_reclaims_one_fixed_slot_without_hup(self):
        fx = NginxFixture(self.root, edge=True)
        run = fx.run

        def begin_drain(args, deadline, limit=ac.MAX_REPLY):
            result = run(args, deadline, limit)
            if args[-1] == "reload":
                fx.long_drain = True
            return result

        with (patch.object(fx, "run", side_effect=begin_drain),
              self.assertRaisesRegex(ac.ConfigError, "accepted the reload; waiting")):
            fx.activate(self.deadline)
        fx.long_drain = False
        intended = self.root / ac.reload_slots(fx.target)[0]
        unrelated = self.root / (".tiding-reserve-" + "0" * 32)
        unrelated.write_bytes(b"not this reload")

        def finish():
            return ac.finish_nginx_activation(
                ("docker",), lambda: fx.locate(self.deadline), fx.target, self.deadline, run=fx.run)

        for _ in range(3):
            child = os.fork()
            if child == 0:
                try:
                    with patch.object(ac.os, "replace", side_effect=lambda *a, **k: os._exit(79)):
                        finish()
                finally:
                    os._exit(81)
            self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 79)
            self.assertTrue(ac.is_pending(ac.read_activation(fx.target)))
            self.assertEqual(set(self.root.glob(".tiding-reserve-*")), {intended, unrelated})
        self.assertEqual(finish(), hashlib.sha256(BASE).hexdigest())
        self.assertFalse(ac.is_pending(ac.read_activation(fx.target)))
        self.assertEqual(tuple(self.root.glob(".tiding-reserve-*")), (unrelated,))
        self.assertEqual(unrelated.read_bytes(), b"not this reload")
        self.assertEqual(sum(cmd[-1] == "reload" for cmd in fx.commands), 1)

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
