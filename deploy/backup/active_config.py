#!/usr/bin/env python3
"""Measure the live production Compose model and Nginx activation.

The only root RPC is a digest of a fixed, already activated edge. No caller
arguments, files, raw configuration, rendered environment or keys cross it.
"""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import socket
import stat
import struct
import subprocess
import sys
import time
from typing import Callable

UID_NAME = "messenger-production"
PROJECT = "messenger-production"
SOURCE_ROOT = Path("/var/lib/tiding-backup/source")
EDGE_STATE = Path("/var/lib/tiding-backup/edge")
EDGE_SOCKET = Path("/run/tiding-backup-edge/check.sock")
EDGE_DOCKER = ("/usr/bin/docker", "--host", "unix:///var/run/docker.sock")
EDGE_NAME = "messenger36-ingress"
EDGE_MAIN = Path("/root/messenger36-nginx/rootless-edge/config/nginx.conf")
NGINX_MAIN = "/etc/nginx/nginx.conf"
NGINX_SNIPPETS = "/etc/nginx/messenger/snippets"
SERVICES = {"auth", "history", "chat", "ingress", "postgres", "redis"}
CONFIG_KEY = "nginx/{}-effective.conf"
EDGE_IMAGE_KEY = "nginx/edge-image.json"
DOCKER_CLI_CONFIG = Path("/etc/tiding-backup/docker-cli")
MAX_FILE = 4 * 1024 * 1024
MAX_REPLY = 16384
# Canonical JSON can expand the bounded raw inspect and worker output
# (escaped mounts plus accepting and retiring workers).
ACTIVATION_BYTES = 8 * MAX_REPLY
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "LANG": "C", "DOCKER_CONFIG": "/dev/null"}
CID = re.compile(r"[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{64}")
IMAGE = re.compile(r"sha256:[0-9a-f]{64}")
VERSION = re.compile(r"v?([0-9]+\.[0-9]+\.[0-9]+)(?:\+[A-Za-z0-9._~+:-]{1,64})?")
PATH_SYNTAX = re.compile(r"/[A-Za-z0-9_. @+/-]{1,512}")
UNSUPPORTED_COMPOSE = re.compile(
    rb"(?<![A-Za-z0-9_])(?:include|extends|env_file|configs|secrets)(?![A-Za-z0-9_])"
    rb"|\\[uxU]|\\\r?\n|(?m:^[ 	]*\?[ 	])"
)
NUMERIC = re.compile(r"0|[1-9][0-9]{0,18}")
ORIGINS = re.compile(r"https://[A-Za-z0-9.-]+(?::[1-9][0-9]{0,4})?(?:,https://[A-Za-z0-9.-]+(?::[1-9][0-9]{0,4})?){0,7}")
SUBJECT = re.compile(r"(?:mailto:[A-Za-z0-9_.+%-]+@[A-Za-z0-9.-]+|https://[A-Za-z0-9.-]+(?:/[A-Za-z0-9_./-]*)?)?")
EFFECTIVE_SETTINGS = {
    "auth": {},
    "postgres": {"POSTGRES_DB": "messenger_production", "POSTGRES_USER": "postgres"},
    "history": {
        "AUTH_BASE_URL": "http://auth:8080",
        "HISTORY_WEBPUSH_SUBJECT": SUBJECT,
        "HISTORY_ATTACHMENTS_UPLOADS_ENABLED": re.compile(r"true|false"),
        "HISTORY_ATTACHMENTS_QUOTA_BYTES": NUMERIC,
        "HISTORY_ATTACHMENTS_MIN_FREE_BYTES": NUMERIC,
        "HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE": NUMERIC,
        "HISTORY_ATTACHMENTS_MAX_FILE_BYTES": NUMERIC,
        "HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES": NUMERIC,
    },
    "chat": {"WS_ALLOWED_ORIGINS": ORIGINS, "HISTORY_GRPC_ADDR": "history:9090", "CHAT_BROKER": "redis"},
    "redis": {},
    "ingress": {},
}
REQUIRED_SETTINGS = frozenset().union(*EFFECTIVE_SETTINGS.values())
# The package never reads these values from Docker. Compose resolves them
# itself for its semantic label comparison only, just as on deployment.
CONFIDENTIAL = {
    "auth": {"AUTH_DATABASE_URL", "AUTH_INTERNAL_TOKEN", "JWT_SECRET"},
    "postgres": {"POSTGRES_PASSWORD"},
    "history": {"HISTORY_DATABASE_URL", "AUTH_INTERNAL_TOKEN", "JWT_SECRET", "HISTORY_WEBPUSH_PRIVATE_KEY"},
    "chat": {"JWT_SECRET", "REDIS_URL"},
    "redis": {"REDIS_PASSWORD"},
    "ingress": set(),
}
APPROVED_INTERPOLATIONS = (REQUIRED_SETTINGS | frozenset().union(*CONFIDENTIAL.values()) |
                           {"AUTH_IMAGE", "HISTORY_IMAGE", "CHAT_IMAGE"})
INTERPOLATION = re.compile(rb"(?<!\$)\$(?:\{)?([A-Za-z_][A-Za-z0-9_]*)")
ENV_FILTER = " ".join(f'(eq $name "{key}")' for key in sorted(REQUIRED_SETTINGS))
# Only allowlisted nonsecret values are requested; all other env entries
# become names, never raw values, before leaving the Docker formatter.
ENV_TEMPLATE = ('{{.Id}}\t{{json .Mounts}}'
                '{{range .Config.Env}}{{$name := index (split . "=") 0}}'
                '{{if or '+ENV_FILTER+'}}{{printf "\\t%s" (json .)}}'
                '{{else}}{{printf "\\t%s" (json $name)}}{{end}}{{end}}')
IMAGE_NAMES_TEMPLATE = ('{{.Id}}{{range .Config.Env}}'
                        '{{printf "\\t%s" (json (index (split . "=") 0))}}{{end}}')
