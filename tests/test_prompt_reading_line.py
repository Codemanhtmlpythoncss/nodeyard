"""The API shows Hermes-style clients that the prompt is being read, without a wall of loading lines."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import aiapi  # noqa: E402
import controlapi as c  # noqa: E402
import ctxfit  # noqa: E402


def pp(done, total, cache=0):
    return json.dumps({"choices": [{"index": 0, "delta": {}}], "prompt_progress": {"processed": done, "total": total, "cache": cache}}).encode()


class PromptReaderTests(unittest.TestCase):
    def setUp(self):
        self.now = [0.0]
        self.t = c.prompt_reader("abc", "m", clock=lambda: self.now[0])

    def text(self, out):
        return out[0]["choices"][0]["delta"]["content"] if out else ""

    def test_lines_every_15_seconds_with_eta(self):
        self.assertIn("Reading the prompt", self.text(self.t(pp(512, 8000))))
        self.now[0] = 5
        self.assertEqual(self.t(pp(1000, 8000)), [])                 # too soon
        self.now[0] = 20
        line = self.text(self.t(pp(2512, 8000)))
        self.assertIn("31%", line)
        self.assertIn("left", line)
        self.assertTrue(line.startswith(ctxfit.LOADING_PREFIXES))

    def test_other_chunks_pass_and_small_prompts_stay_quiet(self):
        self.assertIsNone(self.t(b'{"choices":[{"delta":{"content":"hi"}}]}'))
        self.assertEqual(self.t(pp(100, 200)), [])
        self.assertEqual(self.t(pp(8900, 9000, cache=8800)), [])      # mostly cached

    def test_history_strips_reading_lines(self):
        m = [{"role": "assistant", "content": "⏳ Reading the prompt ░░ (0%)…\n⏳ Reading the prompt ▓░ (10%)…\nHello"}]
        self.assertEqual(ctxfit.strip_loading(m)[0]["content"], "Hello")

    def test_pump_stream_uses_transform(self):
        class Resp:
            def __init__(self, lines):
                self.lines = list(lines)

            def readline(self):
                return self.lines.pop(0) if self.lines else b""

        class Turn:
            kind = "api"

            def __init__(self):
                self.got = []

            def push(self, x):
                self.got.append(x)
        turn = Turn()
        resp = Resp([b"data: " + pp(512, 8000) + b"\n", b'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n'])
        aiapi.pump_stream(turn, object(), resp, lambda: "cut", transform=self.t)
        self.assertIsInstance(turn.got[0], dict)
        self.assertIn(b"hi", turn.got[1])


class LoadEtaTests(unittest.TestCase):
    def test_stall_does_not_explode(self):
        # 12% after 60 s, then stuck: whole-load average, not a tiny recent window
        eta = c.estimate_eta([(0.0, 0.0), (60.0, 12.0)], now=300.0, pct=12.0)
        self.assertLess(eta, 3000)
        self.assertGreater(eta, 500)


if __name__ == "__main__":
    unittest.main()
