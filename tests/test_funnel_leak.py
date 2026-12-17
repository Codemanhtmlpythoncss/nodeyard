import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import server  # noqa: E402
import tsserve  # noqa: E402


class _H(server.Handler):
    def __init__(self, peer, headers, command="GET"):
        self.client_address = (peer, 1)
        self.headers = headers
        self.command = command
        self.server = SimpleNamespace(ctx=SimpleNamespace(port=None))
        self.sent = None

    def _json(self, obj, code=200, extra=None):
        self.sent = code


class FunnelLeakTests(unittest.TestCase):
    def run_case(self, peer, headers):
        with mock.patch.object(tsserve, "proxy_source", return_value="100.64.0.5"):
            h = _H(peer, headers)
            return h._funnel_leak(), h.sent

    def test_tailnet_person_through_serve_is_let_in(self):
        self.assertEqual(self.run_case("100.64.0.5", {"Tailscale-User-Login": "me@x"}), (False, None))

    def test_internet_visitor_through_shared_port_is_refused(self):
        self.assertEqual(self.run_case("100.64.0.5", {}), (True, 404))
        self.assertEqual(self.run_case("100.64.0.5", {"Tailscale-Funnel-Request": "?1"}), (True, 404))

    def test_lan_and_public_routes_are_untouched(self):
        self.assertEqual(self.run_case("192.168.1.9", {}), (False, None))
        self.assertEqual(self.run_case("127.0.0.1", {"Tailscale-Funnel-Request": "?1"}), (False, None))


class TailnetHopTests(unittest.TestCase):
    """Safari with iCloud Private Relay reaches the tailnet name through Funnel: its pages go on to the tailnet IP."""

    def hop(self, headers, path="/", command="GET", addrs=("127.0.0.1", "100.82.1.2")):
        h = _H("100.64.0.5", headers, command)
        h.path = path
        h.server = SimpleNamespace(ctx=SimpleNamespace(port=9092, listen_addrs=list(addrs)))
        h.page = None

        def send(code, body, ctype, extra=None, gz=None):
            h.sent, h.page = code, body
        h._send = send
        with mock.patch.object(tsserve, "proxy_source", return_value="100.64.0.5"):
            return h._funnel_leak(), h.sent, h.page

    def test_browser_page_is_sent_to_the_tailnet_address(self):
        done, code, page = self.hop({"Accept": "text/html,*/*"}, "/ai?x=1")
        self.assertTrue(done)
        self.assertEqual(code, 200)
        self.assertIn("http://100.82.1.2:9092/ai?x=1", page)

    def test_api_calls_and_non_browsers_still_get_404(self):
        self.assertEqual(self.hop({"Accept": "text/html"}, "/api/state")[1], 404)
        self.assertEqual(self.hop({"Accept": "application/json"}, "/")[1], 404)
        self.assertEqual(self.hop({"Accept": "text/html"}, "/", "POST")[1], 404)

    def test_no_tailnet_address_keeps_the_404(self):
        self.assertEqual(self.hop({"Accept": "text/html"}, "/", addrs=("127.0.0.1",))[1], 404)

    def test_scheme_relative_path_is_not_followed(self):
        page = self.hop({"Accept": "text/html"}, "//evil.example/x")[2]
        self.assertIn("http://100.82.1.2:9092/\"", page.replace("'", "\""))


if __name__ == "__main__":
    unittest.main()
