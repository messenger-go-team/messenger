#!/usr/bin/env python3
"""Runnable Tiding backup source and independent capture service.

This is destructive to service availability only when explicitly installed with
production pins as the dedicated rootless user. No configuration is shipped
active. The lab entry accepts only purpose-named isolated projects.
"""
from argparse import ArgumentParser
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import socket
import stat
import subprocess
import sys
import time

from backup_job import JobHooks, JobPaths, run_job, utc_now
from capture_coordinator import CapturePlan, private_directory, reject_unresolved_journals, shared_lock, valid_backup_id
import freshness
from production_adapter import PROJECT, DATABASE, USER, DOCKER_EXECUTABLE
from receiver_state import decode_release_manifest
from runtime_capture import (
    CaptureRuntimeError, Docker, INVENTORY, NS, clear_recovered_stage, require, take_snapshot,
)
from source_bundle import build
from source_delivery import AGE_RECIPIENT, encrypt_bundle
from ssh_delivery import control, deliver, load_retained_ciphertext

LIMIT = 32768
RELEASE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
LAB_PROJECT = re.compile(r"tiding-backup-lab-[a-z0-9][a-z0-9-]{0,49}")
LAB_FAULTS = (None, "hang", "capture-corrupt", "write-failure")
PROTOCOL = 1
VPS_COMPLIANCE = "dual-writer-pins-v1"
DEFAULT_CONFIG = "/etc/tiding-backup/source.json"
MODES = ("run", "serve", "socket-connection", "lock")


def unique(rows):
    result = {}
    for key, value in rows:
        require(key not in result, "duplicate configuration or protocol field")
        result[key] = value
    return result


def decode(raw):
    require(0 < len(raw) < LIMIT, "invalid source config or control packet size")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique)


def exact(obj, fields, message):
    require(type(obj) is dict and set(obj) == set(fields), message)


def full_path(value):
    require(type(value) is str and Path(value).is_absolute() and ".." not in Path(value).parts
            and not any(ord(ch) < 32 for ch in value), "expected an absolute, normalized path")
    return Path(value)


def bounded(value, lo, hi, name):
    require(type(value) is int and lo <= value <= hi, f"invalid {name}")
    return value


def private_parent(path):
    with private_directory(path.parent):
        pass


def private_file(path, *, owner, mode_mask):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != owner or st.st_mode & mode_mask:
        os.close(fd)
        raise CaptureRuntimeError("config file has unsafe ownership or permissions")
    return os.fdopen(fd, "rb")


def trusted_path(path, *, directory=False):
    for candidate in (path, *path.parents):
        st = candidate.lstat()
        mode = stat.S_ISDIR if candidate != path or directory else stat.S_ISREG
        require(st.st_uid == 0 and not st.st_mode & 0o022 and mode(st.st_mode), "untrusted production path")


def boot():
    return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()


def sender_id():
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(8)


def error_kind(exc):
    # No raw stderr, URLs, credentials, config or filenames in operator events.
    return str(exc) if type(exc) is CaptureRuntimeError else exc.__class__.__name__


@dataclass(frozen=True)
class Paths:
    root: Path

    @property
    def lock(self): return self.root / "maintenance.lock"

    @property
    def journal(self): return self.root / "recovery"

    @property
    def captures(self): return self.root / "captures"

    @property
    def attempts(self): return self.root / "freshness"

    @property
    def job(self):
        return JobPaths(self.root / "job", self.root / "packaging", self.root / "outbox")

    def initialize(self):
        with private_directory(self.root) as root:
            for path in (self.journal, self.captures, self.attempts,
                         self.job.state, self.job.staging, self.job.outbox):
                try:
                    os.mkdir(path.name, 0o700, dir_fd=root)
                except FileExistsError:
                    pass
                with private_directory(path):
                    pass
            os.fsync(root)


