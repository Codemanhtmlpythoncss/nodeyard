"""Why the model can't be reached: every step from the dashboard's server to the model is checked, and the answer names
the step that broke."""
import http.server
import socket
import sys
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import modelpath  # noqa: E402

OK = {"ok": True, "ms": 3}
LATE = {"ok": False, "why": "timed out"}
REFUSED = {"ok": False, "why": "refused"}


def state(**kw):
    pod = {"namespace": "ai-split", "name": "llama-main-1", "node": "yard-4", "ip": "10.42.4.9", "status": "Running", "ready": "1/1",
           "restarts": 0, "last_reason": "", "last_finished": 0}
    pod.update(kw.pop("pod", {}))
    node = {"name": "yard-4", "ready": True, "ready_since": 1, "internal_ip": "192.168.1.13", "server_path": "lan"}
    node.update(kw.pop("node", {}))
    split = {"model": "m.gguf", "alias": "m", "loaded": True, "ready": True, "stale": None, "main_node": "yard-4"}
    split.update(kw.pop("split", {}))
    return {"nodes": [node], "pods": [pod], "ai": {"split": split},
            "services": [{"namespace": "ai-split", "name": "llama", "cluster_ip": "10.43.0.9"}]}


class FakeProbe:
    """What the network says. calls: what was asked."""
    def __init__(self, kubelet=OK, pod=OK, service=OK, ping=True, health=None, offload="", sums=(0, 0), local=False, busy=False):
        self.answers = {("192.168.1.13", 10250): kubelet, ("10.42.4.9", 8080): pod, ("10.43.0.9", 8080): service}
        self._ping, self._health, self._offload, self._sums, self._local, self._busy = ping, health, offload, list(sums), local, busy
        self.calls = []

    def tcp(self, host, port, timeout):
        self.calls.append(("tcp", host, port))
        return dict(self.answers[(host, port)])

    def health(self, host, port, path, timeout):
        return dict(self._health or {"status": 200, "ms": 20})

    def ping(self, host, timeout):
        return self._ping

    def offload(self):
        return self._offload

    def bad_sums(self):
        return self._sums.pop(0) if len(self._sums) > 1 else self._sums[0]

    def is_local(self, ip):
        return self._local

    def busy(self):
        return self._busy


NO_ANSWER = {"why": "timed out"}


def check(st, **probe):
    return modelpath.diagnose(st, "split", FakeProbe(**probe), now=1000)