LABEL = "com.docker.compose."
LABEL_FIELDS = ("project", "service", "project.working_dir", "project.config_files",
                "project.environment_file", "config-hash", "version")
COMPOSE_TEMPLATE = "\t".join(
    ["{{.Id}}", "{{.State.Running}}"]
    + [f'{{{{index .Config.Labels "{LABEL + name}"}}}}' for name in LABEL_FIELDS]
)
# The outer controller never uses a name or command from the socket. Only the
# already inspected exact container ID can be used after finding the fixed name.
NGINX_TEMPLATE = "{{.Id}}\t{{.Name}}\t{{.State.Running}}\t{{.State.StartedAt}}\t{{.Image}}\t{{json .Mounts}}"
NGINX_DEFAULT_MASTER = "nginx: master process nginx -g daemon off;"
NGINX_HEADER = b"# configuration file /etc/nginx/nginx.conf:\n"
NGINX_DUMP_HEADER = re.compile(rb"(?m)^# configuration file ([^\r\n:]+):$")
NS = 1_000_000_000
# PID 1 with the default container command is the only supported Nginx master.
# Report identities, not arbitrary argv; proc stat's post-comm field 20 is
# starttime (kernel ticks, original field 22). Reject unrecognized master mode
# rather than accidentally hashing files other than the ones this master uses.
GENERATION_SCRIPT = r'''
set -efu
expected='nginx: master process nginx -g daemon off;'
title() { tr '\000' '\n' < "/proc/$1/cmdline" | sed -n '1p'; }
starttime() { sed 's/^.*) //' "/proc/$1/stat" | awk 'NF >= 20 {print $20}'; }
[ "$(title 1)" = "$expected" ] || exit 78
printf 'm %s\n' "$(starttime 1)"
for p in $(cat /proc/1/task/1/children); do
  case "$(title "$p")" in
    'nginx: worker process') printf 'w %s %s\n' "$p" "$(starttime "$p")" ;;
    'nginx: worker process is shutting down') printf 'd %s %s\n' "$p" "$(starttime "$p")" ;;
    'nginx: cache manager process'|'nginx: cache loader process') ;;
    *) exit 78 ;;
  esac
done
'''


class ConfigError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise ConfigError(message)


def remaining(deadline):
    wait = (deadline - time.monotonic_ns()) / NS
    require(wait > 0, "active configuration verification timed out")
    return wait


