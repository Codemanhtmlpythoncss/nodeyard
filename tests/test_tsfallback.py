"""Reaching cluster machines over Tailscale while their LAN address doesn't
answer (lib/modules/tsfallback.sh), and a worker telling the cluster that its
own address changed (lib/modules/ipfollow.sh)."""
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from test_relink import BASH, ROOT

NODES = ("k3s kubectl *get nodes -o jsonpath=*tailscale-ip*\t0\t"
         "yard-1|true|192.168.1.10|192.168.1.10|||10.42.0.0/24\\n"
         "yard-2||192.168.1.11|192.168.1.11|100.90.0.2||10.42.1.0/24\\n"
         "yard-4||192.168.1.13|192.168.1.13|||10.42.3.0/24\n")
TS0 = "ip -4 -o addr show dev tailscale0 scope global\t0\t5: tailscale0    inet 100.101.102.103/32 scope global tailscale0\n"
STATUS = ("tailscale status\t0\t100.101.102.103 yard-1 me@ linux -\\n100.90.0.2 yard-2 me@ linux -\\n"
          "100.90.0.4 yard-4-1 me@ linux active; direct\\n100.90.0.9 yard-4 me@ linux offline\n")
LAN2 = "curl *--connect-to yard-2:10250:192.168.1.11:10250*\t0\t\n"
TS4 = "curl *--connect-to yard-4:10250:100.90.0.4:10250*\t0\t\n"


