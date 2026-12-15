#!/usr/bin/env python3
"""Read attachment capacity from a local Tiding rootless Compose deployment."""

import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


DIR = "/var/lib/messenger/attachments"
SETTINGS = {
    # Defaults of the History binary, used only if absent from the container.
    "HISTORY_ATTACHMENTS_DIR": DIR,
    "HISTORY_ATTACHMENTS_QUOTA_BYTES": "1073741824",
    "HISTORY_ATTACHMENTS_MIN_FREE_BYTES": "104857600",
    "HISTORY_ATTACHMENTS_UPLOADS_ENABLED": "true",
}
TEMPLATE = (
    '{{range .Config.Env}}{{$k := index (split . "=") 0}}'
    '{{if or ' + " ".join(f'(eq $k "{key}")' for key in SETTINGS) +
    '}}{{println .}}{{end}}{{end}}'
)
QUERY = """
SELECT coalesce(sum(size_bytes + coalesce(octet_length(thumbnail_data), 0)), 0), coalesce(sum(reserved_bytes), 0)
FROM history.attachments;
"""
POSTGRES = '''
test "$POSTGRES_DB" = "$1"
PGOPTIONS="-c statement_timeout=3000 -c default_transaction_read_only=on"
export PGOPTIONS
exec psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$2"
'''


def database_name(project):
    if re.fullmatch(r"messenger36-stage(?:-[a-z0-9]+)*", project):
        return "messenger_stage"
    if project == "messenger-production":
        return "messenger_production"
    raise ValueError("specify an existing staging or production Compose project")


def snapshot(project, docker, statvfs=os.statvfs):
    db = database_name(project)

    def running(service):
        result = docker(
            "ps", "--filter", f"label=com.docker.compose.project={project}",
            "--filter", f"label=com.docker.compose.service={service}", "--format", "{{.ID}}",
        ).splitlines()
        if len(result) != 1 or not re.fullmatch(r"[a-f0-9]{12,64}", result[0]):
            raise ValueError(f"expected exactly one running {service} container in {project}")
        return result[0]

    history, postgres = running("history"), running("postgres")
    settings = SETTINGS | dict(
        line.split("=", 1) for line in docker("inspect", "--format", TEMPLATE, history).splitlines()
    )
    quota_text, min_free_text = (
        settings["HISTORY_ATTACHMENTS_QUOTA_BYTES"], settings["HISTORY_ATTACHMENTS_MIN_FREE_BYTES"]
    )
    enabled = settings["HISTORY_ATTACHMENTS_UPLOADS_ENABLED"]
    truth = {"1", "t", "T", "TRUE", "true", "True"}
    false = {"0", "f", "F", "FALSE", "false", "False"}
    if (not re.fullmatch(r"[+-]?[0-9]{1,19}", quota_text)
            or not re.fullmatch(r"[+-]?[0-9]{1,19}", min_free_text)
            or enabled not in truth | false):
        raise ValueError("unexpected History attachment configuration")
    quota, min_free = int(quota_text), int(min_free_text)
    if not 0 < quota < 2**63 or not 0 <= min_free < 2**63:
        raise ValueError("unexpected History attachment configuration")
    if settings["HISTORY_ATTACHMENTS_DIR"] != DIR:
        raise ValueError("History uses an unexpected attachment directory")

    mounts = [
        m for m in json.loads(docker("inspect", "--format", "{{json .Mounts}}", history))
        if m["Destination"] == DIR
    ]
    name = f"{project}_attachments_data"
    if len(mounts) != 1 or mounts[0]["Type"] != "volume" or mounts[0].get("Name") != name or not mounts[0]["RW"]:
        raise ValueError(f"History must have the writable {name} volume")
    fs = statvfs(mounts[0]["Source"])
    available = fs.f_bavail * (fs.f_frsize or fs.f_bsize)

    result = docker("exec", postgres, "sh", "-ec", POSTGRES, "sh", db, QUERY)
    if not re.fullmatch(r"\d+\|\d+", result):
        raise ValueError("unexpected PostgreSQL capacity result")
    stored, reserved = map(int, result.split("|"))
    return {
        "project": project,
        "volume": name,
        "uploads_enabled": enabled in truth,
        "quota_bytes": quota,
        "stored_bytes": stored,
        "reserved_bytes": reserved,
        "quota_left_bytes": max(0, quota - stored - reserved),
        "filesystem_available_bytes": available,
        "filesystem_min_free_bytes": min_free,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, help="exact Compose project name")
    parser.add_argument("--docker", default="docker", help="Docker CLI path if not on PATH")
    parser.add_argument(
        "--socket", type=Path, help="local rootless Docker socket (default: $XDG_RUNTIME_DIR/docker.sock)",
    )
    args = parser.parse_args()
    try:
        # Docker's volume Source is local to the daemon, so reject remote contexts.
        runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
        socket = args.socket or runtime / "docker.sock"
        if not socket.is_absolute() or not stat.S_ISSOCK(socket.stat().st_mode):
            raise ValueError("expected an absolute local Docker socket path")
        env = os.environ.copy()
        for key in ("DOCKER_CONTEXT", "DOCKER_HOST"):
            env.pop(key, None)

        def docker(*cmd):
            return subprocess.check_output(
                [args.docker, "--host", "unix://" + str(socket), *cmd],
                text=True, timeout=10, stderr=subprocess.DEVNULL, env=env,
            ).strip()

        print(json.dumps(snapshot(args.project, docker), indent=2))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        # Do not echo raw inspect output or connection configuration on failure.
        if isinstance(error, subprocess.SubprocessError):
            error = "unable to inspect the Compose project or read attachment capacity from PostgreSQL"
        print(f"attachment storage check failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
