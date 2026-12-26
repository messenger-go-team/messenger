"""Rehearse #443 with exact locally available images and only synthetic data.

Run this on an isolated local Docker Engine, never on a production host.
The on-disk fixture uses Compose 2.40.3 and the immutable 0bb01db release.
"""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
from http.client import HTTPSConnection
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import ssl
import stat
import struct
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import uuid

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
spec = importlib.util.spec_from_file_location("verify", HERE / "verify-compose-unification.py")
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)
EDGE = "nginx@sha256:fed7e14be83cbd2661a75cdc5b872d936cf155d46c327084d30b8df19ae88d72"
ASSET = b"%PDF-1.4\n#443 synthetic attachment\n%%EOF\n"
BACKEND_SHA = "937ade269aa56b67bd99d73a5c7757521d33b7397f0d74349ae59aadd0b7c776"
WEB_SHA = "8d979bcb739ae1558b254ebb977438ff22bd7c747582502a013f1a93960a2e94"


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def local_socket(path):
    require(path.is_absolute(), "expected an absolute local Docker socket path")
    try:
        path = path.resolve(strict=True)
        mode = path.stat().st_mode
    except (OSError, RuntimeError, ValueError):
        raise RuntimeError("expected an existing local Docker Unix socket") from None
    require(stat.S_ISSOCK(mode), "expected an existing local Docker Unix socket")
    return path


def select_socket(path, environ):
    selected = local_socket(path)
    require(not environ.get("DOCKER_CONTEXT"), "unset DOCKER_CONTEXT and select the fixture daemon with --socket")
    host = environ.get("DOCKER_HOST")
    if host:
        conflict = "DOCKER_HOST conflicts with --socket; unset it or select the same local Docker socket"
        require(host.startswith("unix://"), conflict)
        try:
            ambient = local_socket(Path(host.removeprefix("unix://")))
        except RuntimeError:
            raise RuntimeError(conflict) from None
        require(ambient == selected, conflict)
    return selected


