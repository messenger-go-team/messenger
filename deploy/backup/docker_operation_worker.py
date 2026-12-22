"""Durable, single-target Docker operation worker for the approved backup controller.

The backup caller only submits intent and reads receipts; it cannot start or
cancel this worker. Run execute() from an independently supervised process.
There is intentionally no turnkey service/CLI or automatic reconciliation.
An uncertain STOP leaves a durable target fence, not authority to START.
"""

from contextlib import contextmanager
from dataclasses import asdict, dataclass
import fcntl
import json
import os
from pathlib import Path
import pwd
import stat
import subprocess
import time

from capture_coordinator import MAX_BUDGET_NS, private_directory, valid_backup_id
from production_adapter import (
    BOOT_ID, FULL_ID, MACHINE_ID, OP_ID, DOCKER_EXECUTABLE, HostPin, Inventory,
    check_host,
)


_LIMIT = 8192
_PHASES = {"intent", "attempt", "fence", "settled"}


class WorkerError(RuntimeError):
    """The operation was not authorized or its completion is unproven."""


@dataclass(frozen=True)
class DockerRequest:
    job_id: str
    operation_id: str
    machine_id: str
    boot_id: str
    operation: str
    targets: tuple[str, ...]
    issued_ns: int
    deadline_ns: int
    stop_operation_id: str | None = None


@dataclass(frozen=True)
class DockerReceipt:
    request: DockerRequest
    completed_ns: int


def require(condition, reason):
    if not condition:
        raise WorkerError(reason)


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _validate(req):
    require(type(req) is DockerRequest
            and valid_backup_id(req.job_id) and _matches(OP_ID, req.operation_id)
            and _matches(MACHINE_ID, req.machine_id) and _matches(BOOT_ID, req.boot_id),
            "invalid backup request identity")
    require(req.operation in ("stop", "start") and type(req.targets) is tuple
            and len(req.targets) == 1 and _matches(FULL_ID, req.targets[0]),
            "operation must be STOP or START for one full writer ID")
    require(type(req.issued_ns) is int and type(req.deadline_ns) is int
            and 0 <= req.issued_ns < req.deadline_ns <= req.issued_ns + MAX_BUDGET_NS,
            "invalid dispatch budget")
    require((req.operation == "stop" and req.stop_operation_id is None)
            or (req.operation == "start" and _matches(OP_ID, req.stop_operation_id)
                and req.stop_operation_id != req.operation_id), "invalid STOP settlement reference")


def _fields(req):
    result = asdict(req)
    result["targets"] = list(req.targets)
    return result


def _no_duplicates(items):
    result = {}
    for key, value in items:
        require(key not in result, "malformed operation journal")
        result[key] = value
    return result


def _open_private(directory, name):
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid()
                and not s.st_mode & 0o077, "unsafe operation journal file")
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read(directory, name, phase):
    try:
        fd = _open_private(directory, name)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as f:
        data = f.read(_LIMIT + 1)
        require(data.endswith(b"\n") and len(data) <= _LIMIT, "invalid operation journal length")
        try:
            record = json.loads(data.decode("ascii"), object_pairs_hook=_no_duplicates)
        except (ValueError, RecursionError):
            raise WorkerError("malformed operation journal") from None
        # A link visible after a worker crash still needs a durable directory
        # entry. Re-fsync before accepting it as positive completion evidence.
        if phase == "settled":
            os.fsync(f.fileno())
            os.fsync(directory)
    extras = {"completed_ns"} if phase == "settled" else set()
    require(type(record) is dict and set(record) == {"version", "phase", "request"} | extras
            and type(record["version"]) is int and record["version"] == 1
            and record["phase"] == phase, "malformed operation journal")
    fields = record["request"]
    require(type(fields) is dict and set(fields) == set(DockerRequest.__dataclass_fields__)
            and type(fields["targets"]) is list, "malformed operation request")
    request = DockerRequest(**{**fields, "targets": tuple(fields["targets"])})
    _validate(request)
    if phase == "settled":
        completed = record["completed_ns"]
        require(type(completed) is int and completed >= request.issued_ns, "invalid completion timestamp")
    return request, record.get("completed_ns")