def subprocess_read(argv, deadline, limit=MAX_REPLY):
    """Bound even malformed read-only output, and never print subprocess data."""
    env = ENV
    if len(argv) >= 4 and argv[1] == "--host" and argv[3] == "compose":
        # Docker 29.10 rejects /dev/null as a *directory* before it can
        # discover the system plugin. Do not fall back to a user's config.
        try:
            protected(DOCKER_CLI_CONFIG, owners={0}, directory=True)
            require(not any(DOCKER_CLI_CONFIG.iterdir()), "Docker CLI config must be empty")
        except OSError:
            raise ConfigError("protected empty Docker CLI config directory is not provisioned") from None
        env = ENV | {"DOCKER_CONFIG": str(DOCKER_CLI_CONFIG)}
    with subprocess.Popen(argv, cwd="/", env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        raw = bytearray()
        try:
            while True:
                ready = select.select([proc.stdout], [], [], min(8, remaining(deadline)))[0]
                require(bool(ready), "active configuration Docker command timed out")
                chunk = os.read(proc.stdout.fileno(), min(65536, limit + 1 - len(raw)))
                if not chunk:
                    break
                raw.extend(chunk)
                require(len(raw) <= limit, "active configuration response is oversized")
            require(proc.wait(timeout=min(8, remaining(deadline))) == 0,
                    "active configuration Docker command failed")
            return bytes(raw)
        except BaseException:
            if proc.poll() is None:
                proc.kill()  # only read queries or the nginx signal client, not the master
            raise


def path_value(value):
    require(type(value) is str and PATH_SYNTAX.fullmatch(value) and
            str(Path(value)) == value and not value.startswith("//")
            and ".." not in Path(value).parts and "," not in value,
            "unsupported active configuration path")
    return Path(value)


def protected(path, *, owners, directory=False, private=False):
    for item in (path, *path.parents):
        st = item.lstat()
        mode = stat.S_ISDIR if item != path or directory else stat.S_ISREG
        require(mode(st.st_mode) and st.st_uid in owners and not st.st_mode & 0o022,
                "active configuration path ownership or mode is unsafe")
    if private:
        require(not path.lstat().st_mode & 0o077, "activation state is not private")


def private_bytes(path, *, owners, limit, private=False):
    protected(path, owners=owners, private=private)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        one = os.fstat(f.fileno())
        require(stat.S_ISREG(one.st_mode) and one.st_uid in owners
                and not one.st_mode & (0o077 if private else 0o022) and one.st_size <= limit,
                "active configuration file is unsafe")
        raw = f.read(limit + 1)
        two = os.fstat(f.fileno())
        current = path.lstat()
        sig = lambda x: (x.st_dev, x.st_ino, x.st_size, x.st_mtime_ns, x.st_ctime_ns)
        require(len(raw) <= limit and sig(one) == sig(two) == sig(current),
                "active configuration changed during read")
        return raw


def compose_labels(raw, expected):
    found = {}
    for line in raw.decode("ascii").splitlines():
        cols = line.split("\t")
        require(len(cols) == 9, "unverified Compose labels")
        ident, running, project, svc, work, files, env_files, fingerprint, version = cols
        require(ident in expected and ident not in found and project == PROJECT and
                running == "true" and svc == expected[ident] and SHA.fullmatch(fingerprint)
                and VERSION.fullmatch(version), "Compose service identity differs from running inventory")
        root = path_value(work)
        compose = tuple(path_value(p) for p in files.split(","))
        env = tuple(path_value(p) for p in env_files.split(","))
        require(1 <= len(compose) <= 16 and len(set(compose)) == len(compose)
                and 1 <= len(env) <= 16 and len(set(env)) == len(env)
                and compose[0].parent == root, "unsupported Compose source inventory")
        found[ident] = (svc, root, compose, env, fingerprint, version)
    require(set(found) == set(expected), "missing active Compose label record")
    return found


def compose_sums(tool, rows, deadline, *, run=subprocess_read):
    expected = {item.id: name for name, items in rows.items() for item in items}
    require(set(expected.values()) == SERVICES and all(CID.fullmatch(ident) for ident in expected),
            "unsupported Compose service inventory")
    argv = (*tool, "container", "inspect", "--format", COMPOSE_TEMPLATE, *expected)
    before = compose_labels(run(argv, deadline), expected)
    versions = {row[5] for row in before.values()}
    require(len(versions) == 1, "mixed Compose versions are not supported for verification")
    version = run((*tool, "compose", "version", "--short"), deadline).decode("ascii").strip()
    # Distro builds may add a package suffix to --short but use the
    # upstream x.y.z for the container label. The semantic check is still
    # exact, never merely inferred from a matching version string.
    current, activated = VERSION.fullmatch(version), VERSION.fullmatch(min(versions))
    require(current is not None and activated is not None and current[1] == activated[1],
            "Compose tool version differs from running service labels")
    # Services may have been deployed with separate image-environment files:
    # re-render each provenance group, compare only its own active services.
    sources = {(row[1], row[2]) for row in before.values()}
    require(len(sources) == 1, "running services disagree on main Compose file or ordered overrides")
    _, compose = next(iter(sources))
    owners = {0, os.geteuid()}

    def hash_sources():
        sums = {}
        for i, path in enumerate(compose, 1):
            raw = private_bytes(path, owners=owners, limit=MAX_FILE)
            # Only the existing single project with ordinary ordered -f
            # overrides is supported. Reject dependency/indirection syntax
            # rather than omit transitive untracked files from the manifest.
            require(not UNSUPPORTED_COMPOSE.search(raw) and all(
                        var.decode("ascii") in APPROVED_INTERPOLATIONS for var in INTERPOLATION.findall(raw)),
                    "Compose config uses unsupported external files or YAML keys")
            sums[f"compose/{i:02d}.yaml"] = hashlib.sha256(raw).hexdigest()
        return sums

    sums = hash_sources()
    groups = {(row[1], row[2], row[3]) for row in before.values()}
    for root, files, env in sorted(groups):
        # Paths from Docker Compose's actual provenance labels are used, not
        # hand-picked files. Values may be sensitive; do not dump the model.
        for path in env:
            protected(path, owners=owners)
        cmd = [*tool, "compose", "--project-name", PROJECT, "--project-directory", str(root)]
        for path in files:
            cmd.extend(("-f", str(path)))
        for path in env:
            cmd.extend(("--env-file", str(path)))
        out = run((*cmd, "config", "--hash", "*"), deadline)
        resolved = {}
        for line in out.decode("ascii").splitlines():
            parts = line.split()
            require(len(parts) == 2 and parts[0] in SERVICES and parts[0] not in resolved
                    and SHA.fullmatch(parts[1]), "invalid Compose semantic hash response")
            resolved[parts[0]] = parts[1]
        for svc, active_root, active_files, active_env, digest, _ in before.values():
            if (active_root, active_files, active_env) == (root, files, env):
                require(resolved.get(svc) == digest, "live Compose service differs from its effective source")
    require(compose_labels(run(argv, deadline), expected) == before and hash_sources() == sums,
            "active Compose source or containers changed during verification")
    return sums, compose[0].parent


def read_effective_settings(tool, rows, deadline, *, run=subprocess_read):
    expected = {item.id: (name, item.image) for name, items in rows.items() for item in items}
    require(expected and all(CID.fullmatch(ident) and IMAGE.fullmatch(img)
                             for ident, (_, img) in expected.items()), "invalid running setting scope")
    image_ids = set(img for _, img in expected.values())
    defaults = {}
    raw = run((*tool, "image", "inspect", "--format", IMAGE_NAMES_TEMPLATE, *sorted(image_ids)), deadline)
    for line in raw.decode("ascii").splitlines():
        ident, *columns = line.split("\t")
        require(ident in image_ids and ident not in defaults, "unverified image environment names")
        defaults[ident] = {json.loads(part) for part in columns}
    require(set(defaults) == image_ids, "missing immutable image environment names")
    settings = {}
    seen = set()
    raw = run((*tool, "container", "inspect", "--format", ENV_TEMPLATE, *expected), deadline)
    for line in raw.decode("ascii").splitlines():
        ident, mount_text, *columns = line.split("\t")
        require(ident in expected and ident not in seen, "unverified runtime environment identity")
        seen.add(ident)
        name, image = expected[ident]
        mounts = json.loads(mount_text)
        require(type(mounts) is list and all(
            item.get("Type") != "bind" or (name == "ingress" and item.get("RW") is False
                  and item.get("Destination") in (NGINX_MAIN, NGINX_SNIPPETS)) for item in mounts),
            "unsupported indirect configuration bind mount")
        approved = EFFECTIVE_SETTINGS[name]
        values = {}
        keys = set()
        for item in columns:
            text = json.loads(item)
            key, separator, value = text.partition("=")
            require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) is not None and key not in keys,
                    "invalid or duplicate runtime setting key")
            keys.add(key)
            if key not in approved:
                require(not separator and key in defaults[image] | CONFIDENTIAL[name] | {"PATH", "HOSTNAME"},
                        "unsupported runtime setting")
                continue
            rule = approved[key]
            require(separator and (value == rule if type(rule) is str else bool(rule.fullmatch(value))),
                    "nonsecret runtime setting is not a supported typed value")
            values[key] = value
        require(set(values) == set(approved), "required nonsecret runtime settings missing")
        require(name not in settings or settings[name] == values,
                "running replicas disagree on nonsecret runtime settings")
        settings[name] = values
    require(seen == set(expected) and set(settings) == SERVICES,
            "incomplete running settings inventory")
    return settings


