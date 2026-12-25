"""Strict network and volume metadata checks for Compose 2.40.3."""
import importlib.util
import json
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location(
    "verify_unification", Path(__file__).with_name("verify-compose-unification.py"))
VERIFY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VERIFY)
PROJECT = "messenger-production"
NETWORK = "chat-redis"
MODEL = {"name": PROJECT + "_" + NETWORK, "ipam": {}, "internal": True}


class ResourcesTest(unittest.TestCase):
    def network(self, *, options=None, labels=None, ipam=None):
        expected_hash = VERIFY.network_hash(PROJECT, NETWORK, MODEL)
        proof = {VERIFY.LABEL + "project": PROJECT, VERIFY.LABEL + "network": NETWORK,
                 VERIFY.LABEL + "config-hash": expected_hash, VERIFY.LABEL + "version": "2.40.3"}
        ipam = ipam if ipam is not None else {
            "Driver": "default", "Options": None,
            "Config": [{"Subnet": "172.27.0.0/16", "IPRange": "", "Gateway": "172.27.0.1"}]}
        text = "\t".join(["a" * 64, MODEL["name"], "bridge", "local", "true", "false",
                          "false", "true", "false", json.dumps(proof if labels is None else proof | labels),
                          json.dumps(options if options is not None else {}), json.dumps(ipam)])
        return lambda *_args: text

    def test_hashes_match_exact_compose_algorithm_on_release_models(self):
        # --no-interpolate --no-env-resolution omits empty ipam; ordinary
        # Compose JSON emits it. Both hash the same Go NetworkConfig.
        self.assertEqual(VERIFY.network_hash(PROJECT, NETWORK, MODEL),
                         VERIFY.network_hash(PROJECT, NETWORK,
                                             {k: v for k, v in MODEL.items() if k != "ipam"}))
        self.assertEqual(VERIFY.network_hash(PROJECT, NETWORK, MODEL),
                         "6ae583333be66ab36bcec0d1b1d29850fdc1a80559afd1e2c34a663478691cf5")
        self.assertEqual(VERIFY.network_hash(PROJECT, "default", {
            "name": PROJECT + "_default", "ipam": {}}),
            "9ca34c0f40abe6967195cbf235ba483eeab53fa10999e7321f5db9fc7ec25938")
        self.assertEqual(VERIFY.volume_hash(PROJECT, "postgres_data", {
            "name": PROJECT + "_postgres_data"}),
            "12ee83f0cd68b5213054b0d05e4e3b44b78a412fbe83dca9c756f09272b5f303")
        self.assertEqual(VERIFY.volume_hash(PROJECT, "attachments_data", {
            "name": PROJECT + "_attachments_data"}),
            "86797c3f484a81105eb5bf158bfd5f7698fb5e75017c1ebad45cee9cd8a74881")

    def test_implicit_ipam_allows_different_dynamic_addresses(self):
        one, a = VERIFY.inspect_network(self.network(), PROJECT, NETWORK, MODEL)
        # Docker 29.9.3 emits materialized default flags and omits the
        # empty IPRange; Docker 29.10.0 rootless may use empty options and
        # explicit empty IPRange. Both are ordinary automatic IPAM.
        other = {"Driver": "default", "Options": {},
                 "Config": [{"Subnet": "10.10.13.0/24", "Gateway": "10.10.13.1"}]}
        options = {"com.docker.network.enable_ipv4": "true", "com.docker.network.enable_ipv6": "false"}
        two, b = VERIFY.inspect_network(self.network(ipam=other, options=options),
                                        PROJECT, NETWORK, MODEL)
        self.assertEqual(one, two)
        self.assertNotEqual(a, b)

    def test_config_hash_without_actual_options_is_not_enough(self):
        for options in ({"com.docker.network.driver.mtu": "1400"},
                        {"com.docker.network.enable_ipv4": "false"},
                        {"com.docker.network.enable_ipv6": "true"}):
            with self.subTest(options=options), self.assertRaisesRegex(VERIFY.Refused, "network driver options differ"):
                VERIFY.inspect_network(self.network(options=options), PROJECT, NETWORK, MODEL)
        with self.assertRaisesRegex(VERIFY.Refused, "network config hash differs"):
            VERIFY.inspect_network(self.network(labels={VERIFY.LABEL + "config-hash": ""}),
                                   PROJECT, NETWORK, MODEL)

    def test_correct_label_does_not_mask_explicit_ipam_pool_or_options(self):
        for ipam in (
            {"Driver": "custom", "Options": None, "Config": []},
            {"Driver": "default", "Options": {"scope": "outside"}, "Config": [
                {"Subnet": "172.27.0.0/16", "IPRange": "", "Gateway": "172.27.0.1"}]},
            {"Driver": "default", "Options": None, "Config": [
                {"Subnet": "172.27.0.0/16", "IPRange": "172.27.1.0/24", "Gateway": "172.27.0.1"}]},
            {"Driver": "default", "Options": None, "Config": [
                {"Subnet": "172.27.0.0/16", "IPRange": "", "Gateway": "172.28.0.1"}]},
        ):
            with self.subTest(ipam=ipam), self.assertRaisesRegex(VERIFY.Refused, "network IPAM"):
                VERIFY.inspect_network(self.network(ipam=ipam), PROJECT, NETWORK, MODEL)

    def test_reject_unexpected_compose_declarations(self):
        with self.assertRaises(VERIFY.Refused):
            VERIFY.network_hash(PROJECT, NETWORK, MODEL | {"driver_opts": {"mtu": "1400"}})
        with self.assertRaises(VERIFY.Refused):
            VERIFY.volume_hash(PROJECT, "postgres_data", {
                "name": PROJECT + "_postgres_data", "driver_opts": {"type": "tmpfs"}})


if __name__ == "__main__":
    unittest.main()
