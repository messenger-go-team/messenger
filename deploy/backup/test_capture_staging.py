from multiprocessing import get_context
import os
from pathlib import Path
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from capture_coordinator import CaptureError
from capture_staging import BEGIN, END, MAX_FRAME, NS, StageChannel, StageWriter, require_luks_uuid


ID = "20261221T140000Z-0123456789abcdef"
CAPTURE_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff"


def writer_process(socket_, opposite, root, wrote=None):
    opposite.close()
    with socket_:
        declaration = socket_.recv(MAX_FRAME)
        assert declaration[:1] == BEGIN
        writer = StageWriter(Path(root), declaration[1:].decode("ascii"), 4 * MAX_FRAME)
        try:
            while True:
                packet = socket_.recv(MAX_FRAME)
                if packet == END:
                    socket_.sendall(writer.finish())
                    return
                if not packet:
                    return
                writer.data(packet)
                if wrote is not None:
                    wrote.set()
        finally:
            writer.close()


class StageStream(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / ID
        self.path.mkdir(mode=0o700)

    def test_ack_requires_both_private_files_synced(self):
        owner, capture = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with owner, capture:
            thread = threading.Thread(target=lambda: same_process_writer(capture, self.root), daemon=True)
            thread.start()
            channel = StageChannel(owner, ID, time.monotonic_ns() + 3 * NS)
            channel.output("postgres.dump").write(b"PGDMP")
            channel.output("attachments.tar.gz").write(b"paired")
            self.assertTrue(channel.finish())
            thread.join(3)
            self.assertFalse(thread.is_alive())
        self.assertEqual((self.path / "postgres.dump").read_bytes(), b"PGDMP")
        self.assertEqual((self.path / "attachments.tar.gz").read_bytes(), b"paired")
        self.assertEqual((self.path / "postgres.dump").stat().st_mode & 0o777, 0o600)

    def test_production_plaintext_refuses_unprotected_device_before_creating_files(self):
        devices = self.root / "simulated-sysfs"
        device = self.path.stat().st_dev
        uuid = devices / f"{os.major(device)}:{os.minor(device)}" / "dm" / "uuid"
        uuid.parent.mkdir(parents=True)
        with patch("capture_staging.BLOCK_DEVICES", devices):
            for identifier in ("LVM-" + "0" * 60, "",
                               "CRYPT-LUKS2-" + "e" * 32 + "-another-encrypted-volume"):
                with self.subTest(identifier=identifier):
                    uuid.write_text(identifier + "\n")
                    with self.assertRaisesRegex(CaptureError, "approved LUKS2 volume"):
                        StageWriter(self.root, ID, 1024, protected_uuid=CAPTURE_UUID)
                    self.assertEqual(list(self.path.iterdir()), [])
            uuid.write_text("CRYPT-LUKS2-" + "f" * 32 + "-synthetic-stage\n")
            writer = StageWriter(self.root, ID, 1024, protected_uuid=CAPTURE_UUID)
            writer.data(b"Pfixture dump")
            writer.data(b"Afixture attachments")
            self.assertEqual(writer.finish(), b"Y")
        self.assertEqual((self.path / "postgres.dump").read_bytes(), b"fixture dump")

    def test_production_pin_is_canonical_luks_uuid_not_device_name(self):
        require_luks_uuid(CAPTURE_UUID)
        for pin in (None, 42, "", CAPTURE_UUID.upper(), "f" * 32,
                    CAPTURE_UUID + " ", "CRYPT-LUKS2-" + "f" * 32 + "-stage"):
            with self.subTest(pin=pin):
                with self.assertRaisesRegex(CaptureError, "canonical LUKS2 UUID"):
                    require_luks_uuid(pin)

    def test_sigkill_capturer_with_nonempty_file_never_authorizes_stage(self):
        context = get_context("fork")
        event = context.Event()
        owner, capture = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        proc = context.Process(target=writer_process, args=(capture, owner, str(self.root), event))
        with owner, capture:
            proc.start()
            capture.close()
            try:
                channel = StageChannel(owner, ID, time.monotonic_ns() + 3 * NS)
                channel.output("postgres.dump").write(b"actual fixture data")
                self.assertTrue(event.wait(2))
                self.assertEqual((self.path / "postgres.dump").read_bytes(), b"actual fixture data")
                proc.kill()
                proc.join(2)
                self.assertEqual(proc.exitcode, -9)
                try:
                    self.assertFalse(channel.finish())
                except (OSError, CaptureError):
                    pass
            finally:
                if proc.is_alive():
                    proc.kill()
                    proc.join(2)

    def test_enospc_is_no_ack_even_if_both_payload_ends_reached(self):
        writer = StageWriter(self.root, ID, 1024, fault="write-failure")
        writer.data(b"Pfixture dump")
        writer.data(b"Afixture attachments")
        self.assertEqual(writer.finish(), b"N")


def same_process_writer(peer, root):
    declaration = peer.recv(MAX_FRAME)
    writer = StageWriter(root, declaration[1:].decode("ascii"), 4 * MAX_FRAME)
    try:
        while True:
            data = peer.recv(MAX_FRAME)
            if data == END:
                peer.sendall(writer.finish())
                return
            assert data
            writer.data(data)
    finally:
        writer.close()


if __name__ == "__main__":
    unittest.main()