def nonsecret_digest(settings):
    # Reproducible, stable across root paths, no credentials. This exact JSON
    # can also be exported by the operator to accompany the config artifact.
    payload = json.dumps(settings, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("ascii")
    return hashlib.sha256(payload).hexdigest()


@dataclass(frozen=True)
class NginxInstance:
    ident: str
    started: str
    image: str
    mounts: dict


def nginx_instance(tool, anchor, deadline, *, edge=False, root=None, run=subprocess_read):
    fields = run((*tool, "container", "inspect", "--format", NGINX_TEMPLATE, anchor),
                 deadline).decode("utf-8").strip().split("\t")
    require(len(fields) == 6, "unverified Nginx container identity")
    ident, name, running, started, image, mount_json = fields
    require(CID.fullmatch(ident) and (name == "/" + EDGE_NAME if edge else ident == anchor)
            and running == "true" and re.fullmatch(r"[0-9:.TZ+-]{20,43}", started)
            and IMAGE.fullmatch(image), "Nginx is not the expected running container")
    values = json.loads(mount_json)
    require(type(values) is list, "Nginx mounts unavailable")
    mounts = {}
    for item in values:
        dest = item.get("Destination")
        if type(dest) is str and dest.startswith("/etc/nginx/"):
            require(dest not in mounts and item.get("Type") == "bind"
                    and item.get("RW") is False, "unexpected Nginx configuration mount")
            mounts[dest] = str(path_value(item.get("Source")))
    if edge:
        require(mounts.get(NGINX_MAIN) == str(EDGE_MAIN), "outer Nginx is not the provisioned edge mount")
    else:
        require(mounts.get(NGINX_MAIN) == str(root / "nginx.conf") and
                mounts.get(NGINX_SNIPPETS) == str(root.parent / "nginx/snippets"),
                "inner Nginx mounts differ from its active Compose checkout")
    return NginxInstance(ident, started, image, mounts)


def nginx_generation(tool, instance, deadline, *, run=subprocess_read):
    out = run((*tool, "exec", instance.ident, "sh", "-ec", GENERATION_SCRIPT), deadline)
    rows = out.decode("ascii").splitlines()
    require(bool(rows) and re.fullmatch(r"m [0-9]{1,24}", rows[0]), "Nginx master generation unavailable")
    workers = set()
    draining = set()
    for row in rows[1:]:
        require(re.fullmatch(r"[wd] [0-9]{1,12} [0-9]{1,24}", row), "invalid Nginx worker identity")
        target = workers if row.startswith("w ") else draining
        require(row[2:] not in workers | draining, "duplicate Nginx worker identity")
        target.add(row[2:])
    require(bool(workers), "no accepting Nginx worker was verified")
    return rows[0], tuple(sorted(workers)), tuple(sorted(draining))


def nginx_digest(tool, instance, deadline, *, run=subprocess_read):
    raw = run((*tool, "exec", instance.ident, "nginx", "-T"), deadline, MAX_FILE)
    require(raw.startswith(NGINX_HEADER), "Nginx dump is not from its default active configuration")
    names = NGINX_DUMP_HEADER.findall(raw)
    require(1 <= len(names) <= 128 and len(set(names)) == len(names)
            and all(name.startswith(b"/etc/nginx/") for name in names),
            "Nginx effective includes are outside the approved configuration boundary")
    # Hash the exact ordered expansion inside the binding; no contents, env
    # values or TLS materials ever go to the backup process or receiver.
    return hashlib.sha256(raw).hexdigest()


def identity(instance, digest, generation):
    master, accepting, _draining = generation
    return {"version": 1, "container": instance.ident, "started": instance.started,
            "image": instance.image, "mounts": instance.mounts, "sha256": digest,
            "master": master, "workers": list(accepting)}


def read_activation(path, *, missing=False):
    try:
        record = json.loads(private_bytes(path, owners={0, os.geteuid()}, limit=ACTIVATION_BYTES, private=True))
    except FileNotFoundError:
        if missing:
            return None
        raise
    require(type(record) is dict, "invalid Nginx activation record")
    return record


def is_pending(record):
    return record is not None and record.get("phase") == "pending-drain"


def pending_proof(record, instance, digest, generation):
    require(set(record) == {"version", "phase", "activation", "retiring"} and record["version"] == 2,
            "invalid pending Nginx activation record")
    retiring = record["retiring"]
    require(type(retiring) is list and retiring and
            all(type(item) is str and re.fullmatch(r"[0-9]{1,12} [0-9]{1,24}", item) for item in retiring)
            and sorted(set(retiring)) == retiring and set(retiring).isdisjoint(generation[1]),
            "invalid identities for retiring Nginx workers")
    proof = identity(instance, digest, generation)
    require(record["activation"] == proof and set(generation[2]).issubset(retiring),
            "pending Nginx activation no longer matches the known configuration or workers")
    return proof


def same_generation_or_drain(previous, observed):
    return previous[:2] == observed[:2] and set(observed[2]).issubset(previous[2])


def observe_nginx(tool, locate, deadline, *, run):
    instance = locate()
    before = nginx_generation(tool, instance, deadline, run=run)
    digest = nginx_digest(tool, instance, deadline, run=run)
    after = nginx_generation(tool, instance, deadline, run=run)
    require(instance == locate() and same_generation_or_drain(before, after),
            "Nginx generation changed during verification")
    return instance, digest, after


def reload_intent_path(state):
    return state.with_name(state.name + ".reload-intent")


def verify_nginx(tool, locate, state, deadline, *, run=subprocess_read, include_image=False):
    require(read_activation(reload_intent_path(state), missing=True) is None,
            "Nginx reload outcome is unresolved; verify it without another HUP")
    instance, digest, now = observe_nginx(tool, locate, deadline, run=run)
    activation = read_activation(state)
    if is_pending(activation):
        pending_proof(activation, instance, digest, now)
    else:
        require(activation == identity(instance, digest, now),
                "Nginx has unapproved on-disk changes or an unverified worker generation")
    require(not now[2], "previous Nginx workers still serve existing sessions")
    # The pending stamp already contains the positively observed generation
    # and readiness proof. A read-only check may accept it after natural
    # drain; systemd's privileged verification socket never needs to write.
    return (digest, instance.image.removeprefix("sha256:")) if include_image else digest


def inode_identity(st):
    return [st.st_dev, st.st_ino]


def private_state_inode(st, *, mode=0o600):
    return (stat.S_ISREG(st.st_mode) and st.st_uid in {0, os.geteuid()}
            and stat.S_IMODE(st.st_mode) == mode)


def create_state_entry(directory, name, temporary, content, *, mode=0o600):
    """Make complete bytes visible under an absent name, before any HUP."""
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        os.fchmod(fd, mode)
        require(os.write(fd, content) == len(content), "short reserved state write")
        os.fsync(fd)
        os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        os.fsync(directory)
        return os.fstat(fd)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
            os.fsync(directory)
        finally:
            os.close(fd)


@dataclass(frozen=True)
class ReservedReplacement:
    publish: Callable[[bytes], None]
    receipt: dict

    def __call__(self, data):
        return self.publish(data)


@contextmanager
def reserve_replace(path, capacity, *, mode=0o600, private_parent=True, placeholder=None, slot_name=None,
                    preserve_while=None):
    """Prepare a bounded same-directory replacement before a side effect.

    On the approved non-CoW local filesystem the slot already owns its
    inode, data blocks and directory entry. Also reserve the destination
    name when missing: rename must not allocate a new directory entry.
    The caller must exclusively own its mutation lock, and any placeholder
    must be unambiguously non-authorizing. Keep an unpublished slot if the
    same-directory admission marker is present or its absence is unknown.
    This cannot guarantee recovery from device errors, unsupported
    filesystems or an out-of-lock writer.
    """
    require(type(capacity) is int and 0 < capacity <= MAX_FILE and mode in (0o600, 0o644),
            "invalid reserved replacement")
    temp = slot_name or ".tiding-reserve-" + secrets.token_hex(16)
    require(re.fullmatch(r"\.tiding-reserve-[0-9a-f]{32}", temp), "invalid reservation filename")
    protected(path.parent, owners={0, os.geteuid()}, directory=True, private=private_parent)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW
    slot = destination = None
    created = published = False

    def entry(name):
        return os.stat(name, dir_fd=directory, follow_symlinks=False)

    try:
        try:
            destination = entry(path.name)
        except FileNotFoundError:
            require(type(placeholder) is bytes and 0 < len(placeholder) <= capacity,
                    "reserved replacement destination is missing")
        else:
            require(private_state_inode(destination, mode=mode) and destination.st_nlink == 1,
                    "unsafe reserved replacement destination")
        slot = os.open(temp, flags, 0o600, dir_fd=directory)
        os.posix_fallocate(slot, 0, capacity)
        # Materialize written extents before the side effect, not merely
        # sparse length or unwritten extents that need conversion later.
        require(os.pwrite(slot, bytes(capacity), 0) == capacity, "short replacement reservation")
        os.fchmod(slot, mode)
        os.fsync(slot)
        if destination is None:
            destination = create_state_entry(directory, path.name, temp + ".placeholder", placeholder, mode=mode)
            created = True
        os.fsync(directory)
        receipt = {"name": temp, "slot": inode_identity(os.fstat(slot)), "destination": inode_identity(destination)}

        def publish(data):
            nonlocal published
            require(not published and type(data) is bytes and 0 < len(data) <= capacity,
                    "reserved replacement size or invocation is invalid")
            require(inode_identity(entry(temp)) == receipt["slot"]
                    and inode_identity(entry(path.name)) == receipt["destination"]
                    and inode_identity(path.parent.lstat()) == inode_identity(os.fstat(directory)),
                    "reserved replacement changed before publication")
            # Write into existing extents before shortening the file. Do
            # not truncate first or create a later temporary inode.
            require(os.pwrite(slot, data, 0) == len(data), "short reserved replacement write")
            os.ftruncate(slot, len(data))
            os.fsync(slot)
            os.replace(temp, path.name, src_dir_fd=directory, dst_dir_fd=directory)
            published = True
            os.fsync(directory)

        yield ReservedReplacement(publish, receipt)
    finally:
        try:
            cleanup = not published
            if cleanup and preserve_while is not None:
                try:
                    entry(preserve_while)
                except FileNotFoundError:
                    pass
                except OSError:
                    cleanup = False
                else:
                    cleanup = False
            if slot is not None:
                try:
                    if cleanup and inode_identity(entry(temp)) == inode_identity(os.fstat(slot)):
                        os.unlink(temp, dir_fd=directory)
                except FileNotFoundError:
                    pass
                finally:
                    os.close(slot)
            if created and cleanup and destination is not None:
                try:
                    if inode_identity(entry(path.name)) == inode_identity(destination):
                        os.unlink(path.name, dir_fd=directory)
                except FileNotFoundError:
                    pass
        finally:
            os.close(directory)


def activation_payload(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode("ascii") + b"\n"


def write_activation(path, data):
    slot, intent_stage = reload_slots(path)
    discard_unadmitted_slots(path, reload_intent_path(path), slot, intent_stage)
    with reserve_replace(path, ACTIVATION_BYTES, placeholder=b"{}\n", slot_name=slot) as publish:
        publish(activation_payload(data))


def clear_reload_intent(path):
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.unlink(path.name, dir_fd=directory)
        os.fsync(directory)
    finally:
        os.close(directory)


def reload_slots(state):
    key = hashlib.sha256(state.name.encode("ascii")).hexdigest()[:32]
    return ".tiding-reserve-" + key, ".tiding-admit-" + key


def discard_unadmitted_slots(state, intent_path, slot_name, intent_stage):
    """Reclaim only these deterministic files while admission is absent."""
    protected(state.parent, owners={0, os.geteuid()}, directory=True, private=True)
    directory = os.open(state.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require(read_activation(intent_path, missing=True) is None,
                "cannot clean reservations of an unresolved reload")
        for name in (slot_name, slot_name + ".placeholder", intent_stage):
            try:
                st = os.stat(name, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                continue
            # A completed placeholder may have been linked immediately
            # before a crash. Its second link must be the exact destination.
            linked = (name == slot_name + ".placeholder" and st.st_nlink == 2
                      and inode_identity(st) == inode_identity(state.lstat()))
            require(private_state_inode(st) and (st.st_nlink == 1 or linked),
                    "unsafe unadmitted reload reservation")
            os.unlink(name, dir_fd=directory)
        os.fsync(directory)
    finally:
        os.close(directory)


def admit_reload(path, temporary, intent):
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # No empty/placeholder intent is ever visible. If an admitted name
        # is visible after a crash, its outcome is conservatively unknown.
        create_state_entry(directory, path.name, temporary, activation_payload(intent))
    finally:
        os.close(directory)


@contextmanager
def open_completed_activation(state, receipt):
    """Resume only the exact reserved inode containing an already-written proof."""
    name, _ = reload_slots(state)
    require(type(receipt) is dict and set(receipt) == {"name", "slot", "destination"}
            and receipt["name"] == name
            and all(type(value) is list and len(value) == 2
                    and all(type(item) is int and item > 0 for item in value)
                    for value in (receipt["slot"], receipt["destination"])),
            "invalid Nginx reload reservation identity")
    protected(state.parent, owners={0, os.geteuid()}, directory=True, private=True)
    directory = os.open(state.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        def entry(candidate):
            return os.stat(candidate, dir_fd=directory, follow_symlinks=False)

        try:
            destination = entry(state.name)
        except FileNotFoundError as exc:
            raise ConfigError("Nginx reload outcome is unresolved; no completed activation proof") from exc
        published = inode_identity(destination) == receipt["slot"]
        require(private_state_inode(destination) and
                (published or inode_identity(destination) == receipt["destination"]),
                "Nginx activation destination changed after reload")
        source = state.name if published else name
        try:
            fd = os.open(source, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        except FileNotFoundError as exc:
            raise ConfigError("Nginx reload outcome is unresolved; no completed activation proof") from exc
        try:
            original = os.fstat(fd)
            require(inode_identity(original) == receipt["slot"] and private_state_inode(original)
                    and original.st_nlink == 1 and 0 < original.st_size <= ACTIVATION_BYTES,
                    "Nginx activation reservation changed after reload")
            raw = os.pread(fd, ACTIVATION_BYTES + 1, 0).rstrip(b"\0")
            try:
                activation = json.loads(raw)
            except (ValueError, UnicodeError) as exc:
                raise ConfigError("Nginx reload outcome is unresolved; no completed activation proof") from exc
            require(type(activation) is dict and raw == activation_payload(activation),
                    "invalid completed Nginx activation proof")

            def commit():
                actual = os.fstat(fd)
                check = (actual.st_size, actual.st_mtime_ns, actual.st_ctime_ns)
                require(check == (original.st_size, original.st_mtime_ns, original.st_ctime_ns)
                        and inode_identity(entry(source)) == receipt["slot"]
                        and inode_identity(entry(state.name)) == inode_identity(destination)
                        and inode_identity(state.parent.lstat()) == inode_identity(os.fstat(directory)),
                        "Nginx activation reservation changed before finish")
                if actual.st_size != len(raw):
                    os.ftruncate(fd, len(raw))
                os.fsync(fd)
                if not published:
                    os.replace(source, state.name, src_dir_fd=directory, dst_dir_fd=directory)
                os.fsync(directory)

            yield activation, commit
        finally:
            os.close(fd)
    finally:
        os.close(directory)


def reload_intent_proof(intent, instance, digest, generation):
    require(set(intent) == {"version", "attempt", "before", "retiring", "reservation"} and intent["version"] == 1
            and type(intent["attempt"]) is str and re.fullmatch(r"[0-9a-f]{32}", intent["attempt"])
            and type(intent["before"]) is dict,
            "invalid Nginx reload intent; do not send another HUP")
    before = intent["before"]
    workers, retiring = before.get("workers"), intent["retiring"]
    require(type(workers) is list and workers and type(retiring) is list
            and all(type(item) is str and re.fullmatch(r"[0-9]{1,12} [0-9]{1,24}", item)
                    for item in workers + retiring)
            and len(set(workers + retiring)) == len(workers + retiring),
            "invalid Nginx reload intent workers")
    proof = identity(instance, digest, generation)
    old = set(workers + retiring)
    require(before == (proof | {"workers": workers}) and set(generation[1]).isdisjoint(old)
            and set(generation[2]).issubset(old),
            "Nginx reload outcome is unresolved; no matching new generation")
    return proof


def commit_reload(publish, proof, generation, intent_path):
    record = ({"version": 2, "phase": "pending-drain", "activation": proof, "retiring": list(generation[2])}
              if generation[2] else proof)
    publish(activation_payload(record))
    clear_reload_intent(intent_path)
    if generation[2]:
        raise ConfigError("Nginx accepted the reload; waiting for old sessions to drain before backup")


def finish_nginx_activation(tool, locate, state, deadline, *, run=subprocess_read, health=lambda: None):
    """Prove a known generation after an interrupted reload or drain, without HUP."""
    intent_path = reload_intent_path(state)
    intent = read_activation(intent_path, missing=True)
    instance, digest, generation = observe_nginx(tool, locate, deadline, run=run)
    if intent is not None:
        proof = reload_intent_proof(intent, instance, digest, generation)
        # The disk dump describes proposed config, not what an arbitrary
        # new worker loaded. Do not synthesize proof for intent-only HUP.
        # The original owner must have written the completed activation.
        with open_completed_activation(state, intent["reservation"]) as (activation, commit):
            pending = is_pending(activation)
            if pending:
                pending_proof(activation, instance, digest, generation)
            else:
                require(activation == proof and not generation[2],
                        "completed Nginx activation does not match the live workers")
            health()
            observed, check, settled = observe_nginx(tool, locate, deadline, run=run)
            require(observed == instance and check == digest and same_generation_or_drain(generation, settled),
                    "Nginx configuration or accepting workers changed during readiness")
            commit()
        clear_reload_intent(intent_path)
        require(not settled[2], "previous Nginx workers still serve existing sessions; retry finish after drain")
        # A recovered pending stamp is not yet a clean operator activation.
        # Its reserved inode was enough to recover the proof at ENOSPC; do
        # not allocate here or tell a caller to edit the live config yet.
        require(not pending, "Nginx reload proof recovered; rerun finish without another HUP to clear pending-drain")
        return digest
    activation = read_activation(state)
    require(is_pending(activation), "no pending Nginx activation to finish")
    proof = pending_proof(activation, instance, digest, generation)
    require(not generation[2], "previous Nginx workers still serve existing sessions; retry finish after drain")
    health()
    require((instance, digest, generation) == observe_nginx(tool, locate, deadline, run=run),
            "Nginx configuration or accepting workers changed during readiness")
    write_activation(state, proof)
    return digest


def reload_and_attest(tool, locate, state, deadline, *, run=subprocess_read, sleep=time.sleep,
                      health=lambda: None, supersede_pending=False):
    """Explicit approved activation only; never called from a snapshot preflight."""
    intent_path = reload_intent_path(state)
    require(read_activation(intent_path, missing=True) is None,
            "Nginx reload outcome is unresolved; use finish without another HUP")
    if not supersede_pending and is_pending(read_activation(state, missing=True)):
        # A retry cannot perpetuate an existing drain by issuing another HUP.
        return finish_nginx_activation(tool, locate, state, deadline, run=run, health=health)
    slot_name, intent_stage = reload_slots(state)
    discard_unadmitted_slots(state, intent_path, slot_name, intent_stage)
    instance, digest, before = observe_nginx(tool, locate, deadline, run=run)
    # Reserve the exact activation inode and destination before HUP.
    # Publish a complete intent without an intermediate visible placeholder.
    with reserve_replace(state, ACTIVATION_BYTES, placeholder=b"{}\n", slot_name=slot_name,
                         preserve_while=intent_path.name) as publish:
        observed, check, reserved = observe_nginx(tool, locate, deadline, run=run)
        require(observed == instance and check == digest and same_generation_or_drain(before, reserved),
                "Nginx configuration or workers changed during activation reservation")
        before = reserved
        intent = {"version": 1, "attempt": secrets.token_hex(16),
                  "before": identity(instance, digest, before), "retiring": list(before[2]),
                  "reservation": publish.receipt}
        admit_reload(intent_path, intent_stage, intent)
        try:
            observed, check, ready = observe_nginx(tool, locate, deadline, run=run)
            require(observed == instance and check == digest and same_generation_or_drain(before, ready),
                    "Nginx configuration or workers changed before HUP")
            remaining(deadline)
        except (ConfigError, OSError, ValueError, subprocess.SubprocessError):
            clear_reload_intent(intent_path)  # positively no invocation
            raise
        # After invocation even a lost error/reply must leave the intent.
        run((*tool, "exec", instance.ident, "nginx", "-s", "reload"), deadline)
        old_workers = set(before[1]) | set(before[2])
        while True:
            now = nginx_generation(tool, instance, deadline, run=run)
            require(now[0] == before[0] and instance == locate(),
                    "Nginx master was replaced during reload")
            require(set(now[2]).issubset(old_workers),
                    "unexpected Nginx worker retired during controlled reload")
            if set(now[1]).isdisjoint(old_workers):
                break
            sleep(min(.2, remaining(deadline)))

        observed, check, fresh = observe_nginx(tool, locate, deadline, run=run)
        require(observed == instance and check == digest and same_generation_or_drain(now, fresh),
                "Nginx did not load a stable new generation")
        health()
        observed, check, settled = observe_nginx(tool, locate, deadline, run=run)
        require(observed == instance and check == digest and same_generation_or_drain(fresh, settled),
                "Nginx configuration or accepting workers changed during readiness")
        proof = reload_intent_proof(intent, observed, check, settled)
        commit_reload(publish, proof, settled, intent_path)
        return digest


def edge_reader(deadline):
    uid = os.geteuid()
    protected(EDGE_SOCKET.parent, owners={0}, directory=True)
    st = EDGE_SOCKET.lstat()
    require(stat.S_ISSOCK(st.st_mode) and st.st_uid == uid and st.st_mode & 0o777 == 0o600,
            "outer verification socket is not provisioned")
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
        peer.settimeout(min(20, remaining(deadline)))
        peer.connect(str(EDGE_SOCKET))
        _pid, peer_uid, _gid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        require(peer_uid == 0, "outer verification socket is not owned by systemd")
        response = peer.recv(131).decode("ascii")
        require(re.fullmatch(r"[0-9a-f]{64}\n[0-9a-f]{64}\n", response),
                "outer Nginx activation could not be verified")
        return tuple(response.splitlines())


def active_checksums(docker, rows, state, deadline, *, run=subprocess_read, edge=edge_reader):
    sums, root = compose_sums(docker.tool, rows, deadline, run=run)
    sums["compose/effective-settings.json"] = nonsecret_digest(
        read_effective_settings(docker.tool, rows, deadline, run=run))
    anchor = rows["ingress"][0].id
    inner = lambda: nginx_instance(docker.tool, anchor, deadline, root=root, run=run)
    sums[CONFIG_KEY.format("inner")] = verify_nginx(docker.tool, inner, state, deadline, run=run)
    sums[CONFIG_KEY.format("edge")], sums[EDGE_IMAGE_KEY] = edge(deadline)
    return sums


def edge_handler(peer, deadline, *, uid, read=subprocess_read):
    _pid, peer_uid, _gid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(peer_uid == uid, "outer verification peer is not the dedicated user")
    # Do NOT consume client data. No input affects the fixed root operation.
    edge = lambda: nginx_instance(EDGE_DOCKER, EDGE_NAME, deadline, edge=True, run=read)
    digest, image_id = verify_nginx(EDGE_DOCKER, edge, EDGE_STATE / "activation.json", deadline,
                                    run=read, include_image=True)
    payload = (digest + "\n" + image_id + "\n").encode("ascii")
    require(peer.send(payload) == len(payload), "outer verification response incomplete")


def edge_maintenance_lock(uid):
    # The source initializes its lock. An operator must never create a second
    # lock inode or edit an existing activation while a capture owns it.
    protected(SOURCE_ROOT, owners={0, uid}, directory=True, private=True)
    lock = SOURCE_ROOT / "maintenance.lock"
    fd = os.open(lock, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o077,
                "source maintenance lock is unsafe")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BaseException:
        os.close(fd)
        raise


def check_edge_health(deadline):
    # Fixed directly connected TLS request; no proxy, redirects, raw body or
    # credentials. The normal route or intentional maintenance must respond.
    result = subprocess_read(("/usr/bin/curl", "--disable", "--noproxy", "*", "--silent",
                              "--max-time", "5", "--resolve", "tidingm.ru:443:127.0.0.1",
                              "--output", "/dev/null", "--write-out", "%{http_code}",
                              "https://tidingm.ru/app/"), deadline, 8)
    require(result in (b"200", b"503"), "outer Nginx TLS readiness probe failed")


def check_inner_health(tool, anchor, deadline):
    # / is intentionally denied by the inner ingress. A successfully read
    # response with 404 proves that the new worker is handling loopback HTTP.
    script = ("out=$(wget -S -O /dev/null -T 3 http://127.0.0.1:8080/ 2>&1 || :); "
              "printf '%s\\n' \"$out\" | grep -Eq '^  HTTP/[0-9.]+ 404( |$)'")
    subprocess_read((*tool, "exec", anchor, "sh", "-ec", script), deadline, 8)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("edge-socket", "reload-edge", "finish-edge", "reload-inner",
                                        "finish-inner", "checksums", "settings", "check-journal"))
    parser.add_argument("--supersede-pending", action="store_true")
    args = parser.parse_args()
    require(not args.supersede_pending or args.mode in {"reload-inner", "reload-edge"},
            "superseding a pending activation requires an explicit reload")
    operator = pwd.getpwnam(UID_NAME)
    uid = operator.pw_uid
    deadline = time.monotonic_ns() + 90 * NS
    if args.mode in {"edge-socket", "reload-edge", "finish-edge"}:
        require(os.geteuid() == 0, "outer configuration helper requires the root operator")
        if args.mode == "edge-socket":
            deadline = time.monotonic_ns() + 16 * NS
            with socket.socket(fileno=os.dup(0)) as peer:
                peer.settimeout(4)
                edge_handler(peer, deadline, uid=uid)
        else:
            lock = edge_maintenance_lock(uid)
            try:
                probe = subprocess.run((sys.executable, "-B", __file__, "check-journal"), env=ENV,
                                       user=uid, group=operator.pw_gid, extra_groups=(),
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, timeout=8, check=False)
                require(probe.returncode == 0, "source recovery journal not cleared for outer reload")
                outer = lambda: nginx_instance(EDGE_DOCKER, EDGE_NAME, deadline, edge=True)
                options = {"health": lambda: check_edge_health(deadline)}
                if args.mode == "reload-edge":
                    reload_and_attest(EDGE_DOCKER, outer, EDGE_STATE / "activation.json", deadline,
                                      supersede_pending=args.supersede_pending, **options)
                else:
                    finish_nginx_activation(EDGE_DOCKER, outer, EDGE_STATE / "activation.json", deadline,
                                            **options)
            finally:
                os.close(lock)
        return
    require(os.geteuid() == uid, "inner configuration helper requires the dedicated production user")
    from backup_runtime import DEFAULT_CONFIG, load_source, sender_id
    from capture_coordinator import private_directory, reject_unresolved_journals, shared_lock
    source = load_source(DEFAULT_CONFIG, lab=False, allow_unenrolled=True)
    if args.mode == "check-journal":
        # Used by the trusted root helper while it owns the same lock.
        with private_directory(source.paths.journal) as journal:
            reject_unresolved_journals(source.plan(sender_id()), journal, time.monotonic_ns)
        return
    with shared_lock(source.paths.lock), private_directory(source.paths.journal) as journal:
        reject_unresolved_journals(source.plan(sender_id()), journal, time.monotonic_ns)
        rows = source.docker.inventory(deadline)
        state = source.paths.root / "inner-nginx-activation.json"
        if args.mode in {"reload-inner", "finish-inner"}:
            _, root = compose_sums(source.docker.tool, rows, deadline)
            anchor = rows["ingress"][0].id
            inner = lambda: nginx_instance(source.docker.tool, anchor, deadline, root=root)
            options = {"health": lambda: check_inner_health(source.docker.tool, anchor, deadline)}
            if args.mode == "reload-inner":
                reload_and_attest(source.docker.tool, inner, state, deadline,
                                  supersede_pending=args.supersede_pending, **options)
            else:
                finish_nginx_activation(source.docker.tool, inner, state, deadline, **options)
        elif args.mode == "settings":
            print(json.dumps(read_effective_settings(source.docker.tool, rows, deadline),
                             ensure_ascii=True, sort_keys=True, separators=(",", ":")), end="")
        else:
            print(json.dumps(active_checksums(source.docker, rows, state, deadline), sort_keys=True))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except Exception as exc:
        # The only diagnostics that may be logged are controlled constants.
        sys.exit("active configuration: " + (str(exc) if type(exc) is ConfigError else type(exc).__name__))
