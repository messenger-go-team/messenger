"""Static checks spanning every repository-owned group link ingress layer.

test-edge.sh separately exercises real public TLS responses, including an
unavailable inner proxy and duplicate Cache-Control from the upstream.
"""
from pathlib import Path
import re
import unittest


REPO = Path(__file__).resolve().parents[2]
GROUP_INGRESS_FILES = (
    "deploy/nginx/acme.conf",
    "deploy/nginx/staging.conf.example",
    "deploy/nginx/snippets/public-locations.conf",
    "deploy/production/edge-http-release.conf",
    "deploy/production/edge-http.conf",
    "deploy/production/edge-maintenance.conf",
    "deploy/production/edge-route.conf",
    "deploy/production/message-frame-probe-nginx.conf",
    "deploy/qa-staging/nginx.conf",
    "deploy/qa-staging/tls-nginx.conf",
    "deploy/staging-rootless/outer-location.conf.example",
    "docs/qa/api-tests/nginx.conf",
    "qa/e2e/nginx.conf",
)


class GroupLinkCachePolicyTest(unittest.TestCase):
    def test_namespace_responds_without_caching_at_every_ingress(self):
        for path in GROUP_INGRESS_FILES:
            config = (REPO / path).read_text()
            with self.subTest(path=path):
                locations = re.findall(
                    r"(?ms)^([ \t]*)location ~ \^/groups[^\n]*\{\n(.*?)^\1\}",
                    config,
                )
                self.assertTrue(locations, "missing /groups namespace rules")
                for _, location in locations:
                    self.assertEqual(location.count("add_header Cache-Control 'private, no-store' always;"), 1)
                    if "proxy_pass " in location:
                        self.assertEqual(location.count("proxy_hide_header Cache-Control;"), 1)
                        self.assertIn("proxy_cache off;", location)

    def test_production_tls_overrides_inherited_hsts_exactly(self):
        for filename in ("edge-maintenance.conf", "edge-route.conf"):
            config = (REPO / "deploy/production" / filename).read_text()
            with self.subTest(filename=filename):
                match = re.search(r"(?ms)^location ~ \^/groups[^\n]*\{\n(.*?)^\}", config)
                self.assertIsNotNone(match)
                location = match[1]
                self.assertEqual(location.count('add_header Strict-Transport-Security "max-age=300" always;'), 1)
                if "proxy_pass " in location:
                    self.assertIn("proxy_hide_header Strict-Transport-Security;", location)


if __name__ == "__main__":
    unittest.main()
