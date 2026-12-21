"""Pure production capture command planning. There is deliberately no runner.

Callers must authenticate scoped preflight readings and use an independently
supervised, signed-off operation worker before executing any planned command.
In particular, Docker CLI timeout/disconnect is not daemon operation settlement.
"""

from collections import Counter
from dataclasses import dataclass
import ipaddress
import json
import re
import stat
from typing import Callable

from capture_coordinator import CapturePlan, Container, PreflightReport


DOCKER_EXECUTABLE = "/opt/messenger-production-rootless/bin/docker"
PROJECT = "messenger-production"
DATABASE = "messenger_production"
VOLUME = PROJECT + "_attachments_data"
NET = PROJECT + "_default"
USER = PROJECT
MOUNT_DEST = "/var/lib/messenger/attachments"
FULL_ID = re.compile(r"[0-9a-f]{64}")
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}")
BOOT_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
MACHINE_ID = re.compile(r"[0-9a-f]{32}")
OP_ID = re.compile(r"[0-9a-f]{32}")
MAX_INSPECT_BYTES = 128 * 1024
# No unfiltered docker inspect, environment, passwords or host mount sources.
CONTAINER_FORMAT = (
    '{{json .Id}} {{json (index .Config.Labels "com.docker.compose.project")}} '
    '{{json (index .Config.Labels "com.docker.compose.service")}} '
    '{{json .Image}} {{json .State.Status}} '
    '{{with index .NetworkSettings.Networks "messenger-production_default"}}'
    '{{json .IPAddress}}{{else}}null{{end}} '
    # Docker CLI uses missingkey=error and a bind mount has no Name.
    # Preserve the fixed field count without exposing a host bind source.
    '{{range .Mounts}}{{json .Type}} '
    '{{if eq .Type "volume"}}{{json .Name}}{{else}}""{{end}} '
    '{{json .Destination}} {{json .RW}} {{end}}'
)
VOLUME_FORMAT = '{{json .Name}} {{json (index .Labels "com.docker.compose.project")}} {{json (index .Labels "com.docker.compose.volume")}}'
# Literal shell only in the pinned DB container, with no interpolation by sender.
PG_DUMP_SCRIPT = (
    'test "$POSTGRES_DB" = messenger_production; test "$POSTGRES_USER" = postgres; '
    'exec pg_dump -Fc -U postgres -d messenger_production'
)


class AdapterError(RuntimeError):
    """The proposed action is not authorized by the recorded target evidence."""


def require(condition, reason):
    if not condition:
        raise AdapterError(reason)


@dataclass(frozen=True)
class HostPin:
    uid: int
    machine_id: str
    boot_id: str
    bridge_subnet: str


@dataclass(frozen=True)
class HostEvidence:
    uid: int
    user: str
    machine_id: str
    boot_id: str
    socket_path: str
    socket_owner: int
    socket_mode: int


@dataclass(frozen=True)
class Mount:
    type: str
    name: str
    destination: str
    read_write: bool


@dataclass(frozen=True)
class ContainerFacts:
    id: str
    project: str
    service: str
    image: str
    status: str
    default_ip: str | None = None
    mounts: tuple[Mount, ...] = ()


@dataclass(frozen=True)
class VolumeFacts:
    name: str
    project: str
    compose_volume: str


@dataclass(frozen=True)
class ReadOnlyChecks:
    database: str
    clean_migrations: bool
    external_writers_fenced: bool
    storage_headroom: bool
    # Must include exact checked release and config/artifacts, not merely compose ps.
    release_verified: bool
    ready_writers: tuple[str, ...]


@dataclass(frozen=True)
class Command:
    operation: str
    argv: tuple[str, ...]
    targets: tuple[str, ...]


@dataclass(frozen=True)
class Settlement:
    """Receipt format only. Trust must come from the independent worker channel."""

    operation_id: str
    boot_id: str
    operation: str
    targets: tuple[str, ...]
    settled_ns: int
    exit_code: int
    daemon_completed: bool


def _record(text):
    """Read adjacent JSON fields from the scoped Docker --format templates."""
    decoder = json.JSONDecoder()
    fields = []
    remaining = text.lstrip()
    try:
        while remaining:
            value, end = decoder.raw_decode(remaining)
            fields.append(value)
            require(end == len(remaining) or remaining[end].isspace(),
                    "scoped inventory JSON fields are not separated")
            remaining = remaining[end:].lstrip()
    except (ValueError, RecursionError):
        raise AdapterError("invalid scoped inventory JSON") from None
    return fields


