import importlib.util
import json
from pathlib import Path
import unittest
from types import SimpleNamespace


spec = importlib.util.spec_from_file_location("attachment_storage", Path(__file__).with_name("attachment-storage.py"))
storage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storage)


class AttachmentStorageTest(unittest.TestCase):
    def setUp(self):
        self.project = "messenger36-stage-test"
        self.history = "0123456789ab"
        self.pg = "abcdef012345"
        self.mount = {
            "Destination": storage.DIR,
            "Source": "/attachments-test",
            "Name": f"{self.project}_attachments_data",
            "Type": "volume",
            "RW": True,
        }
        self.env = ("HISTORY_ATTACHMENTS_QUOTA_BYTES=8192\nHISTORY_ATTACHMENTS_MIN_FREE_BYTES=4096\n"
                    "HISTORY_ATTACHMENTS_UPLOADS_ENABLED=false")
        self.usage = "3000|1000"

    def docker(self, *args):
        if args[0] == "ps":
            self.assertIn(f"label=com.docker.compose.project={self.project}", args)
            return self.history if "label=com.docker.compose.service=history" in args else self.pg
        if args == ("inspect", "--format", storage.TEMPLATE, self.history):
            self.assertNotIn("HISTORY_DATABASE_URL", storage.TEMPLATE)
            return self.env
        if args == ("inspect", "--format", "{{json .Mounts}}", self.history):
            return json.dumps([self.mount])
        if args[:2] == ("exec", self.pg):
            self.assertEqual(args[-2], storage.database_name(self.project))
            self.assertIn("default_transaction_read_only=on", args[4])
            self.assertIn("sum(size_bytes + coalesce(octet_length(thumbnail_data), 0))", args[-1])
            self.assertIn("sum(reserved_bytes)", args[-1])
            return self.usage
        self.fail(f"unexpected docker invocation {args}")

    def filesystem(self, path):
        self.assertEqual(path, self.mount["Source"])
        # User-available bytes in the allocation fragment size, not free bytes for root.
        return SimpleNamespace(f_bavail=40, f_bfree=80, f_frsize=512, f_bsize=4096)

    def test_used_reserved_and_available_counted_separately(self):
        result = storage.snapshot(self.project, self.docker, self.filesystem)
        self.assertEqual(result["filesystem_available_bytes"], 40 * 512)
        self.assertEqual(result["filesystem_min_free_bytes"], 4096)
        self.assertEqual(result["quota_bytes"], 8192)
        self.assertEqual(result["stored_bytes"], 3000)
        self.assertEqual(result["reserved_bytes"], 1000)
        self.assertEqual(result["quota_left_bytes"], 8192 - 3000 - 1000)
        self.assertFalse(result["uploads_enabled"])

    def test_production_settings_are_observed_not_assumed(self):
        self.project = "messenger-production"
        self.mount["Name"] = "messenger-production_attachments_data"
        self.env = ("HISTORY_ATTACHMENTS_QUOTA_BYTES=1610612736\n"
                    "HISTORY_ATTACHMENTS_MIN_FREE_BYTES=2147483648\n"
                    "HISTORY_ATTACHMENTS_UPLOADS_ENABLED=TRUE")
        self.usage = "1610612735|2"
        result = storage.snapshot(self.project, self.docker, self.filesystem)
        self.assertEqual(result["quota_bytes"], 1610612736)
        self.assertEqual(result["filesystem_min_free_bytes"], 2147483648)
        self.assertEqual(result["quota_left_bytes"], 0)
        self.assertTrue(result["uploads_enabled"])

    def test_rejects_non_compose_readonly_and_cross_project_mounts(self):
        for key, value in (("Name", "messenger-production_attachments_data"), ("Type", "bind"), ("RW", False)):
            with self.subTest(key=key):
                previous = self.mount[key]
                self.mount[key] = value
                with self.assertRaisesRegex(ValueError, "must have the writable"):
                    storage.snapshot(self.project, self.docker, self.filesystem)
                self.mount[key] = previous

    def test_rejects_other_projects_and_non_numeric_settings(self):
        with self.assertRaisesRegex(ValueError, "Compose project"):
            storage.snapshot("other", self.docker, self.filesystem)
        self.env += "\nHISTORY_ATTACHMENTS_MIN_FREE_BYTES=invalid"
        with self.assertRaisesRegex(ValueError, "configuration"):
            storage.snapshot(self.project, self.docker, self.filesystem)


if __name__ == "__main__":
    unittest.main()
