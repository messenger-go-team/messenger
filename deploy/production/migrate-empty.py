#!/usr/bin/env python3
"""Initialize an empty production database from a prepared release."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path, help="directory produced by prepare-images.py")
    args = parser.parse_args()
    if pwd.getpwuid(os.getuid()).pw_name != "messenger-production":
        parser.error("run as messenger-production")
    release = args.release.resolve(strict=True)
    revision = (release / "REVISION").read_text().strip()
    if not re.fullmatch(r"[0-9a-f]{40}", revision) or not (release / "binaries/migrate").is_file():
        raise ValueError("invalid prepared release")
    if any(not (release / "services" / name / "migrations").is_dir() for name in ("auth", "history")):
        raise ValueError("missing migrations")
    manifest = json.loads((release / "release-manifest.json").read_text())
    if not isinstance(manifest, dict) or set(manifest) != {"revision", "files"} or manifest["revision"] != revision:
        raise ValueError("invalid release manifest")
    expected = manifest["files"]
    if not isinstance(expected, dict):
        raise ValueError("invalid release checksums")
    actual = {}
    for path in sorted(release.rglob("*")):
        if path.is_symlink():
            raise ValueError("unexpected symlink in release")
        if path.is_file() and path != release / "release-manifest.json":
            with path.open("rb") as source:
                actual[path.relative_to(release).as_posix()] = hashlib.file_digest(source, "sha256").hexdigest()
    if actual != expected:
        raise ValueError("release checksum mismatch")

    docker = ["/opt/messenger-production-rootless/bin/docker", "--host", f"unix:///run/user/{os.getuid()}/docker.sock"]
    environment = os.environ.copy()
    for key in ("DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"):
        environment.pop(key, None)

    def command(arguments):
        return subprocess.run(docker + arguments, env=environment, text=True, capture_output=True, check=True).stdout.strip()

    images = {}
    for line in (release / "images.env").read_text().splitlines():
        name, separator, value = line.partition("=")
        if not separator or name not in ("AUTH_IMAGE", "CHAT_IMAGE", "HISTORY_IMAGE") or name in images:
            raise ValueError("invalid image list")
        service = name.removesuffix("_IMAGE").lower()
        if not re.fullmatch(rf"ghcr\.io/messenger-go-team/messenger-{service}@sha256:[0-9a-f]{{64}}", value):
            raise ValueError("invalid image reference")
        images[name] = value
    if set(images) != {"AUTH_IMAGE", "CHAT_IMAGE", "HISTORY_IMAGE"}:
        raise ValueError("incomplete image list")
    for reference in images.values():
        inspected = command(["image", "inspect", "--format", '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}', reference])
        if inspected != f"linux/amd64 {revision}":
            raise ValueError("image revision or platform mismatch")

    services = command(["ps", "--filter", "label=com.docker.compose.project=messenger-production",
                        "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}'])
    running = [line.split() for line in services.splitlines()]
    postgres = [item[0] for item in running if len(item) == 2 and item[1] == "postgres"]
    if len(postgres) != 1 or any(len(item) != 2 or item[1] in ("auth", "chat", "history") for item in running):
        raise ValueError("expected one PostgreSQL and no running production application services")
    database = postgres[0]
    count = command(["exec", database, "psql", "-U", "postgres", "-d", "messenger_production", "-At", "-c",
                     "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname NOT LIKE 'pg_toast%'"])
    if count != "0":
        raise ValueError("database is not empty; inspect its state and use the update procedure")
    image = command(["inspect", "--format", "{{.Image}}", database])
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise ValueError("invalid PostgreSQL image ID")

    extract = 'test "$POSTGRES_DB" = messenger_production && printf "POSTGRES_USER=%s\\nPOSTGRES_PASSWORD=%s\\n" "$POSTGRES_USER" "$POSTGRES_PASSWORD"'
    producer = subprocess.Popen(docker + ["exec", database, "sh", "-ec", extract], env=environment,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        with producer.stdout as credentials:
            subprocess.run(docker + ["run", "--rm", "--network", "messenger-production_default",
                "--env-file", "/dev/stdin", "-e", "POSTGRES_HOST=postgres", "-e", "POSTGRES_PORT=5432",
                "-e", "POSTGRES_DB=messenger_production", "-e", "POSTGRES_SSLMODE=disable",
                "--mount", f"type=bind,source={release},target=/release,readonly", "--workdir", "/release",
                "--entrypoint", "/release/binaries/migrate", image, "-service=all", "-direction=up"],
                stdin=credentials, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        if producer.wait() != 0:
            raise ValueError("could not read database credentials")
    finally:
        if producer.poll() is None:
            producer.terminate()
            producer.wait()
    subprocess.run([sys.executable, str(Path(__file__).with_name("grant-roles.py"))], env=environment, check=True)
    print(f"initial production migrations applied for {revision}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError):
        print("initial migration failed; inspect schema and dirty state before retrying", file=sys.stderr)
        sys.exit(1)
