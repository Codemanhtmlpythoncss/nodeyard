import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "share" / "nodeyard" / "dashboard"))

import agentapi


class H:
    def __init__(self, token):
        self.token, self.response = token, None

    def _token(self):
        return self.token

    def _json(self, payload, status=200, extra=None):
        self.response = (payload, status)


class ChatUnloadTests(unittest.TestCase):
    def test_loaded_lists_only_own_live_helpers_and_reset_unloads(self):
        ag = agentapi.Agents(SimpleNamespace(ai=object()), SimpleNamespace(demo=True))
        mine, dead, theirs = (agentapi.DemoProc(o, "|") for o in ("me", "me", "other"))
        dead.stop()
        ag.procs.update({"b": mine, "a": dead, "c": theirs})
        self.assertEqual(ag.loaded(H("me")), ["b"])
        ag.reset(H("me"), {"chat": "b"})
        self.assertTrue(mine.stopped)
        self.assertEqual(ag.loaded(H("me")), [])
        ag.reset(H("me"), {"chat": "c"})  # not mine: helper keeps running
        self.assertFalse(theirs.stopped)


if __name__ == "__main__":
    unittest.main()
