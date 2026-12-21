"""Independent, bounded capture owner for the Tiding backup source.

Only this process may issue writer STOP/START. The source job talks to it over
a private Unix socket; loss of that caller cannot kill Docker CLI work or
release the deployment lock. No start is issued after an ambiguous STOP.
"""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import secrets
import select
import selectors
import socket
import stat
import subprocess
import time
import threading

from capture_coordinator import (
    CaptureError, CapturePlan, Container, RecoveryRecord, TERMINAL_PHASES,
    mark_phase, private_directory, read_journal_entry, reject_unresolved_journals,
    shared_lock, validate_plan, valid_backup_id,
)
from production_adapter import CONTAINER_FORMAT, VOLUME_FORMAT, FULL_ID, IMAGE_ID, parse_container_inspect, parse_volume_inspect


NS = 1_000_000_000
WRITERS = {"auth": 1, "history": 1, "chat": 2}
INVENTORY = WRITERS | {"postgres": 1, "redis": 1, "ingress": 1}
ATTACHMENTS_PATH = "/var/lib/messenger/attachments"
SETTLED = b"tiding-capture-command-completed\n"
POSTGRES_INFO = (
    "SELECT current_database(),split_part(current_setting('server_version'),' ',1),"
    "a.version,a.dirty,h.version,h.dirty FROM public.auth_schema_migrations a "
    "CROSS JOIN public.history_schema_migrations h"
)
POSTGRES_CONNECTIONS = (
    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() "
    "AND backend_type='client backend' AND pid<>pg_backend_pid()"
)
DUMP_SCRIPT = (
    'test "$POSTGRES_DB" = "$1" && test "$POSTGRES_USER" = postgres || exit 78; '
    'status=0; timeout -k 2 "$2" pg_dump -Fc -U postgres -d "$1" 2>/dev/null || status=$?; '
    "printf 'tiding-capture-command-completed\\n' >&2; exit \"$status\""
)
ARCHIVE_SCRIPT = (
    'status=0; timeout -k 2 "$1" tar -C /files -czf - . 2>/dev/null || status=$?; '
    "printf 'tiding-capture-command-completed\\n' >&2; exit \"$status\""
)
LAB_HANG_SCRIPT = (
    "status=0; timeout -k 2 \"$1\" sleep 3600 2>/dev/null || status=$?; "
    "printf 'tiding-capture-command-completed\\n' >&2; exit \"$status\""
)
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "LANG": "C", "DOCKER_CONFIG": "/dev/null"}


class CaptureRuntimeError(CaptureError):
    pass


def require(condition, message):
    if not condition:
        raise CaptureRuntimeError(message)


def left(deadline):
    remaining = (deadline - time.monotonic_ns()) / NS
    require(remaining > 0, "capture operation deadline expired")
    return remaining


def utc():
    return datetime.now(timezone.utc)


def peer_lost(peer):
    if peer is None:
        return False
    return bool(select.select([peer], [], [], 0)[0])


def checked_count(rows, expected, message):
    require(Counter(row.service for row in rows) == expected
            and len({row.id for row in rows}) == len(rows), message)


def new_output(path):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    return os.fdopen(fd, "wb", buffering=0)


@dataclass(frozen=True)
class Snapshot:
    stage_id: str
    backup_id: str
    snapshot_at: str
    metadata: dict

    def wire(self):
        return vars(self)


