"""Identity of one private PID generation of the exact PostgreSQL container."""

from dataclasses import dataclass
from datetime import datetime, timezone
import json
import re


INSPECT_FORMAT = (
    '[{{json .Id}},{{json .Image}},{{json (index .Config.Labels "com.docker.compose.project")}},'
    '{{json .HostConfig.PidMode}},{{json .HostConfig.Privileged}},{{json .State.Running}},'
    '{{json .State.Paused}},{{json .State.Restarting}},{{json .State.Dead}},'
    '{{json .State.Pid}},{{json .State.StartedAt}}]'
)
INSIDE_FUNCTION = (
    'pg_generation() ( '
    'namespace=$(readlink /proc/self/ns/pid) || exit 78; '
    # PID1 can belong to postgres; use procfs NSpid to avoid ptrace capabilities.
    'proc_pid=; namespace_pid=; while read -r field value; do '
    'case "$field" in Pid:) proc_pid=$value;; '
    'NSpid:) set -- $value; test "$#" -eq 1 || exit 78; namespace_pid=$1; break;; esac; '
    'done < /proc/self/status; '
    'test -n "$namespace_pid" && test "$proc_pid" = "$namespace_pid" || exit 78; '
    'IFS= read -r line < /proc/1/stat || exit 78; '
    'case "$line" in "1 ("*") "*) ;; *) exit 78;; esac; '
    'set -- ${line##*) }; test "$#" -ge 20 || exit 78; shift 19; '
    'printf "%s/%s\\n" "$namespace" "$1"; ); '
)
INSIDE_PROBE = INSIDE_FUNCTION + "pg_generation"
INSIDE_ID = re.compile(r"pid:\[[1-9][0-9]{0,19}\]/[1-9][0-9]{0,19}")
STARTED_AT = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?Z")


@dataclass(frozen=True)
class HostGeneration:
    pid: int
    start_ns: int


@dataclass(frozen=True)
class PostgresGeneration:
    host: HostGeneration
    inside: str


def parse_host(stdout, *, target, image, project):
    row = json.loads(stdout)
    if (type(row) is not list or len(row) != 11 or row[:3] != [target, image, project]
            or row[3] not in ("", "private") or row[4] is not False or row[5] is not True
            or any(value is not False for value in row[6:9])
            or type(row[9]) is not int or row[9] <= 0 or not isinstance(row[10], str)):
        raise ValueError("unverified private PostgreSQL generation")
    stamp = STARTED_AT.fullmatch(row[10])
    if not stamp:
        raise ValueError("unverified PostgreSQL start timestamp")
    base = datetime.fromisoformat(stamp[1]).replace(tzinfo=timezone.utc)
    ns = int(base.timestamp()) * 1_000_000_000 + int((stamp[2] or "").ljust(9, "0"))
    if ns <= 0:
        raise ValueError("unverified PostgreSQL start timestamp")
    return HostGeneration(row[9], ns)


def certifies_restart(old, new, pair):
    if pair is None:
        return False
    die_ns, start_ns = pair
    # In pinned Moby the exact old init is cleaned before its die event,
    # and State.StartedAt is recorded before the next start event.
    # https://github.com/moby/moby/blob/docker-v29.1.3/daemon/monitor.go
    # https://github.com/moby/moby/blob/docker-v29.1.3/daemon/start.go
    return (old.host.start_ns < die_ns <= new.host.start_ns <= start_ns
            and new.inside != old.inside)
