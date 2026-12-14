"""Check the real staging/production upload routes without contacting a deployment.

Run with NGINX_BINARY=/path/to/nginx (1.27.3+) or nginx on PATH.
The harness only rewrites local upstream addresses and include paths.
"""

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

DEPLOY = Path(__file__).resolve().parents[1]
INNER = DEPLOY / "nginx/snippets/public-locations.conf"
STAGING = DEPLOY / "staging-rootless/outer-location.conf.example"
PRODUCTION = DEPLOY / "production/edge-route.conf"
GO_HISTORY = DEPLOY.parent / "services/history/attachment_input.go"
UPLOAD = "/chats/5b4606b9-4edd-47f3-85d5-f7cfafe7b23e/attachments"
FILE_MAX = 10 * 1024 * 1024
ENVELOPE = 64 * 1024
BODY_MAX = FILE_MAX + ENVELOPE
NGINX = os.environ.get("NGINX_BINARY") or shutil.which("nginx")
UPLOAD_LOCATION = r"location ~ ^/chats/[^/]+/attachments$ {"


class AttachmentRouteContract(unittest.TestCase):
    def test_both_layers_use_history_envelope_and_stream(self):
        self.assertRegex(GO_HISTORY.read_text(), r"attachmentEnvelopeAllowance\s*=\s*64\s*<<\s*10")
        for path in (INNER, STAGING, PRODUCTION):
            with self.subTest(path=path):
                match = re.search(re.escape(UPLOAD_LOCATION) + r"([^}]+)}", path.read_text())
                self.assertIsNotNone(match)
                block = match.group(1)
                self.assertRegex(block, rf"client_max_body_size\s+{BODY_MAX};")
                self.assertIn("proxy_http_version 1.1;", block)
                self.assertIn("proxy_request_buffering off;", block)
                self.assertIn("proxy_read_timeout 135s;", block)

    def test_compose_uses_the_same_single_file_limit_and_separate_budgets(self):
        for relative, budget, min_free in (
            ("staging-rootless/compose.yaml", 1073741824, 104857600),
            ("production/compose.yaml", 1610612736, 2147483648),
        ):
            with self.subTest(relative=relative):
                compose = (DEPLOY / relative).read_text()
                self.assertRegex(compose, rf'HISTORY_ATTACHMENTS_MAX_FILE_BYTES:\s*"{FILE_MAX}"')
                self.assertRegex(compose, rf"HISTORY_ATTACHMENTS_QUOTA_BYTES:[^\n]*{budget}")
                self.assertRegex(compose, rf"HISTORY_ATTACHMENTS_MIN_FREE_BYTES:[^\n]*{min_free}")
                self.assertIn("attachments_data:/var/lib/messenger/attachments", compose)