class Docker:
    """Fixed local Docker CLI. A positive CLI reply is required for mutations."""

    def __init__(self, path, sock, project, database, network, volume, target_subnet, max_capture_bytes):
        self.tool = (str(path), "--host", "unix://" + str(sock))
        self.project, self.database, self.network, self.volume = project, database, network, volume
        self.subnet = ipaddress.IPv4Network(target_subnet)
        self.max_capture_bytes = max_capture_bytes

    def read(self, *args, deadline):
        result = subprocess.run(
            (*self.tool, *args), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=min(left(deadline), 5), check=False,
        )
        require(result.returncode == 0 and len(result.stdout) <= 128 * 1024,
                "pinned Docker read could not be verified")
        return result.stdout.decode("utf-8").strip()

    def inspect(self, ids, deadline):
        require(bool(ids) and all(FULL_ID.fullmatch(item) for item in ids), "invalid scoped container IDs")
        template = CONTAINER_FORMAT.replace('"messenger-production_default"', json.dumps(self.network))
        return parse_container_inspect(
            self.read("container", "inspect", "--format", template, *ids, deadline=deadline), ids,
        )

    def inventory(self, deadline):
        ids = tuple(self.read("container", "ls", "--all", "--quiet", "--no-trunc", "--filter",
                              f"label=com.docker.compose.project={self.project}", deadline=deadline).split())
        require(len(ids) == sum(INVENTORY.values()), "unexpected project container count")
        rows = self.inspect(ids, deadline)
        checked_count(rows, INVENTORY, "unexpected project compose inventory")
        require(all(row.project == self.project and IMAGE_ID.fullmatch(row.image) for row in rows),
                "container is not pinned to the target project")
        return {s: tuple(row for row in rows if row.service == s) for s in INVENTORY}

    def address(self, row):
        ip = ipaddress.IPv4Address(row.default_ip)
        require(ip in self.subnet and ip not in (self.subnet.network_address, self.subnet.broadcast_address),
                "readiness target does not belong to the pinned network")
        return str(ip)

    def verify_resources(self, rows, deadline):
        volume = parse_volume_inspect(self.read("volume", "inspect", "--format", VOLUME_FORMAT,
                                                self.volume, deadline=deadline))
        require((volume.name, volume.project, volume.compose_volume) ==
                (self.volume, self.project, "attachments_data"), "unexpected attachments volume identity")
        history = rows["history"][0]
        matches = [m for m in history.mounts if m.name == self.volume or m.destination == ATTACHMENTS_PATH]
        require(len(matches) == 1 and (matches[0].type, matches[0].name, matches[0].destination,
                                       matches[0].read_write) ==
                ("volume", self.volume, ATTACHMENTS_PATH, True), "unexpected History attachment mount")
        mounts = self.read("container", "ls", "--all", "--no-trunc", "--quiet", "--filter",
                           f"volume={self.volume}", deadline=deadline).split()
        require(mounts == [history.id], "attachments volume is not exclusively attached to History")
        private = self.read("container", "inspect", "--format", "{{json .HostConfig.PortBindings}}",
                            rows["postgres"][0].id, deadline=deadline)
        require(json.loads(private) in ({}, None), "PostgreSQL must not publish host ports")
        wanted_network_ids = {row.id for name, items in rows.items() if name != "redis" for row in items}
        network_peers = self.read("network", "inspect", "--format", "{{json .Containers}}",
                                  self.network, deadline=deadline)
        require(set(json.loads(network_peers)) == wanted_network_ids,
                "unknown client is currently attached to the database network")

    def pg(self, postgres, query, deadline):
        return self.read("exec", postgres.id, "psql", "-XAt", "-F", "|", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", self.database, "-c", query, deadline=deadline)

    def prove_ready(self, original, ingress, deadline):
        exact = (*original, ingress)
        ids = tuple(item.id for item in exact)
        while time.monotonic_ns() < deadline:
            try:
                current = {row.id: row for row in self.inspect(ids, deadline)}
                require(len({self.address(row) for row in current.values()}) == len(exact),
                        "readiness IPs are not unique")
                require(all(
                    current[old.id].project == self.project
                    and current[old.id].image == old.image
                    and current[old.id].service == old.service
                    and current[old.id].status == "running" for old in exact
                ), "original writers are not running")

                def probe(old):
                    target = self.address(current[old.id])
                    self.read("exec", ingress.id, "wget", "-q", "-T", "2", "-O", "/dev/null",
                              f"http://{target}:8080/readyz", deadline=deadline)

                with ThreadPoolExecutor(max_workers=len(original)) as pool:
                    tuple(pool.map(probe, original))
                after = {row.id: row for row in self.inspect(ids, deadline)}
                if after == current:
                    return time.monotonic_ns()
            except (CaptureRuntimeError, ValueError, subprocess.SubprocessError, OSError):
                pass
            remaining = (deadline - time.monotonic_ns()) / NS
            if remaining > 0:
                time.sleep(min(0.15, remaining))
        raise CaptureRuntimeError("not all original writers returned to readiness")

    def transition(self, argv_rows, deadline):
        """One process per exact target. On timeout, report ambiguous, never retry."""
        def run(argv):
            try:
                return subprocess.run(
                    (*self.tool, *argv), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=left(deadline),
                    check=False,
                ).returncode == 0
            except (CaptureRuntimeError, OSError, subprocess.SubprocessError):
                return False
        with ThreadPoolExecutor(max_workers=len(argv_rows)) as pool:
            return all(tuple(pool.map(run, argv_rows)))

    def stop(self, rows, *, grace, deadline):
        return self.transition([("stop", "--time", str(grace), row.id) for row in rows], deadline)

    def start(self, rows, *, deadline):
        return self.transition([("start", row.id) for row in rows], deadline)

    def capture(self, postgres, stage, plan, cutoff, settle_deadline, peer, fault=None):
        """Run bounded readers and require completion from the in-container wrappers.

        A timeout/disconnect is not positive settlement. The caller must not
        resume writer containers when any reader's terminal state is ambiguous.
        """
        remaining = math.floor(left(cutoff)) - 3
        if remaining < 1:
            return (True, False)
        label = "tiding-backup-" + plan.backup_id.lower()
        corpus = (
            (stage / "postgres.dump", ("exec", postgres.id, "/bin/sh", "-ec", DUMP_SCRIPT,
                                      "dump", self.database, str(remaining))),
            (stage / "attachments.tar.gz", ("run", "--rm", "--pull=never", "--name", label,
                                           "--network=none", "--read-only",
                                           "--mount", f"type=volume,source={self.volume},target=/files,readonly,volume-nocopy",
                                           "--entrypoint", "/bin/sh", postgres.image,
                                           "-ec", ARCHIVE_SCRIPT, "archive", str(remaining))),
        )
        if fault == "hang":
            # A real in-container reader hangs until its independent process
            # deadline. A synthetic delayed return cannot verify that path.
            corpus = ((corpus[0][0], ("exec", postgres.id, "/bin/sh", "-ec",
                                     LAB_HANG_SCRIPT, "hang", str(remaining))), corpus[1])
        corrupt = fault == "capture-corrupt"

        def read_payload(spec):
            path, argv = spec
            if time.monotonic_ns() >= cutoff or peer_lost(peer):
                return (True, False)  # command positively never issued by this worker
            try:
                output = (open("/dev/full", "wb", buffering=0)
                          if fault == "write-failure" and path.name == "postgres.dump" else new_output(path))
            except OSError:
                return (True, False)  # positive nondispatch: Docker was never launched
            settled = False
            try:
                # The CLI consumes the engine response independently of the
                # capture filesystem. On ENOSPC, EIO or size limit, drain and
                # verify terminal settlement rather than killing the reader.
                with output, subprocess.Popen(
                    (*self.tool, *argv), cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                ) as proc:
                    hard_timeout = False
                    saved = True
                    count = 0
                    status_tail = b""
                    with selectors.DefaultSelector() as selector:
                        selector.register(proc.stdout, selectors.EVENT_READ, "data")
                        selector.register(proc.stderr, selectors.EVENT_READ, "status")
                        while selector.get_map():
                            remaining = (settle_deadline - time.monotonic_ns()) / NS
                            if remaining <= 0:
                                proc.kill()
                                hard_timeout = True
                                break
                            for key, _ in selector.select(min(remaining, 0.1)):
                                chunk = os.read(key.fileobj.fileno(), 65536)
                                if not chunk:
                                    selector.unregister(key.fileobj)
                                elif key.data == "status":
                                    status_tail = (status_tail + chunk)[-len(SETTLED):]
                                elif saved:
                                    count += len(chunk)
                                    saved = (count <= self.max_capture_bytes
                                             and time.monotonic_ns() < cutoff and not peer_lost(peer))
                                    if saved:
                                        try:
                                            saved = output.write(chunk) == len(chunk)
                                        except OSError:
                                            saved = False
                    wait_left = max(0.01, (settle_deadline - time.monotonic_ns()) / NS)
                    try:
                        code = proc.wait(timeout=wait_left)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                        return (False, False)
                    settled = not hard_timeout and status_tail == SETTLED
                    if settled and code == 0 and saved and count > 0:
                        try:
                            output.flush()
                            os.fsync(output.fileno())
                        except OSError:
                            return (True, False)
                        return (True, True)
                    # Do not let a buffered output close after ENOSPC
                    # override a previously obtained positive daemon receipt.
                    return (settled, False)
            except (CaptureRuntimeError, OSError, subprocess.SubprocessError):
                return (settled, False)
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = tuple(pool.map(read_payload, corpus))
        settled = all(state for state, _ in outcomes)
        valid = all(ok for _, ok in outcomes)
        if corrupt and settled and valid:
            with (stage / "postgres.dump").open("r+b") as output:
                output.truncate(20)
        return (settled, valid)


def remove_stage(stage):
    """Only direct children of the owned stage, never traverse links."""
    with private_directory(stage) as directory:
        for name in os.listdir(directory):
            require(name in {"postgres.dump", "attachments.tar.gz"}, "unexpected capture stage entry")
            st = os.stat(name, dir_fd=directory, follow_symlinks=False)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid(), "unexpected capture stage object")
            os.unlink(name, dir_fd=directory)
        os.fsync(directory)
    stage.rmdir()


