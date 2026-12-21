from dataclasses import replace
from pathlib import Path
import stat
import json
import unittest

from capture_coordinator import CapturePlan, Container
from production_adapter import (
    AdapterError, CommandPlanner, ContainerFacts, DATABASE, DOCKER_EXECUTABLE, HostEvidence, HostPin,
    Mount, PROJECT, ReadOnlyChecks, Settlement, VOLUME, VolumeFacts,
    parse_container_inspect, parse_volume_inspect, verify_settlement, wait_for_settlement,
)


BOOT = "a0000000-0000-0000-0000-000000000001"
OP_ID = "a" * 32


class ProductionPlanningTest(unittest.TestCase):
    def setUp(self):
        self.host = HostPin(1001, "b" * 32, BOOT, "172.19.0.0/24")
        self.evidence = HostEvidence(1001, PROJECT, "b" * 32, BOOT,
                                     "/run/user/1001/docker.sock", 1001, stat.S_IFSOCK | 0o600)
        self.planner = CommandPlanner(self.host, self.evidence)
        self.plan = CapturePlan("20261221T161000Z-0000000000000001", BOOT, PROJECT, DATABASE,
                                VOLUME, Path("/state"), Path("/ops.lock"), Path("/stage"),
                                2, 120_000_000_000, 30_000_000_000)
        services = ("auth", "history", "chat", "chat", "postgres", "redis", "ingress")
        self.facts = tuple(
            ContainerFacts(str(n) * 64, PROJECT, service, "sha256:" + str(n) * 64,
                           "running", None if service == "redis" else f"172.19.0.{n}",
                           (Mount("volume", VOLUME, "/var/lib/messenger/attachments", True),)
                           if service == "history" else
                           (Mount("bind", "", "/etc/nginx/nginx.conf", False),
                            Mount("bind", "", "/etc/nginx/messenger/snippets", False))
                           if service == "ingress" else ())
            for n, service in enumerate(services, start=1)
        )
        self.volume = VolumeFacts(VOLUME, PROJECT, "attachments_data")
        self.checks = ReadOnlyChecks(DATABASE, True, True, True, True,
                                     tuple(fact.id for fact in self.facts[:4]))

    def invent(self):
        return self.planner.preflight(self.plan, self.facts, self.volume, self.checks)

    def test_scoped_inspection_neither_runs_nor_requests_secret_environment(self):
        self.assertEqual(self.planner.inventory_argv()[:3], (
            "/opt/messenger-production-rootless/bin/docker", "--host", "unix:///run/user/1001/docker.sock",
        ))
        self.assertIn("label=com.docker.compose.project=messenger-production", self.planner.inventory_argv())
        raw = " ".join(self.planner.inspect_argv([self.facts[0].id]))
        self.assertIn(".Config.Labels", raw)
        self.assertIn(".NetworkSettings.Networks", raw)
        self.assertIn('{{if eq .Type "volume"}}{{json .Name}}{{else}}""{{end}}', raw)
        self.assertNotIn(".Config.Env", raw)
        self.assertNotIn(".Source", raw)
        self.assertEqual(self.planner.volume_argv()[-1], VOLUME)
        with self.assertRaises(AdapterError):
            self.planner.inspect_argv(["short"])

    def test_scoped_inspect_outputs_are_exact_and_check_safe_fields(self):
        def output(one):
            fields = (one.id, one.project, one.service, one.image, one.status, one.default_ip)
            for m in one.mounts:
                fields += (m.type, m.name, m.destination, m.read_write)
            return " ".join(json.dumps(f) for f in fields)

        raw = "\n".join(output(x) for x in self.facts)
        ids = tuple(x.id for x in self.facts)
        self.assertEqual(parse_container_inspect(raw, ids), self.facts)
        self.assertEqual(parse_volume_inspect(f'"{VOLUME}" "{PROJECT}" "attachments_data"'),
                         self.volume)
        for malformed in (raw + "\nnull", raw.replace(ids[0], ids[1], 1),
                          raw.replace(" true", ' "true"', 1), raw.replace('"running" ', '"running"', 1)):
            with self.assertRaises(AdapterError):
                parse_container_inspect(malformed, ids)
        with self.assertRaises(AdapterError):
            parse_volume_inspect(raw)

    def test_wrong_host_or_socket_never_builds_commands(self):
        for evidence in (
            replace(self.evidence, uid=0),
            replace(self.evidence, machine_id="c" * 32),
            replace(self.evidence, boot_id="a0000000-0000-0000-0000-000000000002"),
            replace(self.evidence, socket_owner=0),
            replace(self.evidence, socket_mode=stat.S_IFLNK | 0o600),
            replace(self.evidence, socket_mode=stat.S_IFSOCK | 0o660),
            replace(self.evidence, socket_path="/var/run/docker.sock"),
            replace(self.evidence, socket_path="tcp://somewhere:2375"),
        ):
            with self.subTest(evidence=evidence), self.assertRaises(AdapterError):
                CommandPlanner(self.host, evidence)

    def test_rejects_mismatched_target_unexpected_container_mount_and_network(self):
        for plan in (replace(self.plan, project="staging"), replace(self.plan, expected_chat_replicas=1)):
            with self.assertRaises(AdapterError):
                self.planner.preflight(plan, self.facts, self.volume, self.checks)
        for override in (
            replace(self.facts[1], mounts=()),
            replace(self.facts[1], project="staging"),
            replace(self.facts[1], id=self.facts[0].id),
            replace(self.facts[1], status="paused"),
            replace(self.facts[1], default_ip="192.168.2.9"),
            replace(self.facts[1], default_ip=self.facts[0].default_ip),
        ):
            with self.subTest(override=override), self.assertRaises(AdapterError):
                self.planner.preflight(self.plan, (self.facts[0], override, *self.facts[2:]),
                                       self.volume, self.checks)
        with self.assertRaises(AdapterError):
            self.planner.preflight(self.plan, self.facts, replace(self.volume, project="staging"), self.checks)

    def test_no_capability_without_full_external_evidence(self):
        for checks in (
            replace(self.checks, ready_writers=self.checks.ready_writers[:-1]),
            replace(self.checks, clean_migrations=False),
            replace(self.checks, external_writers_fenced=False),
            replace(self.checks, storage_headroom=False),
            replace(self.checks, release_verified=False),
        ):
            with self.subTest(checks=checks), self.assertRaises(AdapterError):
                self.planner.preflight(self.plan, self.facts, self.volume, checks)

    def test_plans_only_exact_writers_distinct_readiness_and_readonly_archive(self):
        inventory = self.invent()
        writer = inventory.writers[0]
        self.assertEqual(inventory.stop(writer, grace_seconds=10).argv[-3:], ("--time", "10", writer.id))
        self.assertEqual(inventory.start(writer).argv[-1], writer.id)
        self.assertEqual(inventory.preflight_report().containers, inventory.writers)
        with self.assertRaises(AdapterError):
            inventory.start(Container("8" * 64, "chat"))
        with self.assertRaises(AdapterError):
            inventory.stop(writer, grace_seconds=150)
        for index in (2, 3):
            chat = self.facts[index]
            request = Container(chat.id, "chat")
            ready = inventory.readiness(request, chat, self.facts[-1])
            self.assertEqual(ready.argv[-1], f"http://{chat.default_ip}:8080/readyz")
            self.assertEqual(ready.targets, (self.facts[-1].id, chat.id))
            with self.assertRaises(AdapterError):
                inventory.readiness(request, replace(chat, id="8" * 64), self.facts[-1])
        self.assertEqual(inventory.dump().targets, (self.facts[4].id,))
        self.assertIn('test "$POSTGRES_DB" = messenger_production;', inventory.dump().argv[-1])
        archive = inventory.archive_create(OP_ID)
        self.assertEqual(archive.argv[0], DOCKER_EXECUTABLE)
        self.assertIn(f"type=volume,source={VOLUME},target=/files,readonly,volume-nocopy", archive.argv)
        self.assertIn("--pull=never", archive.argv)
        self.assertIn(self.facts[4].image, archive.argv)
        self.assertNotIn("--rm", archive.argv)

    def test_positive_completion_is_bound_to_operation_targets_and_boot(self):
        inventory = self.invent()
        command = inventory.stop(inventory.writers[0], grace_seconds=4)
        receipt = Settlement(OP_ID, BOOT, "stop", command.targets, 4, 0, True)
        kwargs = dict(operation_id=OP_ID, boot_id=BOOT, started_ns=1, deadline_ns=9, now_ns=5)
        verify_settlement(receipt, command, **kwargs)
        verify_settlement(replace(receipt, exit_code=1), command, require_success=False, **kwargs)
        with self.assertRaises(AdapterError):
            verify_settlement(replace(receipt, daemon_completed=False), command,
                              require_success=False, **kwargs)
        for changed in (
            replace(receipt, daemon_completed=False),
            replace(receipt, operation_id="e" * 32),
            replace(receipt, boot_id="a0000000-0000-0000-0000-000000000002"),
            replace(receipt, operation="start"),
            replace(receipt, targets=(self.facts[1].id,)),
            replace(receipt, settled_ns=6),
            replace(receipt, exit_code=1),
        ):
            with self.subTest(receipt=changed), self.assertRaises(AdapterError):
                verify_settlement(changed, command, **kwargs)

    def test_wait_stops_on_deadline_and_only_accepts_current_worker_receipt(self):
        inventory = self.invent()
        command = inventory.start(inventory.writers[0])
        tick = [0]
        snoozes = []

        def advance(ns):
            snoozes.append(ns)
            tick[0] += ns

        kwargs = dict(operation_id=OP_ID, boot_id=BOOT, started_ns=0, deadline_ns=110_000_000,
                      clock_ns=lambda: tick[0], sleep_ns=advance)
        with self.assertRaisesRegex(AdapterError, "deadline reached"):
            wait_for_settlement(lambda: None, command, **kwargs)
        self.assertEqual(snoozes, [50_000_000, 50_000_000, 10_000_000])
        tick[0] = 0

        def sample():
            if tick[0] >= 50_000_000:
                return Settlement(OP_ID, BOOT, "start", command.targets, tick[0], 0, True)
            return None

        self.assertEqual(wait_for_settlement(sample, command, **kwargs).settled_ns, 50_000_000)
        with self.assertRaisesRegex(AdapterError, "clock did not advance"):
            wait_for_settlement(lambda: None, command, **(kwargs | {"sleep_ns": lambda _ns: None}))


if __name__ == "__main__":
    unittest.main()
