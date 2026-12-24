"""Lifecycle authority for a single nonrestarting, read-only archive helper."""

import json
import os
import re
import secrets
import stat
from urllib.parse import urlencode

from capture_coordinator import CaptureError, private_directory
from docker_stop_authority import ROOT, StopAuthorityError, TRANSPORT_ERRORS, UnixConnection, bounded_body, remaining
from production_adapter import FULL_ID, IMAGE_ID


HELPER_NAME = re.compile(r"tiding-backup-[0-9]{8}t[0-9]{6}z-[0-9a-f]{16}")
OWNER_TOKEN = re.compile(r"[0-9a-f]{32}")
HELPER_LABEL = "tiding.backup.archive-helper"
OWNER_LABEL = "tiding.backup.archive-owner"
LEDGER_SUFFIX = ".archive"
MAX_PENDING_ARCHIVES = 1024


class ArchiveReader:
    """Track only the exact full ID returned by this one CREATE.

    CREATE does not start a container. A lost CREATE reply can leave an inert
    helper, but since we only START a positively returned ID, it cannot read.
    Never attach to/delete any pre-existing container by its name.
    """

    def __init__(self, path, state_dir, project, volume):
        self.path = path
        self.state_dir = state_dir
        self.project = project
        self.volume = volume

    def _record(self, name):
        token = secrets.token_hex(16)
        payload = json.dumps({"name": name, "token": token, "project": self.project, "volume": self.volume},
                             separators=(",", ":")).encode("ascii")
        filename = name + LEDGER_SUFFIX
        temporary = "." + filename + "." + token
        with private_directory(self.state_dir) as directory:
            fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            try:
                with os.fdopen(fd, "wb") as file:
                    file.write(payload)
                    file.flush()
                    os.fsync(file.fileno())
                os.link(temporary, filename, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
                os.fsync(directory)
            finally:
                os.unlink(temporary, dir_fd=directory)
        return token

    def _retire(self, name):
        # A stale record for an already removed helper is safe. Loss of
        # ledger cleanup must not erase a positive daemon removal receipt.
        try:
            with private_directory(self.state_dir) as directory:
                os.unlink(name + LEDGER_SUFFIX, dir_fd=directory)
                os.fsync(directory)
        except (OSError, CaptureError):
            pass

    def _registered(self):
        with private_directory(self.state_dir) as directory:
            for filename in os.listdir(directory):
                if not filename.endswith(LEDGER_SUFFIX):
                    continue
                name = filename[:-len(LEDGER_SUFFIX)]
                if not HELPER_NAME.fullmatch(name):
                    raise CaptureError("unexpected archive helper ledger name")
                fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                with os.fdopen(fd, "rb") as file:
                    st = os.fstat(file.fileno())
                    if not (stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                            and not (st.st_mode & 0o077) and 0 < st.st_size <= 1024):
                        raise CaptureError("invalid archive helper ledger permissions")
                    record = json.loads(file.read(1025))
                if (type(record) is not dict or set(record) != {"name", "token", "project", "volume"}
                        or record["name"] != name or not isinstance(record["token"], str)
                        or not OWNER_TOKEN.fullmatch(record["token"])):
                    raise CaptureError("invalid archive helper ledger row")
                if (record["project"], record["volume"]) == (self.project, self.volume):
                    yield name, record["token"]

    def _require_capacity(self):
        if sum(1 for _ in self._registered()) >= MAX_PENDING_ARCHIVES:
            raise CaptureError("archive helper ledger is full; reconcile pending attempts before next backup")

    def cleanup(self, deadline):
        """Remove only proven-owned inactive helpers under the project lock.

        Caller first gates on the recovery journal. Absence from the list
        cannot prove a pending CREATE/START settled: keep unmatched records so
        a delayed creation is recognized on a later pass. A listed helper must
        match both its engraved random token and exact recorded name; do not
        adopt containers based on a prefix or the attached volume alone.
        """
        registered = dict(self._registered())
        if not registered:
            return
        filters = {"volume": [self.volume], "label": [OWNER_LABEL]}
        try:
            status, body = self.request("GET", "/containers/json?" + urlencode({
                "all": "true", "filters": json.dumps(filters, separators=(",", ":")),
            }), deadline)
            rows = json.loads(body)
            if status != 200 or type(rows) is not list:
                raise CaptureError("archive helper inventory could not be verified")
        except (ValueError, StopAuthorityError, *TRANSPORT_ERRORS) as exc:
            raise CaptureError("archive helper inventory could not be verified") from exc
        for row in rows:
            if type(row) is not dict:
                continue
            labels = row.get("Labels")
            name = labels.get(HELPER_LABEL) if type(labels) is dict else None
            if (not isinstance(name, str) or name not in registered
                    or labels.get(OWNER_LABEL) != registered[name]
                    or row.get("Names") != ["/" + name]):
                continue
            target = row.get("Id")
            if not isinstance(target, str) or not FULL_ID.fullmatch(target):
                raise CaptureError("invalid owned archive helper identity")
            if row.get("State") not in {"created", "exited", "dead"}:
                raise CaptureError("owned archive helper is not positively inactive")
            if not self.remove(target, deadline, name=name):
                raise CaptureError("owned archive helper removal is not confirmed")
        # No age-based deletion: a late CREATE may still appear. Bound
        # retained ownership evidence and refuse a new maintenance window
        # before STOP when a scoped ledger cannot be reconciled.
        self._require_capacity()

    def request(self, method, uri, deadline, payload=None):
        body = json.dumps(payload, separators=(",", ":")).encode() if payload is not None else None
        headers = {"Content-Type": "application/json"} if body is not None else {}
        with UnixConnection(self.path, remaining(deadline)) as conn:
            conn.request(method, ROOT + uri, body=body, headers=headers)
            with conn.getresponse() as response:
                return response.status, bounded_body(response)

    def prepare(self, name, image, shell, timeout_seconds, deadline):
        if not (HELPER_NAME.fullmatch(name) and IMAGE_ID.fullmatch(image)
                and isinstance(timeout_seconds, int) and timeout_seconds > 0):
            return None
        # Receipt or not, record ownership durably before any potential
        # CREATE. Failure to record means no request or reader can launch.
        try:
            self._require_capacity()
            token = self._record(name)
        except (OSError, CaptureError):
            return None
        payload = {
            "Image": image,
            "Entrypoint": ["/bin/sh"],
            "Cmd": ["-ec", shell, "archive", str(timeout_seconds)],
            "AttachStdout": True,
            "AttachStderr": True,
            "Tty": False,
            "Labels": {HELPER_LABEL: name, OWNER_LABEL: token},
            "HostConfig": {
                "AutoRemove": False,
                "ReadonlyRootfs": True,
                "NetworkMode": "none",
                "RestartPolicy": {"Name": "no"},
                # Attach carries raw bytes only into private staging. Never
                # write plaintext archive stdout to Docker logging drivers.
                "LogConfig": {"Type": "none"},
                "Mounts": [{
                    "Type": "volume", "Source": self.volume, "Target": "/files",
                    "ReadOnly": True, "VolumeOptions": {"NoCopy": True},
                }],
            },
        }
        try:
            status, body = self.request("POST", "/containers/create?" + urlencode({"name": name}),
                                        deadline, payload)
            if status != 201:
                if status in {400, 401, 403, 404, 409}:
                    self._retire(name)  # terminal request rejection
                return None
            result = json.loads(body)
            target = result.get("Id") if type(result) is dict else None
            return target if isinstance(target, str) and FULL_ID.fullmatch(target) else None
        except (ValueError, StopAuthorityError, *TRANSPORT_ERRORS):
            return None

    def remove(self, target, deadline, *, name, retire=True):
        if not FULL_ID.fullmatch(target) or not HELPER_NAME.fullmatch(name):
            return False
        # The scoped daemon sets RemovalInProgress and cleans the process
        # under the container lock; START checks the removal/dead state under
        # that same lock. A complete 204 fences even a delayed START for
        # this exact, never-reused ID. A 404, timeout, or loss of the reply
        # is deliberately not a receipt.
        # https://github.com/moby/moby/blob/docker-v29.1.3/daemon/delete.go
        # https://github.com/moby/moby/blob/docker-v29.1.3/daemon/start.go
        try:
            # v=true only removes the helper's anonymous image volumes;
            # Docker preserves named volumes, including mounted /files.
            status, body = self.request("DELETE", f"/containers/{target}?force=true&v=true", deadline)
            if status == 204 and not body:
                if retire:
                    self._retire(name)
                return True
            return False
        except (StopAuthorityError, *TRANSPORT_ERRORS):
            return False
