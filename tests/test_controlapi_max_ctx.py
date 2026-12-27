"""Settings' "Max for RAM" reaches loads started through the control API, and a request isn't fitted into
8k while a --ctx max load works out its real context."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import controlapi  # noqa: E402


class Backend:
    def __init__(self):
        self.started = []
        self.split = {"model": "old.gguf", "alias": "old", "loaded": True, "ready": True, "ctx": "8192", "shares": []}
        self.store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": dict(self.split)}}})

    def disk_models(self):
        return {"in_use": "old.gguf", "downloads": [], "nodes": [{"node": "node-1", "items": [
            {"kind": "model", "name": "old.gguf", "bytes": 100}, {"kind": "model", "name": "new.gguf", "bytes": 100}]}]}

    def ollama_overview(self):
        return []

    def targets(self):
        return {"targets": [{"id": "split", "kind": "split", "name": "old", "model": "old.gguf", "ready": True}]}

    def split_slots(self):
        return {"processing": False}

    def run(self, action, params):
        self.started.append((action, dict(params)))
        return "job-1"


def routes(backend, settings=None):
    ctx = SimpleNamespace(ai=backend, get_routes={}, post_routes={}, post_limits={})
    if settings is not None:
        ctx.settings = SimpleNamespace(chat_defaults=lambda: dict(settings))
    with patch.dict(sys.modules, {"webtools": SimpleNamespace(register=lambda ctx, args: None)}):
        controlapi.register(ctx, SimpleNamespace())
    return ctx


class Handler:
    def __init__(self):
        self.out = []

    def _json(self, payload, status=200, *_a):
        self.out.append((payload, status))


class PrepareTests(unittest.TestCase):
    def test_switch_uses_the_default_before_the_old_models_context(self):
        b = Backend()
        rows, _ = controlapi.describe(b)
        used = {}
        controlapi.prepare_chat_target(b, "split:new.gguf", {}, rows, default_ctx="max", used=used)
        self.assertEqual(b.started[-1][1]["ctx"], "max")
        self.assertEqual(used, {"ctx": "max", "file": "new.gguf"})

    def test_request_context_still_wins(self):
        b = Backend()
        rows, _ = controlapi.describe(b)
        controlapi.prepare_chat_target(b, "split:new.gguf", {"ctx": 16384}, rows, default_ctx="max")
        self.assertEqual(b.started[-1][1]["ctx"], 16384)

    def test_no_default_keeps_the_old_models_context(self):
        b = Backend()
        rows, _ = controlapi.describe(b)
        controlapi.prepare_chat_target(b, "split:new.gguf", {}, rows)
        self.assertEqual(b.started[-1][1]["ctx"], "8192")


class LoadRouteTests(unittest.TestCase):
    def load(self, settings, body=None):
        b = Backend()
        h = Handler()
        routes(b, settings).post_routes["/api/v1/models/load"](h, dict({"model": "new.gguf"}, **(body or {})))
        return b.started[-1][1]["ctx"]

    def test_settings_max(self):
        self.assertEqual(self.load({"context_max": True, "context_length": 8192}), "max")

    def test_settings_number(self):
        self.assertEqual(self.load({"context_max": False, "context_length": 32768}), 32768)

    def test_no_settings(self):
        self.assertEqual(self.load(None), 8192)

    def test_asked_for(self):
        self.assertEqual(self.load({"context_max": True}, {"ctx": 4096}), 4096)


class ChatSwitchTests(unittest.TestCase):
    def chat(self, settings):
        b = Backend()
        ctx = routes(b, settings)
        seen = {}

        def fake_nonstream(h, backend, target, requested_model, payload, wait_for_split, load_job, start_later=None, refit=None):
            seen.update(payload=payload, refit=refit, target=target, load_job=load_job)
        big = "word " * 8000   # more than fits in 8k (checked below), well under 64k
        with patch.object(controlapi, "chat_nonstream", fake_nonstream):
            ctx.post_routes["/api/v1/chat/completions"](Handler(), {"model": "split:new.gguf", "messages": [{"role": "user", "content": big}]})
        return b, seen

    def test_max_load_fits_after_loading(self):
        b, seen = self.chat({"context_max": True})
        self.assertEqual(b.started, [("switch", {"local": True, "file": "new.gguf", "ctx": "max", "keep_old": True})])
        self.assertEqual(seen["load_job"], "job-1")
        self.assertIsNotNone(seen["refit"], "the fit waits for the context the load really gets")
        self.assertEqual(seen["payload"]["messages"][-1]["content"].count("word"), 8000, "not cut to 8k before the load")
        # loaded with a big context: the request fits as it is
        b.split.update(model="new.gguf", ctx="65536")
        seen["refit"]()
        self.assertEqual(seen["payload"]["messages"][-1]["content"].count("word"), 8000)

    def test_message_is_too_big_for_8k(self):
        fitted, _t, _m, report = controlapi.ctxfit.fit([{"role": "user", "content": "word " * 8000}], None, 8192, 0)
        self.assertTrue(report)
        self.assertLess(fitted[-1]["content"].count("word"), 8000)

    def test_fixed_context_fits_before(self):
        b, seen = self.chat({"context_max": False})
        self.assertEqual(b.started[0][1]["ctx"], "8192")
        self.assertIsNone(seen["refit"])


class WantsMaxTests(unittest.TestCase):
    def test_words(self):
        self.assertTrue(controlapi.wants_max("max"))
        self.assertTrue(controlapi.wants_max(" Auto "))
        self.assertFalse(controlapi.wants_max(8192))
        self.assertFalse(controlapi.wants_max("8192"))


if __name__ == "__main__":
    unittest.main()
