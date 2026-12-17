"""Settings › Agent prompts: API apps' (Hermes') prompts are shrunk before the model reads them."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import agentprompt  # noqa: E402
import controlapi  # noqa: E402
from tests.test_controlapi_nonstream import register_chat  # noqa: E402

LONG = "Run a shell command on the user's machine. " + "It supports many options and details. " * 30
TOOLS = [{"type": "function", "function": {"name": "terminal", "description": LONG, "parameters": {
    "type": "object", "properties": {"command": {"type": "string", "description": "The command. " * 20}}, "required": ["command"]}}}]
SYSTEM = "You are Hermes.   \n\n\n\n" + ("Rule. " * 3000)


class ShrinkTests(unittest.TestCase):
    def msgs(self):
        return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": "hi   \n\n\n\nthere"}]

    def test_off_is_untouched(self):
        m, t, saved = agentprompt.shrink(self.msgs(), TOOLS, "off")
        self.assertEqual(m, self.msgs())
        self.assertIs(t, TOOLS)
        self.assertEqual(saved, 0)

    def test_lean_shortens_tools_and_tidies_system_only(self):
        m, t, saved = agentprompt.shrink(self.msgs(), TOOLS, "lean")
        self.assertLess(len(t[0]["function"]["description"]), 200)
        self.assertNotIn("\n\n\n", m[0]["content"])
        self.assertEqual(m[1]["content"], "hi   \n\n\n\nthere")          # the user's words stay as written
        self.assertGreater(saved, 0)
        self.assertEqual(agentprompt.shrink(self.msgs(), TOOLS, "lean"), (m, t, saved))   # deterministic (cache reuse)

    def test_tight_cuts_long_system_and_param_text(self):
        m, t, _ = agentprompt.shrink(self.msgs(), TOOLS, "tight")
        self.assertLessEqual(len(m[0]["content"]), agentprompt.TIGHT_SYSTEM_CHARS + 80)
        self.assertTrue(m[0]["content"].startswith("You are Hermes."))
        self.assertNotIn("description", t[0]["function"]["parameters"]["properties"]["command"])

    def test_mode_default_and_saved(self):
        self.assertEqual(agentprompt.mode(SimpleNamespace()), "lean")
        prefs = {"ai_agent_prompt": "tight"}
        self.assertEqual(agentprompt.mode(SimpleNamespace(settings=SimpleNamespace(prefs=lambda: prefs))), "tight")
        prefs["ai_agent_prompt"] = "bogus"
        self.assertEqual(agentprompt.mode(SimpleNamespace(settings=SimpleNamespace(prefs=lambda: prefs))), "lean")


class RouteTests(unittest.TestCase):
    def test_chat_route_sends_the_shrunk_prompt(self):
        class Backend:
            store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": {
                "model": "sample.gguf", "loaded": True, "ready": True, "ctx": 4096, "shares": []}}}})

            @staticmethod
            def targets():
                return {"targets": [{"id": "split", "kind": "split", "name": "sample", "model": "sample.gguf", "ready": True}]}

            @staticmethod
            def disk_models():
                return {"in_use": "sample.gguf", "nodes": [{"node": "node-1", "items": [{"kind": "model", "name": "sample.gguf", "bytes": 100}]}], "downloads": []}

            @staticmethod
            def ollama_overview():
                return []

            @staticmethod
            def split_slots():
                return {"processing": 0}

        seen = []

        def fake_fit(messages, tools, *_a):
            seen.append((messages, tools))
            raise ValueError("stop here")
        out = []
        h = SimpleNamespace(_json=lambda payload, status=200, *_a: out.append((payload, status)), headers={})
        route = register_chat(Backend())
        with patch.object(controlapi.ctxfit, "fit", side_effect=fake_fit):
            route(h, {"model": "split", "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": "hi"}], "tools": TOOLS})
        messages, tools = seen[0]
        self.assertLess(len(tools[0]["function"]["description"]), 200)
        self.assertNotIn("\n\n\n", messages[0]["content"])


if __name__ == "__main__":
    unittest.main()