class Demo(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "demo" / "fs"
        self.log = Path(self.tmp.name) / "log"

    def nodeyard(self, *args, rules="", ok=True):
        path = Path(self.tmp.name) / "rules"
        path.write_text(rules)
        env = dict(os.environ, NODEYARD_DEMO_DIR=str(self.root.parent), NODEYARD_COLOR="never",
                   NODEYARD_SHIM_RULES_EXTRA=str(path), NODEYARD_SHIM_LOG=str(self.log))
        r = subprocess.run([BASH, str(ROOT / "bin" / "nodeyard"), "--demo", *args], capture_output=True, text=True, env=env, timeout=120)
        if ok:
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r

    def on(self, rules):
        r = self.nodeyard("--json", "tailscale-fallback", "on", rules=rules)
        d = json.loads(r.stdout.strip().splitlines()[-1])
        return {n["name"]: n for n in d["nodes"]}, "\n".join(p.get("summary", "") for p in d["plan"])


@unittest.skipUnless(BASH, "needs bash 4 or newer")
class FallbackTests(Demo):
    def test_only_the_missing_machine_goes_over_tailscale(self):
        nodes, plan = self.on(LAN2 + TS4 + STATUS + TS0 + NODES)
        self.assertEqual(nodes["yard-2"]["path"], "lan")
        self.assertEqual((nodes["yard-4"]["path"], nodes["yard-4"]["tailscale_ip"]), ("tailscale", "100.90.0.4"))
        self.assertNotIn("yard-1", nodes)    # itself
        self.assertIn("-d 192.168.1.13/32 -p tcp -m tcp ! --sport 28100:28299 -j DNAT --to-destination 100.90.0.4", plan)
        self.assertIn("-d 192.168.1.13/32 -p udp -m udp --dport 8472 -j DNAT --to-destination 100.90.0.4", plan)
        self.assertIn("-d 10.42.3.0/24 -p tcp -m tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1190", plan)
        self.assertNotIn("192.168.1.11", plan)
        # The LAN itself is tested from ports that are never redirected.
        lan = [line for line in self.log.read_text().splitlines() if ":192.168.1.1" in line and "curl" in line]
        self.assertTrue(lan)
        self.assertTrue(all("--local-port 28100-28299" in line for line in lan), lan)

    def test_another_machine_at_the_address_is_never_used(self):
        # Both addresses answer, but with a certificate for another machine.
        wrong = "curl *yard-4:10250:*\t60\t\n"
        nodes, plan = self.on(LAN2 + wrong + STATUS + TS0 + NODES)
        self.assertEqual(nodes["yard-4"]["path"], "none")
        self.assertNotIn("DNAT", plan)

    def test_goes_back_only_when_the_lan_is_steady(self):
        self.on(LAN2 + TS4 + STATUS + TS0 + NODES)
        back = "curl *yard-4:10250:192.168.1.13:10250*\t0\t\n" + LAN2 + TS4 + STATUS + TS0 + NODES
        paths = [self.on(back)[0]["yard-4"]["path"] for _ in range(3)]
        self.assertEqual(paths, ["tailscale", "tailscale", "lan"])

    # The network card is told to work out checksums for the pod network (its own words: "tx checksum offload"), and
    # redirecting such a packet leaves a wrong checksum in it: the other machine drops every TCP packet, while ping works.
    OFFLOAD = "ethtool -k flannel.1\t0\tFeatures for flannel.1:\\n\\ttx-checksum-ipv4: off [fixed]\\n\\ttx-checksum-ip-generic: %s\\n\n"

    def offload_file(self):
        return self.root / "var/lib/nodeyard/relink/tsfb-checksums"

    def test_pod_network_checksums_are_made_here_while_redirected(self):
        _, plan = self.on(self.OFFLOAD % "on" + LAN2 + TS4 + STATUS + TS0 + NODES)
        off = plan.find("ethtool -K flannel.1 tx-checksum-ip-generic off")
        self.assertGreaterEqual(off, 0, plan)
        self.assertLess(off, plan.find("DNAT"))     # before the first packet is redirected
        self.assertTrue(self.offload_file().exists())
        # k3s makes flannel.1 again when it restarts, with the setting back on: it is switched off again
        _, plan = self.on(self.OFFLOAD % "on" + LAN2 + TS4 + STATUS + TS0 + NODES)
        self.assertIn("ethtool -K flannel.1 tx-checksum-ip-generic off", plan)
        _, plan = self.on(self.OFFLOAD % "off" + LAN2 + TS4 + STATUS + TS0 + NODES)
        self.assertNotIn("ethtool -K", plan)

    def test_checksums_go_back_with_the_lan(self):
        self.on(self.OFFLOAD % "on" + LAN2 + TS4 + STATUS + TS0 + NODES)
        back = self.OFFLOAD % "off" + "curl *yard-4:10250:192.168.1.13:10250*\t0\t\n" + LAN2 + TS4 + STATUS + TS0 + NODES
        plans = [self.on(back)[1] for _ in range(4)]
        self.assertEqual(["ethtool -K flannel.1 tx-checksum-ip-generic on" in p for p in plans], [False, False, True, False], plans)
        self.assertFalse(self.offload_file().exists())

    def test_checksums_go_back_when_it_is_turned_off(self):
        self.on(self.OFFLOAD % "on" + LAN2 + TS4 + STATUS + TS0 + NODES)
        r = self.nodeyard("--json", "tailscale-fallback", "off", rules=self.OFFLOAD % "off" + LAN2 + TS4 + STATUS + TS0 + NODES)
        self.assertIn("ethtool -K flannel.1 tx-checksum-ip-generic on", r.stdout)
        self.assertFalse(self.offload_file().exists())

    def test_checksums_someone_else_switched_off_are_left_alone(self):
        all_lan = "curl *yard-4:10250:192.168.1.13:10250*\t0\t\n" + LAN2 + STATUS + TS0 + NODES
        for state, rules in (("on", all_lan), ("off", LAN2 + TS4 + STATUS + TS0 + NODES)):
            _, plan = self.on(self.OFFLOAD % state + rules)
            self.assertNotIn("ethtool -K", plan)
            self.assertFalse(self.offload_file().exists())

    def test_nothing_is_left_when_the_last_other_machine_is_removed(self):
        self.on(LAN2 + TS4 + STATUS + TS0 + NODES)
        state = self.root / "var/lib/nodeyard/relink"
        self.assertTrue((state / "tsfb").exists())
        (state / "tsfb-nodes").unlink()    # (the node list is read again after a while)
        alone = NODES.split("\t")[0] + "\t0\tyard-1|true|192.168.1.10|192.168.1.10|||10.42.0.0/24\n"
        self.assertEqual(self.on(TS4 + STATUS + TS0 + alone), ({}, ""))
        self.assertFalse((state / "tsfb").exists())

    def test_nothing_without_tailscale_or_when_off(self):
        nodes, plan = self.on(LAN2 + TS4 + STATUS + NODES)
        self.assertEqual((nodes, plan), ({}, ""))
        self.on(LAN2 + TS4 + STATUS + TS0 + NODES)
        r = self.nodeyard("--json", "tailscale-fallback", "off", rules=LAN2 + TS4 + STATUS + TS0 + NODES)
        d = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertEqual((d["enabled"], d["nodes"]), (False, []))
        self.nodeyard("relink", "--auto", rules=LAN2 + TS4 + STATUS + TS0 + NODES)
        self.assertFalse((self.root / "var/lib/nodeyard/relink/tsfb").exists())

    def test_the_timer_does_it_and_does_not_restart_k3s_for_it(self):
        down = ("k3s kubectl get nodes -o jsonpath=*backend-data*\t0\t"
                "yard-1|True|2026-10-06T08:00:00Z|192.168.1.10|{}|192.168.1.10|10.42.0.0/24\\n"
                "yard-4|Unknown|2026-11-16T08:00:00Z|192.168.1.13|{}|192.168.1.13|10.42.3.0/24\n")
        rules = down + LAN2 + TS4 + STATUS + TS0 + NODES
        self.nodeyard("relink", "--auto", rules=rules)
        state = (self.root / "var/lib/nodeyard/relink/tsfb").read_text()
        self.assertRegex(state, r"(?m)^yard-4\|192\.168\.1\.13\|100\.90\.0\.4\|tailscale\|")
        # It answers only through this server's redirect, so nothing counts down
        # to a restart of k3s here.
        self.assertRegex((self.root / "var/lib/nodeyard/relink/node-yard-4").read_text(), r"(?m)^answering=$")

    def down(self, *others):
        """yard-4 is only there over Tailscale and hasn't reported in."""
        rows = ["yard-1|True|2026-10-06T08:00:00Z|192.168.1.10|{}|192.168.1.10|10.42.0.0/24", *others,
                "yard-4|Unknown|2026-11-16T08:00:00Z|192.168.1.13|{}|192.168.1.13|10.42.3.0/24"]
        return ("k3s kubectl get nodes -o jsonpath=*backend-data*\t0\t" + "\\n".join(rows) + "\n"
                "ip -4 route get 192.168.1.1*\t0\t192.168.1.13 dev wlan0 src 192.168.1.10\n"
                "k3s kubectl get node yard-4 -o jsonpath=*InternalIP*\t0\t192.168.1.13 \n"
                "ping -c1 -W2 yard-4\t0\t\nping -c1 -W2 192.168.1.13\t1\t\nping *192.168.1.13\t1\t\n"
                + LAN2 + TS4 + STATUS + TS0 + NODES)

    def link_reset(self):
        f = self.root / "var/lib/nodeyard/relink/server"
        return bool(f.exists() and re.search(r"(?m)^link=\d+$", f.read_text()))

    def test_a_stuck_port_is_still_reset_for_a_node_that_cannot_reach_back(self):
        # The redirect is only this server's half: until the node has its own,
        # switching the stuck port off and on is what lets it report in.
        self.nodeyard("relink", "--auto", rules=self.down())
        self.assertTrue(self.link_reset())

    def test_the_port_is_left_alone_while_another_node_answers_on_it(self):
        other = "yard-2|True|2026-10-06T08:00:00Z|192.168.1.11|{}|192.168.1.11|10.42.1.0/24"
        self.nodeyard("relink", "--auto", rules="ping *192.168.1.11\t0\t\n" + self.down(other))
        self.assertFalse(self.link_reset())

    def test_relink_by_hand_resets_the_port_too(self):
        r = self.nodeyard("--json", "--yes", "relink", rules=self.down())
        d = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertTrue(d["link_reset"], r.stdout + r.stderr)
        self.assertFalse(d["restarted_server"])
        self.assertIn("answers only over Tailscale", r.stdout + r.stderr)

    def test_a_worker_publishes_with_its_own_kubelet_login(self):
        # k3s-controller may list nodes, but only the kubelet may write its own.
        agent = self.root / "var/lib/rancher/k3s/agent"
        agent.mkdir(parents=True)
        for name in ("k3scontroller", "kubelet"):
            (agent / f"{name}.kubeconfig").write_text("")
        k3s = self.root / "k3s"
        k3s.write_text(f'#!/bin/sh\necho "$(basename "$KUBECONFIG") $*" >>"{self.log}"\n')
        k3s.chmod(0o755)
        script = """
            ny_cmd() { :; }; ny_cfg_schema_add() { :; }; ny_simulating() { return 1; }
            ny_path() { printf '%s%s\\n' "$R" "$1"; }
            NY_STATE="$R/state" NY_K3S_BIN=/k3s K3S_ROLE=agent
            . "$1"
            TSFB_SELF=yard-4 TSFB_FRESH=1
            tsfb_kubectl get nodes
            tsfb_publish 100.90.0.4 tailscale 0"""
        r = subprocess.run([BASH, "-euo", "pipefail", "-c", script, "t", str(ROOT / "lib/modules/tsfallback.sh")],
                           capture_output=True, text=True, env=dict(os.environ, R=str(self.root)), timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        read, write = self.log.read_text().splitlines()
        self.assertTrue(read.startswith("k3scontroller.kubeconfig kubectl "), read)
        self.assertTrue(write.startswith("kubelet.kubeconfig kubectl "), write)
        self.assertIn(" patch node yard-4 ", write)
        self.assertIn('"nodeyard/tailscale-ip":"100.90.0.4","nodeyard/server-path":"tailscale"', write)
        # 'kubectl patch --subresource=status' reads nodes/status first, which neither may do.
        self.assertNotIn("subresource", write)

    def test_install_on_every_worker(self):
        r = self.nodeyard("--dry-run", "relink-watch", "install", "--all")
        self.assertIn("nodeyard-relink.timer", r.stdout + r.stderr)
        self.assertNotEqual(self.nodeyard("relink-watch", "install", "--bad", ok=False).returncode, 0)


@unittest.skipUnless(BASH, "needs bash 4 or newer")
class IpFollowTests(Demo):
    UNIT = ("[Service]\nExecStart=/usr/local/bin/k3s \\\n    agent \\\n\t'--node-ip' \\\n\t'192.168.1.13' \\\n"
            "\t'--flannel-iface' \\\n\t'eth0' \\\n\t'--node-label' \\\n\t'was=1192.168.1.130' \\\n")

    def setUp(self):
        super().setUp()
        self.nodeyard("--json", "tailscale-fallback", "status")    # makes the demo's files
        self.unit = self.root / "etc/systemd/system/k3s-agent.service"
        self.unit.parent.mkdir(parents=True, exist_ok=True)
        self.unit.write_text(self.UNIT)
        self.unit.chmod(0o644)
        conf = self.root / "etc/nodeyard/cluster.conf"
        text = conf.read_text()
        self.name = re.search(r'\[node "([^"]+)"\]', text).group(1)
        conf.write_text(re.sub(r"(?m)^(\s*role\s*=\s*).*$", r"\1agent", text, count=1))

    def rules(self, address):
        line = "2: eth0    inet %s/24 brd 192.168.1.255 scope global eth0" % address
        return ("ip -4 -o addr show dev eth0 scope global\t0\t%s\nip -4 -o addr show scope global\t0\t%s\n" % (line, line)) + NODES

    def round(self, address):
        self.nodeyard("relink", "--auto", rules=self.rules(address))
        return self.unit.read_text()

    def test_same_address_changes_nothing(self):
        self.round("192.168.1.13")
        self.assertEqual(self.round("192.168.1.13"), self.UNIT)

    def test_new_address_is_written_after_two_rounds(self):
        self.assertEqual(self.round("192.168.1.77"), self.UNIT)
        text = self.round("192.168.1.77")
        self.assertIn("'--node-ip' \\\n\t'192.168.1.77' \\", text)
        self.assertIn("was=1192.168.1.130", text)    # only whole addresses
        self.assertNotIn("'192.168.1.13'", text)

    def test_another_nodes_address_is_never_taken(self):
        self.round("192.168.1.11")
        self.assertEqual(self.round("192.168.1.11"), self.UNIT)

    def test_tailscale_and_dhcp_failures_are_no_new_address(self):
        for address in ("100.90.0.4", "169.254.7.7"):
            self.round(address)
            self.assertEqual(self.round(address), self.UNIT)


if __name__ == "__main__":
    unittest.main()
