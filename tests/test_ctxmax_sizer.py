"""The background "Max for RAM" sizer (ctxmax.py): quick answers, estimates, never a made-up 8k."""
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import ctxmax  # noqa: E402

PLAN = """Context: 24576 tokens, f16 KV cache spread across the nodes:
  (recommended; the RAM could hold up to 32768 but the rest is kept free)
  Trained context: 131072 tokens
"""


class Backend:
    """A plan that ends when `gate` is set (at once by default)."""

    def __init__(self, text=PLAN, status="ok", where=None):
        self.text, self.status, self.where = text, status, where
        self.gate = threading.Event()
        self.gate.set()
        self.runs, self.cancelled = [], []

    def run(self, action, p, env=None):
        self.runs.append((action, dict(p), dict(env or {})))
        return "job-%d" % len(self.runs)

    def job(self, jid, since):
        if not self.gate.is_set():
            return {"lines": [], "next": since, "status": "running"}
        return {"lines": [{"text": ln} for ln in self.text.splitlines()], "next": 99, "status": self.status}

    def cancel_job(self, jid):
        self.cancelled.append(jid)

    def model_location(self, file):
        return self.where


def wait_idle(sizer):
    for done in list(sizer.running.values()):
        done.wait(5)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def q(kv="f16", **extra):
    return dict({"file": "x.gguf", "ctx": "max", "kv_cache": kv, "local": True}, **extra)


