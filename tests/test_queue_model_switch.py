import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "share" / "nodeyard" / "dashboard"))

import aiapi
import controlapi


class Clock:
    now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, s):
        self.now += s


class Turn:
    id = "t"

    def __init__(self):
        self.events = []

    def push(self, e):
        self.events.append(e)


class QueueSwitchTests(unittest.TestCase):
    def test_waits_for_other_change_then_loads_and_never_uses_old_model(self):
        clock = Clock()
        tries = []

        def start():
            tries.append(clock.now)
            if clock.now < 25:
                raise aiapi.AIError("Another change to the model is still running (Switch to: other.gguf). Wait for it to finish.", 409)
            return "job-2"

        def snapshot():
            # the OLD model stays ready while the other switch runs; ours is ready 10 s after it starts
            ready = clock.now < 25 or clock.now >= 35
            return {"state": {"ai": {"split": {"ready": ready, "load": {"phase": "loading", "pct": 50}}}}}

        backend = SimpleNamespace(store=SimpleNamespace(snapshot=snapshot), job=lambda j, s: {"status": "running", "lines": []})
        turn = Turn()
        ok = controlapi.wait_for_split_load(backend, "split:mine.gguf", "", turn, timeout=600, clock=clock, pause=clock.sleep, start=start)
        self.assertTrue(ok)
        self.assertGreaterEqual(clock.now, 35)  # did not answer with the old model at t=0
        waits = [e for e in turn.events if e["nodeyard"]["stage"] == "waiting"]
        self.assertEqual(len(waits), 3)  # t=0, 10, 20
        self.assertIn("Switch to: other.gguf", waits[0]["choices"][0]["delta"]["content"])
        self.assertEqual(turn.events[-1]["nodeyard"]["stage"], "ready")

    def test_other_errors_still_raise(self):
        def start():
            raise aiapi.AIError("No downloaded split model matches 'x'.", 404)
        backend = SimpleNamespace(store=SimpleNamespace(snapshot=lambda: {}), job=lambda j, s: None)
        with self.assertRaises(aiapi.AIError):
            controlapi.wait_for_split_load(backend, "m", "", Turn(), clock=Clock(), pause=lambda s: None, start=start)


    def _backend(self, processing):
        class B:
            started = []

            def split_slots(self):
                return {"processing": processing}

            def run(self, action, params):
                self.started.append(action)
                return "job"
        b = B()
        b.store = SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": {"model": "old.gguf", "ready": True, "ctx": 8192}}}})
        return b

    def test_no_switch_while_loaded_model_is_answering(self):
        b = self._backend(True)
        rows = [{"id": "split:new.gguf", "kind": "split", "file": "new.gguf"}]
        with self.assertRaises(aiapi.AIError) as e:
            controlapi.prepare_chat_target(b, "split:new.gguf", {}, rows)
        self.assertTrue(controlapi.is_busy(e.exception))
        self.assertIn("finishing another chat", controlapi.busy_line(e.exception, 5))
        self.assertEqual(b.started, [])

    def test_switches_when_idle_and_same_model_never_waits(self):
        b = self._backend(False)
        rows = [{"id": "split:new.gguf", "kind": "split", "file": "new.gguf"}, {"id": "split:old.gguf", "kind": "split", "file": "old.gguf"}]
        self.assertEqual(controlapi.prepare_chat_target(b, "split:new.gguf", {}, rows), ("split", "job"))
        busy = self._backend(True)
        self.assertEqual(controlapi.prepare_chat_target(busy, "split:old.gguf", {}, rows), ("split", ""))


if __name__ == "__main__":
    unittest.main()
