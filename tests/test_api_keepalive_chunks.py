import io
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import turns  # noqa: E402


class Handler:
    def __init__(self):
        self.wfile = io.BytesIO()


class KeepaliveChunkTests(unittest.TestCase):
    def follow_idle(self, turn):
        h = Handler()
        with patch.object(turns, "PING_SECONDS", 0.05):
            t = threading.Thread(target=turn.follow, args=(h, 0))
            t.start()
            time.sleep(0.2)
            turn.finish("done")
            t.join(2)
        return h.wfile.getvalue()

    def test_api_turn_sends_empty_delta_chunk_while_idle(self):
        turn = turns.Turn("abc", "api", "api")
        turn.ping = json.dumps({"id": "chatcmpl-abc", "object": "chat.completion.chunk",
                                "choices": [{"index": 0, "delta": {}, "finish_reason": None}]}).encode()
        out = self.follow_idle(turn).decode()
        self.assertNotIn(": ping", out)
        pings = [json.loads(line[6:]) for line in out.splitlines() if line.startswith("data: {")]
        self.assertTrue(pings)
        self.assertEqual(pings[0]["choices"][0]["delta"], {})
        self.assertIn("data: [DONE]", out)

    def test_page_turn_keeps_comment_ping(self):
        turn = turns.Turn("abc", "me", "chat")
        self.assertIn(": ping", self.follow_idle(turn).decode())


if __name__ == "__main__":
    unittest.main()