class ParseTests(unittest.TestCase):
    def test_reads_recommended_ceiling_and_trained(self):
        self.assertEqual(ctxmax.parse(PLAN), {"ctx": 24576, "max": 32768, "trained": 131072})

    def test_fixed_load_line(self):
        self.assertEqual(ctxmax.parse("Context set to 65536 tokens (the RAM could hold up to 70000)"), {"ctx": 65536, "max": 70000})

    def test_nothing(self):
        self.assertIsNone(ctxmax.parse("Not even the smallest version fits."))

    def test_scale_by_cache_bytes(self):
        # f16 is 2 bytes a value, q4_0 18/32: the same RAM holds 2 / 0.5625 = 3.55x the tokens
        out = ctxmax.scale({"ctx": 8192, "max": 16384}, "f16", "q4_0")
        self.assertEqual(out, {"ctx": 29096 // 256 * 256, "max": 58254 // 256 * 256})

    def test_scale_capped_at_trained(self):
        out = ctxmax.scale({"ctx": 24576, "max": 32768, "trained": 32768}, "f16", "q4_0")
        self.assertEqual((out["ctx"], out["max"]), (32768, 32768))

    def test_scale_too_small(self):
        self.assertIsNone(ctxmax.scale({"ctx": 256, "max": 256}, "q4_0", "f16"))


class SizerTests(unittest.TestCase):
    def test_exact_when_plan_is_quick(self):
        b = Backend()
        out = ctxmax.CtxMax(b).ask(q(), wait=2)
        self.assertEqual((out["ctx"], out["max"], out["exact"]), (24576, 32768, True))

    def test_pending_not_8k_while_slow(self):
        b = Backend()
        b.gate.clear()
        s = ctxmax.CtxMax(b, sleep=lambda _s: b.gate.wait(0.05))
        out = s.ask(q(), wait=0)
        self.assertEqual(out, {"pending": True})
        self.assertNotIn("ctx", out)
        self.assertEqual(s.ask(q(), wait=0), {"pending": True})
        self.assertEqual(len(b.runs), 1, "one plan per question, however often it's asked")
        b.gate.set()
        wait_idle(s)
        self.assertTrue(s.ask(q(), wait=0)["exact"])

    def test_other_cache_type_gives_estimate(self):
        b = Backend()
        s = ctxmax.CtxMax(b, sleep=lambda _s: b.gate.wait(0.05))
        s.ask(q("f16"), wait=2)
        b.gate.clear()
        out = s.ask(q("q8_0"), wait=0)
        self.assertTrue(out["estimate"])
        self.assertTrue(out["pending"])
        self.assertEqual(out["basis"], "f16")
        self.assertEqual(out["ctx"], int(24576 * 2 / (34 / 32)) // 256 * 256)
        b.gate.set()
        wait_idle(s)

    def test_stale_answer_is_estimate_while_refreshing(self):
        b, clock = Backend(), Clock()
        s = ctxmax.CtxMax(b, clock=clock, sleep=lambda _s: b.gate.wait(0.05))
        s.ask(q(), wait=2)
        clock.t += ctxmax.FRESH + 1
        b.gate.clear()
        out = s.ask(q(), wait=0)
        self.assertEqual((out["ctx"], out["estimate"], out["basis"], out["pending"]), (24576, True, "earlier", True))
        b.gate.set()
        wait_idle(s)
        self.assertEqual(len(b.runs), 2)

    def test_kept_on_disk(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "ctxmax.json")
            clock = Clock()
            ctxmax.CtxMax(Backend(), path=path, clock=clock).ask(q(), wait=2)
            with open(path, encoding="utf-8") as f:
                self.assertEqual(len(json.load(f)["answers"]), 1)
            b = Backend()
            out = ctxmax.CtxMax(b, path=path, clock=clock).ask(q(), wait=0)
            self.assertEqual((out["ctx"], out["exact"]), (24576, True))
            self.assertEqual(b.runs, [], "a fresh answer on disk needs no new plan")

    def test_tuning_is_part_of_the_question(self):
        b, tuning = Backend(), [[]]
        s = ctxmax.CtxMax(b, extra_key=lambda: tuning[0])
        s.ask(q(), wait=2)
        tuning[0] = ["--reserve", "node-1=2"]
        s.ask(q(), wait=2)
        self.assertEqual(len(b.runs), 2)

    def test_failed_plan_says_why_and_waits_before_retrying(self):
        b, clock = Backend("Not even the smallest version fits.", status="failed"), Clock()
        s = ctxmax.CtxMax(b, clock=clock)
        out = s.ask(q(), wait=2)
        self.assertIn("smallest version", out["error"])
        s.ask(q(), wait=2)
        self.assertEqual(len(b.runs), 1)
        clock.t += ctxmax.RETRY_AFTER + 1
        s.ask(q(), wait=2)
        self.assertEqual(len(b.runs), 2)

    def test_slow_plan_is_cancelled(self):
        b = Backend()
        b.gate.clear()
        with patch.object(ctxmax, "PLAN_TIMEOUT", 0):
            out = ctxmax.CtxMax(b, sleep=lambda _s: None).ask(q(), wait=2)
        self.assertEqual(b.cancelled, ["job-1"])
        self.assertIn("still sizes its context", out["error"])

    def test_location_hint_skips_the_disk_scan(self):
        b = Backend(where=("node-2", 1234))
        ctxmax.CtxMax(b).ask(q(), wait=2)
        self.assertEqual(b.runs[0][2], {"NODEYARD_SPLIT_PLAN_JSON": "1", "NODEYARD_SPLIT_LOCAL_AT": "node-2 1234"})

    def test_no_hint_for_a_download(self):
        b = Backend(where=("node-2", 1234))
        ctxmax.CtxMax(b).ask({"file": "x.gguf", "ctx": "max", "kv_cache": "f16", "repo": "a/b"}, wait=2)
        self.assertEqual(b.runs[0][2], {"NODEYARD_SPLIT_PLAN_JSON": "1"})

    def test_measured_with_loaded_model(self):
        out = ctxmax.CtxMax(Backend(), loaded_model=lambda: "old.gguf").ask(q(), wait=2)
        self.assertEqual(out["measured_with"], "old.gguf")


class ModelLocationTests(unittest.TestCase):
    def live(self, nodes, deleted=None):
        import aiapi
        live = object.__new__(aiapi.Live)
        live.models_lock = threading.Lock()
        live.models_cache = (0, {"nodes": nodes}) if nodes is not None else None
        live.models_deleted = deleted or {}
        return live

    def test_biggest_copy(self):
        live = self.live([{"node": "node-1", "items": [{"kind": "model", "name": "x.gguf", "bytes": 10}]},
                          {"node": "node-2", "items": [{"kind": "model", "name": "x.gguf", "bytes": 99}]}])
        self.assertEqual(live.model_location("x.gguf"), ("node-2", 99))

    def test_unknown(self):
        self.assertIsNone(self.live(None).model_location("x.gguf"))
        self.assertIsNone(self.live([{"node": "node-1", "items": []}]).model_location("x.gguf"))
        gone = self.live([{"node": "node-1", "items": [{"kind": "model", "name": "x.gguf", "bytes": 10}]}], {"x.gguf": (0, [])})
        self.assertIsNone(gone.model_location("x.gguf"))


if __name__ == "__main__":
    unittest.main()