def parse_container_inspect(output: str, expected_ids) -> tuple[ContainerFacts, ...]:
    """Accept an exact bounded set from the scoped inspect command only."""
    expected_ids = tuple(expected_ids)
    require(1 <= len(expected_ids) <= 7 and len(set(expected_ids)) == len(expected_ids)
            and all(isinstance(x, str) and FULL_ID.fullmatch(x) for x in expected_ids),
            "scoped inspect must be correlated to unique full IDs")
    require(isinstance(output, str) and len(output) <= MAX_INSPECT_BYTES,
            "scoped container inspect output is oversized")
    lines = output.splitlines()
    require(len(lines) == len(expected_ids), "scoped inspect did not return every expected container")
    facts = []
    for line in lines:
        fields = _record(line)
        require(6 <= len(fields) and (len(fields) - 6) % 4 == 0,
                "unexpected scoped container inspect fields")
        cid, project, service, image, status, ip, *mount_fields = fields
        require(all(isinstance(x, str) for x in (cid, project, service, image, status))
                and (ip is None or isinstance(ip, str)), "malformed scoped container identity")
        mounts = []
        for i in range(0, len(mount_fields), 4):
            kind, name, destination, rw = mount_fields[i:i+4]
            require(all(isinstance(x, str) for x in (kind, name, destination))
                    and type(rw) is bool, "malformed scoped mount fields")
            mounts.append(Mount(kind, name, destination, rw))
        facts.append(ContainerFacts(cid, project, service, image, status, ip, tuple(mounts)))
    require({x.id for x in facts} == set(expected_ids), "scoped container identity mismatch")
    return tuple(facts)


def parse_volume_inspect(output: str) -> VolumeFacts:
    require(isinstance(output, str) and len(output) <= 1024 and len(output.splitlines()) == 1,
            "scoped volume inspect must return exactly one record")
    fields = _record(output)
    require(len(fields) == 3 and all(isinstance(x, str) for x in fields),
            "malformed scoped volume identity")
    return VolumeFacts(*fields)


def check_host(pin, evidence):
    require(type(pin.uid) is int and pin.uid > 0
            and MACHINE_ID.fullmatch(pin.machine_id) and BOOT_ID.fullmatch(pin.boot_id),
            "invalid host pin")
    require((evidence.uid, evidence.user, evidence.machine_id, evidence.boot_id)
            == (pin.uid, USER, pin.machine_id, pin.boot_id), "host identity differs from approved pin")
    path = f"/run/user/{pin.uid}/docker.sock"
    require(evidence.socket_path == path and evidence.socket_owner == pin.uid
            and stat.S_ISSOCK(evidence.socket_mode),
            "rootless socket identity differs from approved target")
    # Deliberately refuse group-writable sockets (including a normal 0660
    # installation) until deployment can validate the pinned GID, its members
    # and access to socket ancestors. Do not chmod a live Docker socket here.
    require(not evidence.socket_mode & 0o027,
            "rootless socket access is too broad for this rehearsal policy")
    # Caller must verify executable ownership and scrub ambient DOCKER_* variables.
    return (DOCKER_EXECUTABLE, "--host", "unix://" + path)


def verify_settlement(receipt, command, *, operation_id, boot_id, started_ns, deadline_ns, now_ns,
                      require_success=True):
    """Accept positive completion only, never infer it from process exit/timeout.

    Caller must authenticate receipt provenance and correlate a durable request
    ID in a trusted channel; this helper does not establish that trust or wait.
    Recovery may allow a positively settled failure without treating it as success.
    """
    require(isinstance(receipt, Settlement) and OP_ID.fullmatch(operation_id)
            and BOOT_ID.fullmatch(boot_id), "missing valid worker settlement receipt")
    require((receipt.operation_id, receipt.boot_id, receipt.operation, receipt.targets)
            == (operation_id, boot_id, command.operation, command.targets),
            "settlement does not identify this exact operation")
    require(all(type(x) is int for x in (started_ns, deadline_ns, now_ns, receipt.settled_ns))
            and 0 <= started_ns <= receipt.settled_ns <= now_ns < deadline_ns,
            "operation did not settle within the active monotonic deadline")
    require(receipt.daemon_completed is True and type(receipt.exit_code) is int
            and 0 <= receipt.exit_code <= 255, "daemon completion was not positively confirmed")
    require(not require_success or receipt.exit_code == 0, "confirmed operation failed")


