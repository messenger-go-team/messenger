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


class EndpointResourcesTest(unittest.TestCase):
    def model(self):
        return {service: {"networks": {network: None for network in expected}}
                for service, expected in VERIFY.NETWORKS.items()}

    def fixture(self):
        model = VERIFY.endpoint_alias_model(self.model())
        ids = {"default": "d" * 64, NETWORK: "c" * 64}
        container = PROJECT + "-chat-1"
        actual = {PROJECT + "_" + name: {
            "NetworkID": identity, "Aliases": [container, "chat"],
            "IPAMConfig": None, "Links": None, "DriverOpts": None, "GwPriority": 0,
            "IPAddress": "172.20.0.5", "EndpointID": "e" * 64,
            "MacAddress": "02:42:ac:14:00:05", "DNSNames": [container, "chat", "transient-id"],
        } for name, identity in ids.items()}
        return model, ids, actual

    def verify(self, model, ids, actual):
        VERIFY.inspect_endpoints(PROJECT, "chat", "1", actual, ids, model)

    def test_normal_alias_set_ignores_transient_dns_and_endpoint_identity(self):
        model, ids, actual = self.fixture()
        self.verify(model, ids, actual)
        other = actual[PROJECT + "_" + NETWORK]
        other.update(Aliases=["chat", PROJECT + "-chat-1"],
                     IPAMConfig={}, DriverOpts={}, Links=[],
                     IPAddress="10.10.13.8", MacAddress="02:42:0a:0a:0d:08",
                     DNSNames=["other-transient-id"], EndpointID="f" * 64)
        other.pop("GwPriority")
        self.verify(model, ids, actual)

    def test_additional_and_missing_aliases_are_rejected_on_either_network(self):
        for net in ("default", NETWORK):
            for aliases in (["chat", PROJECT + "-chat-1", "extra-monitor"], ["chat"], None):
                model, ids, actual = self.fixture()
                actual[PROJECT + "_" + net]["Aliases"] = aliases
                with self.subTest(net=net, aliases=aliases), self.assertRaisesRegex(
                        VERIFY.Refused, "unexpected endpoint aliases"):
                    self.verify(model, ids, actual)

    def test_explicit_compose_alias_belongs_only_to_its_declared_endpoint(self):
        services = self.model()
        services["chat"]["networks"][NETWORK] = {"aliases": ["chat-monitor"]}
        _, ids, actual = self.fixture()
        model = VERIFY.endpoint_alias_model(services)
        actual[PROJECT + "_" + NETWORK]["Aliases"].append("chat-monitor")
        self.verify(model, ids, actual)
        actual[PROJECT + "_default"]["Aliases"].append("chat-monitor")
        with self.assertRaisesRegex(VERIFY.Refused, "unexpected endpoint aliases"):
            self.verify(model, ids, actual)

    def test_explicit_endpoint_settings_cannot_be_hidden_by_unchanged_aliases(self):
        for changed, expected in (
                ({"IPAMConfig": {"IPv4Address": "172.20.0.5"}}, "endpoint IPAM"),
                ({"IPAMConfig": {"LinkLocalIPs": ["169.254.1.1"]}}, "endpoint IPAM"),
                ({"Links": ["postgres:db"]}, "endpoint links"),
                ({"DriverOpts": {"com.docker.network.endpoint.ifname": "eth3"}}, "endpoint links"),
                ({"GwPriority": 7}, "endpoint gateway priority")):
            model, ids, actual = self.fixture()
            actual[PROJECT + "_" + NETWORK].update(changed)
            with self.subTest(changed=changed), self.assertRaisesRegex(VERIFY.Refused, expected):
                self.verify(model, ids, actual)
        model, ids, actual = self.fixture()
        actual[PROJECT + "_" + NETWORK]["IPAMConfig"] = {
            "IPv4Address": "", "IPv6Address": "", "LinkLocalIPs": []}
        self.verify(model, ids, actual)

    def test_do_not_silently_generalize_to_future_endpoint_models(self):
        for cfg in ({"ipv4_address": "172.20.0.5"}, {"gw_priority": 3},
                    {"driver_opts": {"com.docker.network.endpoint.ifname": "eth3"}}):
            services = self.model()
            services["chat"]["networks"][NETWORK] = cfg
            with self.subTest(cfg=cfg), self.assertRaisesRegex(VERIFY.Refused, "endpoint options"):
                VERIFY.endpoint_alias_model(services)


if __name__ == "__main__":
    unittest.main()
