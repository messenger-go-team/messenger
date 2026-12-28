"""Integration regression for staging release and rollback. Run in WSL/Linux.

Requires Git history, Go, Docker with Compose, OpenSSL and curl. Uses dedicated containers
and a temporary database. Run from the repository root.
"""
import base64
import concurrent.futures
import hashlib
import http.client
import http.server
import json
import re
import os
from pathlib import Path
import secrets
import runpy
import shutil
import socket
import ssl
import sys
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from zipfile import ZipFile

REPO = Path.cwd()
SERVICES = ("auth", "chat", "history")
# Pre-v3 staging release (deployment 8012113499), including the old Nginx routes.
HISTORY_V2_SHA = "bf1c63770832eff9f8a6fa561957ecc4596af78b"
# Derive the fixture's target independently of the deploy script's strict allowlist.
# A new migration without a corresponding CD update must fail this regression.
HISTORY_CURRENT_VERSION = max(
    int(path.name.split("_", 1)[0]) for path in (REPO / "services/history/migrations").glob("*.up.sql")
)
HISTORY_UPGRADE_FIXTURE_VERSION = 5
A, B, C, D = (char * 40 for char in "abcd")
RELEASES = (HISTORY_V2_SHA, A, B, C, D)


def run(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, **kwargs)


def out(*args):
    return subprocess.check_output(args, text=True).strip()