@dataclass(frozen=True)
class Source:
    cfg: dict
    lab: bool
    paths: Paths
    docker: Docker
    socket_path: Path
    restore_tool: Path
    age_cli: Path
    web_root: Path
    manifest_path: Path
    config_files: dict
    ssh_opts: dict

    @property
    def release(self): return self.cfg["release"]

    def verify_release(self, release_id, sha256):
        return control("tiding-backup-verify-release-v1", {
            "release_id": release_id, "release_manifest_sha256": sha256,
        }, **(self.ssh_opts | {"timeout_seconds": self.cfg["control_timeout_seconds"]}))

    def local_metadata(self):
        sums = {}
        for name, path in self.config_files.items():
            owner = path.stat(follow_symlinks=False).st_uid
            require(owner in {0, os.geteuid()}, "untrusted installed configuration owner")
            with private_file(path, owner=owner, mode_mask=0o022) as stream:
                st = os.fstat(stream.fileno())
                require(st.st_size <= 16 * 1024 * 1024, "configuration file exceeds metadata limit")
                sums[name] = hashlib.file_digest(stream, "sha256").hexdigest()
                after = os.fstat(stream.fileno())
                require((after.st_mtime_ns, after.st_size) == (st.st_mtime_ns, st.st_size),
                        "configuration changed during preflight")
        with private_file(self.manifest_path, owner=os.geteuid() if self.lab else 0,
                          mode_mask=0o077 if self.lab else 0o022) as manifest_file:
            raw = manifest_file.read(LIMIT)
        manifest = verify_local_manifest(raw, self.release, self.cfg, sums)
        verify_active_web(self.web_root, manifest["app_sha"], manifest["artifacts"]["web"]["sha256"])
        return ({"app_sha": self.cfg["app_sha"], "config_sha": self.cfg["config_sha"],
                 "config_checksums": sums, "release": self.release}, manifest["schemas"])

    def plan(self, identifier):
        return CapturePlan(
            identifier, boot(), self.docker.project, self.docker.database, self.docker.volume,
            self.paths.journal, self.paths.lock, self.paths.captures / identifier, 2,
            self.cfg["availability_seconds"] * NS, self.cfg["restart_reserve_seconds"] * NS,
        )

    def mirror_attempt(self, state, started_at, updated_at):
        try:
            return control("tiding-backup-attempt-v1", {
                "state": state, "started_at": started_at, "updated_at": updated_at,
            }, **(self.ssh_opts | {"timeout_seconds": 10}))
        except Exception as exc:
            print("receiver attempt state not delivered:", error_kind(exc), file=sys.stderr)
            return False


def verify_local_manifest(raw, release, cfg, actual_config):
    require(len(raw) < LIMIT, "release manifest is oversized")
    manifest = decode_release_manifest(raw, release["id"], release["manifest_sha256"])
    require((manifest["app_sha"], manifest["config_sha"], manifest["images"],
             manifest["config_checksums"]) ==
            (cfg["app_sha"], cfg["config_sha"], cfg["images"], actual_config),
            "active app, Compose/config checksums or image pins do not match archived release")
    return manifest


def verify_active_web(root, app_sha, digest):
    releases = root / "releases"
    activation = root / "current"
    active = activation.resolve(strict=True)
    require(activation.is_symlink() and releases.is_dir() and not releases.is_symlink()
            and active.parent == releases.resolve(strict=True)
            and re.fullmatch(rf"{app_sha}-{digest}(?:~[a-z0-9_]+)?", active.name)
            and (active / "app" / "index.html").is_file(), "active web release is not the archived artifact")
    for marker, expected in (("REVISION", app_sha), ("ARTIFACT_SHA256", "sha256:" + digest)):
        path = active / marker
        owner = path.stat(follow_symlinks=False).st_uid
        require(owner in {0, os.geteuid()}, "untrusted web activation owner")
        with private_file(path, owner=owner, mode_mask=0o022) as stream:
            require(stream.read(128).decode("ascii").strip() == expected, "active web runtime marker changed")



