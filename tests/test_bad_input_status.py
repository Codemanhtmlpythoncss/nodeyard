"""Bad requests answer 400 with the reason, instead of a 502 or an error that only reaches the log."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import tune  # noqa: E402
import webtools  # noqa: E402


class Handler:
    def __init__(self):
        self.sent = None

    def _json(self, obj, code=200):
        self.sent = (code, obj)


class BadInputTests(unittest.TestCase):
    def test_probe_of_unknown_node_is_refused_at_once(self):
        store = SimpleNamespace(snapshot=lambda: {"state": {"nodes": [{"name": "box", "ready": True}]}})
        ctx = SimpleNamespace(store=store, get_routes={}, post_routes={}, post_limits={})
        tune.register(ctx, SimpleNamespace(demo=True))
        h = Handler()
        ctx.post_routes["/api/tune/probe"](h, {"node": "nope"})
        self.assertEqual(h.sent[0], 400)
        self.assertEqual(h.sent[1]["error"], "No such node.")

    def test_empty_web_search_is_a_bad_request(self):
        with self.assertRaises(webtools.WebError) as cm:
            webtools.research("   ", demo=True)
        self.assertEqual(cm.exception.status, 400)
        self.assertEqual(webtools.WebError("x").status, 502)


if __name__ == "__main__":
    unittest.main()
