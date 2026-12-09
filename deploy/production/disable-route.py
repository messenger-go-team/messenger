#!/usr/bin/env python3
"""Switch the production edge to its maintenance response."""

import fcntl
import http.client
import os
from pathlib import Path
import re
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time


CONFIG = Path("/root/messenger36-nginx/rootless-edge/config")
BACKUPS = Path("/root/messenger36-nginx")
ROUTE = CONFIG / "production-route.inc"
MAINTENANCE = b"location / { return 503; }\n"
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock", "exec", "messenger36-ingress", "nginx"]


def nginx(*args):
    result = subprocess.run(DOCKER + list(args), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if result.returncode:
        # Nginx diagnostics can quote arbitrary configuration, including secrets.
        location = re.search(r"\bin (/etc/nginx/[A-Za-z0-9_./-]+):(\d+)", result.stderr)
        detail = f" at {location.group(1)}:{location.group(2)}" if location else ""
        raise ValueError(f"nginx {' '.join(args)} failed (exit {result.returncode}){detail}")


def replace_route(content):
    descriptor, name = tempfile.mkstemp(prefix=".production-route-", dir=CONFIG)
    path = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output:
            os.fchmod(output.fileno(), 0o644)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(path, ROUTE)
    finally:
        path.unlink(missing_ok=True)


def verify_maintenance():
    for attempt in range(10):
        try:
            with socket.create_connection(("127.0.0.1", 443), timeout=5) as conn:
                with ssl.create_default_context().wrap_socket(conn, server_hostname="tidingm.ru") as tls:
                    tls.sendall(b"GET / HTTP/1.1\r\nHost: tidingm.ru\r\nConnection: close\r\n\r\n")
                    response = http.client.HTTPResponse(tls)
                    response.begin()
                    if response.status == 503:
                        return
        except (OSError, ssl.SSLError, http.client.HTTPException):
            pass
        time.sleep(0.5)
    raise ValueError("maintenance response was not confirmed")


def main():
    if os.geteuid() != 0:
        raise ValueError("run as the VPS administrator")
    lock = BACKUPS / "production-edge.lock"
    with lock.open("a") as lock_file:
        os.chmod(lock, 0o600)
        fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        info = ROUTE.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0:
            raise ValueError("unexpected production route file")
        main_config = (CONFIG / "nginx.conf").read_text()
        if "include /etc/nginx/messenger-edge/production-https.inc;" not in main_config:
            raise ValueError("production HTTPS host is not configured")
        previous = ROUTE.read_bytes()
        if previous == MAINTENANCE:
            nginx("-t")
            verify_maintenance()
            print("production is already in maintenance mode")
            return
        backup_dir = Path(tempfile.mkdtemp(prefix="production-route-backup-", dir=BACKUPS))
        (backup_dir / "production-route.inc").write_bytes(previous)
        (backup_dir / "production-route.inc").chmod(0o600)
        replace_route(MAINTENANCE)
        try:
            nginx("-t")
        except (OSError, ValueError, subprocess.CalledProcessError):
            replace_route(previous)
            raise
        # If reload or verification fails, keep maintenance on disk for recovery.
        nginx("-s", "reload")
        verify_maintenance()
        print(f"production route disabled; previous include saved in {backup_dir}")


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        print(f"could not confirm production maintenance: {error}", file=sys.stderr)
        sys.exit(1)
    except (OSError, subprocess.CalledProcessError):
        print("could not confirm production maintenance; inspect Nginx and the saved route", file=sys.stderr)
        sys.exit(1)