def wait_for_settlement(
    sample: Callable[[], Settlement | None],
    command: Command,
    *,
    operation_id: str,
    boot_id: str,
    started_ns: int,
    deadline_ns: int,
    clock_ns: Callable[[], int],
    sleep_ns: Callable[[int], None],
    require_success: bool = True,
) -> Settlement:
    """Wait for a trusted nonblocking receipt source (future external worker).

    sample must be nonblocking; no subprocess or socket is opened here. Queue
    reads and sleeping implementation are setup responsibilities of the caller.
    """
    previous = started_ns - 1
    while True:
        now = clock_ns()
        require(type(now) is int and type(deadline_ns) is int and started_ns <= now < deadline_ns,
                "settlement deadline reached; no further action is authorized")
        require(now > previous, "monotonic clock did not advance")
        previous = now
        receipt = sample()
        now = clock_ns()
        require(type(now) is int and previous <= now < deadline_ns,
                "settlement deadline reached while reading receipt")
        if receipt is not None:
            verify_settlement(receipt, command, operation_id=operation_id, boot_id=boot_id,
                              started_ns=started_ns, deadline_ns=deadline_ns, now_ns=now,
                              require_success=require_success)
            return receipt
        sleep_ns(min(50_000_000, deadline_ns - now))


def _default_ipv4(address, subnet):
    # The ingress is in the pinned local default network. Reject IPv6, wildcard,
    # multicast, loopback and link-local here until deployment supports them.
    try:
        ip = ipaddress.IPv4Address(address)
    except (ipaddress.AddressValueError, TypeError):
        raise AdapterError("missing valid default-network address") from None
    require(not ip.is_loopback and not ip.is_link_local and not ip.is_multicast
            and not ip.is_unspecified and not ip.is_reserved and ip in subnet
            and ip not in (subnet.network_address, subnet.broadcast_address),
            "invalid readiness target address")
    return str(ip)


def _writer_set(containers):
    return tuple(sorted((Container(x.id, x.service) for x in containers
                         if x.service in {"auth", "history", "chat"}), key=lambda x: x.id))


class CommandPlanner:
    """Builds read-only commands/safe action proposals; never connects or runs."""

    def __init__(self, host_pin, evidence):
        self._boot_id = host_pin.boot_id
        self._docker = check_host(host_pin, evidence)
        try:
            self._subnet = ipaddress.IPv4Network(host_pin.bridge_subnet)
        except (ValueError, TypeError):
            raise AdapterError("invalid pinned production bridge subnet") from None
        private = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
        require(any(self._subnet.subnet_of(ipaddress.IPv4Network(net)) for net in private),
                "production bridge must be in RFC1918 space")

    def inventory_argv(self):
        return (*self._docker, "container", "ls", "--all", "--no-trunc", "--quiet",
                "--filter", "label=com.docker.compose.project=" + PROJECT)

    def inspect_argv(self, ids):
        ids = tuple(ids)
        require(len(ids) == len(set(ids)) and 1 <= len(ids) <= 7
                and all(FULL_ID.fullmatch(x) for x in ids), "inventory needs unique full IDs")
        return (*self._docker, "container", "inspect", "--format", CONTAINER_FORMAT, *ids)

    def volume_argv(self):
        return (*self._docker, "volume", "inspect", "--format", VOLUME_FORMAT, VOLUME)

    def preflight(self, plan: CapturePlan, facts, volume: VolumeFacts, checks: ReadOnlyChecks):
        require((plan.boot_id, plan.project, plan.database, plan.attachment_volume,
                 plan.expected_chat_replicas) == (self._boot_id, PROJECT, DATABASE, VOLUME, 2),
                "capture plan does not match the authorized production target")
        facts = tuple(facts)
        expected = {"auth": 1, "history": 1, "chat": 2, "postgres": 1, "redis": 1, "ingress": 1}
        require(Counter(x.service for x in facts) == expected
                and len({x.id for x in facts}) == len(facts), "unexpected production inventory")
        require(all(x.project == PROJECT and FULL_ID.fullmatch(x.id)
                    and IMAGE_ID.fullmatch(x.image) and x.status == "running" for x in facts),
                "untrusted container identity, image, state or project")
        require((volume.name, volume.project, volume.compose_volume) ==
                (VOLUME, PROJECT, "attachments_data"), "wrong production volume labels")
        mounted = [(x.service, m) for x in facts for m in x.mounts
                   if m.name == VOLUME or m.destination == MOUNT_DEST]
        require(mounted == [("history", Mount("volume", VOLUME, MOUNT_DEST, True))],
                "backup volume is not exclusively mounted by the expected History container")
        ready_ips = tuple(_default_ipv4(x.default_ip, self._subnet) for x in facts if x.service != "redis")
        require(len(set(ready_ips)) == len(ready_ips), "repeated production default-network IP")
        writers = _writer_set(facts)
        require(checks.database == DATABASE and all(flag is True for flag in (
            checks.clean_migrations, checks.external_writers_fenced, checks.storage_headroom,
            checks.release_verified,
        )), "expected database, release, migration, writer or space evidence is missing")
        require(tuple(sorted(checks.ready_writers)) == tuple(sorted(x.id for x in writers)),
                "readiness must be proved for every original writer")
        return Inventory(self._docker, self._subnet, facts, writers)


