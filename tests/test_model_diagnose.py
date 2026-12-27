"""The check that says why the model can't be reached, where people meet it: a failed chat, keep-warm, Full refresh,
the page's route and the command. The check itself is tested in test_modelpath.py."""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import agentapi  # noqa: E402
import aiapi  # noqa: E402
import demo  # noqa: E402
import demoai  # noqa: E402
import lifecycle  # noqa: E402
import modelpath  # noqa: E402

CHAT = {"messages": [{"role": "user", "content": "hi"}]}


class Path_:
    """A finished check, standing in for the real one."""
    def __init__(self, cause="checksum", why="Ping gets through. Turn it off and on."):
        self.cause, self.why, self.asked = cause, why, []

    def explain(self, target):
        self.asked.append(target)
        return self.why

    def check(self, target="split", deep=False):
        self.asked.append((target, deep))
        return {"cause": self.cause, "summary": self.why, "fix": "", "steps": []}


def live(path=None):
    split = {"model": "a.gguf", "alias": "a", "loaded": True, "ready": True}
    store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": split}, "pods": [], "nodes": [], "services": []}})
    b = aiapi.Live(store, "", "", tempfile.mkdtemp())
    b._resolve = lambda target: ("192.0.2.1", 8080, {}, "a")
    b.path = path
    return b


class ToolChatTests(unittest.TestCase):
    """A chat with tools runs in yardcode, which reaches the model by itself and says so in its own words."""
    def turn(self, events, path):
        import queue
        ag = agentapi.Agents(SimpleNamespace(ai=SimpleNamespace(explain_failure=lambda t: path.explain(t))), SimpleNamespace(demo=True))
        q = queue.Queue()
        pr = SimpleNamespace(q=q, alive=True, busy=True, owner="me", send=lambda o: [q.put(e) for e in events] if o["type"] == "user" else None)
        seen = []
        turn = SimpleNamespace(push=seen.append, finished=False, finish=lambda r, d: seen.append((r, d)))
        ag._work(pr, turn, "hi", "split")
        return seen

    def test_a_model_that_cannot_be_reached_is_explained(self):
        for text in ("Can't reach the model API at 192.0.2.1:8080 (timed out).", "The model API stopped answering (timed out).",
                     "The connection to the model broke (timed out)."):
            p = Path_()
            seen = self.turn([{"type": "error", "text": text}, {"type": "done", "text": ""}], p)
            self.assertEqual(seen[0], {"type": "error", "text": text + " Ping gets through. Turn it off and on."})
            self.assertEqual(p.asked, ["split"])

    def test_other_errors_stay_as_they_are(self):
        p = Path_()
        ev = {"type": "error", "text": "That's too long for the model."}
        self.assertEqual(self.turn([ev, {"type": "done", "text": ""}], p)[0], ev)
        self.assertEqual(p.asked, [])

    def test_the_words_are_the_ones_yardcode_uses(self):
        src = (ROOT / "yardcode" / "src" / "yardcode" / "client.py").read_text()
        for words in agentapi.CUT_OFF:
            self.assertIn('"' + words, src)

    def test_the_page_offers_the_check_for_all_of_them(self):
        page = (DASHBOARD / "web" / "ai.js").read_text()
        for words in ("Couldn't reach the model",) + agentapi.CUT_OFF:
            self.assertIn('"' + words + '"', page)

    def test_the_check_windows_buttons_have_a_name_of_their_own(self):
        """data-model is on the Ollama buttons too: a click on those must not start a check."""
        web = DASHBOARD / "web"
        self.assertIn('closest("[data-mc]")', (web / "modelcheck.js").read_text())
        for f in sorted(web.glob("*.js")):
            if f.name != "modelcheck.js":
                self.assertNotRegex(f.read_text(), r"data-mc\b", f.name)


def no_way_through(self):
    raise TimeoutError("timed out")


class FailedChatTests(unittest.TestCase):
    def fail(self, backend, on_conn=None, target="split"):
        with patch.object(http.client.HTTPConnection, "connect", no_way_through):
            with self.assertRaises(aiapi.AIError) as e:
                backend._open_chat(target, CHAT, on_conn)
        return str(e.exception)

    def test_the_error_says_why(self):
        p = Path_()
        self.assertEqual(self.fail(live(p)), "Couldn't reach the model: timed out. Ping gets through. Turn it off and on.")
        self.assertEqual(p.asked, ["split"])

    def test_the_error_is_as_before_when_nothing_is_known(self):
        self.assertEqual(self.fail(live(Path_(why=""))), "Couldn't reach the model: timed out")
        self.assertEqual(self.fail(live(None)), "Couldn't reach the model: timed out")

    def test_a_stopped_chat_is_not_checked(self):
        p = Path_()
        self.fail(live(p), on_conn=lambda conn: setattr(conn, "nodeyard_stopped", True))
        self.assertEqual(p.asked, [])


class FullRefreshTests(unittest.TestCase):
    def check(self, path):
        b = live(path)
        b.split_slots = lambda: {"processing": False}
        with patch.object(http.client.HTTPConnection, "connect", no_way_through):
            return b.check_split()

    def test_a_broken_way_there_does_not_reload_the_model(self):
        for cause in modelpath.WAY_CAUSES:
            r = self.check(Path_(cause))
            self.assertEqual(r["state"], "unreachable", cause)       # (server.py reloads only "stale" and "broken")
            self.assertIn("Ping gets through", r["detail"])

    def test_a_hung_model_is_still_reloaded(self):
        self.assertEqual(self.check(Path_("hung"))["state"], "broken")
        self.assertEqual(self.check(None)["state"], "broken")

    def test_the_page_has_words_for_it(self):
        self.assertIn("unreachable:", (DASHBOARD / "web" / "app.js").read_text(encoding="utf-8"))


