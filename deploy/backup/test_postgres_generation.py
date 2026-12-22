import json
import subprocess
import unittest

from postgres_generation import HostGeneration, INSIDE_ID, INSIDE_PROBE, PostgresGeneration, certifies_restart, parse_host


class TestPostgresGeneration(unittest.TestCase):
    def setUp(self):
        self.target, self.image, self.project = "a" * 64, "sha256:" + "b" * 64, "lab"
        self.row = [self.target, self.image, self.project, "", False, True, False, False, False, 123,
                    "2026-12-22T13:00:00.123456789Z"]

    def parse(self):
        return parse_host(json.dumps(self.row), target=self.target, image=self.image, project=self.project)

    def test_exact_private_running_container_identity_and_nanos(self):
        sample = self.parse()
        self.assertEqual(sample.pid, 123)
        self.assertEqual(sample.start_ns % 1_000_000_000, 123456789)
        self.row[3] = "private"
        self.assertEqual(self.parse(), sample)
        for column, value in ((0, "x" * 64), (1, "sha256:" + "f" * 64), (2, "foreign"), (3, "host"),
                              (3, "container:" + "b" * 64), (4, True), (5, False), (6, True),
                              (7, True), (8, True), (9, 0), (10, "unknown")):
            with self.subTest(column=column, value=value):
                original = self.row[column]
                self.row[column] = value
                with self.assertRaises(ValueError):
                    self.parse()
                self.row[column] = original

    def test_inside_shell_probe_returns_real_namespace_start_ticks(self):
        identity = subprocess.check_output(("/bin/sh", "-ec", INSIDE_PROBE), text=True, timeout=2).strip()
        self.assertRegex(identity, INSIDE_ID)

    def test_clock_or_identity_change_alone_is_not_generation_evidence(self):
        source = PostgresGeneration(HostGeneration(123, 100), "pid:[11]/20")
        new = PostgresGeneration(HostGeneration(123, 300), "pid:[12]/30")
        self.assertTrue(certifies_restart(source, new, (200, 400)))
        self.assertFalse(certifies_restart(source, new, None))
        self.assertFalse(certifies_restart(source, new, (200, 299)))
        self.assertFalse(certifies_restart(source, new, (98, 400)))
        self.assertFalse(certifies_restart(source, new, (350, 400)))
        self.assertFalse(certifies_restart(source, PostgresGeneration(new.host, source.inside), (200, 400)))