class Causes(unittest.TestCase):
    def step(self, r, sid):
        return next(s for s in r["steps"] if s["id"] == sid)

    def test_all_good(self):
        r = check(state())
        self.assertTrue(r["ok"])
        self.assertEqual(r["cause"], "ok")
        self.assertEqual([s["state"] for s in r["steps"]], ["ok"] * len(r["steps"]))
        self.assertIn("answers", r["summary"])

    def test_ping_works_but_connections_do_not_over_tailscale(self):
        r = check(state(node={"server_path": "tailscale"}), pod=LATE, service=LATE, health=NO_ANSWER, ping=True, offload="on")
        self.assertEqual(r["cause"], "checksum")
        self.assertIn("checksum", r["summary"])
        self.assertIn("yard-4", r["summary"] + r["fix"])
        self.assertEqual(self.step(r, "link")["state"], "ok")
        self.assertIn("Tailscale", self.step(r, "link")["detail"])
        self.assertEqual(self.step(r, "podnet")["state"], "fail")
        self.assertEqual(self.step(r, "answer")["state"], "skip")

    def test_bad_checksums_arriving_here_name_the_other_machine(self):
        r = check(state(), pod=LATE, service=LATE, health=NO_ANSWER, sums=(5, 9), offload="off")
        self.assertEqual(r["cause"], "checksum")
        self.assertIn("4", self.step(r, "podnet")["detail"])

    def test_ping_works_and_nothing_points_at_checksums(self):
        r = check(state(), pod=LATE, service=LATE, health=NO_ANSWER, offload="off")
        self.assertEqual(r["cause"], "blocked")

    def test_the_lan_with_offload_on_is_normal(self):
        # every healthy cluster has it on: only a redirected path breaks it
        self.assertEqual(check(state(), pod=LATE, service=LATE, health=NO_ANSWER, offload="on")["cause"], "blocked")

    def test_pod_network_down(self):
        r = check(state(), pod=LATE, service=LATE, health=NO_ANSWER, ping=False)
        self.assertEqual(r["cause"], "podnet")
        self.assertIn("8472", r["fix"])

    def test_machine_out_of_reach(self):
        r = check(state(), kubelet=LATE, pod=LATE, service=LATE, health=NO_ANSWER, ping=False)
        self.assertEqual(r["cause"], "link")
        self.assertIn("yard-4", r["summary"])

    def test_machine_not_ready(self):
        r = check(state(node={"ready": False, "ready_since": 0, "changed": 820}), kubelet=LATE, pod=LATE, service=LATE, health=NO_ANSWER, ping=False)
        self.assertEqual(r["cause"], "machine")
        self.assertEqual(self.step(r, "machine")["state"], "fail")

    def test_out_of_memory(self):
        r = check(state(split={"ready": False}, pod={"status": "CrashLoopBackOff", "ready": "0/1", "restarts": 4, "last_reason": "OOMKilled", "last_finished": 940}),
                  pod=REFUSED, service=REFUSED, health={"why": "refused"})
        self.assertEqual(r["cause"], "crashed")
        self.assertIn("memory", r["summary"])

    def test_loading_and_unloaded_and_nothing_there(self):
        self.assertEqual(check(state(split={"ready": False}, pod={"ready": "0/1"}), health={"status": 503, "ms": 2})["cause"], "loading")
        self.assertEqual(check(state(split={"loaded": False, "ready": False}))["cause"], "unloaded")
        st = state()
        st["ai"] = {}
        self.assertEqual(check(st)["cause"], "none")

    def test_model_hangs(self):
        r = check(state(), health=NO_ANSWER)
        self.assertEqual(r["cause"], "hung")

    def test_only_the_cluster_address_is_broken(self):
        r = check(state(), service=LATE, health=NO_ANSWER)
        self.assertEqual(r["cause"], "service")

    def test_same_machine_needs_no_link(self):
        r = check(state(), local=True)
        self.assertEqual(self.step(r, "link")["state"], "ok")
        self.assertIn("same machine", self.step(r, "link")["detail"])

    def test_it_came_back_after_a_crash(self):
        r = check(state(pod={"restarts": 1, "last_reason": "OOMKilled", "last_finished": 940}))
        self.assertEqual(r["cause"], "restarted")
        self.assertIn("memory", r["summary"])

    def test_busy_is_said(self):
        r = check(state(), busy=True)
        self.assertTrue(r["ok"])
        self.assertIn("another request", self.step(r, "answer")["detail"])

    def test_a_broken_probe_is_not_checked_not_a_crash(self):
        class Bad(FakeProbe):
            def ping(self, host, timeout):
                raise RuntimeError("no ping here")

            def offload(self):
                raise OSError("no")
        r = modelpath.diagnose(state(), "split", Bad(pod=LATE, service=LATE, health=NO_ANSWER), now=1000)
        self.assertEqual(r["cause"], "podnet")

    def test_an_ollama_model(self):
        st = state()
        st["pods"].append({"namespace": "ai-inference", "name": "ollama-x", "node": "yard-4", "ip": "10.42.4.9", "status": "Running",
                           "ready": "1/1", "restarts": 0, "last_reason": "", "last_finished": 0})
        probe = FakeProbe()
        probe.answers[("10.42.4.9", 11434)] = OK
        self.assertEqual(modelpath.diagnose(st, "ollama:ollama-x:llama3", probe, now=1000)["cause"], "ok")
        self.assertEqual(modelpath.diagnose(st, "ollama:gone:llama3", probe, now=1000)["cause"], "none")