class KeepWarmTests(unittest.TestCase):
    def run_ping(self, backend):
        prefs = {}
        lc = lifecycle.Lifecycle(backend, lambda: dict(prefs), prefs.update)
        started = []
        with patch.object(lifecycle.threading, "Thread", lambda target, **k: SimpleNamespace(start=lambda: started.append(target))), \
                patch.object(lc, "_should_warm", lambda *a: True):
            lc._keep_warm(1000, {"model": "a.gguf"}, lc.settings())
        started[0]()
        return lc

    def backend(self, **more):
        def ping():
            raise TimeoutError("timed out")
        split = {"model": "a.gguf", "loaded": True, "ready": True}
        return SimpleNamespace(store=SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": split}}}), jobs_running=lambda: False,
                               warm_ping=ping, ollama_overview=lambda: [], **more)

    def test_the_event_says_why(self):
        lc = self.run_ping(self.backend(explain_failure=lambda target: "It is switched off."))
        self.assertIn("Keep-warm ping failed: timed out. It is switched off.", [e["message"] for e in lc.events])
        self.assertEqual(lc.view()["split"]["warm_error"], "timed out. It is switched off.")

    def test_without_an_explanation_it_is_as_before(self):
        lc = self.run_ping(self.backend())
        self.assertIn("Keep-warm ping failed: timed out.", [e["message"] for e in lc.events])
        self.assertEqual(lc.view()["split"]["warm_error"], "timed out")


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.source = demo.DemoSource()
        state = self.source.collect()
        self.ctx = SimpleNamespace(store=SimpleNamespace(snapshot=lambda: {"state": state}), source=self.source, get_routes={}, post_routes={}, post_limits={})
        aiapi.register(self.ctx, SimpleNamespace(demo=True))

    def ask(self, **body):
        got = []
        self.ctx.post_routes["/api/ai/diagnose"](SimpleNamespace(_json=lambda data, code=200: got.append((code, data))), body)
        return got[0]

    def test_a_working_model(self):
        code, r = self.ask()
        self.assertEqual((code, r["ok"], r["result"]["cause"], r["result"]["deep"]), (200, True, "ok", False))
        self.assertEqual([s["state"] for s in r["result"]["steps"]], ["ok"] * 5)

    def test_after_a_chat_that_could_not_get_through(self):
        with self.assertRaises(aiapi.AIError) as e:
            self.ctx.ai.open_chat("split", {"messages": [{"role": "user", "content": "pretend you can't be reached"}]})
        self.assertTrue(str(e.exception).startswith("Couldn't reach the model: timed out. Ping reaches the model"), e.exception)
        r = self.ask(target="split", deep=True)[1]["result"]
        self.assertEqual((r["cause"], r["deep"]), ("checksum", True))
        self.assertIn("there", [s["id"] for s in r["steps"]])
        self.assertTrue(r["log"])

    def test_only_true_means_deep(self):
        self.assertFalse(self.ask(deep="false")[1]["result"]["deep"])

    def test_one_deep_check_at_a_time(self):
        self.ctx.ai.path.deep_lock.acquire()
        code, r = self.ask(deep=True)
        self.assertEqual((code, r["ok"]), (409, False))
        self.assertIn("already running", r["error"])

    def test_an_unknown_model(self):
        self.assertEqual(self.ask(target="ollama:nope:x")[1]["result"]["cause"], "none")

    def test_the_real_dashboard_gets_the_real_check(self):
        ctx = SimpleNamespace(store=self.ctx.store, get_routes={}, post_routes={}, post_limits={})
        aiapi.register(ctx, SimpleNamespace(kubeconfig="/tmp/k", state_dir=tempfile.mkdtemp()))
        self.assertIs(type(ctx.ai.path), modelpath.Checker)
        self.assertEqual(ctx.ai.path.kubeconfig, "/tmp/k")


class CommandTests(unittest.TestCase):
    def run_it(self, *args):
        with tempfile.TemporaryDirectory() as d:
            env = dict(os.environ, NODEYARD_DEMO_DIR=os.path.join(d, "nodeyard-demo"), NO_COLOR="1")
            return subprocess.run([str(ROOT / "bin" / "nodeyard"), "--demo", "ai", "split", "diagnose", *args], capture_output=True, text=True, timeout=120, env=env)

    def test_it_lists_every_step(self):
        p = self.run_it("--quick")
        self.assertEqual(p.returncode, 0, p.stderr)
        for words in ("is in the cluster", "Connections reach the model's port", "The model answers"):
            self.assertIn(words, p.stdout)

    def test_json(self):
        p = self.run_it("--json")
        self.assertEqual(p.returncode, 0, p.stderr)
        r = json.loads(p.stdout)
        self.assertEqual((r["ok"], r["cause"], r["deep"]), (True, "ok", True))

    def test_an_unknown_option(self):
        self.assertEqual(self.run_it("--nope").returncode, 2)


if __name__ == "__main__":
    unittest.main()