def ephemeral_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class HistoryFixture(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_response(401)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        self.server.headers_received.set()
        length = int(self.headers["Content-Length"])
        seen = 0
        while seen < length:
            block = self.rfile.read(min(65536, length - seen))
            if not block:
                break
            seen += len(block)
        payload = f"{seen}|{self.headers.get('Authorization')}".encode()
        self.send_response(201 if seen == length else 400)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@unittest.skipUnless(NGINX, "nginx not installed; set NGINX_BINARY to run the real proxy tests")
class TwoLayerAttachmentRouting(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="messenger-attachment-ingress-")
        cls.addClassCleanup(temp.cleanup)
        cls.work = Path(temp.name)
        (cls.work / "logs").mkdir()
        cls.history = ThreadingHTTPServer(("127.0.0.1", 0), HistoryFixture)
        cls.history.headers_received = threading.Event()
        thread = threading.Thread(target=cls.history.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(cls.history.server_close)
        cls.addClassCleanup(cls.history.shutdown)

        snippets = (INNER.parent / "auth-locations.conf").read_text()
        auth = cls.work / "auth-locations.conf"
        auth.write_text(snippets)
        mime = cls.work / "mime.types"
        mime.write_text("types { text/html html; }\n")
        inner = INNER.read_text().replace("/etc/nginx/messenger/snippets/auth-locations.conf", str(auth))
        cls.inner = ephemeral_port()
        cls.staging = ephemeral_port()
        cls.production = ephemeral_port()
        history = cls.history.server_port
        upstreams = "\n".join(
            f"upstream {service}_backend {{ server 127.0.0.1:{history}; }}"
            for service in ("auth", "history", "chat")
        )
        stage = STAGING.read_text().replace("127.0.0.1:18080", f"127.0.0.1:{cls.inner}")
        prod = PRODUCTION.read_text().replace("127.0.0.1:18081", f"127.0.0.1:{cls.inner}")
        prod = prod.replace("/etc/nginx/mime.types", str(mime))
        conf = cls.work / "nginx.conf"
        conf.write_text(f"""
daemon off;
master_process off;
pid {cls.work}/nginx.pid;
error_log {cls.work}/error.log notice;
events {{}}
http {{
    access_log {cls.work}/access.log;
    client_body_temp_path {cls.work}/body;
    proxy_temp_path {cls.work}/proxy;
    fastcgi_temp_path {cls.work}/fastcgi;
    uwsgi_temp_path {cls.work}/uwsgi;
    scgi_temp_path {cls.work}/scgi;
    map $http_upgrade $connection_upgrade {{ default upgrade; '' close; }}
    {upstreams}
    server {{ listen 127.0.0.1:{cls.inner}; {inner} }}
    server {{ listen 127.0.0.1:{cls.staging}; {stage} }}
    server {{ listen 127.0.0.1:{cls.production}; {prod} }}
}}
""")
        args = [NGINX, "-p", str(cls.work), "-c", str(conf)]
        subprocess.run([*args, "-t"], check=True, timeout=10)
        nginx = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.addClassCleanup(cls.stop_nginx, nginx)
        for port in (cls.inner, cls.staging, cls.production):
            for attempt in range(50):
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                        break
                except OSError:
                    if attempt == 49 or nginx.poll() is not None:
                        raise
                    time.sleep(0.05)

    @staticmethod
    def stop_nginx(process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)

    def test_maximum_file_streams_through_both_edges(self):
        prefix = (
            b"--fixture\r\nContent-Disposition: form-data; "
            b'name="file"; filename="boundary.txt"\r\n\r\n'
        )
        suffix = b"\r\n--fixture--\r\n"
        size = len(prefix) + FILE_MAX + len(suffix)
        for port in (self.staging, self.production):
            with self.subTest(port=port):
                self.history.headers_received.clear()
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    connection.putrequest("POST", UPLOAD)
                    connection.putheader("Content-Type", "multipart/form-data; boundary=fixture")
                    connection.putheader("Content-Length", str(size))
                    connection.putheader("Authorization", "Bearer fixture")
                    connection.endheaders()
                    connection.send(prefix + b"x" * 32768)
                    self.assertTrue(
                        self.history.headers_received.wait(3),
                        "History did not see the request before the client finished sending",
                    )
                    connection.send(b"x" * (FILE_MAX - 32768) + suffix)
                    response = connection.getresponse()
                    self.assertEqual(response.status, 201)
                    self.assertEqual(response.read(), f"{size}|Bearer fixture".encode())
                finally:
                    connection.close()

    def test_each_proxy_rejects_envelope_plus_one_before_reading_the_body(self):
        for port in (self.inner, self.staging, self.production):
            with self.subTest(port=port):
                self.history.headers_received.clear()
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    connection.putrequest("POST", UPLOAD)
                    connection.putheader("Content-Length", str(BODY_MAX + 1))
                    connection.endheaders()
                    response = connection.getresponse()
                    self.assertEqual(response.status, 413)
                    self.assertFalse(self.history.headers_received.is_set())
                finally:
                    connection.close()


if __name__ == "__main__":
    unittest.main()
