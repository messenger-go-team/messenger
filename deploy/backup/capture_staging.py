"""Bulk staging protocol between backup capture@ and its independent owner.

Only the recovery owner touches the database and volume readers. The capture
service writes/fsyncs their two private output files. EOF or a refused ACK is
never authorization, and it cannot orphan Docker operations in the caller's
cgroup.
"""
import os
from pathlib import Path
import select
import socket
import threading
import time

from capture_coordinator import CaptureError, private_directory, require, valid_backup_id

NS = 1_000_000_000
CHUNK = 65536
MAX_FRAME = CHUNK + 1
BEGIN = b"B"
END = b"F"
ACK = b"Y"
REJECT = b"N"
TYPES = {b"P": "postgres.dump", b"A": "attachments.tar.gz"}
BY_NAME = {name: kind for kind, name in TYPES.items()}


def wait_for(sock, deadline, *, write=False):
    remaining = (deadline - time.monotonic_ns()) / NS
    require(remaining > 0, "capture staging deadline elapsed")
    readers, writers, _ = select.select([] if write else [sock], [sock] if write else [], [], remaining)
    require(bool(writers if write else readers), "capture staging deadline elapsed")


class StageChannel:
    """Owner-side stream. Data frames are short, atomic sequenced packets."""
    def __init__(self, peer, identifier, deadline):
        require(valid_backup_id(identifier), "invalid private capture ID")
        self.peer = peer
        self.peer.setblocking(False)
        self.deadline = deadline
        self._wire = threading.Lock()
        self.send(BEGIN + identifier.encode("ascii"))

    def send(self, packet):
        with self._wire:
            while True:
                wait_for(self.peer, self.deadline, write=True)
                try:
                    written = self.peer.send(packet, socket.MSG_DONTWAIT)
                except BlockingIOError:
                    # SOCK_SEQPACKET sends atomically. Writable does not mean
                    # the kernel can admit this *entire* frame yet.
                    time.sleep(0.001)
                    continue
                require(written == len(packet), "incomplete capture data frame")
                return

    def output(self, name):
        return RemoteOutput(self, BY_NAME[name])

    def finish(self):
        self.send(END)
        wait_for(self.peer, self.deadline)
        return self.peer.recv(2) == ACK


class RemoteOutput:
    def __init__(self, stage, kind):
        self.stage, self.kind = stage, kind

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        pass

    def write(self, data):
        require(0 < len(data) <= CHUNK, "invalid capture data length")
        self.stage.send(self.kind + data)
        return len(data)


class StageWriter:
    """Capture@ owns the actual output writes and the final durable ACK."""
    def __init__(self, root, identifier, cap, fault=None):
        require(valid_backup_id(identifier), "invalid capture stage identity")
        self.path = Path(root) / identifier
        self.limit = cap
        self.fault = fault
        self.bytes = {kind: 0 for kind in TYPES}
        self.files = {}
        self.failed = False
        self.done = False
        self.held = False
        try:
            with private_directory(self.path) as directory:
                for kind, name in TYPES.items():
                    if fault == "write-failure" and kind == b"P":
                        fd = os.open("/dev/full", os.O_WRONLY)
                    else:
                        fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
                                     0o600, dir_fd=directory)
                    self.files[kind] = fd
        except OSError:
            self.failed = True
            self.close()

    def data(self, packet):
        require(not self.done and 2 <= len(packet) <= MAX_FRAME and packet[:1] in TYPES,
                "unexpected capture data packet")
        kind, chunk = packet[:1], packet[1:]
        if self.failed:
            return
        self.bytes[kind] += len(chunk)
        if self.bytes[kind] > self.limit:
            self.failed = True
            return
        try:
            self.failed = os.write(self.files[kind], chunk) != len(chunk)
            if self.fault == "hold-writer" and not self.held and not self.failed:
                # The isolated lab kills the real capture@ process while it
                # is holding a nonempty staging file. Never enabled in prod.
                self.held = True
                time.sleep(3)
        except OSError:
            self.failed = True

    def close(self):
        for fd in self.files.values():
            try:
                os.close(fd)
            except OSError:
                self.failed = True
        self.files.clear()

    def finish(self):
        require(not self.done, "capture stage already finished")
        self.done = True
        if not self.failed and all(self.bytes.values()):
            try:
                for fd in self.files.values():
                    os.fsync(fd)
                with private_directory(self.path) as directory:
                    os.fsync(directory)
            except (OSError, CaptureError):
                self.failed = True
        else:
            self.failed = True
        self.close()
        return REJECT if self.failed else ACK
