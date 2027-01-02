"""An API key without "Load and unload" can chat only with a model that is already loaded."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import aiapi  # noqa: E402
import controlapi  # noqa: E402


class Backend:
    def __init__(self, split=None, ollama=()):
        self.store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": split} if split else {}}})
        self._ollama = list(ollama)
        self.started = []

    def disk_models(self):
        return {"in_use": "", "nodes": [{"node": "node-1", "items": [{"kind": "model", "name": "sample.gguf", "bytes": 100},
                                                                      {"kind": "model", "name": "other.gguf", "bytes": 100}]}],
                "downloads": []}

    def ollama_overview(self):
        return self._ollama

    def targets(self):
        return {"targets": []}

    def run(self, action, params):
        self.started.append((action, params))
        return "job-1"


UNLOADED = {"model": "sample.gguf", "loaded": False, "ready": False, "ctx": 4096, "shares": []}
READY = {"model": "sample.gguf", "loaded": True, "ready": True, "ctx": 4096, "shares": []}


class NoLoadTests(unittest.TestCase):
    def prepare(self, backend, target, may_load):
        rows, _ = controlapi.describe(backend)
        return controlapi.prepare_chat_target(backend, target, {}, rows, may_load=may_load)

    def test_unloaded_split_model_is_refused_without_starting_a_load(self):
        backend = Backend(UNLOADED)
        with self.assertRaises(aiapi.AIError) as e:
            self.prepare(backend, "split", may_load=False)
        self.assertEqual(e.exception.code, 409)
        self.assertIn("may not load models", str(e.exception))
        self.assertEqual(backend.started, [])
        self.assertEqual(self.prepare(backend, "split", may_load=True), ("split", "job-1"))   # the owner's key still loads

    def test_switching_to_another_file_is_refused(self):
        backend = Backend(READY)
        with self.assertRaises(aiapi.AIError) as e:
            self.prepare(backend, "split:other.gguf", may_load=False)
        self.assertIn("other.gguf", str(e.exception))
        self.assertEqual(backend.started, [])

    def test_the_loaded_model_still_answers(self):
        backend = Backend(READY)
        self.assertEqual(self.prepare(backend, "split", may_load=False), ("split", ""))
        self.assertEqual(backend.started, [])

    def test_ollama_model_must_already_be_loaded(self):
        backend = Backend(ollama=[{"node": "n1", "pod": "ollama-abc", "models": [
            {"name": "qwen2.5:7b", "loaded": True}, {"name": "llama3", "loaded": False}]}])
        self.assertEqual(controlapi.ollama_needs_load(backend, "ollama:ollama-abc:qwen2.5:7b"), "")
        self.assertIn("llama3", controlapi.ollama_needs_load(backend, "ollama:ollama-abc:llama3"))
        self.assertIn("llama3", controlapi.ollama_needs_load(backend, "ollama:llama3"))
        self.assertEqual(controlapi.ollama_needs_load(backend, "ollama:ollama-abc:unknown"), "")   # Ollama answers that itself


if __name__ == "__main__":
    unittest.main()
