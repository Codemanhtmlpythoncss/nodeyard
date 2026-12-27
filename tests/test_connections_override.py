import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import agents  # noqa: E402
import analysis  # noqa: E402
import connections  # noqa: E402
import terminal  # noqa: E402


def store_with(nodes):
    return SimpleNamespace(snapshot=lambda: {"state": {"nodes": nodes}})


def always_fail(address, port, timeout):
    return (False, None, "no route to host")


class ManualOverrideImmediateTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ny-conn-ovr-")
        nodes = [{"name": "box", "machine_id": "id-box", "ready": True,
                  "addresses": [{"type": "InternalIP", "address": "10.0.0.1"}]}]
        self.c = connections.Connections(store_with(nodes), self.dir, probe=always_fail)
        self.c.tick()
        self.rid = next(iter(self.c.records))

    def test_typed_address_is_used_at_once_even_when_the_machine_is_off(self):
        # The machine is unplugged (probe fails), but a manual address is authoritative:
        # it becomes the active address straight away instead of waiting to be verified.
        self.c.update(self.rid, {"lan_override": "10.50.0.5"})
        lan = self.c.records[self.rid]["lan"]
        self.assertEqual(lan["address"], "10.50.0.5")       # used right away
        self.assertEqual(lan["candidate"], "10.50.0.5")
        self.assertEqual(lan["state"], "unreachable")       # reachability still reported honestly
        self.assertEqual(self.c.records[self.rid]["settings"]["lan_override"], "10.50.0.5")

    def test_a_discovered_address_still_waits_to_verify(self):
        # Without an override, an address that doesn't answer stays a candidate and does
        # NOT silently become the active address -- only typed addresses are immediate.
        self.c.tick(force_ids={self.rid})
        lan = self.c.records[self.rid]["lan"]
        self.assertEqual(lan["candidate"], "10.0.0.1")
        self.assertEqual(lan["address"], "")                # not promoted while unverified
        self.assertEqual(lan["state"], "unreachable")


