import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import agentapi


class Handler:
    def __init__(self, ctx):
        self.ctx = ctx
        self.response = None

    def _forwarded(self):
        return None

    def _token(self):
        return "owner"

    def _json(self, payload, status=200, extra=None):
        self.response = (payload, status, extra)
        return payload


class AgentNoHostTests(unittest.TestCase):
    def agents(self):
        model = SimpleNamespace(_resolve=lambda target: ("127.0.0.1", 31435, {}, "test-model"))
        ctx = SimpleNamespace(ai=model, settings=None, bridge=None)
        result = agentapi.Agents(ctx, SimpleNamespace(demo=False, terminal_user="should-not-be-needed"))
        result.bin = "/tmp/fake-yardcode"
        return result

    def test_argv_uses_remote_tools_and_tmp_cwd_for_enabled_plugins(self):
        agents = self.agents()
        argv, env = agents._argv(["files"], 512, target="ollama:test")
        self.assertNotIn("systemd-run", argv)
        self.assertEqual(argv[argv.index("--remote-tools") + 1], "Bash,Edit,Glob,Grep,LS,Read,Write")
        self.assertEqual(argv[argv.index("--cwd") + 1], "/tmp")
        self.assertEqual(env["HOME"], "/tmp")

        argv, _ = agents._argv(["python", "files"], 512, target="ollama:test")
        self.assertEqual(argv[argv.index("--remote-tools") + 1], "Bash,Edit,Glob,Grep,LS,Python,Read,Write")
        self.assertNotIn("systemd-run", argv)

    def test_run_code_without_bridge_returns_409(self):
        agents = self.agents()
        h = Handler(agents.ctx)
        agents.run_code(h, {"lang": "python", "code": "print(42)"})
        self.assertEqual(h.response[1], 409)
        self.assertEqual(h.response[0]["error"], "Connect your computer to run code (AI > Your computer).")


if __name__ == "__main__":
    unittest.main()