def clear_recovered_stage(root, state_dir, stage_id):
    require(valid_backup_id(stage_id), "invalid capture stage identity")
    stage = root / stage_id
    with private_directory(state_dir) as directory:
        record = read_journal_entry(directory, state_dir / f"{stage_id}.json")
    require(record["phase"] in TERMINAL_PHASES and record["staging_dir"] == str(stage),
            "capture stage is not known to be quiescent")
    if stage.exists():
        remove_stage(stage)


def prune_recovered_stages(root, state_dir):
    with private_directory(root) as directory:
        due = tuple(name for name in os.listdir(directory) if valid_backup_id(name))
    for stage_id in due:
        try:
            clear_recovered_stage(root, state_dir, stage_id)
        except CaptureError:
            require(not (state_dir / f"{stage_id}.json").exists(), "stage has unconfirmed journal")
            # mkdir can succeed just before the process dies and before its
            # first journal fsync. No mutating operation can precede that.
            with private_directory(root / stage_id) as stage:
                require(not os.listdir(stage), "nonempty capture has no durable journal")
            (root / stage_id).rmdir()


def take_snapshot(docker, plan: CapturePlan, load_metadata, pinned_images, *, min_free, grace, peer,
                  preflight_release, deadline_notice, restore_tool, fault=None):
    """Run in the independent capture service, which owns mutations and the lock."""
    validate_plan(plan)
    with shared_lock(plan.shared_lock), private_directory(plan.state_dir) as journal:
        reject_unresolved_journals(plan, journal, time.monotonic_ns)
        require(plan.staging_dir.parent.is_dir(), "capture stage root is missing")
        prune_recovered_stages(plan.staging_dir.parent, plan.state_dir)
        require(not peer_lost(peer), "backup source disconnected before preflight")
        require(preflight_release() is True, "verified release is not available on receiver")
        require(not peer_lost(peer), "backup source disconnected during release verification")
        prepared_by = time.monotonic_ns() + 30 * NS
        metadata, expected_schemas = load_metadata()
        rows = docker.inventory(prepared_by)
        require(all(row.status == "running" and row.image == pinned_images[name]
                    for name, items in rows.items() for row in items), "running images differ from the approved release")
        docker.verify_resources(rows, prepared_by)
        for service in WRITERS:
            revision = docker.read("image", "inspect", "--format",
                                   '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                                   pinned_images[service], deadline=prepared_by)
            require(revision == metadata["app_sha"], "running image revision does not match app release")
        postgres, ingress = rows["postgres"][0], rows["ingress"][0]
        authors = tuple(row for name in WRITERS for row in rows[name])
        db = docker.pg(postgres, POSTGRES_INFO, prepared_by).split("|")
        require(len(db) == 6 and db[0] == plan.database and db[3] == db[5] == "f"
                and re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,3}", db[1])
                and all(part.isdecimal() and 0 < int(part) <= 999999 for part in (db[2], db[4])),
                "database name, version or migration state is unverified")
        require(expected_schemas == {"auth": int(db[2]), "history": int(db[4])},
                "running migration versions differ from archived release and grants")
        version = subprocess.run((str(restore_tool), "--version"), stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 timeout=min(5, left(prepared_by)), check=True, env=ENV).stdout.decode("ascii")
        match = re.search(r"pg_restore \(PostgreSQL\) ([0-9]+)", version)
        require(match is not None and match[1] == db[1].split(".")[0],
                "pg_restore is not the pinned PostgreSQL major version")
        disk = os.statvfs(plan.staging_dir.parent)
        require(disk.f_bavail * disk.f_frsize >= min_free + 6 * docker.max_capture_bytes + 2 * 1024 * 1024
                and disk.f_favail >= 8, "capture free-space check failed")
        docker.prove_ready(authors, ingress, prepared_by)
        require(not peer_lost(peer), "backup source disconnected before stop")
        plan.staging_dir.mkdir(mode=0o700)
        started = time.monotonic_ns()
        record = RecoveryRecord(plan.backup_id, plan.boot_id, plan.project,
                                tuple(Container(row.id, row.service) for row in authors),
                                plan.state_dir / f"{plan.backup_id}.json", plan.shared_lock,
                                plan.staging_dir, started, started + plan.budget_ns - plan.restart_reserve_ns,
                                started + plan.budget_ns)
        cutoff, budget = record.capture_deadline_ns, record.recovery_deadline_ns
        settle_deadline = budget + 30 * NS
        stop_settled = False
        readers_settled = True
        pair_ok = False
        authorized = False
        alarm = None
        try:
            # Fsync the scope before the first daemon mutation.
            mark_phase(journal, record, "armed", initial=True)
            require(time.monotonic_ns() < cutoff and not peer_lost(peer), "source lost before STOP")
            mark_phase(journal, record, "stopping")
            alarm = threading.Timer(max(0, (budget - time.monotonic_ns()) / NS), deadline_notice)
            alarm.daemon = True
            alarm.start()
            stop_settled = docker.stop(authors, grace=grace, deadline=settle_deadline)
            require(stop_settled, "unconfirmed daemon STOP; no automatic START")
            observed = {row.id: row for row in docker.inspect(tuple(row.id for row in authors), budget)}
            require(all(observed[row.id].status == "exited" and observed[row.id].image == row.image
                        and observed[row.id].service == row.service and observed[row.id].project == plan.project
                        for row in authors), "original writers not proven stopped")
            require(time.monotonic_ns() < cutoff and not peer_lost(peer), "source lost during STOP")
            require(docker.pg(postgres, POSTGRES_CONNECTIONS, cutoff) == "0",
                    "unexpected live PostgreSQL client after writer stop")
            point = utc()
            snapshot_at = point.strftime("%Y-%m-%dT%H:%M:%SZ")
            backup_id = f"{point:%Y%m%dT%H%M%SZ}-{plan.backup_id.split('-')[-1]}"
            mark_phase(journal, record, "capturing", snapshot_at=snapshot_at)
            readers_settled = False  # an unexpected exception is not proof of reader exit
            readers_settled, pair_ok = docker.capture(postgres, plan.staging_dir, plan, cutoff,
                                                      settle_deadline, peer, fault)
            pair_ok = pair_ok and time.monotonic_ns() < cutoff and not peer_lost(peer)
        finally:
            # The independent owner continues even after losing its caller.
            try:
                if stop_settled and readers_settled:
                    journal_ok = True
                    try:
                        mark_phase(journal, record, "recovering")
                    except OSError:
                        journal_ok = False  # failure to record must not prevent a safe START
                    require(docker.start(authors, deadline=settle_deadline), "return from Docker START unconfirmed")
                    ready = docker.prove_ready(authors, ingress, settle_deadline)
                    authorized = journal_ok and pair_ok and ready < budget and not peer_lost(peer)
                    if alarm is not None and ready < budget:
                        alarm.cancel()
                    phase = "confirmed" if authorized else (
                        "watchdog_restored" if ready < budget else "watchdog_restored_late"
                    )
                    mark_phase(journal, record, phase, capture_ok=authorized, ready_ns=ready)
                if not authorized:
                    # Only a quiescent stage is safe to remove. A durable nonterminal
                    # journal deliberately fences subsequent maintenance and capture.
                    terminal = None
                    if record.state_file.exists():
                        terminal = read_journal_entry(journal, record.state_file)["phase"]
                    if terminal == "armed":
                        mark_phase(journal, record, "watchdog_untouched")
                        terminal = "watchdog_untouched"
                    if terminal in TERMINAL_PHASES or terminal is None:
                        remove_stage(plan.staging_dir)
            finally:
                # Uncertain or late recovery is also reported by the socket
                # service even when scheduling jitter prevented alarm dispatch.
                if alarm is not None and time.monotonic_ns() < budget:
                    alarm.cancel()
        require(authorized, "capture did not produce an authorized point")
        return Snapshot(plan.backup_id, backup_id, snapshot_at, metadata | {
            "backup_id": backup_id, "snapshot_at": snapshot_at,
            "runtime": {"postgres_version": db[1], "auth_schema": int(db[2]), "history_schema": int(db[4]),
                        "component_shas": {name: metadata["app_sha"] for name in ("auth", "history", "web")}
                        | {"chat": [metadata["app_sha"]] * 2}},
        })
