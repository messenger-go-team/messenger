from dataclasses import replace
import multiprocessing
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from docker_operation_worker import (
    DockerRequest, DockerReceipt, WorkerError, diagnostic_free_cli_runner, execute,
    read_intent, read_success, submit,
)
from capture_coordinator import CapturePlan
from production_adapter import (
    Command, CommandPlanner, ContainerFacts, DATABASE, DOCKER_EXECUTABLE, HostEvidence,
    HostPin, Mount, MOUNT_DEST, PROJECT, ReadOnlyChecks, VOLUME, VolumeFacts,
)


MACHINE = "d" * 32
BOOT = "a0000000-0000-0000-0000-000000000001"
OP_STOP = "e" * 32
OP_START = "f" * 32
JOB = "20261221T161000Z-0000000000000001"
ID = "7" * 64
SOCKET = "/run/user/1001/docker.sock"


def _submit_and_exit(directory, request):
    submit(directory, request)


class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.pin = HostPin(1001, MACHINE, BOOT, "172.19.0.0/24")
        self.host = HostEvidence(1001, PROJECT, MACHINE, BOOT, SOCKET, 1001, stat.S_IFSOCK | 0o600)
        self.stop = DockerRequest(JOB, OP_STOP, MACHINE, BOOT, "stop", (ID,), 0, 100)
        self.start = replace(self.stop, operation_id=OP_START, operation="start", stop_operation_id=OP_STOP)
        self.now = 12
        self.calls = []

    def command(self, req):
        prefix = (DOCKER_EXECUTABLE, "--host", "unix://" + SOCKET, req.operation)
        return Command(req.operation, (*prefix, *(("--time", "4") if req.operation == "stop" else ()),
                                       *req.targets), req.targets)

    def fake(self, argv, timeout_s):
        self.calls.append((argv, timeout_s))
        return 0

    def inventory(self, target=ID, job_id=JOB):
        services = ("auth", "history", "chat", "chat", "postgres", "redis", "ingress")
        ids = (target, *("a" * 63 + str(i) for i in range(2, 8)))
        facts = tuple(
            ContainerFacts(cid, PROJECT, service, "sha256:" + cid, "running",
                           None if service == "redis" else f"172.19.0.{i}",
                           (Mount("volume", VOLUME, MOUNT_DEST, True),)
                           if service == "history" else ())
            for i, (cid, service) in enumerate(zip(ids, services), start=1)
        )
        plan = CapturePlan(job_id, BOOT, PROJECT, DATABASE, VOLUME, Path("/state"),
                           Path("/ops.lock"), Path("/stage"), 2, 120_000_000_000, 30_000_000_000)
        return CommandPlanner(self.pin, self.host).preflight(
            plan, facts, VolumeFacts(VOLUME, PROJECT, "attachments_data"),
            ReadOnlyChecks(DATABASE, True, True, True, True, ids[:4]),
        )

    def execute(self, req, *, runner=None, command=None, observer=None, inventory=None):
        return execute(self.directory, req, command or self.command(req), host_pin=self.pin,
                       inventory=inventory or self.inventory(req.targets[0], req.job_id),
                       observe_host=observer or (lambda: self.host), runner=runner or self.fake,
                       clock_ns=lambda: self.now)

    def test_submit_in_separate_process_that_exits_before_dispatch(self):
        proc = multiprocessing.get_context("fork").Process(target=_submit_and_exit,
                                                           args=(self.directory, self.stop))
        proc.start()
        self.addCleanup(proc.close)
        proc.join(5)
        if proc.is_alive():
            proc.kill()
            proc.join()
            self.fail("caller did not exit")
        self.assertEqual(proc.exitcode, 0)
        self.assertIsNone(read_success(self.directory, self.stop, now_ns=15))
        self.assertEqual(read_intent(self.directory, self.stop.operation_id), self.stop)
        self.assertIsNone(read_intent(self.directory, self.start.operation_id))
        self.assertEqual(self.calls, [])
        self.assertEqual(self.execute(self.stop), DockerReceipt(self.stop, 12))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(read_success(self.directory, self.stop, now_ns=15), DockerReceipt(self.stop, 12))
        self.assertEqual(self.execute(self.stop), DockerReceipt(self.stop, 12))
        self.assertEqual(len(self.calls), 1)

    def test_independent_worker_process_death_cannot_settle_or_release_fence(self):
        submit(self.directory, self.stop)
        submit(self.directory, self.start)
        ctx = multiprocessing.get_context("fork")
        sent = ctx.Event()
        hang = ctx.Event()

        def dispatch():
            def runner(argv, timeout):
                sent.set()
                hang.wait(10)
                return 0
            self.execute(self.stop, runner=runner)

        proc = ctx.Process(target=dispatch)
        proc.start()
        self.addCleanup(proc.close)
        try:
            self.assertTrue(sent.wait(5), "worker never reached fake daemon")
            self.assertIsNone(read_success(self.directory, self.stop, now_ns=15))
            with self.assertRaisesRegex(WorkerError, "worker holds this target"):
                self.execute(self.start)
        finally:
            proc.kill()
            proc.join(5)
        self.assertIsNotNone(proc.exitcode)
        self.assertIsNone(read_success(self.directory, self.stop, now_ns=15))
        with self.assertRaisesRegex(WorkerError, "STOP completion is unproven"):
            self.execute(self.start)

    def test_worker_outcome_uncertain_leaves_stop_fence_and_no_retry_or_start(self):
        scenarios = [7, subprocess.TimeoutExpired(("fake",), 1), ConnectionError(), KeyboardInterrupt()]
        for n, result in enumerate(scenarios, start=1):
            ident = str(n) * 64
            stop = replace(self.stop, targets=(ident,), operation_id=str(n) * 32)
            start = replace(self.start, targets=(ident,), operation_id=str(n + 4) * 32,
                            stop_operation_id=stop.operation_id)
            submit(self.directory, stop)
            submit(self.directory, start)

            def runner(argv, timeout):
                self.calls.append((argv, timeout))
                if isinstance(result, BaseException):
                    raise result
                return result

            error = KeyboardInterrupt if isinstance(result, KeyboardInterrupt) else WorkerError
            with self.subTest(result=result), self.assertRaises(error):
                self.execute(stop, runner=runner)
            self.assertIsNone(read_success(self.directory, stop, now_ns=15))
            with self.assertRaisesRegex(WorkerError, "previous daemon attempt is unresolved"):
                self.execute(stop)
            with self.assertRaisesRegex(WorkerError, "STOP completion is unproven"):
                self.execute(start)
            self.assertEqual(len(self.calls), n)

    def test_start_requires_matching_receipt_and_durable_fence(self):
        submit(self.directory, self.start)
        with self.assertRaisesRegex(WorkerError, "no durable STOP fence"):
            self.execute(self.start)
        submit(self.directory, self.stop)
        self.execute(self.stop)
        mismatched = replace(self.start, operation_id="1" * 32, job_id="20261221T161000Z-0000000000000002")
        submit(self.directory, mismatched)
        with self.assertRaisesRegex(WorkerError, "references a different STOP"):
            self.execute(mismatched)
        self.execute(self.start)
        self.assertEqual(read_success(self.directory, self.start, now_ns=15), DockerReceipt(self.start, 12))
        # A later job can STOP only after a positively completed START.
        another = replace(self.stop, operation_id="9" * 32, job_id="20261221T161000Z-0000000000000003")
        submit(self.directory, another)
        self.execute(another)
        # Re-reading an earlier START does not clear a later job's STOP fence.
        self.execute(self.start)
        conflicting = replace(another, operation_id="8" * 32)
        submit(self.directory, conflicting)
        with self.assertRaisesRegex(WorkerError, "earlier STOP target fence"):
            self.execute(conflicting)
        self.assertEqual([x[0][3] for x in self.calls], ["stop", "start", "stop"])

    def test_stop_success_completed_after_cutoff_is_evidence_but_not_timely(self):
        submit(self.directory, self.stop)

        def runner(argv, timeout):
            self.now = 105
            return 0

        receipt = self.execute(self.stop, runner=runner)
        self.assertGreater(receipt.completed_ns, self.stop.deadline_ns)
        self.assertEqual(read_success(self.directory, self.stop, now_ns=106), receipt)
        with self.assertRaisesRegex(WorkerError, "unbound operation completion"):
            read_success(self.directory, self.stop, now_ns=15)

    def test_host_target_and_command_mismatch_or_expiry_never_dispatch(self):
        submit(self.directory, self.stop)
        cmd = self.command(self.stop)
        wrong = replace(cmd, argv=(*cmd.argv[:-1], "8" * 64))
        with self.assertRaisesRegex(WorkerError, "unexpected STOP arguments"):
            self.execute(self.stop, command=wrong)
        with self.assertRaisesRegex(WorkerError, "worker host differs"):
            execute(self.directory, self.stop, cmd, host_pin=replace(self.pin, machine_id="b" * 32),
                    inventory=self.inventory(), observe_host=lambda: self.host, runner=self.fake)
        invalid_target = replace(self.stop, targets=("8" * 64,))
        with self.assertRaisesRegex(WorkerError, "not an original planned writer"):
            self.execute(invalid_target, inventory=self.inventory())
        self.now = self.stop.deadline_ns
        with self.assertRaisesRegex(WorkerError, "expired"):
            self.execute(self.stop)
        self.assertEqual(self.calls, [])

    def test_positive_daemon_response_without_durable_receipt_is_not_proof(self):
        submit(self.directory, self.stop)
        import docker_operation_worker as worker
        real = worker._put

        def failed_commit(directory, name, phase, request, **extras):
            if phase == "settled":
                raise OSError("simulated journal failure")
            return real(directory, name, phase, request, **extras)

        with patch.object(worker, "_put", side_effect=failed_commit), self.assertRaises(OSError):
            self.execute(self.stop)
        self.assertEqual(len(self.calls), 1)
        self.assertIsNone(read_success(self.directory, self.stop, now_ns=15))
        submit(self.directory, self.start)
        with self.assertRaisesRegex(WorkerError, "STOP completion is unproven"):
            self.execute(self.start)

    def test_intent_conflict_and_untrusted_marker_are_refused(self):
        submit(self.directory, self.stop)
        submit(self.directory, self.stop)
        different = replace(self.stop, targets=("8" * 64,))
        with self.assertRaisesRegex(WorkerError, "different intent"):
            submit(self.directory, different)
        (self.directory / f"{OP_STOP}.settled.json").symlink_to("/non-existent")
        with self.assertRaises(OSError):
            read_success(self.directory, self.stop, now_ns=15)

    def test_cli_runner_uses_scrubbed_env_absolute_target_and_no_pipes(self):
        cmd = self.command(self.stop)
        with patch("docker_operation_worker._verify_trusted_cli"), \
             patch("docker_operation_worker._verify_empty_cli_config"), \
             patch("docker_operation_worker._observe_rootless_socket", return_value=(SOCKET, None)), \
             patch("docker_operation_worker.subprocess.run") as run:
            bad = (*cmd.argv[:2], "tcp://example.test:2375", *cmd.argv[3:])
            with self.assertRaisesRegex(WorkerError, "pinned local"):
                diagnostic_free_cli_runner(bad, 4)
            self.assertEqual(run.call_count, 0)
            run.return_value.returncode = 0
            self.assertEqual(diagnostic_free_cli_runner(cmd.argv, 4), 0)
            self.assertFalse(run.call_args.kwargs["shell"])
            self.assertEqual(run.call_args.kwargs["stdout"], subprocess.DEVNULL)
            self.assertEqual(run.call_args.kwargs["cwd"], "/")
            self.assertEqual(set(run.call_args.kwargs["env"]), {"PATH", "LANG", "LC_ALL", "DOCKER_CONFIG"})



if __name__ == "__main__":
    unittest.main()