def test_assetlinks_smoke():
    # Execute the real production function and curl against a private TLS edge.
    # This catches a stale certificate returned with valid DAL JSON and HTTP 200.
    script = (REPO / "deploy/staging-release.sh").read_text()
    probe, = re.findall(r"^probe_assetlinks\(\) \{\n.*?^\}", script, re.M | re.S)
    dal = (REPO / "deploy/staging-rootless/assetlinks-location.conf").read_text()
    expected, = re.findall(r'"([0-9A-F]{2}(?::[0-9A-F]{2}){31})"', dal)
    stale = ("00" if expected[:2] != "00" else "FF") + expected[2:]

    def association(fingerprints):
        return json.dumps([{
            "relation": ["delegate_permission/common.handle_all_urls"],
            "target": {
                "namespace": "android_app",
                "package_name": "ru.tidingm.staging",
                "sha256_cert_fingerprints": fingerprints,
            },
        }]).encode()

    response = {"status": 200, "body": association([expected])}
    calls = []

    class Edge(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append((self.headers.get("Host"), self.path))
            self.send_response(response["status"])
            self.send_header("Content-Type", "application/json")
            if response["status"] == 302:
                self.send_header("Location", "/redirect")
            self.end_headers()
            self.wfile.write(response["body"])

        def log_message(self, *_):
            pass

    with tempfile.TemporaryDirectory(prefix="messenger-dal-test-") as directory:
        work = Path(directory)
        cert, key = work / "cert.pem", work / "key.pem"
        run("openssl", "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
            "-keyout", str(key), "-out", str(cert), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        snippet = work / "public-locations.conf"
        snippet.write_text(dal)
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Edge) as edge:
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            edge.socket = tls.wrap_socket(edge.socket, server_side=True)
            server = threading.Thread(target=edge.serve_forever)
            server.start()
            try:
                def check(expected_code):
                    env = dict(os.environ, CURL_CA_BUNDLE=str(cert), NO_PROXY="127.0.0.1",
                               no_proxy="127.0.0.1")
                    bash = (
                        'set -euo pipefail\nurl="$1"\nlog() { printf "%s\\n" "$*"; }\n'
                        + probe + '\nprobe_assetlinks "$2"'
                    )
                    result = subprocess.run(
                        ["bash", "-c", bash, "assetlinks-test",
                         f"https://127.0.0.1:{edge.server_port}", str(snippet)],
                        env=env, text=True, capture_output=True, timeout=8,
                    )
                    assert result.returncode == expected_code, result.stdout + result.stderr

                check(0)
                response["body"] = association([stale])
                check(1)  # Syntactically valid old cert from the TLS edge.
                response["body"] = association([expected, stale])
                check(1)
                response["body"] = association([expected])
                snippet.write_text(dal + "\n" + dal)
                check(1)  # An ambiguous release snippet must fail closed.
                snippet.write_text(dal)
                response["status"] = 302
                check(1)
                assert calls == [("staging.tidingm.ru", "/.well-known/assetlinks.json")] * 5, calls
            finally:
                edge.shutdown()
                server.join()
    print("PASS: DAL smoke rejects valid stale fingerprints, multiple pins, ambiguous release snapshots and redirects")


def main():
    os.umask(0o077)
    test_assetlinks_smoke()
    privacy_fixture = runpy.run_path(str(REPO / "deploy/test-staging-group-privacy.py"))
    privacy_fixture["main"]()
    legacy_group_deny = privacy_fixture["DENY"].decode()
    project = "messenger36-stage-test" + secrets.token_hex(4)
    edge, outer = project + "-inner", project + "-public"
    go = os.environ.get("GO_BIN", "go")
    with tempfile.TemporaryDirectory(prefix="messenger-cd-test-") as temp:
        work = Path(temp)
        baseline = work / "baseline"
        baseline.mkdir()
        with tempfile.TemporaryFile() as archive:
            run("git", "archive", HISTORY_V2_SHA, stdout=archive)
            archive.seek(0)
            run("tar", "-xf", "-", "-C", str(baseline), stdin=archive)
        binaries = work / "binaries"
        binaries.mkdir()
        (binaries / "attachments").mkdir()
        nginx = work / "nginx"
        snippets = nginx / "snippets"
        shutil.copytree(REPO / "deploy/nginx/snippets", snippets)
        shutil.copyfile(REPO / "deploy/staging-rootless/nginx.conf", nginx / "nginx.conf")
        (snippets / "release-marker.conf").write_text('return 200 "baseline";\n')
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        origin = f"https://127.0.0.1:{port}"
        jwt, internal = secrets.token_hex(32), secrets.token_hex(32)
        admin_dsn = "postgres://postgres:lab-owner@postgres/messenger_stage?sslmode=disable"
        history_dsn = "postgres://messenger36_history:lab-runtime@postgres/messenger_stage?sslmode=disable"
        goenv = dict(os.environ, CGO_ENABLED="0")
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            jobs = [
                pool.submit(run, go, "build", "-trimpath", "-o", str(binaries / (service + suffix)),
                            f"./services/{service}", cwd=source, env=goenv)
                for source, suffix in ((REPO, ""), (baseline, "-v2"))
                for service in SERVICES
            ]
            jobs += [
                pool.submit(run, go, "build", "-trimpath", "-o", str(work / name), package, env=goenv)
                for name, package in (("migrate", "./cmd/migrate"),
                                      ("staging-wss-probe", "./cmd/staging-wss-probe"))
            ]
            for job in jobs:
                job.result()

        web = work / "staging-web"
        baseline_web = web / "releases" / HISTORY_V2_SHA

        def web_files(sha, variant=""):
            js = "broken.js" if sha == C else f"app-{sha[:8]}{variant}.js"
            css = f"app-{sha[:8]}{variant}.css"
            return {
                "index.html": f'<title>{sha}{variant}</title><script type="module" src="/app/assets/{js}"></script>'
                              f'<link rel="stylesheet" href="/app/assets/{css}">',
                f"assets/{js}": f'console.log("{sha}{variant}");',
                f"assets/{css}": f"/* {sha}{variant} */ body {{ color: black; }}",
            }

        def bundle(path, sha, variant=""):
            archive = path / "web.zip"
            with ZipFile(archive, "w") as zipped:
                for name, content in web_files(sha, variant).items():
                    zipped.writestr(name, content)
            (path / "web.digest").write_text(hashlib.sha256(archive.read_bytes()).hexdigest())

        for name, content in web_files(HISTORY_V2_SHA).items():
            dest = baseline_web / "app" / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(content)
        (baseline_web / "REVISION").write_text(HISTORY_V2_SHA)
        (web / "current").symlink_to(f"releases/{HISTORY_V2_SHA}")
        for folder in (web, web / "releases", baseline_web, baseline_web / "app", baseline_web / "app/assets"):
            folder.chmod(0o755)
        for file in (baseline_web / "app").rglob("*"):
            if file.is_file():
                file.chmod(0o644)

        run("python3", str(REPO / "deploy/staging-web.py"), "seed", str(web), f"releases/{HISTORY_V2_SHA}")

        dal_path = Path("deploy/staging-rootless/assetlinks-location.conf")
        dal_source = (REPO / dal_path).read_text()

        def release(sha, snippet):
            path = work / f"release-{sha[0]}"
            for folder in ("services/auth/migrations", "services/history/migrations"):
                shutil.copytree(REPO / folder, path / folder)
            dest = path / "deploy/nginx/snippets/public-locations.conf"
            dest.parent.mkdir(parents=True)
            dest.write_text(snippet)
            association = path / dal_path
            association.parent.mkdir(parents=True)
            association.write_text(dal_source)
            (path / "REVISION").write_text(sha + "\n")
            shutil.copy2(work / "migrate", path / "migrate")
            bundle(path, sha)
            return path

        def prepare_backend(path, sha, variant=""):
            # Use the exact producer and consumer for the artifacts passed to the release script.
            payload = work / "backend-payload"
            payload.mkdir(exist_ok=True)
            for name in ("migrate", "staging-wss-probe"):
                shutil.copy2(work / name, payload / name)
            helper = str(REPO / "deploy/staging-backend.py")
            run("python3", helper, "manifest", sha, str(payload), *("sha256:" + "1" * 64 for _ in SERVICES))
            archive = work / "backend.zip"
            with ZipFile(archive, "w") as zipped:
                zipped.comment = variant.encode()
                for file in sorted(payload.iterdir()):
                    zipped.write(file, arcname=file.name)
            for name in ("migrate", "staging-wss-probe"):
                (path / name).unlink(missing_ok=True)
            run("python3", helper, "unpack", sha, str(path), str(archive))
            with archive.open("rb") as source:
                (path / "backend.digest").write_text(hashlib.file_digest(source, "sha256").hexdigest() + "\n")

        original = (snippets / "public-locations.conf").read_text()
        a = release(A, original)
        shutil.copy2(work / "migrate", baseline / "migrate")
        baseline_snippet = (baseline / "deploy/nginx/snippets/public-locations.conf").read_text()
        protected_baseline_snippet = baseline_snippet + "\n" + legacy_group_deny
        (snippets / "public-locations.conf").write_text(baseline_snippet)
        b = release(B, original + "\n# release B\n")
        prepare_backend(a, A)
        prepare_backend(b, B)
        c = release(C, original + "\ninvalid_staging_test_directive on;\n")
        start = original.index("location = /ws {")
        end = original.index("\n}", start) + 2
        d = release(D, original[:start] + "location = /ws { return 404; }" + original[end:])

        template = REPO / "deploy/staging-rootless/compose.yaml"
        fixture_env = dict(os.environ, STAGING_BASE_SHA=HISTORY_V2_SHA, AUTH_DATABASE_URL=admin_dsn,
                           HISTORY_DATABASE_URL=history_dsn, POSTGRES_PASSWORD="lab-owner",
                           AUTH_INTERNAL_TOKEN=internal, JWT_SECRET=jwt)
        config = run("docker", "compose", "-p", project, "--project-directory", str(work), "-f",
                     str(template), "config", "--format", "json", capture_output=True, env=fixture_env)
        fixture = json.loads(config.stdout)
        for service in SERVICES:
            fixture["services"][service]["image"] = f"{project}-{service}:{HISTORY_V2_SHA}"
        # Simulate the installed pre-attachments Compose configuration.
        fixture["services"]["history"].pop("volumes", None)
        fixture.get("volumes", {}).pop("attachments_data", None)
        history_env = fixture["services"]["history"]["environment"]
        for key in list(history_env):
            if key.startswith("HISTORY_ATTACHMENTS_"):
                del history_env[key]
        fixture["services"]["chat"]["environment"]["WS_ALLOWED_ORIGINS"] = origin
        fixture["services"]["ingress"]["container_name"] = edge
        del fixture["services"]["ingress"]["ports"]
        (work / "compose.yaml").write_text(json.dumps(fixture))
        compose = ("docker", "compose", "-p", project, "-f", str(work / "compose.yaml"))
        network = project + "_default"

        def sql(query):
            return run(*compose, "exec", "-T", "postgres", "psql", "-XAt", "-U", "postgres",
                       "-d", "messenger_stage", "-v", "ON_ERROR_STOP=1",
                       input=query, capture_output=True).stdout.strip()

        try:
            # Distinct OCI revisions let the test verify each selected image.
            # The pre-v3 deployment also uses binaries compiled from its own source.
            for sha in RELEASES:
                for service in SERVICES:
                    filename = f"{service}-v2" if sha == HISTORY_V2_SHA else service
                    recipe = f'FROM scratch\nCOPY --chmod=0555 {filename} /{service}\n'
                    if service == "history" and sha != HISTORY_V2_SHA:
                        # Match the real History image; Docker initializes the named volume from this directory.
                        recipe += 'COPY --chown=65532:65532 --chmod=0700 attachments /var/lib/messenger/attachments\n'
                    recipe += f'USER 65532:65532\nENTRYPOINT ["/{service}"]\n'
                    run("docker", "build", "-q", "-f", "-", "--label",
                        f"org.opencontainers.image.revision={sha}",
                        "-t", f"{project}-{service}:{sha}", str(binaries), input=recipe)

            # The release consumes a prepared Redis image, just as on the VPS.
            run("docker", "compose", "-p", project, "-f", str(work / "compose.yaml"),
                "pull", "--policy", "missing", "redis")
            run(*compose, "up", "-d", "--wait", "--wait-timeout", "90", "postgres", "redis")
            run("docker", "run", "--rm", "--network", network,
                "-e", "POSTGRES_DB=messenger_stage", "-e", "POSTGRES_HOST=postgres", "-e", "POSTGRES_PORT=5432",
                "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=lab-owner", "-e", "POSTGRES_SSLMODE=disable",
                "-v", f"{baseline}:/release:ro", "-w", "/release", "--entrypoint", "/release/migrate",
                "postgres:18-alpine", "-service=all", "-direction=up")
            sql("""
                CREATE ROLE messenger36_history LOGIN PASSWORD 'lab-runtime';
                GRANT USAGE ON SCHEMA history TO messenger36_history;
                GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA history TO messenger36_history;
                GRANT UPDATE (last_seq) ON history.chats TO messenger36_history;
                GRANT UPDATE (last_read_seq,last_delivered_seq) ON history.chat_members TO messenger36_history;
                GRANT UPDATE (id) ON history.messages TO messenger36_history;
                GRANT UPDATE (due_at,state,updated_at) ON history.later_entries TO messenger36_history;
                INSERT INTO history.chats (type,last_seq) VALUES ('personal',8);
            """)
            run(*compose, "up", "-d", "--no-deps", *SERVICES)
            run(*compose, "up", "-d", "--no-deps", "ingress")

            cert, key = work / "cert.pem", work / "key.pem"
            run("openssl", "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                "-keyout", str(key), "-out", str(cert), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            proxy = (REPO / "deploy/staging-rootless/outer-location.conf.example").read_text()
            proxy = proxy.replace("http://127.0.0.1:18080", f"http://{edge}:8080")
            # The actual administrator-owned TLS server can set HSTS. Model
            # that policy and mirror it explicitly in the new group location.
            proxy = proxy.replace("    add_header Cache-Control 'private, no-store' always;",
                                  "    add_header Strict-Transport-Security 'max-age=300' always;\n"
                                  "    add_header Cache-Control 'private, no-store' always;")
            spa = (REPO / "deploy/staging-rootless/outer-web-app.conf.example").read_text()
            (work / "outer.conf").write_text(f"""events {{}}
http {{
    include /etc/nginx/mime.types;
    map $http_upgrade $connection_upgrade {{ default upgrade; '' close; }}
    server {{
        listen 443 ssl;
        absolute_redirect off;
        ssl_certificate /lab/cert.pem;
        ssl_certificate_key /lab/key.pem;
        add_header Strict-Transport-Security 'max-age=300' always;
        {proxy}
        {spa}
        location = /app/assets/broken.js {{
            types {{}}
            default_type text/plain;
            return 200 'console.log("{C}");';
        }}
    }}
}}
""")
            run("docker", "run", "-d", "--name", outer, "--network", network, "-p", f"127.0.0.1:{port}:443",
                "-v", f"{work/'outer.conf'}:/etc/nginx/nginx.conf:ro",
                "-v", f"{web}:/var/www/acme/staging-web:ro",
                "-v", f"{cert}:/lab/cert.pem:ro", "-v", f"{key}:/lab/key.pem:ro", "nginx:alpine")

            credentials = {"username": "staging_probe", "password": secrets.token_urlsafe(24)}
            file = work / "wss-probe.json"
            file.write_text(json.dumps(credentials))
            req = urllib.request.Request(origin + "/auth/register", json.dumps(credentials).encode(),
                                         {"Content-Type": "application/json"})
            context = ssl.create_default_context(cafile=cert)
            for retry in range(25):
                try:
                    with urllib.request.urlopen(req, context=context, timeout=5) as resp:
                        assert resp.status == 201
                        probe_user = json.load(resp)['id']
                    break
                except (urllib.error.URLError, ConnectionError):
                    if retry == 24:
                        raise
                    time.sleep(.3)

            env = dict(os.environ, STAGING_ROOT=str(work), STAGING_PROJECT=project, STAGING_INGRESS=edge,
                       STAGING_SNIPPETS=str(snippets), STAGING_URL=origin, STAGING_WEB_ROOT=str(web),
                       STAGING_WSS_PROBE=str(work / "staging-wss-probe"),
                       CURL_CA_BUNDLE=str(cert), SSL_CERT_FILE=str(cert))
            # Exercise the isolated project's own .env, not a caller override.
            env.pop("HISTORY_ATTACHMENTS_UPLOADS_ENABLED", None)
            env.pop("HISTORY_WEBPUSH_PRIVATE_KEY", None)
            env.pop("HISTORY_WEBPUSH_SUBJECT", None)
            script = ("bash", str(REPO / "deploy/staging-release.sh"))
            state = work / ".release-state"

            def assert_group_privacy(expected):
                token = secrets.token_urlsafe(32)
                ordinary = "ordinary-" + secrets.token_hex(8)
                for path, want in (
                    ("/groups/link?marker=" + token, expected),
                    ("/groups/invalid-" + token + "/unknown", 404),
                    ("/groups?marker=" + token, 404),
                ):
                    request = urllib.request.Request(origin + path, headers={"X-Group-Link": token})
                    try:
                        response = urllib.request.urlopen(request, context=context, timeout=5)
                    except urllib.error.HTTPError as error:
                        response = error
                    with response:
                        assert response.status == want, (response.status, want)
                        assert response.headers.get_all("Cache-Control") == ["private, no-store"]
                        assert response.headers.get_all("Strict-Transport-Security") == ["max-age=300"]
                try:
                    urllib.request.urlopen(origin + "/" + ordinary, context=context, timeout=5)
                    raise AssertionError("ordinary fixture path must not exist")
                except urllib.error.HTTPError as error:
                    with error:
                        assert error.code == 404
                # Docker's log capture includes stdout and stderr. Ordinary
                # URI is the positive control that both logs were captured.
                for container in (edge, outer):
                    for attempt in range(20):
                        logs = run("docker", "logs", container, capture_output=True)
                        captured = logs.stdout + logs.stderr
                        assert token not in captured, "group token reached an Nginx log"
                        if ordinary in captured:
                            break
                        time.sleep(.1)
                    else:
                        raise AssertionError("ordinary request missing from captured Nginx logs")
                print(f"PASS: real TLS /groups privacy and no-store for {expected}, ordinary logs retained", flush=True)

            def deploy(sha, path, expect, *, probe=None, extra_env=None):
                prepared_probe = path / "staging-wss-probe"
                if probe is None and prepared_probe.is_file():
                    probe = prepared_probe
                release_env = env if probe is None else env | {"STAGING_WSS_PROBE": str(probe)}
                result = subprocess.run([*script, "deploy", sha, str(path)], env=release_env | (extra_env or {}), text=True,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                print(result.stdout, end="", flush=True)
                assert result.returncode == expect, result.stdout
                return result.stdout

            def association(host="staging.tidingm.ru", method="GET", path="/.well-known/assetlinks.json"):
                # The client does not follow redirects, so an SPA fallback or
                # redirect to /app/ cannot satisfy Digital Asset Links.
                connection = http.client.HTTPSConnection("127.0.0.1", port, context=context, timeout=5)
                try:
                    connection.request(method, path, headers={"Host": host})
                    with connection.getresponse() as response:
                        return response.status, response.getheader("Content-Type"), response.read()
                finally:
                    connection.close()

            def assert_web(sha, variant=""):
                release_path = web / os.readlink(web / "current")
                assert (release_path / "REVISION").read_text().strip() == sha
                for path in ("/app/login", "/app/contacts"):
                    with urllib.request.urlopen(origin + path, context=context, timeout=5) as response:
                        assert response.read().decode() == web_files(sha, variant)["index.html"]
                return release_path

            def captured_assets():
                with urllib.request.urlopen(origin + "/app/", context=context, timeout=5) as response:
                    paths = re.findall(r'/app/assets/[^"]+', response.read().decode())
                assert len(paths) == 2
                return {path: asset(path) for path in paths}

            def asset(path):
                with urllib.request.urlopen(origin + path, context=context, timeout=5) as response:
                    return response.headers.get_content_type(), response.read()

            def running_chat():
                return out(*compose, "ps", "--status", "running", "-q", "chat").splitlines()

            def running_revisions():
                containers = [container for service in SERVICES
                              for container in out(*compose, "ps", "-q", service).splitlines()]
                return out("docker", "inspect", "--format",
                           '{{index .Config.Labels "org.opencontainers.image.revision"}}', *containers).splitlines()

            def assert_dual_sha(sha, log):
                assert running_revisions() == [sha] * (len(SERVICES) + 1)
                chat = running_chat()
                assert len(chat) == 2
                names = out("docker", "inspect", "--format", "{{.Name}}", *chat).splitlines()
                for name in names:
                    assert f"{name.removeprefix('/')} /readyz OK (revision {sha})" in log, log
                for route in ("/me", "/chats", "/later"):
                    assert f"authenticated {route} returned HTTP 200" in log, log

            def recover_redis(*, start=True):
                if start:
                    run("docker", "start", redis_id)
                for _ in range(25):
                    if out("docker", "inspect", "--format", "{{.State.Health.Status}}", redis_id) == "healthy":
                        break
                    time.sleep(1)
                else:
                    raise AssertionError("Redis did not recover")

            db_container = out(*compose, "ps", "-q", "postgres")
            assert running_revisions() == [HISTORY_V2_SHA] * len(SERVICES)
            chat_id = sql("SELECT id FROM history.chats")
            peer = urllib.request.Request(
                origin + "/auth/register",
                json.dumps({"username": "staging_peer", "password": secrets.token_urlsafe(24)}).encode(),
                {"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(peer, context=context, timeout=5) as response:
                assert response.status == 201
                peer_id = json.load(response)["id"]
            sql(f"""
                INSERT INTO history.chat_members(chat_id,user_id,role,last_read_seq,last_delivered_seq)
                VALUES ('{chat_id}','{probe_user}','member',3,5),
                       ('{chat_id}','{peer_id}','member',2,4);
            """)
            sql(f"""
                INSERT INTO auth.contacts(user_id,contact_id,created_at)
                VALUES ('{probe_user}','{peer_id}','2026-01-02T03:04:05Z');
            """)
            assert sql("SELECT version,dirty FROM public.history_schema_migrations") == "2|f"
            run("docker", "exec", edge, "wget", "-qO", "/dev/null", "http://history:8080/readyz")
            assert association()[0] == 404

            # Exact release allowlist: exercise refusal on the running
            # isolated baseline, before migrations or a release switch.
            for service, version in (("auth", "000006"), ("history", f"{HISTORY_CURRENT_VERSION + 1:06d}")):
                future = a / f"services/{service}/migrations/{version}_unknown.up.sql"
                future.write_text("SELECT 1;\n")
                try:
                    assert f"unsupported {service} migrations in release" in deploy(A, a, 1)
                    assert sql("SELECT version,dirty FROM public.auth_schema_migrations") == "1|f"
                    assert sql("SELECT version,dirty FROM public.history_schema_migrations") == "2|f"
                    assert running_revisions() == [HISTORY_V2_SHA] * len(SERVICES)
                    assert association()[0] == 404
                    assert not (state / "pending").exists()
                finally:
                    future.unlink()
                print(f"PASS: unknown future {service} migration refused before database or release changes", flush=True)

            a_log = deploy(A, a, 0)
            assert "HTTPS /.well-known/assetlinks.json -> 200 application/json" in a_log
            status, content_type, body = association()
            assert (status, content_type) == (200, "application/json")
            assert json.loads(body) == [{
                "relation": ["delegate_permission/common.handle_all_urls"],
                "target": {
                    "namespace": "android_app",
                    "package_name": "ru.tidingm.staging",
                    "sha256_cert_fingerprints": [
                        "A2:7A:AF:CE:C6:E9:D3:83:D8:CA:B9:25:5D:7F:01:89:C4:9A:A5:EE:45:1D:94:30:8F:90:61:9E:BC:D6:3B:A5"
                    ],
                },
            }]
            assert association(method="HEAD") == (200, "application/json", b"")
            assert association(method="POST")[0] == 405
            assert association(host="tidingm.ru")[0] == 404
            assert association(path="/.well-known/assetlinks.json/")[0] == 404
            a_activation = (state / "current").read_text().strip()
            assert a_log.splitlines()[-1] == f"STAGING_RESULT deployed {A} {a_activation}"
            assert f"web SHA {A} passed HTTPS smoke" in a_log
            assert_dual_sha(A, a_log)
            assert_web(A)
            assert (state / a_activation).parent.joinpath("previous/receipts.status").read_text() == "404\n"
            assert "applying migrations before switching services (1:false,2:false)" in a_log
            assert "saved DB dump" in a_log
            assert "HTTPS /chats/00000000-0000-4000-8000-000000000001/receipts -> 401" in a_log
            assert sql("SELECT version,dirty FROM public.auth_schema_migrations") == "5|f"
            assert sql("SELECT version,dirty FROM public.history_schema_migrations;") == f"{HISTORY_CURRENT_VERSION}|f"
            assert sql("SELECT enabled FROM auth.dm_policy_activation") == "f"
            assert sql("SELECT history.message_frame_enabled()") == "f"
            assert_group_privacy(401)
            # These synthetic metadata changes are in the private fixture DB.
            # None may reach a migration, binary switch or web activation.
            runtime_ids = out(*compose, "ps", "-q")
            for version, dirty in ((HISTORY_CURRENT_VERSION + 1, False), (HISTORY_CURRENT_VERSION, True)):
                sql(f"UPDATE public.history_schema_migrations SET version={version}, dirty={str(dirty).lower()}")
                try:
                    refused = deploy(B, b, 1)
                    assert "unexpected DB schema" in refused
                    assert (state / "current").read_text().strip() == a_activation
                    assert not (state / "pending").exists()
                    assert out(*compose, "ps", "-q") == runtime_ids
                finally:
                    sql(f"UPDATE public.history_schema_migrations SET version={HISTORY_CURRENT_VERSION}, dirty=false")
            print("PASS: unknown and dirty History schema refused before deploy", flush=True)
            assert sql("SELECT enabled FROM history.message_edit_gate") == "f"
            assert sql("""
                SELECT has_function_privilege('messenger36_history',
                    'history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean)', 'EXECUTE'),
                    has_column_privilege('messenger36_history', 'history.messages', 'body', 'UPDATE'),
                    has_table_privilege('messenger36_history', 'history.message_original_send_fingerprints', 'SELECT')
            """) == "t|f|f"
            # Exercise the actual early guard with a synthetic enabled gate.
            # Do not send traffic between enabling and restoring this fixture.
            runtime_ids = out(*compose, "ps", "-q")
            sql("UPDATE history.message_frame_gate SET enabled=true")
            try:
                assert "guarded or unknown message transport mode" in deploy(B, b, 1)
                refused = subprocess.run([*script, "rollback"], env=env, text=True,
                                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                assert refused.returncode == 1 and "guarded or unknown message transport mode" in refused.stdout
                assert (state / "current").read_text().strip() == a_activation
                assert not (state / "pending").exists()
                assert out(*compose, "ps", "-q") == runtime_ids
                assert sql("SELECT history.message_frame_enabled()") == "t"
            finally:
                sql("UPDATE history.message_frame_gate SET enabled=false")
            print("PASS: default deploy and rollback refuse a guarded gate before changing runtime or snapshot")
            history_container = out(*compose, "ps", "-q", "history")
            mounts = json.loads(out("docker", "inspect", "--format", "{{json .Mounts}}", history_container))
            assert any(m["Destination"] == "/var/lib/messenger/attachments" and
                       m["Type"] == "volume" and m["Name"] == project + "_attachments_data"
                       for m in mounts), mounts
            volume = project + "_attachments_data"
            run("docker", "run", "--rm", "--mount", f"type=volume,source={volume},target=/data",
                "--entrypoint", "sh", "postgres:18-alpine", "-c", "printf persistent > /data/sentinel")
            assert sql(f"SELECT last_read_seq,last_delivered_seq FROM history.chat_members WHERE user_id='{probe_user}'") == "3|5"
            login = urllib.request.Request(origin + "/auth/login", json.dumps(credentials).encode(),
                                           {"Content-Type": "application/json"})
            with urllib.request.urlopen(login, context=context, timeout=5) as resp:
                token = json.load(resp)["access_token"]
            # The installed Compose fixture has neither an attachment mount nor
            # any HISTORY_ATTACHMENTS_* settings. The release overlay must
            # supply the switch, including when .env changes after the release.
            auth_header = {"Authorization": f"Bearer {token}"}
            upload_path = f"/chats/{chat_id}/attachments"
            attachment_bytes = b"staging fixture: previously sent attachment\n"
            boundary = "messenger-fixture-" + secrets.token_hex(8)
            multipart = (
                f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="retained.txt"\r\n'
                'Content-Type: text/plain\r\n\r\n'
            ).encode() + attachment_bytes + f"\r\n--{boundary}--\r\n".encode()

            def request_attachment(path, data=None):
                headers = auth_header.copy()
                if data is not None:
                    headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
                request = urllib.request.Request(origin + path, data=data, headers=headers)
                return urllib.request.urlopen(request, context=context, timeout=5)

            with request_attachment("/attachments/limits") as response:
                limits = json.load(response)
                assert limits["uploads_enabled"] is True, limits
                assert limits["max_file_bytes"] == 10 * 1024 * 1024, limits
            with request_attachment(upload_path, multipart) as response:
                assert response.status == 201
                attachment_id = json.load(response)["attachment"]["id"]
            assert re.fullmatch(r"[a-f0-9-]{36}", attachment_id), attachment_id
            # Seed a sent message for this operational regression; the upload
            # and both downloads still cross the app and both Nginx layers.
            # The dedicated WebSocket tests exercise attaching files to a send.
            assert sql(f"""
                WITH message AS (
                    INSERT INTO history.messages(chat_id,seq,sender_id,client_msg_id,body)
                    SELECT id,last_seq,'{probe_user}',gen_random_uuid(),'fixture message'
                    FROM history.chats WHERE id='{chat_id}'
                    RETURNING id
                )
                UPDATE history.attachments a SET message_id=message.id, position=0
                FROM message WHERE a.id='{attachment_id}' RETURNING a.id;
            """).splitlines()[0] == attachment_id
            download_path = f"{upload_path}/{attachment_id}"

            def assert_retained_download():
                with request_attachment(download_path) as response:
                    assert response.status == 200
                    assert response.headers["Cache-Control"] == "no-store"
                    assert response.read() == attachment_bytes

            active_overlay = work / "compose.release.yaml"
            overlay_before = active_overlay.read_bytes()
            dot_env = work / ".env"
            assert not dot_env.exists()
            active_compose = (*compose, "--env-file", str(dot_env), "-f", str(active_overlay))

            def apply_upload_switch(enabled):
                dot_env.write_text(f"HISTORY_ATTACHMENTS_UPLOADS_ENABLED={str(enabled).lower()}\n")
                run(*active_compose, "up", "-d", "--no-deps", "--force-recreate",
                    "--no-build", "--pull", "never", "history", env=env)
                assert active_overlay.read_bytes() == overlay_before
                run("docker", "exec", edge, "nginx", "-t")
                run("docker", "exec", edge, "nginx", "-s", "reload")
                for attempt in range(25):
                    try:
                        with request_attachment("/attachments/limits") as response:
                            if json.load(response)["uploads_enabled"] is enabled:
                                return
                    except urllib.error.URLError:
                        if attempt == 24:
                            raise
                    time.sleep(.2)
                raise AssertionError(f"History did not apply .env uploads_enabled={enabled}")

            assert_retained_download()
            apply_upload_switch(False)
            try:
                with request_attachment(upload_path, multipart):
                    raise AssertionError("disabled History accepted a new upload")
            except urllib.error.HTTPError as error:
                with error:
                    assert error.code == 503
                    assert json.load(error)["code"] == "attachment_uploads_disabled"
            assert_retained_download()
            apply_upload_switch(True)
            assert_retained_download()
            dot_env.unlink()
            print("PASS: legacy Compose honours the live upload switch and preserves sent attachment downloads",
                  flush=True)

            receipts = urllib.request.Request(origin + f"/chats/{chat_id}/receipts",
                                              headers={"Authorization": f"Bearer {token}"})

            def open_receipts():
                try:
                    return urllib.request.urlopen(receipts, context=context, timeout=5)
                except urllib.error.HTTPError as error:
                    if error.code == 401:
                        # Decode only public timing claims for diagnostics. Keep the token out of logs.
                        try:
                            payload = token.split(".")[1]
                            claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
                        except (IndexError, ValueError):
                            claims = {}
                        dates = {
                            name: claims[name]
                            for name in ("iat", "exp")
                            if isinstance(claims, dict) and type(claims.get(name)) is int
                        }
                        error.add_note(
                            f"Authenticated receipts: request_id={error.headers.get('X-Request-ID')}, "
                            f"response_date={error.headers.get('Date')}, jwt_timestamps={dates or 'unavailable'}"
                        )
                    raise

            def assert_receipts(cursors):
                with open_receipts() as resp:
                    assert resp.status == 200
                    assert resp.headers["Cache-Control"] == "no-store"
                    assert json.load(resp) == {"chat_id": chat_id, "members": [
                        {"user_id": user, "last_read_seq": read, "last_delivered_seq": delivered}
                        for user, (read, delivered) in sorted(cursors.items())
                    ]}

            assert_receipts({probe_user: (0, 0), peer_id: (0, 0)})
            sql(f"""
                SET ROLE messenger36_history;
                UPDATE history.chat_members SET public_last_read_seq=2,public_last_delivered_seq=6
                WHERE chat_id='{chat_id}' AND user_id='{probe_user}';
                UPDATE history.chat_members SET public_last_read_seq=1,public_last_delivered_seq=4
                WHERE chat_id='{chat_id}' AND user_id='{peer_id}';
            """)
            public_cursors = {probe_user: (2, 6), peer_id: (1, 4)}
            assert_receipts(public_cursors)

            def assert_contacts(expect_origin, access_token):
                for opt_in in (False, True):
                    suffix = "?include_origin=true" if opt_in else ""
                    request = urllib.request.Request(origin + "/contacts" + suffix,
                        headers={"Authorization": f"Bearer {access_token}"})
                    with urllib.request.urlopen(request, context=context, timeout=5) as response:
                        assert response.status == 200
                        assert response.headers["Cache-Control"] == ("private, no-store" if expect_origin else "no-store")
                        body = json.load(response)
                    assert ("origins_included" in body) == (opt_in and expect_origin)
                    assert len(body["contacts"]) == 1
                    contact, = body["contacts"]
                    assert contact["id"] == peer_id
                    if opt_in and expect_origin:
                        assert body["origins_included"] is True and contact["origin"] == "manual"
                    else:
                        assert "origin" not in contact

            assert_contacts(True, token)

            def assert_migrated_data():
                assert sql("SELECT version,dirty FROM public.auth_schema_migrations") == "5|f"
                assert sql(f"""SELECT origin, created_at = '2026-01-02T03:04:05Z'
                    FROM auth.contacts WHERE user_id = '{probe_user}' AND contact_id = '{peer_id}'""") == "manual|t"
                assert out(*compose, "ps", "-q", "postgres") == db_container
                assert sql("SELECT version,dirty FROM public.history_schema_migrations") == f"{HISTORY_CURRENT_VERSION}|f"
                assert sql("SELECT enabled FROM auth.dm_policy_activation") == "f"
                assert sql("SELECT history.message_frame_enabled()") == "f"
                assert sql("SELECT enabled FROM history.message_edit_gate") == "f"
                assert sql(f"SELECT count(*) FROM history.chat_participants WHERE chat_id='{chat_id}'") == "2"
                assert sql("""
                    SELECT has_function_privilege('messenger36_history', 'history.start_group_membership(uuid,uuid,text)', 'EXECUTE'),
                           has_table_privilege('messenger36_history', 'history.group_member_state', 'UPDATE')
                """) == "t|f"
                assert sql(f"""
                    SELECT last_read_seq,last_delivered_seq,public_last_read_seq,public_last_delivered_seq
                    FROM history.chat_members WHERE chat_id='{chat_id}' ORDER BY user_id='{probe_user}' DESC
                """).splitlines() == ["3|5|2|6", "2|4|1|4"]

            # Exercise the actual pre-legacy-start boundary. The outer
            # TLS edge must already deny group requests while the new
            # History is still running; checking the final rollback alone
            # misses the old logger's intermediate exposure.
            old_marker = out("docker", "exec", edge, "wget", "-qO-", "http://127.0.0.1:8081/")
            worker_pids = [
                match.group(1)
                for line in out("docker", "exec", edge, "ps", "-o", "pid,args").splitlines()
                if (match := re.match(r"^\s*([0-9]+)\s+nginx: worker process(?:\s|$)", line))
            ]
            assert worker_pids and all(int(pid) > 1 for pid in worker_pids), worker_pids
            history_before_rollback = out(*compose, "ps", "-q", "history")
            guarded_bin = work / "privacy-rollback-bin"
            guarded_bin.mkdir()
            guarded_docker = guarded_bin / "docker"
            guarded_docker.write_text("""#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == compose && " $* " == *" up "* && " $* " == *" history "* ]]; then
    [[ $("$REAL_DOCKER" inspect --format '{{.State.Running}}' "$HISTORY_BEFORE_ROLLBACK") == true ]]
    for path in /groups/link /groups/00000000-0000-4000-8000-000000000001/link; do
        headers=$(curl --silent --show-error --proto '=https' --max-time 5 \
            --dump-header - --output /dev/null "$STAGING_URL$path" | tr -d '\r')
        grep -Eiq '^HTTP/[^ ]+ 404( |$)' <<< "$headers"
        grep -Fxiq 'Cache-Control: private, no-store' <<< "$headers"
    done
    loaded=$("$REAL_DOCKER" exec "$STAGING_INGRESS" wget -T 2 -qO- http://127.0.0.1:8081/)
    [[ $loaded =~ ^[a-f0-9]{64}$ && $loaded != "$OLD_MARKER" ]]
    for pid in $OLD_WORKERS; do
        "$REAL_DOCKER" exec "$STAGING_INGRESS" sh -ec '[ ! -e "/proc/$1/stat" ]' sh "$pid"
    done
    touch "$PRIVACY_CONFIRMED"
fi
exec "$REAL_DOCKER" "$@"
""")
            guarded_docker.chmod(0o700)
            privacy_confirmed = work / "privacy-before-legacy-start"
            run(*script, "rollback", env=env | {
                "PATH": f"{guarded_bin}:{os.environ['PATH']}",
                "REAL_DOCKER": shutil.which("docker"),
                "HISTORY_BEFORE_ROLLBACK": history_before_rollback,
                "OLD_MARKER": old_marker,
                "OLD_WORKERS": " ".join(worker_pids),
                "PRIVACY_CONFIRMED": str(privacy_confirmed),
            })
            assert privacy_confirmed.is_file(), "missing ingress proof before legacy History start"
            print("PASS: real TLS privacy and worker drain confirmed before replacing History", flush=True)
            run("docker", "run", "--rm", "--mount", f"type=volume,source={volume},target=/data",
                "--entrypoint", "sh", "postgres:18-alpine", "-c",
                "test $(cat /data/sentinel) = persistent")
            assert running_revisions() == [HISTORY_V2_SHA] * len(SERVICES)
            assert_web(HISTORY_V2_SHA)
            assert (snippets / "public-locations.conf").read_text() == protected_baseline_snippet
            assert_group_privacy(404)
            assert association()[0] == 404
            run("docker", "exec", edge, "wget", "-qO", "/dev/null", "http://history:8080/readyz")
            try:
                with open_receipts():
                    raise AssertionError("previous release unexpectedly exposes receipts")
            except urllib.error.HTTPError as error:
                with error:
                    assert error.code == 404, error
            assert_migrated_data()
            assert_contacts(False, token)
            print(f"PASS: rollback to v2 binaries preserves readiness, v{HISTORY_CURRENT_VERSION} schema, contacts and public cursors", flush=True)

            # Model a saved snapshot from the old CD: its hash has no replica-count
            # file. A failed first dual release must keep this marker usable.
            legacy_pointer = (state / "current").read_text()
            legacy = state / legacy_pointer.strip()
            (legacy / "chat.replicas").unlink()
            files = ("public-locations.conf", "auth.image", "chat.image", "history.image")
            legacy_lines = "".join(
                f"{hashlib.sha256((legacy / filename).read_bytes()).hexdigest()}  {filename}\n"
                for filename in files
            )
            legacy_marker = hashlib.sha256(legacy_lines.encode()).hexdigest()
            (legacy / "marker").write_text(legacy_marker + "\n")
            protected_lines = "".join(
                f"{hashlib.sha256(protected_baseline_snippet.encode() if filename == 'public-locations.conf' else (legacy / filename).read_bytes()).hexdigest()}  {filename}\n"
                for filename in files
            )
            protected_marker = hashlib.sha256(protected_lines.encode()).hexdigest()
            # Fail the first smoke after restoring the previous routes.
            # The candidate still hits the real public WSS 404.
            retry_probe = work / "retry-recovery-probe"
            retry_probe.write_text(f"""#!/usr/bin/env python3
from pathlib import Path
import os
import sys
snippet = Path({str(snippets / "public-locations.conf")!r})
retry = Path({str(work / "recovery-probe-retried")!r})
if "location = /ws {{ return 404; }}" not in snippet.read_text() and not retry.exists():
    retry.touch()
    sys.exit("test: transient WSS handshake failure after restoring the previous route")
probe = {str(work / "staging-wss-probe")!r}
os.execv(probe, [probe, *sys.argv[1:]])
""")
            retry_probe.chmod(0o700)
            failed_release = deploy(D, d, 1, probe=retry_probe)
            assert "public WSS returned HTTP 404" in failed_release
            assert "rollback smoke failed; retrying after ingress reload" in failed_release
            assert "staging WSS: HTTP 101 and messenger.v1" in failed_release
            assert (state / "current").read_text() == legacy_pointer
            assert not (state / "pending").exists()
            loaded = out("docker", "exec", edge, "wget", "-qO-", "http://127.0.0.1:8081/")
            assert loaded == protected_marker, "failed first dual release lost the effective privacy marker"
            assert (legacy / "marker").read_text().strip() == legacy_marker
            assert (legacy / "public-locations.conf").read_text() == baseline_snippet
            assert (snippets / "public-locations.conf").read_text() == protected_baseline_snippet
            assert_group_privacy(404)
            assert running_revisions() == [HISTORY_V2_SHA] * len(SERVICES)
            assert_web(HISTORY_V2_SHA)
            assert_migrated_data()
            print("PASS: failed first dual release preserves the legacy snapshot and effective privacy marker", flush=True)

            # Exercise an existing v5 DB as well as the initial v2 upgrade.
            run("docker", "run", "--rm", "--network", network,
                "-e", "POSTGRES_DB=messenger_stage", "-e", "POSTGRES_HOST=postgres", "-e", "POSTGRES_PORT=5432",
                "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=lab-owner", "-e", "POSTGRES_SSLMODE=disable",
                "-v", f"{a}:/release:ro", "-w", "/release", "--entrypoint", "/release/migrate",
                "postgres:18-alpine", "-service=history", "-direction=down",
                f"-steps={HISTORY_CURRENT_VERSION - HISTORY_UPGRADE_FIXTURE_VERSION}")
            assert sql("SELECT version,dirty FROM public.history_schema_migrations") == f"{HISTORY_UPGRADE_FIXTURE_VERSION}|f"
            v5_output = deploy(A, a, 0)
            assert ("applying migrations before switching services "
                    f"(5:false,{HISTORY_UPGRADE_FIXTURE_VERSION}:false)") in v5_output
            assert_migrated_data()
            assert_receipts(public_cursors)
            print(f"PASS: existing clean History v{HISTORY_UPGRADE_FIXTURE_VERSION} "
                  f"upgrades to v{HISTORY_CURRENT_VERSION}", flush=True)
            assets_a = captured_assets()
            previous_activation = (state / "current").read_text()
            previous_web = os.readlink(web / "current")
            verified = web / "verified"
            chmod_probe = work / "deny-verified-after-smoke"
            chmod_probe.write_text(f"""#!/usr/bin/env python3
from pathlib import Path
import os
import subprocess
import sys
web = Path({str(web)!r})
subprocess.run([{str(work / "staging-wss-probe")!r}, *sys.argv[1:]], check=True)
if (web / "current/REVISION").read_text().strip() == {B!r}:
    (web / "verified").chmod(0)
    try:
        os.listdir(web / "verified")
    except PermissionError:
        print("fixture: verified is unreadable", flush=True)
    else:
        sys.exit("test must run without a permission bypass")
""")
            chmod_probe.chmod(0o700)
            # Candidate B changes .env after A is running. Recovery must use
            # A's snapshotted values instead of the newly resolved Compose env.
            fixture["services"]["chat"]["environment"]["WS_SEND_INTERVAL"] = "250ms"
            fixture["services"]["chat"]["environment"]["WS_SEND_BURST"] = "12"
            (work / "compose.yaml").write_text(json.dumps(fixture))
            pre_switch_wrappers = work / "pre-switch-fault-bin"
            pre_switch_wrappers.mkdir()
            pre_switch_docker = pre_switch_wrappers / "docker"
            pre_switch_docker.write_text("""#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == compose && " $* " == *" up "* && " $* " == *" --wait "* &&
      " $* " == *" --scale chat=2 "* ]]; then
    echo 'fixture: failed candidate up before changing containers'
    exit 97
fi
exec "$REAL_DOCKER" "$@"
""")
            pre_switch_docker.chmod(0o700)
            redis_id = out(*compose, "ps", "-q", "redis")
            pre_switch = subprocess.run(
                [go, "test", "-v", "-count=1", "-run", "^TestChatReplicasThroughStagingIngress$",
                 "./deploy/staging-rootless"],
                env=env | {
                    "PATH": f"{pre_switch_wrappers}:{os.environ['PATH']}",
                    "REAL_DOCKER": shutil.which("docker"),
                    "STAGING_CHAT_E2E_ORIGIN": origin,
                    "STAGING_CHAT_E2E_PROJECT": project,
                    "STAGING_CHAT_E2E_PRE_SWITCH_FAILURE": "1",
                    "STAGING_CHAT_E2E_RELEASE_STATE": str(state),
                    "STAGING_CHAT_E2E_RELEASE_SCRIPT": str(REPO / "deploy/staging-release.sh"),
                    "STAGING_CHAT_E2E_CANDIDATE_SHA": B,
                    "STAGING_CHAT_E2E_CANDIDATE_DIR": str(b),
                }, capture_output=True, text=True,
            )
            print(pre_switch.stdout, end="", flush=True)
            print(pre_switch.stderr, end="", flush=True)
            assert pre_switch.returncode == 0, pre_switch.stdout + pre_switch.stderr
            assert "pre-switch recovery preserved both Chat replicas and existing WSS" in pre_switch.stdout
            assert_dual_sha(A, pre_switch.stdout)
            assert (state / "current").read_text() == previous_activation
            assert not (state / "pending").exists()
            assert_web(A)
            for container in running_chat():
                settings = out("docker", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}",
                               container).splitlines()
                assert "WS_SEND_INTERVAL=200ms" in settings and "WS_SEND_BURST=10" in settings
            print("PASS: failure after pending but before service switch preserves both live WSS", flush=True)
            # Its nested outage test waits for both Chat applications to
            # recover, but the next CD preflight requires Docker's separate
            # Redis healthcheck. Wait for that on the same Redis; do not
            # restart or replace a failing container here.
            assert out(*compose, "ps", "-q", "redis") == redis_id
            recover_redis(start=False)
            try:
                failed = deploy(B, b, 1, probe=chmod_probe)
                smoke = failed.index(f"web SHA {B} passed HTTPS smoke")
                denied = failed.index("fixture: verified is unreadable", smoke)
                assert "Permission denied" in failed[denied:]
                assert f"web SHA {A} passed HTTPS smoke" in failed[denied:]
                assert "staging WSS: HTTP 101" in failed[failed.index(f"web SHA {A} passed HTTPS smoke", denied):]
                assert (state / "current").read_text() == previous_activation
                assert os.readlink(web / "current") == previous_web
                assert not (state / "pending").exists()
                assert_dual_sha(A, failed)
                assert_web(A)
            finally:
                verified.chmod(0o700)
            print("PASS: automatic rollback survives unreadable verified after candidate smoke")

            # Drift in the declared Redis config must leave the live container alone.
            assert out(*compose, "ps", "-q", "redis") == redis_id
            fixture["services"]["redis"]["labels"] = {"test.staging.config": "changed"}
            (work / "compose.yaml").write_text(json.dumps(fixture))
            # Inject the failure after real candidate containers have started.
            wrappers = work / "fault-bin"
            wrappers.mkdir()
            docker = wrappers / "docker"
            docker.write_text("""#!/usr/bin/env bash
set -euo pipefail
"$REAL_DOCKER" "$@"
if [[ $1 == compose && " $* " == *" up "* && " $* " == *" --wait "* &&
      " $* " == *" --scale chat=2 "* && ! -f $FAULT_FIRED ]]; then
    ids=$("$REAL_DOCKER" ps --no-trunc --filter "label=com.docker.compose.project=$STAGING_PROJECT" --format '{{.ID}}')
    auth=$("$REAL_DOCKER" ps --filter "label=com.docker.compose.project=$STAGING_PROJECT" \
        --filter label=com.docker.compose.service=auth --format '{{.ID}}')
    history=$("$REAL_DOCKER" ps --filter "label=com.docker.compose.project=$STAGING_PROJECT" \
        --filter label=com.docker.compose.service=history --format '{{.ID}}')
    for container in "$auth" "$history"; do
        revision=$("$REAL_DOCKER" inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$container")
        [[ $revision == "$CANDIDATE_SHA" ]]
    done
    printf '%s\\n' "$ids" > "$FAULT_FIRED"
    "$REAL_DOCKER" stop "$FAULT_REDIS"
    echo 'fixture: Redis stopped after both candidate REST containers started'
fi
""")
            docker.chmod(0o700)
            fired = work / "redis-fault-fired"
            a_pointer = (state / "current").read_text()
            failed = deploy(B, b, 1, extra_env={
                "PATH": f"{wrappers}:{os.environ['PATH']}", "REAL_DOCKER": shutil.which("docker"),
                "CANDIDATE_SHA": B, "FAULT_REDIS": redis_id, "FAULT_FIRED": str(fired),
            })
            assert fired.is_file() and "fixture: Redis stopped" in failed
            assert "Auth and History restored and Nginx reloaded; rollback incomplete" in failed
            assert (state / "current").read_text() == a_pointer
            assert (state / "pending").exists()
            assert out(*compose, "ps", "-a", "-q", "redis") == redis_id
            assert out("docker", "inspect", "--format", "{{.State.Status}}", redis_id) == "exited"
            for service in ("auth", "history"):
                container = out(*compose, "ps", "-q", service)
                assert container not in fired.read_text().splitlines()
                assert out("docker", "inspect", "--format",
                           '{{index .Config.Labels "org.opencontainers.image.revision"}}', container) == A
            with urllib.request.urlopen(login, context=context, timeout=3) as response:
                fresh_token = json.load(response)["access_token"]
            for route in ("/me", "/chats", "/later"):
                request = urllib.request.Request(origin + route, headers={"Authorization": f"Bearer {fresh_token}"})
                with urllib.request.urlopen(request, context=context, timeout=3) as response:
                    assert response.status == 200 and isinstance(json.load(response), dict)
            recover_redis()
            pending_recovery = subprocess.run(
                [go, "test", "-v", "-count=1", "-run", "^TestChatReplicasThroughStagingIngress$",
                 "./deploy/staging-rootless"],
                env=env | {
                    "STAGING_CHAT_E2E_ORIGIN": origin,
                    "STAGING_CHAT_E2E_PROJECT": project,
                    "STAGING_CHAT_E2E_PENDING_RECOVERY": "1",
                    "STAGING_CHAT_E2E_RELEASE_STATE": str(state),
                    "STAGING_CHAT_E2E_RELEASE_SCRIPT": str(REPO / "deploy/staging-release.sh"),
                }, capture_output=True,
                text=True,
            )
            print(pending_recovery.stdout, end="", flush=True)
            print(pending_recovery.stderr, end="", flush=True)
            assert pending_recovery.returncode == 0, pending_recovery.stdout + pending_recovery.stderr
            assert "pending recovery cleared its marker without restarting either Chat replica; " \
                   "existing WSS exchanged a message" in pending_recovery.stdout
            assert_dual_sha(A, pending_recovery.stdout)
            assert not (state / "pending").exists()
            assert out(*compose, "ps", "-q", "redis") == redis_id
            print("PASS: Redis outage rollback retry preserved ready Chat containers and live WSS", flush=True)
            recover_redis(start=False)

            b_log = deploy(B, b, 0)
            assert_dual_sha(B, b_log)
            assert {path: asset(path) for path in assets_a} == assets_a
            b_pointer = (state / "current").read_text()
            b_activation = b_pointer.strip()
            assert b_activation != a_activation
            assert b_log.splitlines()[-1] == f"STAGING_RESULT deployed {B} {b_activation}"
            b_web = assert_web(B)
            assets_b = captured_assets()
            b_container = out(*compose, "ps", "-q", "history")
            assert deploy(B, b, 0).splitlines()[-1] == f"STAGING_RESULT already_active {B} {b_activation}"
            assert out(*compose, "ps", "-q", "history") == b_container
            assert (state / "current").read_text() == b_pointer
            assert assert_web(B) == b_web

            chat_before = running_chat()
            started_before = out("docker", "inspect", "--format", "{{.State.StartedAt}}", *chat_before)
            run("docker", "stop", redis_id)
            rejected = subprocess.run([*script, "rollback"], env=env, text=True, capture_output=True)
            assert rejected.returncode == 1, rejected.stdout + rejected.stderr
            assert "switch not started:" in rejected.stderr, rejected.stdout + rejected.stderr
            assert (state / "current").read_text() == b_pointer
            assert not (state / "pending").exists()
            assert sorted(running_chat()) == sorted(chat_before)
            assert out("docker", "inspect", "--format", "{{.State.StartedAt}}", *chat_before) == started_before
            recover_redis()
            print("PASS: rollback rejected with Redis down keeps both active Chat instances", flush=True)

            assert "invalid_staging_test_directive" in deploy(C, c, 1)
            assert (state / "current").read_text() == b_pointer
            assert assert_web(B) == b_web
            (c / "deploy/nginx/snippets/public-locations.conf").write_text(original)
            assert "unexpected asset at /app/assets/broken.js" in deploy(C, c, 1)
            assert (state / "current").read_text() == b_pointer
            assert assert_web(B) == b_web
            assert "public WSS returned HTTP 404" in deploy(D, d, 1)
            assert (state / "current").read_text() == b_pointer
            assert assert_web(B) == b_web
            assert not (state / "pending").exists()
            # Both endpoints return 401 without a token and JSON 200 with a
            # token. The authenticated smoke must distinguish their responses.
            (d / "deploy/nginx/snippets/public-locations.conf").write_text(original.replace(
                "location = /later {\n    proxy_pass http://history_backend;",
                "location = /later {\n    proxy_pass http://history_backend/chats;",
            ))
            later_failure = deploy(D, d, 1)
            assert "authenticated /later returned an invalid response" in later_failure
            assert (state / "current").read_text() == b_pointer
            assert_dual_sha(B, later_failure)
            assert_web(B)
            assert deploy(B, b, 0).splitlines()[-1] == f"STAGING_RESULT already_active {B} {b_activation}"

            # A repeat must repair the verified copy even when the live files still work.
            verified = web / "verified"
            pointer = verified / (b_web.name + ".current")
            before_repair = out(*compose, "ps", "-q", "history")
            old_backup = pointer.read_text().strip()
            (verified / old_backup / "release/app/assets/app-bbbbbbbb.js").unlink()
            assert deploy(B, b, 0).splitlines()[-1] == f"STAGING_RESULT already_active {B} {b_activation}"
            assert out(*compose, "ps", "-q", "history") == before_repair
            assert (state / "current").read_text() == b_pointer
            assert pointer.read_text().strip() != old_backup
            restored_b = run("python3", str(REPO / "deploy/staging-web.py"), "restore", str(web),
                             str(b_web.relative_to(web)), capture_output=True).stdout.strip()
            assert (web / restored_b / "app/assets/app-bbbbbbbb.js").read_bytes() == (
                b_web / "app/assets/app-bbbbbbbb.js"
            ).read_bytes()

            # The previous live directory can be damaged while its verified copy stays healthy.
            rollback_ref = (state / b_activation).parent.joinpath("previous/web.release").read_text().strip()
            (web / rollback_ref / "app/index.html").unlink()
            result = run(*script, "rollback", env=env, capture_output=True)
            assert "prepared rollback from verified web snapshot" in result.stdout
            assert_dual_sha(A, result.stdout)
            print("PASS: manual rollback repaired previous HTML, already_active repaired verified JS")
            assert_web(A)
            assert {path: asset(path) for path in assets_b} == assets_b
            assert (snippets / "public-locations.conf").read_text() == original + "\n" + dal_source
            assert association()[0] == 200
            assert sql("SELECT count(*) FROM history.chats") == "1"
            assert_migrated_data()
            assert_receipts(public_cursors)
            # A damaged live copy must not count as a healthy rollback target.
            (assert_web(A) / "app/assets/app-aaaaaaaa.js").unlink()
            assert "rollback will use confirmed snapshot" in deploy(C, c, 1)
            restored = assert_web(A)
            assert (restored / "app/assets/app-aaaaaaaa.js").is_file()
            (web / "app/assets/app-aaaaaaaa.js").write_text("damaged shared asset")
            assert "rollback will use confirmed snapshot" in deploy(B, b, 0)
            assert_web(B)

            original_archive = (b / "web.zip").read_bytes()
            original_digest = (b / "web.digest").read_text()
            bundle(b, B, "-retry")
            replaced = deploy(B, b, 0)
            assert "staging web replacement" in replaced and "STAGING_RESULT deployed" in replaced
            assert_web(B, "-retry")
            activation = (state / "current").read_text()
            assert "STAGING_RESULT already_active" in deploy(B, b, 0)
            assert (state / "current").read_text() == activation
            run(*script, "rollback", env=env)
            assert_web(B)
            print("PASS: old assets across deploy/rollback, broken baseline recovery, and changed ZIP at same SHA")
            unchanged_web = os.readlink(web / "current")
            previous_activation = (state / "current").read_text().strip()
            old_digest = (state / previous_activation / "backend.digest").read_text()
            assert old_digest == (b / "backend.digest").read_text()
            (b / "web.zip").write_bytes(original_archive)
            (b / "web.digest").write_text(original_digest)
            prepare_backend(b, B, "-backend-rerun")
            previous_chat = out("docker", "inspect", "--format", "{{.Image}}", *running_chat())
            recipe = 'FROM scratch\nCOPY --chmod=0555 chat /chat\nUSER 65532:65532\nENTRYPOINT ["/chat"]\n'
            run("docker", "build", "-q", "-f", "-", "--label", f"org.opencontainers.image.revision={B}",
                "--label", "staging.fixture=backend-rerun", "-t", f"{project}-chat:{B}", str(binaries), input=recipe)
            assert "STAGING_RESULT deployed" in deploy(B, b, 0)
            assert os.readlink(web / "current") == unchanged_web
            next_chat = out("docker", "inspect", "--format", "{{.Image}}", *running_chat())
            assert next_chat != previous_chat
            activation = (state / "current").read_text().strip()
            new_digest = (state / activation / "backend.digest").read_text()
            assert new_digest == (b / "backend.digest").read_text() != old_digest
            assert "STAGING_RESULT already_active" in deploy(B, b, 0)
            run(*script, "rollback", env=env)
            rollback_activation = (state / "current").read_text().strip()
            assert (state / rollback_activation / "backend.digest").read_text() == old_digest
            assert out("docker", "inspect", "--format", "{{.Image}}", *running_chat()) == previous_chat
            assert_web(B)
            run(go, "test", "-v", "-count=1", "-run", "^TestChatReplicasThroughStagingIngress$",
                "./deploy/staging-rootless", env=env | {"STAGING_CHAT_E2E_ORIGIN": origin,
                                                       "STAGING_CHAT_E2E_PROJECT": project})
            run(go, "test", "-v", "-count=1", "-run", "^TestProductionIngressRetriesChatWithoutHistory$",
                "./deploy/staging-rootless", env=env | {"STAGING_CHAT_E2E_ORIGIN": origin,
                                                       "STAGING_CHAT_E2E_PROJECT": project,
                                                       "STAGING_CHAT_E2E_JWT_SECRET": jwt})
            print("PASS: changed backend bundle at the same SHA, idempotent retry, and rollback")
            # The Auth v5 gate is one-way. Enable it only at the end of this
            # isolated fixture, without any subsequent application traffic.
            runtime_ids = out(*compose, "ps", "-q")
            activation = (state / "current").read_text()
            sql("UPDATE auth.dm_policy_activation SET enabled=true")
            assert "active or unknown DM policy" in deploy(B, b, 1)
            refused = subprocess.run([*script, "rollback"], env=env, text=True,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            assert refused.returncode == 1 and "active or unknown DM policy" in refused.stdout
            assert (state / "current").read_text() == activation
            assert not (state / "pending").exists()
            assert out(*compose, "ps", "-q") == runtime_ids
            print("PASS: ordinary deploy and rollback refuse active Auth v5 policy before switching")
            print(f"PASS: v2→v{HISTORY_CURRENT_VERSION}, authenticated HTTPS receipts, "
                  "A → B → duplicate B → failed Nginx, JS MIME and WSS → B → manual rollback A")
        finally:
            subprocess.run(["docker", "rm", "-f", outer], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run([*compose, "down", "-v"], check=False, stdout=subprocess.DEVNULL)
            subprocess.run(["docker", "volume", "rm", project + "_attachments_data"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for sha in RELEASES:
                for service in SERVICES:
                    subprocess.run(["docker", "image", "rm", f"{project}-{service}:{sha}"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            # Only image tags owned by this temporary project.
            for line in out("docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}").splitlines():
                if line.startswith(project + "-cd-"):
                    subprocess.run(["docker", "image", "rm", line],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    if sys.argv[1:] == ["--assetlinks-smoke"]:
        test_assetlinks_smoke()
    else:
        main()
