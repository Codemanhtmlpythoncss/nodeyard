import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import aiapi  # noqa: E402


class Backend:
    def __init__(self, processing):
        self.processing = processing
        self.runs = []
        self.store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": {"model": "big.gguf"}}}})

    def split_slots(self):
        if self.processing is None:
            raise aiapi.AIError("no model", 502)
        return {"processing": self.processing}

    def run(self, action, body):
        self.runs.append(action)
        return "job-1"


def run_route(backend):
    ctx = SimpleNamespace(store=backend.store, get_routes={}, post_routes={}, post_limits={})
    with patch.object(aiapi, "Live", lambda *a, **k: backend):
        aiapi.register(ctx, SimpleNamespace())
    return ctx.post_routes["/api/run"]


class Handler:
    def __init__(self):
        self.out = []

    def _json(self, payload, status=200, *_a):
        self.out.append((payload, status))

    def _forwarded(self):
        return None


class SwitchGuardTests(unittest.TestCase):
    def call(self, backend, body):
        h = Handler()
        run_route(backend)(h, body)
        return h.out[-1]

    def test_switch_refused_while_answering(self):
        b = Backend(True)
        payload, status = self.call(b, {"action": "switch", "file": "x.gguf"})
        self.assertEqual(status, 409)
        self.assertTrue(payload["answering"])
        self.assertIn("big", payload["error"])
        self.assertEqual(b.runs, [])

    def test_force_switches_anyway(self):
        b = Backend(True)
        payload, status = self.call(b, {"action": "split-unload", "force": True})
        self.assertEqual((status, payload["job"]), (200, "job-1"))

    def test_idle_or_unknown_model_switches(self):
        for state in (False, None):
            b = Backend(state)
            payload, status = self.call(b, {"action": "deploy", "file": "x.gguf"})
            self.assertEqual(status, 200)

    def test_other_actions_not_guarded(self):
        b = Backend(True)
        _, status = self.call(b, {"action": "split-load"})
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