def load_source(path, *, lab):
    uid = os.geteuid()
    require(uid != 0, "source always requires a dedicated non-root Docker user")
    config_path = full_path(path)
    if not lab:
        require(config_path == Path(DEFAULT_CONFIG) and pwd.getpwuid(uid).pw_name == USER,
                "production operates as the pinned dedicated source user")
        trusted_path(config_path)
    with private_file(config_path, owner=uid if lab else 0, mode_mask=0o077 if lab else 0o022) as stream:
        cfg = decode(stream.read(LIMIT))
    exact(cfg, (
        "version", "uid", "machine_id", "runtime_dir", "capture_socket", "project", "database",
        "bridge_subnet", "docker_cli", "docker_socket", "pg_restore", "age_cli", "web_root",
        "app_sha", "config_sha", "config_files", "images", "release", "release_manifest", "ssh", "recipients", "max_capture_bytes", "reserve_free_bytes",
        "archive_timeout_seconds", "transfer_timeout_seconds", "control_timeout_seconds", "availability_seconds",
        "restart_reserve_seconds", "stop_grace_seconds", "retry_max_age_seconds", "maintenance_policy",
    ), "source configuration fields differ from the documented schema")
    require(type(cfg["version"]) is int and cfg["version"] == PROTOCOL and type(cfg["uid"]) is int
            and cfg["uid"] == uid and cfg["machine_id"] ==
            Path("/etc/machine-id").read_text(encoding="ascii").strip(), "source identity pin differs")
    require(cfg["maintenance_policy"] == VPS_COMPLIANCE,
            "shared writer and deployment maintenance convention is not approved")
    project, database = cfg["project"], cfg["database"]
    require(type(project) is str and type(database) is str and
            ((LAB_PROJECT.fullmatch(project) and re.fullmatch(r"tiding_lab_[a-z0-9_]{1,39}", database))
             if lab else (project, database) == (PROJECT, DATABASE)), "invalid capture target")
    require(all(type(cfg[field]) is str and HEX40.fullmatch(cfg[field])
                for field in ("app_sha", "config_sha")), "release digests must be full app and config SHA values")
    exact(cfg["release"], ("id", "manifest_sha256"), "missing immutable release reference")
    require(type(cfg["release"]["id"]) is str and RELEASE_ID.fullmatch(cfg["release"]["id"])
            and type(cfg["release"]["manifest_sha256"]) is str
            and HEX64.fullmatch(cfg["release"]["manifest_sha256"]), "invalid immutable release reference")
    exact(cfg["images"], INVENTORY, "wrong release image inventory")
    require(all(type(img) is str and re.fullmatch(r"sha256:[0-9a-f]{64}", img)
                for img in cfg["images"].values()), "images require full Docker content IDs")
    network = ipaddress.IPv4Network(cfg["bridge_subnet"])
    require(any(network.subnet_of(ipaddress.IPv4Network(v)) for v in
                ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")), "capture network is not private")
    size = bounded(cfg["max_capture_bytes"], 1, 2**40, "capture size")
    bounded(cfg["reserve_free_bytes"], 1, 2**43, "free-space reserve")
    bounded(cfg["archive_timeout_seconds"], 1, 3600, "archive timeout")
    bounded(cfg["transfer_timeout_seconds"], 1, 3600, "transfer timeout")
    bounded(cfg["control_timeout_seconds"], 1, 600, "receiver verification timeout")
    cap = bounded(cfg["availability_seconds"], 5 if lab else 20, 120, "availability budget")
    reserve = bounded(cfg["restart_reserve_seconds"], 2, cap - 2, "restart reserve")
    bounded(cfg["stop_grace_seconds"], 1, min(15, cap - reserve - 1), "stop grace")
    bounded(cfg["retry_max_age_seconds"], 1, 12 * 60 * 60, "pending retry maximum age")
    paths = Paths(full_path(cfg["runtime_dir"]))
    capture_socket = full_path(cfg["capture_socket"])
    cli, sock = (full_path(cfg[key]) for key in ("docker_cli", "docker_socket"))
    restore = full_path(cfg["pg_restore"])
    age = full_path(cfg["age_cli"])
    web = full_path(cfg["web_root"])
    manifest_path = full_path(cfg["release_manifest"])
    if lab:
        # Lab data and both sockets have to belong to the same private sandbox.
        for private in (paths.root, capture_socket.parent, sock.parent, age, web, manifest_path):
            require(private.is_relative_to(config_path.parent), "lab paths escape their private sandbox")
        private_parent(config_path)
    else:
        require(paths.root == Path("/var/lib/tiding-backup/source") and
                capture_socket == Path("/run/tiding-backup/capture.sock") and
                cli == Path(DOCKER_EXECUTABLE) and sock == Path(f"/run/user/{uid}/docker.sock") and
                age == Path("/usr/bin/age") and web == Path("/var/lib/messenger/acme/production-web"),
                "production source paths must match their provisioned pins")
        trusted_path(cli)
        trusted_path(restore)
        trusted_path(age)
        trusted_path(manifest_path)
    docker_sock = sock.lstat()
    require(stat.S_ISSOCK(docker_sock.st_mode) and docker_sock.st_uid == uid
            and docker_sock.st_mode & 0o027 == 0, "unsafe Docker socket mode or owner")
    with private_directory(sock.parent):
        pass
    entries = cfg["config_files"]
    require(type(entries) is dict and 1 <= len(entries) <= 128, "invalid config file inventory")
    config_files = {}
    for name, file in entries.items():
        path = full_path(file)
        require(re.fullmatch(r"[a-zA-Z0-9_./-]{1,200}", name) is not None
                and all(part not in (".", "..") for part in Path(name).parts)
                and not name.startswith("/") and not re.search(r"secret|private|\.env|\.key|keyring",
                        name + " " + str(path), re.IGNORECASE), "only nonsecret config material may be captured")
        config_files[name] = path
    exact(cfg["ssh"], ("host", "user", "port", "identity", "known_hosts"), "invalid SSH option fields")
    ssh_opts = cfg["ssh"] | {
        "identity": full_path(cfg["ssh"]["identity"]),
        "known_hosts": full_path(cfg["ssh"]["known_hosts"]),
        "timeout_seconds": cfg["transfer_timeout_seconds"],
        "executable": "/usr/bin/ssh",
    }
    require(type(cfg["recipients"]) is list and len(cfg["recipients"]) == 2
            and all(type(value) is str and AGE_RECIPIENT.fullmatch(value) for value in cfg["recipients"])
            and cfg["recipients"][0] != cfg["recipients"][1], "two independent public age recipients are required")
    paths.initialize()
    docker = Docker(cli, sock, project, database, project + "_default",
                    project + "_attachments_data", network, size)
    return Source(cfg, lab, paths, docker, capture_socket, restore, age, web, manifest_path,
                  config_files, ssh_opts)


def send_packet(peer, packet):
    raw = json.dumps(packet, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode("ascii")
    require(len(raw) < LIMIT and peer.send(raw) == len(raw), "incomplete capture protocol write")


def read_packet(peer):
    return decode(peer.recv(LIMIT))


def source_peer(peer, *, client_to_systemd=False):
    import struct
    _pid, uid, _gid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    # On a system-level Accept=yes socket, Unix credentials for the client
    # describe PID 1 that originally called listen(), not the User= service
    # which inherits its accepted fd. Server-side checks remain dedicated UID.
    require(uid == os.geteuid() or (client_to_systemd and uid == 0),
            "capture socket peer is outside the provisioned trust boundary")


def handle(peer, source):
    identifier = None
    started_at = None
    try:
        peer.settimeout(8)
        source_peer(peer)
        req = read_packet(peer)
        exact(req, ("version", "operation", "started_at", "fault"), "unknown capture operation")
        require(type(req["version"]) is int and req["version"] == PROTOCOL and req["operation"] == "capture",
                "unknown capture protocol")
        started_at = req["started_at"]
        require(freshness.canonical_timestamp(freshness.parse_timestamp(started_at)) == started_at,
                "invalid attempt instant")
        require(req["fault"] in (LAB_FAULTS if source.lab else (None,)), "lab fault not authorized")
        identifier = sender_id()
        plan = source.plan(identifier)
        snapshot = take_snapshot(
            source.docker, plan, source.local_metadata, source.cfg["images"],
            min_free=source.cfg["reserve_free_bytes"], grace=source.cfg["stop_grace_seconds"],
            peer=peer, fault=req["fault"], restore_tool=source.restore_tool,
            preflight_release=lambda: source.verify_release(source.release["id"], source.release["manifest_sha256"]),
            deadline_notice=lambda: source.mirror_attempt("failed", started_at, utc_now()),
        )
        send_packet(peer, {"ok": True, **snapshot.wire()})
        return True
    except Exception as exc:
        # Active capture on the independent service returns writers before
        # propagating ordinary errors. If that is not proven the journal stays
        # nonterminal and blocks all future attempts/maintenance.
        print("capture failed:", error_kind(exc), file=sys.stderr)
        if started_at is not None:
            source.mirror_attempt("failed", started_at, utc_now())
        try:
            send_packet(peer, {"ok": False})
        except (OSError, CaptureRuntimeError):
            if identifier is not None:
                try:
                    clear_recovered_stage(source.paths.captures, source.paths.journal, identifier)
                except Exception:
                    pass  # do not clean unresolved recovery state
        return False


class CaptureRequest:
    """Only asks for a capture; production mutation never runs in this cgroup."""

    def __init__(self, source, started_at, fault):
        self.source = source
        self.started_at, self.fault = started_at, fault
        self.result = None

    def request(self):
        require(self.started_at is not None, "source attempt has no authoritative timestamp")
        st = self.source.socket_path.lstat()
        require(st.st_uid == os.geteuid() and stat.S_ISSOCK(st.st_mode) and not st.st_mode & 0o077,
                "capture service socket is not private")
        if not self.source.lab:
            trusted_path(self.source.socket_path.parent, directory=True)
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as peer:
            peer.settimeout(self.source.cfg["control_timeout_seconds"] + 220)
            peer.connect(str(self.source.socket_path))
            source_peer(peer, client_to_systemd=not self.source.lab)
            send_packet(peer, {"version": PROTOCOL, "operation": "capture",
                               "started_at": self.started_at, "fault": self.fault})
            response = read_packet(peer)
        require(type(response) is dict and response.get("ok") is True and set(response) ==
                {"ok", "stage_id", "backup_id", "snapshot_at", "metadata"}, "independent capture failed")
        require(valid_backup_id(response["stage_id"]), "invalid capture stage returned by watchdog")
        from capture_coordinator import StagedPair
        stage = self.source.paths.captures / response["stage_id"]
        self.result = response
        return StagedPair(stage / "postgres.dump", stage / "attachments.tar.gz",
                          response["backup_id"], response["snapshot_at"])

    def metadata(self, _pair):
        return self.result["metadata"]

    def cleanup(self, pair):
        if self.result is not None and pair.backup_id == self.result["backup_id"]:
            clear_recovered_stage(self.source.paths.captures, self.source.paths.journal, self.result["stage_id"])


def run_source(source, pre_migration, fault):
    # The source job's durable start hook is the single timestamp authority.
    # A clock tick between constructing the request and acquiring the job lock
    # must not invalidate the only watchdog failure event after caller loss.
    capture = CaptureRequest(source, None, fault)
    max_tar = 2 * source.cfg["max_capture_bytes"] + 1024 * 1024
    crypto_timeout = source.cfg["archive_timeout_seconds"]
    def attempt(*, state, started_at, updated_at):
        if state == "started":
            capture.started_at = started_at
        result = freshness.record_attempt(source.paths.attempts, state=state,
                                          started_at=started_at, updated_at=updated_at)
        # Remote failure telemetry is best-effort and does not poison local
        # journal authority or stop a fresh snapshot after old retry exhaustion.
        source.mirror_attempt(state, started_at, updated_at)
        return result

    def finalize(*, pre_migration=False, **fields):
        return control("tiding-backup-finalize-v1", fields | {"pre_migration": pre_migration}, **(source.ssh_opts | {"timeout_seconds": source.cfg["control_timeout_seconds"]}))

    def superseded(**fields):
        return control("tiding-backup-is-superseded-v1", fields,
                       **(source.ssh_opts | {"timeout_seconds": source.cfg["control_timeout_seconds"]}))

    def seal(tar, outbox, identifier):
        return encrypt_bundle(tar, outbox, backup_id=identifier, recipients=source.cfg["recipients"],
                              max_plaintext_bytes=max_tar, max_ciphertext_bytes=max_tar + 1024 * 1024,
                              timeout_seconds=crypto_timeout, executable=str(source.age_cli))

    hooks = JobHooks(
        capture.request, capture.metadata, source.verify_release,
        partial(build, pg_restore=str(source.restore_tool), validation_timeout_seconds=crypto_timeout),
        seal,
        lambda path, identifier, size, digest: load_retained_ciphertext(
            path, backup_id=identifier, size_bytes=size, sha256=digest, max_bytes=max_tar + 1024 * 1024,
        ),
        lambda ciphertext: deliver(ciphertext, **source.ssh_opts),
        finalize, superseded, attempt, cleanup_capture=capture.cleanup,
    )
    result = run_job(source.paths.job, hooks, now=utc_now, pre_migration=pre_migration,
                     retry_max_age_seconds=source.cfg["retry_max_age_seconds"])
    if pre_migration:
        require(capture.result is not None and result.disposition == "accepted"
                and result.point.backup_id == capture.result["backup_id"] and result.point.pre_migration,
                "no fresh pre-migration point; finish the pending retry and run again before migrating")
    print(json.dumps({"disposition": result.disposition, "backup_id": result.point.backup_id,
                      "snapshot_at": result.point.snapshot_at}, sort_keys=True))
    return 0


def serve_lab(source):
    require(source.lab, "ordinary capture socket must use its independent systemd service")
    with private_directory(source.socket_path.parent):
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
            listener.bind(str(source.socket_path))
            os.chmod(source.socket_path, 0o600)
            listener.listen(8)
            try:
                while True:
                    peer, _ = listener.accept()
                    with peer:
                        handle(peer, source)
            finally:
                source.socket_path.unlink(missing_ok=True)
    return 0


def maintenance(source, command):
    require(command and Path(command[0]).is_absolute(), "maintenance command must use an absolute executable")
    with shared_lock(source.paths.lock) as lock_fd, private_directory(source.paths.journal) as journal:
        reject_unresolved_journals(source.plan(sender_id()), journal, time.monotonic_ns)
        # Child inherits the locked fd; killing the wrapper does not leave a
        # concurrent deployment and capture if the child is still operating.
        return subprocess.run(command, pass_fds=(lock_fd,), check=False).returncode


def main():
    parser = ArgumentParser()
    parser.add_argument("mode", choices=MODES)
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    parser.add_argument("--lab", action="store_true")
    parser.add_argument("--pre-migration", action="store_true")
    parser.add_argument("--lab-fault", choices=LAB_FAULTS[1:])
    flags, extra = parser.parse_known_args()
    require((flags.mode == "lock" or not extra) and (flags.lab or flags.lab_fault is None)
            and (flags.mode == "run" or not (flags.pre_migration or flags.lab_fault)),
            "unexpected backup runtime options")
    source = load_source(flags.config, lab=flags.lab)
    if flags.mode == "run":
        return run_source(source, flags.pre_migration, flags.lab_fault)
    if flags.mode == "serve":
        return serve_lab(source)
    if flags.mode == "socket-connection":
        require(not flags.lab, "lab uses its isolated listener")
        with socket.socket(fileno=os.dup(0)) as peer:
            return 0 if handle(peer, source) else 1
    return maintenance(source, extra[1:] if extra and extra[0] == "--" else extra)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("backup source failed:", error_kind(exc), file=sys.stderr)
        raise SystemExit(1) from None