class Deep(unittest.TestCase):
    """The deep check also asks the model from its own machine, and reads that machine's count of damaged packets."""
    def go(self, answer, **probe):
        self.script = ""

        def remote(node, script):
            self.script = script
            if isinstance(answer, Exception):
                raise answer
            return answer
        return modelpath.diagnose(state(), "split", FakeProbe(**probe), now=1000, remote=remote, logs=lambda ns, pod: "2026-12-27T20:00:00.1Z srv  log one\n2026-12-27T20:00:01.1Z E second\n")

    def test_fine_over_there_and_damaged_packets(self):
        r = self.go("health ok\nbad_sums 7\nend\n", pod=LATE, service=LATE, health=NO_ANSWER, ping=True)
        self.assertEqual(r["cause"], "checksum")
        step = next(s for s in r["steps"] if s["id"] == "there")
        self.assertEqual(step["state"], "ok")
        self.assertIn("7", " ".join(s["detail"] for s in r["steps"]))
        self.assertIn("http://10.42.4.9:8080/health", self.script)
        self.assertEqual(r["log"], ["srv  log one", "E second"])

    def test_the_model_hangs_on_its_own_machine_too(self):
        r = self.go("health no download timed out\nbad_sums 0\nend\n", pod=LATE, service=LATE, health=NO_ANSWER, ping=True)
        self.assertEqual(r["cause"], "hung")

    def test_no_helper_is_not_a_crash(self):
        r = self.go(RuntimeError("helper didn't start"), pod=LATE, service=LATE, health=NO_ANSWER, ping=False)
        self.assertEqual(r["cause"], "podnet")
        self.assertEqual(next(s for s in r["steps"] if s["id"] == "there")["state"], "skip")

    def test_only_plain_addresses_reach_the_script(self):
        st = state(pod={"ip": "10.42.4.9; reboot"})
        seen = []
        probe = FakeProbe(health=NO_ANSWER)
        probe.answers[("10.42.4.9; reboot", 8080)] = LATE
        modelpath.diagnose(st, "split", probe, now=1000, remote=lambda n, s: seen.append(s) or "")
        self.assertEqual(seen, [])


class Explain(unittest.TestCase):
    def test_one_sentence_for_a_failed_chat(self):
        text = modelpath.sentence(check(state(), pod=LATE, service=LATE, health=NO_ANSWER, ping=False))
        self.assertIn("yard-4", text)
        self.assertNotIn("\n", text)

    def test_it_answers_again(self):
        self.assertIn("again", modelpath.sentence(check(state())))


class RealProbe(unittest.TestCase):
    """The probes against real sockets on this machine."""
    @classmethod
    def setUpClass(cls):
        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(503 if self.path == "/loading" else 200)
                self.end_headers()

            def log_message(self, *a):
                pass
        cls.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def test_tcp_and_health(self):
        p = modelpath.Probe()
        self.assertTrue(p.tcp("127.0.0.1", self.port, 1)["ok"])
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            free = s.getsockname()[1]
        self.assertEqual(p.tcp("127.0.0.1", free, 1)["why"], "refused")
        self.assertEqual(p.health("127.0.0.1", self.port, "/health", 1)["status"], 200)
        self.assertEqual(p.health("127.0.0.1", self.port, "/loading", 1)["status"], 503)

    def test_a_server_that_takes_the_connection_and_says_nothing(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            s.listen(1)
            t = time.time()
            self.assertEqual(modelpath.Probe().health("127.0.0.1", s.getsockname()[1], "/health", 0.5)["why"], "timed out")
            self.assertLess(time.time() - t, 2)

    def test_own_address(self):
        self.assertTrue(modelpath.Probe().is_local("127.0.0.1"))
        self.assertFalse(modelpath.Probe().is_local("192.0.2.1"))

    def test_checksum_counter(self):
        text = "Ip: a b\nIp: 1 2\nUdp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors InCsumErrors\nUdp: 9 8 7 6 5 4 38\n"
        self.assertEqual(modelpath.parse_bad_sums(text), 38)
        self.assertIsNone(modelpath.parse_bad_sums("nothing"))


if __name__ == "__main__":
    unittest.main()