def _put(directory, name, phase, request, **extras):
    require(phase in _PHASES, "invalid journal phase")
    data = (json.dumps({"version": 1, "phase": phase, "request": _fields(request), **extras},
                       sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode("ascii")
    # Exclusive random temp plus link; never replace an existing operation record.
    temporary = ".tmp-" + os.urandom(16).hex()
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def _filename(operation_id, phase):
    return f"{operation_id}.{phase}.json"


def _target_file(request, kind):
    return f"{request.machine_id}-{request.targets[0]}.{kind}"


@contextmanager
def _target_lease(directory, request):
    fd = os.open(_target_file(request, "lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW
                 | os.O_NONBLOCK, 0o600, dir_fd=directory)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid()
                and not s.st_mode & 0o077, "unsafe target lease")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise WorkerError("another independently supervised worker holds this target") from None
        yield
    finally:
        os.close(fd)


def submit(store_dir: Path, request: DockerRequest):
    """Persist intent only. Safe idempotently; never launches an operation."""
    _validate(request)
    with private_directory(store_dir) as directory:
        name = _filename(request.operation_id, "intent")
        try:
            _put(directory, name, "intent", request)
        except FileExistsError:
            require(_read(directory, name, "intent") == (request, None),
                    "operation ID already bound to different intent")
            os.fsync(directory)


def read_intent(store_dir: Path, operation_id: str):
    """Load immutable intent by ID; caller still checks job/boot/target binding."""
    require(_matches(OP_ID, operation_id), "invalid operation ID")
    with private_directory(store_dir) as directory:
        record = _read(directory, _filename(operation_id, "intent"), "intent")
        if record is None:
            return None
        request, _ = record
        require(request.operation_id == operation_id, "intent is not bound to its filename")
        return request


def _read_success(directory, request, now_ns):
    value = _read(directory, _filename(request.operation_id, "settled"), "settled")
    if value is None:
        return None
    seen, completed = value
    require(seen == request
            and _read(directory, _filename(request.operation_id, "intent"), "intent") == (request, None)
            and _read(directory, _filename(request.operation_id, "attempt"), "attempt") == (request, None)
            and type(now_ns) is int and completed <= now_ns, "unbound operation completion")
    return DockerReceipt(request, completed)


def read_success(store_dir: Path, request: DockerRequest, *, now_ns=None):
    """Read conclusive completion; timeout/attempt/death alone is never success.

    Caller must independently match the active boot. A late positive response
    can prove settlement for emergency recovery; it does not meet the SLA.
    """
    _validate(request)
    with private_directory(store_dir) as directory:
        return _read_success(directory, request, time.monotonic_ns() if now_ns is None else now_ns)


def _check_command(req, command, host_pin, evidence, inventory):
    require(type(host_pin) is HostPin and (host_pin.machine_id, host_pin.boot_id) ==
            (req.machine_id, req.boot_id), "worker host differs from durable request")
    require(type(inventory) is Inventory, "matching original verified planner inventory is missing")
    matches = tuple(x for x in inventory.writers if x.id == req.targets[0])
    require(len(matches) == 1, "request target is not an original planned writer")
    writer = matches[0]
    expected = (*check_host(host_pin, evidence), req.operation)
    require(command.operation == req.operation and command.targets == req.targets
            and type(command.argv) is tuple and command.argv[:len(expected)] == expected,
            "command differs from its authorized planner target")
    tail = command.argv[len(expected):]
    if req.operation == "stop":
        require(len(tail) == 3 and tail[0] == "--time"
                and tail[1] in tuple(map(str, range(1, 16))) and tail[2:] == req.targets,
                "unexpected STOP arguments")
        planned = inventory.stop(writer, grace_seconds=int(tail[1]))
    else:
        require(tail == req.targets, "unexpected START arguments")
        planned = inventory.start(writer)
    require(command == planned, "command differs from the original verified planner inventory")


def _require_prior_stop(directory, request, fence, now):
    require(fence is not None, "no durable STOP fence for this target")
    prior = fence[0]
    require(prior.operation_id == request.stop_operation_id and prior.operation == "stop"
            and (prior.job_id, prior.machine_id, prior.boot_id, prior.targets)
            == (request.job_id, request.machine_id, request.boot_id, request.targets),
            "START references a different STOP or host")
    receipt = _read_success(directory, prior, now)
    require(receipt is not None, "daemon STOP completion is unproven")


def _release_fence(directory, request):
    name = _target_file(request, "fence")
    current = _read(directory, name, "fence")
    # A retry after positive START may see a later job's fence. Never delete it.
    if current is not None and current[0].operation_id == request.stop_operation_id:
        os.unlink(name, dir_fd=directory)
        os.fsync(directory)


def execute(
    store_dir: Path, request: DockerRequest, authorized_command, *,
    host_pin: HostPin, inventory: Inventory, observe_host, runner, clock_ns=time.monotonic_ns,
):
    """Invoke only from an independently supervised worker, never the caller.

    runner(argv, timeout_s) must be a trusted daemon CLI runner. Return 0 means
    authenticated Docker CLI got a conclusive daemon success, including Docker
    already-in-target-state response; all exceptions/nonzero are unresolved.
    An interrupted attempt is deliberately not replayed. The external
    supervisor must retain the original validated inventory across caller
    failure instead of rediscovering it during recovery.
    """
    _validate(request)
    _check_command(request, authorized_command, host_pin, observe_host(), inventory)
    with private_directory(store_dir) as directory, _target_lease(directory, request):
        require(_read(directory, _filename(request.operation_id, "intent"), "intent") == (request, None),
                "matching durable intent is missing")
        done = _read_success(directory, request, clock_ns())
        if done is not None:
            if request.operation == "start":
                _release_fence(directory, request)
            return done
        require(_read(directory, _filename(request.operation_id, "attempt"), "attempt") is None,
                "previous daemon attempt is unresolved; explicit reconciliation required")
        now = clock_ns()
        require(type(now) is int and request.issued_ns <= now < request.deadline_ns,
                "expired or invalid worker dispatch deadline")
        fence_name = _target_file(request, "fence")
        fenced = _read(directory, fence_name, "fence")
        if request.operation == "stop":
            require(fenced is None, "earlier STOP target fence is still active")
            _put(directory, fence_name, "fence", request)
        else:
            _require_prior_stop(directory, request, fenced, now)
        _put(directory, _filename(request.operation_id, "attempt"), "attempt", request)
        # Recheck after potentially slow fsync. From this point an interrupted
        # worker or ambiguous transport is permanently unresolved.
        now = clock_ns()
        require(request.issued_ns <= now < request.deadline_ns, "worker budget spent before daemon dispatch")
        _check_command(request, authorized_command, host_pin, observe_host(), inventory)
        now = clock_ns()
        require(request.issued_ns <= now < request.deadline_ns, "worker budget spent before daemon dispatch")
        try:
            result = runner(authorized_command.argv, (request.deadline_ns - now) / 1e9)
        except (OSError, TimeoutError, subprocess.SubprocessError):
            raise WorkerError("daemon result uncertain; target remains fenced") from None
        require(type(result) is int and result == 0, "daemon result uncertain; target remains fenced")
        completed = clock_ns()
        require(type(completed) is int and completed >= now, "invalid daemon completion time")
        _put(directory, _filename(request.operation_id, "settled"), "settled",
             request, completed_ns=completed)
        if request.operation == "start":
            _release_fence(directory, request)
        return DockerReceipt(request, completed)


def _verify_trusted_cli():
    path = Path(DOCKER_EXECUTABLE)
    for candidate in (path, *path.parents):
        mode = os.lstat(candidate)
        require(mode.st_uid == 0 and not mode.st_mode & 0o022
                and (stat.S_ISREG(mode.st_mode) if candidate == path else stat.S_ISDIR(mode.st_mode)),
                "Docker CLI or its ancestors are not pinned to trusted ownership")


def _observe_rootless_socket(uid):
    require(type(uid) is int and uid > 0, "root and non-Linux Docker sockets are unsupported")
    parent = Path(f"/run/user/{uid}")
    owner = parent.lstat()
    require(stat.S_ISDIR(owner.st_mode) and owner.st_uid == uid
            and not owner.st_mode & 0o077, "unsafe rootless runtime directory")
    for ancestor in parent.parents:
        item = ancestor.lstat()
        require(stat.S_ISDIR(item.st_mode) and item.st_uid == 0
                and not item.st_mode & 0o022, "untrusted rootless socket ancestor")
    path = parent / "docker.sock"
    mode = path.lstat()
    require(stat.S_ISSOCK(mode.st_mode) and mode.st_uid == uid
            and not mode.st_mode & 0o027, "unsafe rootless Docker socket")
    return str(path), mode


def observe_local_host():
    """Observe only local Linux process identity and socket metadata, no dial."""
    from production_adapter import HostEvidence

    uid = os.geteuid()
    path, mode = _observe_rootless_socket(uid)
    machine = Path("/etc/machine-id").read_text(encoding="ascii").strip()
    boot = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    return HostEvidence(uid, pwd.getpwuid(uid).pw_name, machine, boot, path,
                        mode.st_uid, mode.st_mode)


def _verify_empty_cli_config():
    directory = Path("/etc/tiding-backup/docker-cli")
    for candidate in (directory, *directory.parents):
        mode = candidate.lstat()
        require(stat.S_ISDIR(mode.st_mode) and mode.st_uid == 0 and not mode.st_mode & 0o022,
                "Docker CLI config directory is not trusted")
    require(not any(directory.iterdir()), "Docker CLI config must be empty")


def diagnostic_free_cli_runner(argv, timeout_s):
    """Optional compatible runner; never called by this module automatically.

    The supervisor owns authorization, socket observation and worker lifetime.
    A subprocess timeout cannot prove daemon settlement, and raises instead.
    No inherited environment, shell, raw stderr, caller pipes or input.
    """
    require(type(argv) is tuple and len(argv) >= 5 and argv[0] == DOCKER_EXECUTABLE
            and argv[1] == "--host" and argv[3] in ("stop", "start")
            and isinstance(timeout_s, (int, float)) and 0 < timeout_s <= 120,
            "unexpected supervised Docker command")
    path, _ = _observe_rootless_socket(os.geteuid())
    require(argv[2] == "unix://" + path, "Docker socket differs from pinned local rootless socket")
    tail = argv[4:]
    require((argv[3] == "start" and len(tail) == 1 and _matches(FULL_ID, tail[0]))
            or (argv[3] == "stop" and len(tail) == 3 and tail[0] == "--time"
                and tail[1] in tuple(map(str, range(1, 16))) and _matches(FULL_ID, tail[2])),
            "unexpected supervised Docker command arguments")
    _verify_trusted_cli()
    _verify_empty_cli_config()
    result = subprocess.run(argv, shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=timeout_s, check=False, cwd="/",
                            env={"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C",
                                 "DOCKER_CONFIG": "/etc/tiding-backup/docker-cli"})
    return result.returncode