def docker_target(args, project):
    endpoint = "unix://" + str(args.socket)
    env = {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"], "LC_ALL": "C", "DOCKER_HOST": endpoint}
    # Standalone Compose takes DOCKER_HOST from env. The guard constructs its
    # own clean env using --socket, and Docker CLI also gets an explicit host.
    return (["docker", "--host", endpoint],
            [str(args.compose), "-p", project],
            ["--socket", str(args.socket), "--compose-bin", str(args.compose)],
            env)


class WS:
    def __init__(self, port, ctx, token):
        connection = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.socket = ctx.wrap_socket(connection, server_hostname="tidingm.ru")
        self.r = self.socket.makefile("rb")
        try:
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            self.socket.sendall((f"GET /ws HTTP/1.1\r\nHost: tidingm.ru\r\n"
                                 f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
                                 f"Origin: https://tidingm.ru\r\nSec-WebSocket-Version: 13\r\n"
                                 f"Sec-WebSocket-Protocol: messenger.v1, bearer.{token}\r\n"
                                 f"Sec-WebSocket-Key: {key}\r\n\r\n").encode())
            require(self.r.readline().startswith(b"HTTP/1.1 101 "), "WSS did not upgrade")
            headers = {}
            for _ in range(32):
                line = self.r.readline(4096)
                if line == b"\r\n":
                    break
                k, v = line.split(b":", 1)
                headers[k.lower()] = v.strip()
            accept_key = (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
            require(headers.get(b"sec-websocket-accept") == base64.b64encode(hashlib.sha1(accept_key).digest())
                    and headers.get(b"sec-websocket-protocol") == b"messenger.v1", "invalid WSS negotiation")
            self.request_id = headers[b"x-request-id"].decode()
            require(re.fullmatch(r"[a-zA-Z0-9._-]{8,128}", self.request_id), "missing WSS correlation")
        except Exception:
            self.r.close()
            self.socket.close()
            raise

    def send(self, opcode, data):
        mask = os.urandom(4)
        header = bytes((0x80 | opcode, 0x80 | len(data))) if len(data) < 126 else bytes((0x80 | opcode, 254)) + struct.pack("!H", len(data))
        self.socket.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def expect(self, kind, match):
        for _ in range(30):
            header = self.r.read(2)
            require(len(header) == 2 and header[0] & 0x80 and not header[1] & 0x80, "invalid server WSS frame")
            op, size = header[0] & 15, header[1] & 127
            if size in (126, 127):
                size = int.from_bytes(self.r.read(2 if size == 126 else 8), "big")
            require(size <= 1024 * 1024, "oversize WSS test frame")
            data = self.r.read(size)
            if op == 9:
                self.send(10, data)
            elif op == 1:
                event = json.loads(data)
                require(event.get("type") != "error", "chat rejected synthetic message")
                if event.get("type") == kind and match(event):
                    return event["payload"]
            else:
                require(op in (9, 10), "unexpected WSS close or opcode")
        raise RuntimeError("expected WSS event did not arrive")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        try:
            self.send(8, b"\x03\xe8")
        finally:
            self.r.close()
            self.socket.close()


def run(args, work, project):
    docker, core, guard_target, bare = docker_target(args, project)
    edge = project + "-edge"
    release = work / "release-source"
    base = release / "deploy/production/compose.yaml"
    legacy = work / "data-source" / "compose.yaml"
    # Same protected path requirements as the real #287 runtime.
    config = work / "config-source" / "deploy"
    target_prod = config / "production"
    target_prod.mkdir(parents=True)
    (config / "backup").mkdir()
    guard_script = target_prod / "verify-compose-unification.py"
    overlay = target_prod / "compose.unify-0bb01db.yaml"
    for filename in (guard_script, overlay):
        shutil.copyfile(HERE / filename.name, filename)
    shutil.copyfile(REPO / "deploy/backup/active_config.py", config / "backup/active_config.py")
    envfile = work / "secrets.env"
    images = work / "images.env"
    pw = {name: secrets.token_hex(32) for name in
          ("POSTGRES_PASSWORD", "REDIS_PASSWORD", "JWT_SECRET", "AUTH_INTERNAL_TOKEN", "AUTH_DB_PASSWORD", "HISTORY_DB_PASSWORD")}
    apps = {name.upper() + "_IMAGE": "sha256:" + verify.DIGESTS[name] for name in ("auth", "chat", "history")}

    def call(command, *, env=bare, data=None, allowed=0, timeout=100, no_err=False):
        result = subprocess.run(command, env=env, input=data, capture_output=True, timeout=timeout)
        if result.returncode != allowed:
            # Only the read-only guard emits predefined, secret-free diagnostics.
            reason = result.stderr.decode().strip() if len(command) > 2 and command[2] == str(guard_script) else ""
            raise RuntimeError(f"fixture command failed: {Path(command[0]).name} exit {result.returncode} {reason}")
        return result.stdout.decode().strip() if not no_err else result.stderr.decode().strip()

    def d(*a, **kwargs):
        return call(docker + list(a), **kwargs)

    def dc(mode, *a):
        use = {"split-data": [legacy], "split-app": [base],
               "unified": [base, overlay], "rolled-data": [legacy, overlay]}[mode]
        env = bare | apps if mode == "split-data" else bare
        files = [str(envfile)] if mode == "split-data" else [str(envfile), str(images)]
        cmd = core + ["--project-directory", str(use[0].parent)]
        for f in files:
            cmd += ["--env-file", f]
        for f in use:
            cmd += ["-f", str(f)]
        return call(cmd + list(a), env=env)

    def check(phase, fingerprint=None, *, fail=None, legacy_file=None, fixture_sha=None):
        cmd = [sys.executable, "-B", str(guard_script), phase,
               "--project", project, *guard_target,
               "--legacy-sha", fixture_sha or legacy_sha, "--legacy-file", str(legacy_file or legacy),
               "--release-source", str(release),
               "--secrets", str(envfile), "--images", str(images)]
        if fingerprint is not None:
            cmd.extend(("--expect-resources", fingerprint))
        out = call(cmd, allowed=int(fail is not None), no_err=fail is not None)
        require(fail is None or fail in out, "negative control refused for the wrong reason")
        return out

    def backup_compose_check(unified):
        # Exercise the unchanged #287 reader with the real live labels and
        # exact ordered Compose files; only the disposable project name differs.
        rows = {name: [SimpleNamespace(id=cid) for cid in d(
            "ps", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project,
            "--filter", "label=com.docker.compose.service=" + name).splitlines()] for name in verify.DIGESTS}

        def read(argv, _deadline):
            if argv[len(docker)] == "compose":
                argv = [str(args.compose), *argv[len(docker) + 1:]]
            return call(argv).encode()

        backup = verify.active_config
        previous = backup.PROJECT
        backup.PROJECT = project
        try:
            try:
                sums, working_dir = backup.compose_sums(tuple(docker), rows, time.monotonic_ns()+60_000_000_000,
                                                        run=read)
            except backup.ConfigError as exc:
                require(not unified and "disagree on main Compose file" in str(exc),
                        "the unchanged backup Compose verifier unexpectedly rejected the layout")
            else:
                require(unified and working_dir == base.parent and sums == {
                    "compose/01.yaml": verify.checksum(base), "compose/02.yaml": verify.checksum(overlay)},
                    "the unchanged backup Compose verifier did not attest the same layout")
        finally:
            backup.PROJECT = previous

    def wait_ready():
        addrs = {}
        for role, count in (("auth", 1), ("history", 1), ("chat", 2)):
            for idx in range(1, count + 1):
                name = f"{project}-{role}-{idx}"
                tpl = '{{(index .NetworkSettings.Networks "' + project + '_default").IPAddress}}'
                addr = d("inspect", "--format", tpl, name)
                require(re.fullmatch(r"[0-9.]+", addr), "missing fixture private address")
                for attempt in range(35):
                    try:
                        d("exec", project + "-ingress-1", "wget", "-qO", "/dev/null", "-T", "2",
                          f"http://{addr}:8080/readyz")
                        break
                    except RuntimeError:
                        if attempt == 34:
                            raise RuntimeError(f"{role}: readiness did not recover") from None
                        time.sleep(0.5)
                if role == "chat":
                    addrs[name] = addr + ":8080"
        checked = [project + "-" + name for name in ("postgres-1", "redis-1", "chat-1", "chat-2")]
        state_tpl = '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'
        for attempt in range(35):
            if d("inspect", "--format", state_tpl, *checked).splitlines() == ["running healthy"] * len(checked):
                break
            if attempt == 34:
                raise RuntimeError("fixture healthchecks did not recover")
            time.sleep(0.5)
        return set(addrs.values())

    def up(data_mode, app_mode, recreate=False):
        params = ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "65"]
        if recreate:
            params += ["--force-recreate"]
        dc(data_mode, *params, "postgres", "redis")
        dc(app_mode, *params, "auth", "history", "chat")
        dc(app_mode, *params, "ingress")
        return wait_ready()

    def stop():
        # All three placements have the same project and service names.
        dc("unified", "stop", "-t", "20", "ingress")
        dc("unified", "stop", "-t", "20", "chat", "history", "auth")
        dc("unified", "stop", "-t", "30", "redis", "postgres")
        require(d("inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}",
                  project + "-postgres-1") == "exited 0", "PostgreSQL did not stop cleanly")

    # Guard the real local path before doing anything mutating, including cleanup.
    require(re.fullmatch(r"messenger443-[a-f0-9]{12}", project), "expected fixture project")
    require(not d("ps", "-aq", "--filter", "label=com.docker.compose.project=" + project), "fixture already exists")
    require(not d("volume", "ls", "-q", "--filter", "label=com.docker.compose.project=" + project), "fixture volume already exists")
    require(not d("network", "ls", "-q", "--filter", "label=com.docker.compose.project=" + project), "fixture network already exists")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 18081))
    for ref in list(apps.values()) + [v for k, v in verify.REFS.items() if k in ("postgres", "redis", "ingress")] + [EDGE]:
        d("image", "inspect", "--format", "{{.Id}}", ref)
    artifact = work / "artifact"
    call([sys.executable, "-B", str(HERE / "verify-bundle.py"), verify.REVISION, str(args.backend), "sha256:"+BACKEND_SHA,
          str(args.web), "sha256:"+WEB_SHA, "--output", str(artifact)])
    release.mkdir()
    with tempfile.TemporaryFile() as output:
        subprocess.run(["git", "-C", str(REPO), "archive", verify.REVISION, "deploy/production", "deploy/nginx/snippets",
                        "services/auth/migrations", "services/history/migrations"], check=True, stdout=output)
        output.seek(0)
        subprocess.run(["tar", "-xf", "-", "-C", str(release)], check=True, stdin=output)
    # A unique local tag models the old unpinned reference. Declare its
    # observed effective logging explicitly because the fixture daemon may
    # default to a different driver than the original production daemon.
    legacy_tag = project + "-postgres:legacy"
    old = base.read_text().replace("postgres:18-alpine@sha256:4239b4eefbca93fc6c8acc998198c6fdccfdf74d1c05f4aebf882998bdc01411",
                                   legacy_tag)
    old = re.sub(r"(?m)^(  (?:postgres|redis):\n    image: [^\n]+\n)    logging: \*production-logging\n", r"\1    logging:\n      driver: json-file\n", old)
    # The old data Compose was created before attachment storage existed.
    old = old.replace("    volumes:\n      - attachments_data:/var/lib/messenger/attachments\n", "")
    old = old.replace("  attachments_data:\n", "")
    require(legacy_tag in old and "attachments_data" not in old, "fixture did not model the old data source")
    legacy.parent.mkdir()
    legacy.write_text(old)
    legacy_sha = verify.checksum(legacy)
    envfile.write_text("".join(f"{key}={value}\n" for key, value in (pw | {
        "AUTH_DATABASE_URL": "postgres://production_auth:"+pw["AUTH_DB_PASSWORD"]+"@postgres:5432/messenger_production?sslmode=disable",
        "HISTORY_DATABASE_URL": "postgres://production_history:"+pw["HISTORY_DB_PASSWORD"]+"@postgres:5432/messenger_production?sslmode=disable",
        "HISTORY_ATTACHMENTS_UPLOADS_ENABLED": "true", "HISTORY_ATTACHMENTS_MIN_FREE_BYTES": "1",
    }).items()))
    envfile.chmod(0o600)
    images.write_text("".join(f"{name}={ref}\n" for name, ref in apps.items()))
    try:
        # Basic config negative controls before recording any data.
        d("image", "tag", verify.REFS["postgres"], legacy_tag)
        params = ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "65"]
        dc("split-data", *params, "postgres", "redis")
        d("run", "--rm", "--pull", "never", "--network", project + "_default",
          "-v", str(release / "services") + ":/fixture/services:ro",
          "-v", str(artifact / "migrate") + ":/fixture/migrate:ro", "-w", "/fixture",
          "-e", "POSTGRES_HOST=postgres", "-e", "POSTGRES_PORT=5432", "-e", "POSTGRES_DB=messenger_production",
          "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=" + pw["POSTGRES_PASSWORD"],
          verify.REFS["ingress"], "/fixture/migrate")
        sys.path.insert(0, str(release / "deploy/production"))
        grant_spec = importlib.util.spec_from_file_location("grants", release / "deploy/production/grant-roles.py")
        grant = importlib.util.module_from_spec(grant_spec)
        grant_spec.loader.exec_module(grant)
        grants = {k: pw[k] for k in ("AUTH_DB_PASSWORD", "HISTORY_DB_PASSWORD")}
        d("exec", "-i", project + "-postgres-1", "psql", "-Xqv", "ON_ERROR_STOP=1",
          "-U", "postgres", "-d", "messenger_production", data=grant.grants(grants).encode())
        dc("split-app", *params, "auth", "history", "chat")
        dc("split-app", *params, "ingress")
        peers = wait_ready()
        fingerprint = check("split")
        require(verify.SHA.fullmatch(fingerprint), "missing initial fixture fingerprint")
        backup_compose_check(unified=False)

        unchanged = d("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project)
        plain = json.loads(dc("split-app", "config", "--format", "json"))["services"]
        canonical = json.loads(dc("unified", "config", "--format", "json"))["services"]
        require(plain["postgres"]["image"] != canonical["postgres"]["image"]
                and plain["redis"]["logging"] != canonical["redis"]["logging"],
                "the old one-file helper should not be used for maintenance")
        reviewed = overlay.read_text()
        overlay.write_text(reviewed.replace("  postgres:\n", '  postgres:\n    restart: "no"\n'))
        check("split", fail="unexpected unification override digest")
        overlay.write_text(reviewed)
        original = images.read_text()
        images.write_text(original.replace(apps["AUTH_IMAGE"], apps["CHAT_IMAGE"], 1))
        check("split", fail="canonical image references differ")
        images.write_text(original)
        legacy.write_text(old.replace("postgres_data:", "wrong_data:"))
        check("split", fail="unexpected legacy Compose source digest")
        legacy.write_text(old)
        legacy.write_text(old.replace("  postgres_data:\n", "  postgres_data:\n    name: " + project + "_wrong\n"))
        check("split", fail="volume or network definitions would change", fixture_sha=verify.checksum(legacy))
        legacy.write_text(old)
        alias = work / "legacy-link"
        alias.symlink_to(legacy.parent)
        check("split", fail="path ownership or mode is unsafe", legacy_file=alias / legacy.name)
        unsafe = work / "unsafe-legacy"
        unsafe.mkdir(mode=0o700)
        (unsafe / legacy.name).write_text(old)
        unsafe.chmod(0o777)
        try:
            check("split", fail="path ownership or mode is unsafe", legacy_file=unsafe / legacy.name)
        finally:
            unsafe.chmod(0o700)

        extra = project + "_unplanned"
        d("network", "create", extra)
        try:
            d("network", "connect", extra, project + "-auth-1")
            try:
                check("split", fail="unexpected attached network")
            finally:
                d("network", "disconnect", extra, project + "-auth-1")
        finally:
            d("network", "rm", extra)
        require(d("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project) == unchanged,
                "negative checks changed test containers")
        print("PASS: rejected changed source/override, wrong image/volume, unsafe path and foreign network", flush=True)

        # docker update mutates HostConfig without touching the service label.
        redis = project + "-redis-1"
        label_fmt = '{{index .Config.Labels "com.docker.compose.config-hash"}}'
        original_label = d("inspect", "--format", label_fmt, redis)
        d("update", "--restart", "on-failure:5", redis)
        require(d("inspect", "--format", label_fmt, redis) == original_label, "unexpected test label change")
        check("split", fail="redis: live restart policy differs")
        d("update", "--restart", "unless-stopped", redis)
        d("update", "--memory", "128m", "--memory-swap", "256m", redis)
        require(d("inspect", "--format", label_fmt, redis) == original_label, "unexpected test label change")
        check("split", fail="redis: live resource limits differ")
        require(d("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project) == unchanged,
                "live-drift guard replaced fixture containers")
        # Restore just the disposable, in-memory Redis before seeding user data.
        dc("split-data", *params, "--force-recreate", "redis")
        require(check("split", fingerprint) == fingerprint, "negative controls changed fixture resources")
        peers = wait_ready()
        print("PASS: actual docker update drift refused before replacement, despite unchanged Compose labels", flush=True)

        # An atomic file replacement fixes the host path but not an existing
        # bind to the older inode. Prove refusal with a separate portless probe.
        probe = project + "-inode-probe"
        original_main = (base.parent / "nginx.conf").read_bytes()
        mounted = work / "mounted-nginx.conf"
        mounted.write_bytes(b"# stale fixture inode\n" + original_main)
        fresh = work / "fresh-nginx.conf"
        fresh.write_bytes(original_main)
        probe_id = d("run", "-d", "--pull", "never", "--name", probe, "--network", "none", "--read-only",
                     "--mount", f"type=bind,src={mounted},dst=/etc/nginx/nginx.conf,readonly",
                     "--mount", f"type=bind,src={release / 'deploy/nginx/snippets'},dst=/etc/nginx/messenger/snippets,readonly",
                     "--entrypoint", "/bin/sh", verify.REFS["ingress"], "-ec", "sleep 120")
        try:
            fresh.replace(mounted)
            require(verify.checksum(mounted) == verify.SOURCE_SHA["deploy/production/nginx.conf"],
                    "fixture host digest should already be correct")
            require(d("inspect", "--format", '{{(index .Mounts 0).Source}}', probe_id) == str(mounted),
                    "fixture bind Source string should not have changed")
            try:
                verify.ingress_bytes(d, probe_id)
            except verify.Refused as refused:
                require("mounted ingress configuration differs" in str(refused), "wrong stale-inode reason")
            else:
                raise RuntimeError("stale ingress bind should have been rejected")
        finally:
            d("rm", "-f", probe_id)
        print("PASS: stale mounted ingress inode refused despite correct host path and bytes", flush=True)

        # The exact outer image is independent of the test Compose project.
        # Only the test route targets Docker DNS instead of host loopback.
        asset_root = work / "web"
        asset_root.mkdir()
        (asset_root / "releases").mkdir()
        web_rel = call([sys.executable, "-B", str(REPO / "deploy/staging-web.py"), "install", str(asset_root),
                        verify.REVISION, WEB_SHA, str(args.web)])
        (asset_root / "current").symlink_to(web_rel)
        edge_root = work / "edge"
        edge_root.mkdir()
        call(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
              "-subj", "/CN=tidingm.ru", "-addext", "subjectAltName=DNS:tidingm.ru,IP:127.0.0.1",
              "-keyout", str(edge_root / "privkey.pem"), "-out", str(edge_root / "fullchain.pem")])
        for file in ("edge-https.conf", "edge-rate-zones.conf"):
            (edge_root / file).write_bytes((HERE / file).read_bytes())
        route = (HERE / "edge-route.conf").read_text().replace("http://127.0.0.1:18081", "http://$fixture_ingress:8080")
        (edge_root / "release.inc").write_text(route)
        (edge_root / "production-route.inc").write_text(route)
        (edge_root / "nginx.conf").write_text(
            "events {}\nhttp {\nresolver 127.0.0.11 valid=1s ipv6=off;\n"
            'map $host $fixture_ingress { default ingress; }\n'
            'map $http_upgrade $connection_upgrade { default upgrade; "" close; }\n'
            "include /etc/nginx/messenger-edge/edge-rate-zones.conf;\n"
            "include /etc/nginx/messenger-edge/edge-https.conf;\n}\n")
        d("run", "-d", "--pull", "never", "--name", edge, "--network", project + "_default",
          "--publish", "127.0.0.1::443", "-v", str(edge_root) + ":/etc/nginx/messenger-edge:ro",
          "-v", str(edge_root) + ":/etc/letsencrypt/live/tidingm.ru:ro",
          "-v", str(edge_root / "nginx.conf") + ":/etc/nginx/nginx.conf:ro",
          "-v", str(asset_root) + ":/var/www/acme/production-web:ro", EDGE)
        outer_id = d("inspect", "--format", "{{.Id}} {{.State.StartedAt}}", edge)
        port = int(d("port", edge, "443/tcp").rsplit(":", 1)[1])
        ctx = ssl.create_default_context(cafile=str(edge_root / "fullchain.pem"))

        def http(method, path, status, token=None, value=None, mime="application/json"):
            conn = HTTPSConnection("127.0.0.1", port, context=ctx, timeout=10)
            hdr = {"Host": "tidingm.ru"}
            if token:
                hdr["Authorization"] = "Bearer " + token
            if value is not None:
                hdr["Content-Type"] = mime
            try:
                conn.request(method, path, body=value if isinstance(value, bytes) else json.dumps(value) if value is not None else None, headers=hdr)
                res = conn.getresponse()
                require(res.status == status, f"fixture {method} {path.split('/')[1]}: HTTP {res.status}, expected {status}")
                return res.read()
            finally:
                conn.close()

        # Reproduce Compose's network replacement condition on the disposable
        # project after the edge works but BEFORE seeding data or accepting the
        # resource fingerprint for the transition. No application image or
        # container is changed to construct the negative control.
        network = project + "_chat-redis"
        model = json.loads(dc("unified", "config", "--format", "json"))["networks"]["chat-redis"]
        correct_hash = verify.network_hash(project, "chat-redis", model)
        labels = json.loads(d("network", "inspect", "--format", "{{json .Labels}}", network))
        require(labels[verify.LABEL + "config-hash"] == correct_hash,
                "calculated hash differs from actual Compose-created network")
        members = json.loads(d("network", "inspect", "--format", "{{json .Containers}}", network))
        aliases_tpl = '{{json (index .NetworkSettings.Networks "' + network + '").Aliases}}'
        aliases = {cid: json.loads(d("inspect", "--format", aliases_tpl, cid)) for cid in members}
        require(len(aliases) == 3, "expected Redis and both Chat peers")
        net_fmt = '{{.Id}} {{json .Options}} {{json .IPAM}} {{json .Labels}}'
        identities = d("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project)
        members_fmt = '{{.Id}} {{.State.Running}} {{.State.StartedAt}} {{json .Config.Labels}}'
        original_generation = d("inspect", "--format", members_fmt, *identities.splitlines())
        edge_route = verify.checksum(edge_root / "production-route.inc")
        mtu = {"com.docker.network.driver.mtu": "1400"}

        def rebuild_lab_network(hash_value, options):
            for cid in aliases:
                d("network", "disconnect", network, cid)
            d("network", "rm", network)
            args = ["network", "create", "--driver", "bridge", "--internal"]
            args += [flag for key, value in (labels | {verify.LABEL + "config-hash": hash_value}).items()
                     for flag in ("--label", key + "=" + value)]
            args += [flag for key, value in options.items() for flag in ("--opt", key + "=" + value)]
            d(*args, network)
            for cid, names in aliases.items():
                flags = [flag for name in (names or []) for flag in ("--alias", name)]
                d("network", "connect", *flags, network, cid)

        def refuse_network(expected_reason):
            # The fixture has all original containers attached to the drifted
            # network and has not run STOP. Guard must change none of them,
            # the drifted network itself, edge activation or route.
            before = d("network", "inspect", "--format", net_fmt, network)
            require(d("inspect", "--format", members_fmt, *identities.splitlines()) == original_generation,
                    "fixture network drift changed original container identity")
            require(http("GET", "/app/", 200), "fixture public route is not active")
            check("split", fail=expected_reason)
            require(d("network", "inspect", "--format", net_fmt, network) == before
                    and d("inspect", "--format", members_fmt, *identities.splitlines()) == original_generation
                    and d("inspect", "--format", "{{.Id}} {{.State.StartedAt}}", edge) == outer_id
                    and verify.checksum(edge_root / "production-route.inc") == edge_route
                    and http("GET", "/app/", 200), "network refusal modified containers, network or route")

        wrong_model = {"name": network, "driver_opts": mtu, "ipam": {}, "internal": True}
        wrong_hash = hashlib.sha256(json.dumps(wrong_model, separators=(",", ":")).encode()).hexdigest()
        rebuild_lab_network(wrong_hash, mtu)
        refuse_network("existing project network config hash differs")
        rebuild_lab_network(correct_hash, mtu)
        refuse_network("existing project network driver options differ")
        rebuild_lab_network(correct_hash, {})
        peers = wait_ready()
        # The intentionally replaced synthetic network is now the baseline,
        # before any accepted user data. From here on its ID and all other
        # resource identities must survive every forward/backward transition.
        test_preflight = check("split")
        require(test_preflight != fingerprint, "resource fingerprint ignored changed network identity")
        fingerprint = test_preflight
        print("PASS: real drifted network hash and forged-label MTU refused before STOP; containers, network and edge unchanged", flush=True)

        # Actual endpoint drift on the same live container and network.
        # Use the internal Chat/Redis network, not the public edge route.
        # All data is still synthetic and user messages have not been seeded.
        chat_one = project + "-chat-1"
        expected_aliases = json.loads(d("inspect", "--format", aliases_tpl, chat_one))
        require(set(expected_aliases) == {chat_one, "chat"}, "fixture normal Compose aliases differ")
        endpoint_fmt = '{{with index .NetworkSettings.Networks "' + network + '"}}' + (
            '{{.NetworkID}} {{json .Aliases}} {{json .IPAMConfig}} '
            '{{json .Links}} {{json .DriverOpts}} {{json .GwPriority}}{{end}}')
        net_id = d("network", "inspect", "--format", "{{.Id}}", network)
        priority_tpl = '{{(index .NetworkSettings.Networks "' + network + '").GwPriority}}'

        def reconnect_endpoint(names, priority=0):
            d("network", "disconnect", network, chat_one)
            flags = [flag for alias in names for flag in ("--alias", alias)]
            if priority:
                flags += ["--gw-priority", str(priority)]
            d("network", "connect", *flags, network, chat_one)
            require(d("network", "inspect", "--format", "{{.Id}}", network) == net_id,
                    "endpoint drift changed selected network")
            require(set(json.loads(d("inspect", "--format", aliases_tpl, chat_one))) == set(names)
                    and d("inspect", "--format", priority_tpl, chat_one) == str(priority),
                    "fixture failed to create expected endpoint drift")

        for names, priority, reason in (
                (expected_aliases + ["chat-monitor"], 0, "chat: unexpected endpoint aliases"),
                ([chat_one], 0, "chat: unexpected endpoint aliases"),
                (expected_aliases, 7, "chat: unexpected endpoint gateway priority")):
            reconnect_endpoint(names, priority)
            before = d("inspect", "--format", endpoint_fmt, chat_one)
            refuse_network(reason)
            require(d("inspect", "--format", endpoint_fmt, chat_one) == before,
                    "endpoint refusal changed actual endpoint settings")
        reconnect_endpoint(expected_aliases)
        require(check("split", fingerprint) == fingerprint, "endpoint negatives changed baseline resources")
        peers = wait_ready()
        print("PASS: real extra/missing endpoint aliases and gateway priority refused before STOP; network, containers and HTTPS edge unchanged", flush=True)

        # Actual availability drift with unchanged container generation,
        # Compose labels, resources and externally reachable static web.
        # Docker pause still reports Running=true. A separate local SIGSTOP
        # of Auth PID1 leaves Docker's state "running" with no paused flag,
        # but the private readiness endpoint can no longer respond.
        state_fmt = ('{{.Id}} {{.State.Status}} {{.State.Running}} {{.State.Paused}} '
                     '{{.State.Restarting}} {{.State.StartedAt}} {{.RestartCount}}')
        chat_two = project + "-chat-2"
        initial_chat_state = d("inspect", "--format", state_fmt, chat_two).split()
        d("pause", chat_two)
        try:
            paused_state = d("inspect", "--format", state_fmt, chat_two).split()
            require(paused_state[0] == initial_chat_state[0] and
                    paused_state[1:5] == ["paused", "true", "true", "false"] and
                    paused_state[5:] == initial_chat_state[5:],
                    "paused fixture did not preserve original IDs/generation")
            refuse_network("chat: container is not fully running")
            require(d("inspect", "--format", state_fmt, chat_two).split() == paused_state,
                    "paused negative guard changed the original Chat state")
        finally:
            d("unpause", chat_two)
        peers = wait_ready()
        require(check("split", fingerprint) == fingerprint, "paused negative changed resources")

        auth_one = project + "-auth-1"
        initial_auth_state = d("inspect", "--format", state_fmt, auth_one)
        # Signals apply only to this disposable, synthetic project. A CONT
        # is guaranteed even when the expected negative test itself fails.
        d("kill", "--signal", "STOP", auth_one)
        try:
            require(d("inspect", "--format", state_fmt, auth_one) == initial_auth_state,
                    "SIGSTOP negative must leave Docker's running state unchanged")
            refuse_network("auth-1: direct readiness not confirmed")
            require(d("inspect", "--format", state_fmt, auth_one) == initial_auth_state,
                    "readiness refusal changed the original Auth state")
        finally:
            d("kill", "--signal", "CONT", auth_one)
        peers = wait_ready()
        require(check("split", fingerprint) == fingerprint, "not-ready negative changed resources")
        # PID1 alone is not sufficient: nginx master can be alive while
        # its accepting workers are unresponsive. Stop only workers of
        # this disposable fixture, leaving Docker state unchanged.
        inner = project + "-ingress-1"
        initial_inner_state = d("inspect", "--format", state_fmt, inner)
        workers = [m.group(1) for line in d("exec", inner, "ps", "-o", "pid,args").splitlines()
                   if (m := re.match(r"^\s*([0-9]+)\s+nginx: worker process(?:\s|$)", line))]
        require(workers and all(int(pid) > 1 for pid in workers), "missing disposable ingress workers")
        d("exec", inner, "sh", "-ec", 'kill -STOP "$@"', "sh", *workers)
        try:
            require(d("inspect", "--format", state_fmt, inner) == initial_inner_state,
                    "worker stop negative must leave ingress container running")
            refuse_network("ingress: direct readiness not confirmed")
            require(d("inspect", "--format", state_fmt, inner) == initial_inner_state,
                    "ingress readiness refusal changed original state")
        finally:
            d("exec", inner, "sh", "-ec", 'kill -CONT "$@"', "sh", *workers)
        peers = wait_ready()
        require(check("split", fingerprint) == fingerprint, "ingress readiness negative changed resources")
        print("PASS: paused Chat, running-but-not-ready Auth and unresponsive ingress workers refused before STOP; IDs, data resources and HTTPS edge unchanged", flush=True)

        # A separate, unmounted synthetic volume tests the same fail-closed
        # check used by the guard; never delete or remount either fixture
        # data volume to construct the negative control.
        volume_project = "messenger443-" + secrets.token_hex(6)
        volume_name = volume_project + "_postgres_data"
        volume_model = {"name": volume_name}
        volume_hash = verify.volume_hash(volume_project, "postgres_data", volume_model)
        volume_label = {verify.LABEL + "project": volume_project, verify.LABEL + "volume": "postgres_data",
                        verify.LABEL + "version": "2.40.3"}
        for label_hash, opts, reason in (
                ("0" * 64, {}, "data volume config hash differs"),
                (volume_hash, {"type": "tmpfs", "device": "tmpfs", "o": "size=1m"},
                 "data volume driver options differ")):
            require(not d("volume", "ls", "-q", "--filter", "name=^" + volume_name + "$"),
                    "negative volume already exists")
            flags = [flag for key, value in (volume_label | {verify.LABEL + "config-hash": label_hash}).items()
                     for flag in ("--label", key + "=" + value)]
            flags += [flag for key, value in opts.items() for flag in ("--opt", key + "=" + value)]
            d("volume", "create", *flags, volume_name)
            try:
                volume_fmt = '{{.Name}} {{.CreatedAt}} {{json .Labels}} {{json .Options}}'
                before = d("volume", "inspect", "--format", volume_fmt, volume_name)
                try:
                    verify.inspect_volume(d, volume_project, "postgres_data", volume_model)
                except verify.Refused as refused:
                    require(reason in str(refused), "unexpected volume refusal")
                else:
                    raise RuntimeError("divergent volume must not be accepted")
                require(d("volume", "inspect", "--format", volume_fmt, volume_name) == before,
                        "volume refusal changed disposable volume")
            finally:
                d("volume", "rm", volume_name)
        print("PASS: separate unmounted volume hash and forged-label driver options refused without replacing volume", flush=True)

        creds = [{"username": "fixture443_" + ident, "password": secrets.token_hex(16)} for ident in ("a", "b")]
        users = [json.loads(http("POST", "/auth/register", 201, value=c)) for c in creds]
        tokens = [json.loads(http("POST", "/auth/login", 200, value=c))["access_token"] for c in creds]
        chat = json.loads(http("POST", "/chats/personal", 201, tokens[0], {"user_id": users[1]["id"]}))["id"]
        boundary = secrets.token_hex(12)
        content = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="fixture.pdf"\r\n'
                   "Content-Type: application/pdf\r\n\r\n").encode() + ASSET + f"\r\n--{boundary}--\r\n".encode()
        attach = json.loads(http("POST", f"/chats/{chat}/attachments", 201, tokens[0], content,
                                 "multipart/form-data; boundary=" + boundary))["attachment"]["id"]

        def smoke(label, addrs, upload=False):
            require(http("GET", "/app/", 200), "missing verified web bundle")
            require(json.loads(http("GET", "/me", 200, tokens[0]))["id"] == users[0]["id"], "Auth user changed")
            with WS(port, ctx, tokens[0]) as a, WS(port, ctx, tokens[1]) as b:
                msg_id = str(uuid.uuid4())
                request = {"type": "message.send", "id": str(uuid.uuid4()),
                           "ts": datetime.now(timezone.utc).isoformat(), "payload": {
                               "chat_id": chat, "client_msg_id": msg_id, "body": "443_" + label,
                               "attachment_ids": [attach] if upload else []}}
                a.send(1, json.dumps(request).encode())
                ack = a.expect("message.ack", lambda e: e["payload"]["client_msg_id"] == msg_id)
                b.expect("message.new", lambda e: e["payload"]["message_id"] == ack["message_id"])
                request_ids = (a.request_id, b.request_id)
            seen = set()
            for _ in range(20):
                logs = d("logs", project + "-ingress-1")
                for rid in request_ids:
                    seen.update(re.findall(r"chat_ws id=" + re.escape(rid) + r' status=101 upstream_status="101" upstream="([0-9.:]+)"', logs))
                if seen == addrs:
                    break
                time.sleep(0.2)
            require(seen == addrs and len(seen) == 2, "WSS did not traverse both Chat replicas")
            require(http("GET", f"/chats/{chat}/attachments/{attach}", 200, tokens[1]) == ASSET, "attachment bytes changed")
            return ack["message_id"]

        first = smoke("split", peers, upload=True)
        print("PASS: split launch, synthetic data and attachment, two HTTPS/WSS peers", flush=True)
        stop()
        peers = up("unified", "unified", recreate=True)
        require(check("unified", fingerprint) == fingerprint, "canonical resources changed")
        check("unified", "0" * 64, fail="original volumes or networks did not survive")
        backup_compose_check(unified=True)
        smoke("unified", peers)
        print("PASS: unified provenance, same volumes/networks, original data and HTTPS/WSS", flush=True)

        stop()
        peers = up("rolled-data", "split-app", recreate=True)
        require(check("rollback", fingerprint) == fingerprint, "rollback resources changed")
        backup_compose_check(unified=False)
        smoke("rollback", peers)
        messages = json.loads(http("GET", f"/chats/{chat}/messages", 200, tokens[1]))["messages"]
        require(any(m["id"] == first and m["body"] == "443_split" for m in messages), "original message lost")
        require(d("inspect", "--format", "{{.Id}} {{.State.StartedAt}}", edge) == outer_id,
                "outer edge was recreated")
        print("PASS: split rollback uses pinned image and original data; external edge was not replaced", flush=True)

        # A retry starts from the attested rollback variant, not the initial split.
        require(check("rollback", fingerprint) == fingerprint, "cannot attest rollback before retry")
        check("split", fail="inconsistent live Compose source or hash")
        stop()
        peers = up("unified", "unified", recreate=True)
        require(check("unified", fingerprint) == fingerprint, "retry changed original resources")
        backup_compose_check(unified=True)
        smoke("retry", peers)
        messages = json.loads(http("GET", f"/chats/{chat}/messages", 200, tokens[1]))["messages"]
        require(any(m["id"] == first and m["body"] == "443_split" for m in messages), "original message lost on retry")
        require(d("inspect", "--format", "{{.Id}} {{.State.StartedAt}}", edge) == outer_id,
                "retry recreated the outer edge")
        print("PASS: retry after attested rollback, same data and both Chat replicas", flush=True)
    finally:
        # Cleanup only the unique synthetic project and separately named edge.
        ids = d("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project).splitlines()
        if ids:
            d("rm", "-f", *ids)
        if d("ps", "-aq", "--filter", "name=^/" + edge + "$"):
            d("rm", "-f", edge)
        for network in ("default", "chat-redis"):
            name = project + "_" + network
            if d("network", "ls", "-q", "--filter", "label=com.docker.compose.project="+project, "--filter", "name=^"+name+"$"):
                d("network", "rm", name)
        for volume in ("postgres_data", "attachments_data"):
            name = project + "_" + volume
            if d("volume", "ls", "-q", "--filter", "label=com.docker.compose.project="+project, "--filter", "name=^"+name+"$"):
                d("volume", "rm", name)
        if d("image", "ls", "-q", "--filter", "reference="+legacy_tag):
            d("image", "rm", legacy_tag)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=Path, required=True, help="absolute Unix socket of the isolated Docker daemon")
    parser.add_argument("--compose", type=Path, required=True, help="local verified Compose 2.40.3 binary")
    parser.add_argument("--backend", type=Path, required=True, help="accepted 0bb01db GitHub Actions backend ZIP")
    parser.add_argument("--web", type=Path, required=True, help="accepted 0bb01db GitHub Actions web ZIP")
    parser.add_argument("--isolated-fixture", action="store_true", required=True, help="must be a non-production local daemon")
    args = parser.parse_args()
    try:
        args.socket = select_socket(args.socket, os.environ)
    except RuntimeError as exc:
        parser.error(str(exc))
    args.compose = args.compose.resolve(strict=True)
    args.backend = args.backend.resolve(strict=True)
    args.web = args.web.resolve(strict=True)
    require(os.geteuid() and Path.home().name != "messenger-production", "never run the fixture as root or production")
    with tempfile.TemporaryDirectory(prefix=".messenger443-", dir=Path.home()) as directory:
        run(args, Path(directory), "messenger443-" + secrets.token_hex(6))


if __name__ == "__main__":
    main()
