import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import controlapi  # noqa: E402
from tests.test_controlapi_nonstream import register_chat  # noqa: E402


class ContextOverflowCodeTests(unittest.TestCase):
    def test_openai_error_keeps_numeric_code_by_default(self):
        out = []
        h = SimpleNamespace(_json=lambda payload, status=200: out.append((payload, status)))
        controlapi.openai_error(h, "bad", 400)
        self.assertEqual(out[0][0]["error"]["code"], 400)
        self.assertEqual(out[0][1], 400)

    def test_too_big_request_uses_context_length_exceeded(self):
        class Backend:
            store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": {
                "model": "sample.gguf", "loaded": True, "ready": True, "ctx": 4096, "shares": [],
            }}}})

            @staticmethod
            def targets():
                return {"targets": [{"id": "split", "kind": "split", "name": "sample", "model": "sample.gguf", "ready": True}]}

            @staticmethod
            def disk_models():
                return {"in_use": "sample.gguf", "nodes": [{"node": "node-1", "items": [
                    {"kind": "model", "name": "sample.gguf", "bytes": 100}]}], "downloads": []}

            @staticmethod
            def ollama_overview():
                return []

            @staticmethod
            def split_slots():
                return {"processing": 0}

            def open_chat(self, *_a, **_k):
                raise AssertionError("must not reach the model")

        out = []
        h = SimpleNamespace(_json=lambda payload, status=200, *_a: out.append((payload, status)), headers={})
        route = register_chat(Backend())
        with patch.object(controlapi.ctxfit, "fit", side_effect=ValueError("This request is too big for the model's 4096-token memory")):
            route(h, {"model": "split", "messages": [{"role": "user", "content": "hi"}]})
        payload, status = out[-1]
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "context_length_exceeded")
        self.assertIn("too big", payload["error"]["message"])


if __name__ == "__main__":
    unittest.main()
