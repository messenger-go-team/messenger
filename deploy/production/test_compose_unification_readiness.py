"""Container running/health and per-replica direct readiness admission."""
import importlib.util
from pathlib import Path
import subprocess
import unittest


SPEC = importlib.util.spec_from_file_location(
    "verify_unification", Path(__file__).with_name("verify-compose-unification.py"))
VERIFY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VERIFY)


class ReadinessTest(unittest.TestCase):
    def peers(self):
        return dict(zip(VERIFY.READY_ENDPOINTS, ["172.20.0.2", "172.20.0.3", "172.20.0.4", "172.20.0.5"]))

    def test_container_running_flag_does_not_authorize_pause_or_restart(self):
        VERIFY.require_running("chat", "running", "true", "false", "false", "healthy")
        for status, running, paused, restarting in (
                ("paused", "true", "true", "false"),
                ("running", "true", "true", "false"),
                ("restarting", "true", "false", "true"),
                ("exited", "false", "false", "false")):
            with self.subTest(status=status), self.assertRaisesRegex(VERIFY.Refused, "not fully running"):
                VERIFY.require_running("chat", status, running, paused, restarting, "healthy")

    def test_health_required_for_every_configured_healthcheck(self):
        for service in ("chat", "postgres", "redis"):
            for health in ("starting", "unhealthy", "none"):
                with self.subTest(service=service, health=health), self.assertRaisesRegex(VERIFY.Refused, "health"):
                    VERIFY.require_running(service, "running", "true", "false", "false", health)
        for service in ("auth", "history", "ingress"):
            VERIFY.require_running(service, "running", "true", "false", "false", "none")

    def test_probe_each_specific_endpoint_no_redirect_proxy_or_service_dns(self):
        calls = []
        def probe(*args):
            calls.append(args)
            return "404" if args[-1].endswith("/") else "200"
        VERIFY.verify_readiness(probe, "ingress-fixture", self.peers())
        urls = [f"http://{addr}:8080/readyz" for addr in self.peers().values()] + ["http://127.0.0.1:8080/"]
        self.assertEqual([call[-1] for call in calls], urls)
        self.assertTrue(all(call[:4] == ("exec", "ingress-fixture", "/usr/bin/curl", "--disable")
                            for call in calls))
        for call in calls:
            self.assertIn("--noproxy", call)
            self.assertIn("--max-redirs", call)
            self.assertIn("/dev/null", call)
            self.assertIn("%{http_code}", call)
            self.assertNotIn("--location", call)
            self.assertNotIn("--user", call)

    def test_second_chat_refusal_or_timeout_rejects_even_when_other_three_ready(self):
        target = f"http://{self.peers()['chat', '2']}:8080/readyz"
        for fault in (VERIFY.Refused("local fault"), subprocess.TimeoutExpired("probe", 5)):
            seen = []
            def probe(*args):
                seen.append(args[-1])
                if args[-1] == target:
                    raise fault
                return "200"
            with self.subTest(fault=type(fault)), self.assertRaisesRegex(VERIFY.Refused, "chat-2: direct readiness"):
                VERIFY.verify_readiness(probe, "fixture", self.peers())
            self.assertEqual(seen, [f"http://{addr}:8080/readyz" for addr in self.peers().values()])

    def test_inner_ingress_requires_expected_404_even_when_all_app_endpoints_ready(self):
        for status in ("200", "302", "503", ""):
            with self.subTest(status=status), self.assertRaisesRegex(VERIFY.Refused, "ingress: direct readiness"):
                VERIFY.verify_readiness(lambda *args: status if args[-1].endswith("/") else "200",
                                        "fixture", self.peers())

    def test_app_redirect_is_not_readiness(self):
        with self.assertRaisesRegex(VERIFY.Refused, "auth-1: direct readiness"):
            VERIFY.verify_readiness(lambda *args: "302", "fixture", self.peers())

    def test_missing_duplicate_or_loopback_endpoint_is_rejected_without_probes(self):
        good = self.peers()
        for peers in (
            {k: v for k, v in good.items() if k != ("chat", "2")},
            good | {("chat", "2"): good["chat", "1"]},
            good | {("auth", "1"): "127.0.0.1"},
        ):
            calls = []
            with self.subTest(peers=peers), self.assertRaisesRegex(VERIFY.Refused, "readiness endpoint"):
                VERIFY.verify_readiness(lambda *args: calls.append(args), "fixture", peers)
            self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
