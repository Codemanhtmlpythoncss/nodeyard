import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import aiapi  # noqa: E402

PLAN = """Model: x.gguf  (17.3 GiB, already on node-1)
Context: 24576 tokens, f16 KV cache spread across the nodes:
  node-1              1.20 GiB of cache
  (recommended; the RAM could hold up to 32768 but the rest is kept free for the compute buffer so the model doesn't reload-loop. Set a fixed size with --ctx N)
"""


class Backend:
    def __init__(self, text, status="ok", split=None):
        self.text, self.status, self.runs = text, status, []
        self.store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": split}}})

    def run(self, action, p, env=None):
        self.runs.append((action, dict(p)))
        return "job-1"

    def job(self, jid, since):
        return {"lines": self.text.splitlines(), "next": 99, "status": self.status}

    def cancel_job(self, jid):
        pass


def route(backend):
    ctx = SimpleNamespace(store=backend.store, get_routes={}, post_routes={}, post_limits={})
    with patch.object(aiapi, "Live", lambda *a, **k: backend):
        aiapi.register(ctx, SimpleNamespace())
    return ctx.get_routes["/api/ai/ctxmax"]


class Handler:
    def __init__(self):
        self.out = []

    def _json(self, payload, status=200, *_a):
        self.out.append((payload, status))


class CtxMaxTests(unittest.TestCase):
    def ask(self, backend, **q):
        h = Handler()
        route(backend)(h, {k: [v] for k, v in q.items()})
        return h.out[-1][0]

    def test_parses_recommended_and_ceiling(self):
        b = Backend(PLAN)
        r = self.ask(b, file="x.gguf", local="1", kv="q8_0", nodes="node-1,node-2")
        self.assertEqual((r["ok"], r["ctx"], r["max"]), (True, 24576, 32768))
        action, p = b.runs[0]
        self.assertEqual((action, p["ctx"], p["kv_cache"], p["local"], p["nodes"]), ("plan", "max", "q8_0", True, ["node-1", "node-2"]))

    def test_cached(self):
        b = Backend(PLAN)
        r = route(b)
        for _ in range(2):
            r(Handler(), {"file": ["x.gguf"], "local": ["1"]})
        self.assertEqual(len(b.runs), 1)

    def test_single_number_when_no_ceiling(self):
        r = self.ask(Backend("Context: 8192 tokens, f16 KV cache spread across the nodes:\n"), file="x.gguf", repo="a/b")
        self.assertEqual((r["ctx"], r["max"]), (8192, 8192))

    def test_flags_loaded_model(self):
        r = self.ask(Backend(PLAN, split={"model": "old.gguf", "loaded": True}), file="x.gguf", local="1")
        self.assertEqual(r["measured_with"], "old.gguf")

    def test_failed_plan_reports_last_line(self):
        r = self.ask(Backend("Not even the smallest version fits.", status="failed"), file="x.gguf", local="1")
        self.assertFalse(r["ok"])
        self.assertIn("smallest version", r["error"])


if __name__ == "__main__":
    unittest.main()