class AddressInUseTests(unittest.TestCase):
    """The address set for a node is the one that is checked, used by the agent reader, and shown."""

    def setUp(self):
        self.node = {"name": "box", "machine_id": "id-box", "ready": True, "internal_ip": "10.0.0.1", "tailscale_ip": "100.64.0.7",
                     "addresses": [{"type": "InternalIP", "address": "10.0.0.1"}]}
        self.asked, self.down = [], set()
        self.c = connections.Connections(store_with([self.node]), tempfile.mkdtemp(prefix="ny-conn-use-"), probe=self.probe)
        self.c.tick()

    def probe(self, address, port, timeout):
        self.asked.append(address)
        return (False, None, "timed out") if address in self.down else (True, 1.0, "")

    def shown(self, **more):
        node = dict(self.node, **more)
        self.c.annotate({"nodes": [node]})
        return node

    def test_automatic_keeps_the_kubernetes_address_first(self):
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["10.0.0.1", "100.64.0.7"])
        node = self.shown()
        self.assertEqual((node["address"], node["address_typed"], node["address_path"], node["reach"]), ("10.0.0.1", False, "lan", "both"))

    def test_the_machines_own_tailscale_address_is_checked(self):
        self.assertIn("100.64.0.7", self.asked)

    def test_typed_address_is_checked_used_and_shown(self):
        self.asked.clear()
        self.c.update("id-box", {"lan_override": "10.0.0.99"})
        self.assertIn("10.0.0.99", self.asked)
        self.assertNotIn("10.0.0.1", self.asked)
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["10.0.0.99", "100.64.0.7"])
        node = self.shown()
        self.assertEqual((node["address"], node["address_typed"]), ("10.0.0.99", True))

    def test_typed_host_name_is_checked_and_used_as_typed(self):
        self.c.update("id-box", {"lan_override": "box.lan"})
        self.assertIn("box.lan", self.asked)
        self.assertEqual(self.c.targets("box", "10.0.0.1")[0], "box.lan")

    def test_typed_address_is_used_with_failover_off(self):
        self.c.update("id-box", {"lan_override": "10.0.0.99", "failover": False})
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["10.0.0.99"])

    def test_preferring_tailscale_uses_it_first(self):
        self.c.update("id-box", {"preference": "tailscale"})
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["100.64.0.7", "10.0.0.1"])
        self.c.update("id-box", {"failover": False})
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["100.64.0.7"])

    def test_tailscale_first_once_the_lan_stops_answering(self):
        self.down.add("10.0.0.1")
        self.c.test("id-box")
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["100.64.0.7", "10.0.0.1"])
        self.assertEqual(self.shown()["reach"], "tailscale")

    def test_a_path_turned_off_is_not_used(self):
        self.c.update("id-box", {"lan_enabled": False})
        self.assertEqual(self.c.targets("box", "10.0.0.1"), ["100.64.0.7"])

    def test_an_unknown_node_keeps_its_own_address(self):
        self.assertEqual(self.c.targets("new", "10.0.0.8"), ["10.0.0.8"])

    def test_the_page_shows_the_address_that_answered(self):
        node = self.shown(agent_address="100.64.0.7")
        self.assertEqual((node["address"], node["address_path"]), ("100.64.0.7", "tailscale"))

    def test_an_old_record_of_the_same_name_is_neither_used_nor_editable(self):
        old = json.loads(json.dumps(self.c.records["id-box"]))
        old["id"] = "id-old"
        old["settings"]["lan_override"] = "10.9.9.9"
        self.c.records = {"id-old": old, "id-box": self.c.records["id-box"]}      # (the old one comes first)
        self.assertEqual(self.c.targets("box", "10.0.0.1")[0], "10.0.0.1")
        self.assertEqual({r["id"]: r["current"] for r in self.c.view()}, {"id-old": False, "id-box": True})
        with self.assertRaises(connections.ConnectionError_) as e:
            self.c.update("id-old", {"lan_override": "10.0.0.5"})
        self.assertEqual(e.exception.code, 409)

    def test_agent_reader_asks_the_set_addresses_in_order(self):
        poller = agents.AgentPoller("")
        poller.targets = self.c.targets
        self.c.update("id-box", {"lan_override": "10.0.0.99"})
        asked = []
        poller._fetch = lambda address, token: asked.append(address) or ({"ok": 1} if address == "100.64.0.7" else None)
        self.assertEqual(poller._fetch_any("box", "10.0.0.1", "t"), ({"ok": 1}, "100.64.0.7"))
        self.assertEqual(asked, ["10.0.0.99", "100.64.0.7"])

    def test_terminal_connects_to_the_typed_address(self):
        ctx = SimpleNamespace(store=store_with([self.node]), connections=self.c)
        term = SimpleNamespace(ctx=ctx, _tailnet=lambda: (None, [], ""), available=lambda: (True, ""), ssh="/usr/bin/ssh", systemd_run="",
                               demo=True, kubectl=None, kubeconfig="", user="me", tailscale="")
        address = lambda: terminal.Terminals.targets(term)["targets"][1]["address"]  # noqa: E731
        self.assertEqual(address(), "100.64.0.7")
        self.c.update("id-box", {"lan_override": "box.lan"})
        self.assertEqual(address(), "box.lan")

    def test_alert_says_whether_a_silent_node_answers(self):
        gone = {"ready": False, "ready_status": "Unknown", "ready_reason": "NodeStatusUnknown", "ready_message": "", "ready_since": 1,
                "conditions": {}, "mem_used": None, "mem_total": None, "cpu_used": None, "cpu_cores": None, "disk_used": None, "disk_total": None}
        def title(node):
            state = {"nodes": [node], "pods": [], "workloads": [], "services": [], "volumes": [], "namespaces": [], "errors": []}
            return next(a["title"] for a in analysis.alerts(state) if a.get("ref") == "box")
        self.assertIn("up, but Kubernetes can't hear it", title(self.shown(**gone)))
        self.down |= {"10.0.0.1", "100.64.0.7"}
        self.c.test("id-box")
        self.assertIn("is offline", title(self.shown(**gone)))


class DirectProbeTests(unittest.TestCase):
    def test_lan_checks_use_the_ports_the_fallback_leaves_alone(self):
        shell = (ROOT / "lib" / "modules" / "tsfallback.sh").read_text(encoding="utf-8")
        self.assertIn('TSFB_PORTS="%d-%d"' % connections.DIRECT_PORTS, shell)
        with socket.create_server(("127.0.0.1", 0)) as srv:
            ok, ms, err = connections.direct_probe("127.0.0.1", srv.getsockname()[1], 2)
            peer = srv.accept()[1]
        self.assertTrue(ok, err)
        self.assertTrue(connections.DIRECT_PORTS[0] <= peer[1] <= connections.DIRECT_PORTS[1])


if __name__ == "__main__":
    unittest.main()
