#!/usr/bin/env python3
"""Copy a production PostgreSQL custom-format dump to this computer."""

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile


REMOTE = r'''
import os, pwd, subprocess, sys
p = pwd.getpwnam("messenger-production")
runtime = "/run/user/" + str(p.pw_uid)
docker = ["runuser", "-u", p.pw_name, "--", "env", "XDG_RUNTIME_DIR=" + runtime,
          "/opt/messenger-production-rootless/bin/docker", "--host", "unix://" + runtime + "/docker.sock"]
query = subprocess.run(docker + ["ps", "--filter", "label=com.docker.compose.project=messenger-production",
    "--filter", "label=com.docker.compose.service=postgres", "--format", "{{.ID}}"],
    check=True, stdout=subprocess.PIPE, text=True)
containers = query.stdout.splitlines()
if len(containers) != 1:
    sys.exit("expected exactly one running production PostgreSQL container")
if sys.argv[1] == "dump":
    command = ["sh", "-ec", 'test "$POSTGRES_DB" = messenger_production && exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"']
    os.execvp(docker[0], docker + ["exec", containers[0], *command])
if sys.argv[1] == "check":
    os.execvp(docker[0], docker + ["exec", "-i", containers[0], "pg_restore", "--list"])
sys.exit("invalid operation")
'''


def ssh_command(operation, host):
    remote = shlex.join(["python3", "-c", REMOTE, operation])
    return [
        "ssh", "-T", "-l", "root",
        "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=8", "-o", "ControlMaster=no", "-o", "ControlPath=none",
        "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", host, remote,
    ]


def backup(directory, host="selectel"):
    directory = directory.expanduser()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise ValueError("backup directory must be owned by the current user and private")
    timestamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    temporary = Path(tempfile.mkdtemp(prefix=".incoming-", dir=directory))
    try:
        dump = temporary / "postgres.dump"
        with dump.open("xb") as output:
            os.fchmod(output.fileno(), 0o600)
            subprocess.run(ssh_command("dump", host), stdin=subprocess.DEVNULL, stdout=output, check=True)
        if dump.stat().st_size == 0:
            raise ValueError("empty PostgreSQL backup")
        with dump.open("rb") as source:
            subprocess.run(ssh_command("check", host), stdin=source, stdout=subprocess.DEVNULL, check=True)
        with dump.open("rb") as source:
            checksum = hashlib.file_digest(source, "sha256").hexdigest()
        metadata = {"created_utc": timestamp, "database": "messenger_production", "sha256": checksum}
        manifest = temporary / "manifest.json"
        manifest.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
        manifest.chmod(0o600)
        destination = directory / (timestamp + "-" + temporary.name.removeprefix(".incoming-"))
        temporary.rename(destination)
        return destination
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path.home() / ".local/share/tiding/backups/production")
    parser.add_argument("--host", default="selectel", help="trusted SSH config host alias")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", args.host):
        parser.error("host must be an SSH host alias")
    try:
        result = backup(args.directory, args.host)
    except subprocess.CalledProcessError:
        print("backup failed: remote PostgreSQL dump or archive check failed", file=sys.stderr)
        return 1
    except (OSError, ValueError) as error:
        print(f"backup failed: {error}", file=sys.stderr)
        return 1
    print(f"verified backup saved to {result}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
