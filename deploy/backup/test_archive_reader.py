import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from archive_reader import ArchiveReader, HELPER_LABEL, OWNER_LABEL
from capture_coordinator import CaptureError


NAME = "tiding-backup-20261221t140000z-0123456789abcdef"
IMAGE = "sha256:" + "1" * 64
TARGET = "a" * 64
VOLUME = "lab_attachments_data"


class TestArchiveReader(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.reader = ArchiveReader(self.root / "engine.sock", self.root, "lab", VOLUME)
        self.limit = time.monotonic_ns() + 1_000_000_000
        self.ledger = self.root / (NAME + ".archive")

    def record_lost_create(self):
        def create(method, uri, _, payload):
            self.assertEqual(method, "POST")
            self.assertTrue(uri.endswith(NAME))
            self.assertEqual(payload["Labels"][HELPER_LABEL], NAME)
            self.assertEqual(payload["Labels"][OWNER_LABEL], json.loads(self.ledger.read_text())["token"])
            raise EOFError("create reply lost")
        with patch.object(self.reader, "request", side_effect=create):
            self.assertIsNone(self.reader.prepare(NAME, IMAGE, "tar", 10, self.limit))
        self.assertEqual(0o600, self.ledger.stat().st_mode & 0o777)
        return json.loads(self.ledger.read_text())["token"]

    def row(self, token, *, state="created", name=NAME):
        return {"Id": TARGET, "Names": ["/" + name], "State": state,
                "Labels": {HELPER_LABEL: NAME, OWNER_LABEL: token}}

    def test_incomplete_create_cleanup_only_exact_owned_helper_and_removes_anonymous_volumes(self):
        token = self.record_lost_create()
        rows = [self.row("d" * 32), self.row(token, name="unrelated-project"), self.row(token)]
        with patch.object(self.reader, "request", side_effect=[(200, json.dumps(rows).encode()), (204, b"")]) as call:
            self.reader.cleanup(self.limit)
        self.assertEqual(2, call.call_count)
        self.assertEqual(("DELETE", f"/containers/{TARGET}?force=true&v=true", self.limit), call.call_args.args)
        self.assertFalse(self.ledger.exists())

    def test_absence_or_404_is_not_a_terminal_receipt_no_record_is_dropped(self):
        token = self.record_lost_create()
        with patch.object(self.reader, "request", return_value=(200, b"[]")):
            self.reader.cleanup(self.limit)
        self.assertTrue(self.ledger.exists())
        with (patch.object(self.reader, "request", side_effect=[
                (200, json.dumps([self.row(token)]).encode()), (404, b"")]),
              self.assertRaisesRegex(CaptureError, "removal is not confirmed")):
            self.reader.cleanup(self.limit)
        self.assertTrue(self.ledger.exists())

    def test_do_not_remove_a_running_owned_helper_during_new_preflight(self):
        token = self.record_lost_create()
        with (patch.object(self.reader, "request",
                           return_value=(200, json.dumps([self.row(token, state="running")]).encode())) as call,
              self.assertRaisesRegex(CaptureError, "not positively inactive")):
            self.reader.cleanup(self.limit)
        call.assert_called_once()
        self.assertTrue(self.ledger.exists())

    def test_cap_preserves_lost_create_evidence_and_blocks_new_preflight_before_downtime(self):
        token = self.record_lost_create()
        second = NAME[:-1] + "a"
        with patch("archive_reader.MAX_PENDING_ARCHIVES", 1):
            with (patch.object(self.reader, "request", return_value=(200, b"[]")),
                  self.assertRaisesRegex(CaptureError, "ledger is full")):
                self.reader.cleanup(self.limit)
            with patch.object(self.reader, "request") as call:
                self.assertIsNone(self.reader.prepare(second, IMAGE, "tar", 10, self.limit))
                call.assert_not_called()
            self.assertTrue(self.ledger.exists())
            with patch.object(self.reader, "request", side_effect=[
                    (200, json.dumps([self.row(token)]).encode()), (204, b"")]):
                self.reader.cleanup(self.limit)
            self.assertFalse(self.ledger.exists())

    def test_refused_create_drops_only_its_own_record(self):
        with patch.object(self.reader, "request", return_value=(409, b"")) as call:
            self.assertIsNone(self.reader.prepare(NAME, IMAGE, "tar", 10, self.limit))
        call.assert_called_once()
        self.assertFalse(self.ledger.exists())