@dataclass(frozen=True)
class Inventory:
    _docker: tuple[str, ...]
    _subnet: ipaddress.IPv4Network
    _facts: tuple[ContainerFacts, ...]
    writers: tuple[Container, ...]

    def preflight_report(self):
        return PreflightReport(PROJECT, DATABASE, VOLUME, self.writers, True, True, True, True, True)

    def _service(self, service):
        return next(x for x in self._facts if x.service == service)

    def _exact_writer(self, requested):
        require(requested in self.writers, "operation target did not match a pinned writer")
        return next(x for x in self._facts if x.id == requested.id)

    def readiness(self, requested, observed_writer: ContainerFacts, observed_ingress: ContainerFacts):
        writer = self._exact_writer(requested)
        ingress = self._service("ingress")
        # Observations must come from the scoped exact-ID reread. Reject changed
        # incarnation before probing; recheck identity/address after the probe.
        for pinned, observed in ((writer, observed_writer), (ingress, observed_ingress)):
            require((observed.id, observed.project, observed.service, observed.image, observed.status) ==
                    (pinned.id, PROJECT, pinned.service, pinned.image, "running"),
                    "readiness target no longer matches pinned container")
        ip = _default_ipv4(observed_writer.default_ip, self._subnet)
        require(ip != _default_ipv4(observed_ingress.default_ip, self._subnet),
                "readiness target overlaps the ingress address")
        argv = (*self._docker, "exec", ingress.id, "wget", "-q", "-O", "/dev/null",
                f"http://{ip}:8080/readyz")
        return Command("readiness", argv, (ingress.id, writer.id))

    def stop(self, requested, *, grace_seconds):
        writer = self._exact_writer(requested)
        require(type(grace_seconds) is int and 1 <= grace_seconds <= 15, "invalid Docker stop grace")
        return Command("stop", (*self._docker, "stop", "--time", str(grace_seconds), writer.id),
                       (writer.id,))

    def start(self, requested):
        writer = self._exact_writer(requested)
        return Command("start", (*self._docker, "start", writer.id), (writer.id,))

    def dump(self):
        postgres = self._service("postgres")
        return Command("dump", (*self._docker, "exec", postgres.id, "sh", "-ec", PG_DUMP_SCRIPT),
                       (postgres.id,))

    def archive_create(self, operation_id):
        require(OP_ID.fullmatch(operation_id), "invalid attach-helper operation ID")
        postgres = self._service("postgres")
        helper = "tiding-backup-" + operation_id
        return Command("archive_create", (*self._docker, "create", "--name", helper, "--pull=never",
                       "--network", "none", "--read-only",
                       "--mount", f"type=volume,source={VOLUME},target=/files,readonly,volume-nocopy",
                       "--entrypoint", "tar", postgres.image, "-C", "/files", "-czf", "-", "."),
                       (helper,))
