"""yardcode --serve-json --remote-tools: those tools are handed to the client, never run on this machine."""
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "yardcode" / "src"))

from yardcode import serve  # noqa: E402


class FakeModel(BaseHTTPRequestHandler):
    """First call: ask for Bash. Then: answer with the tool's output."""
    seen = []

    def log_message(self, *a):
        pass

    def _send(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        self._send({"object": "list", "data": [{"id": "m", "object": "model", "context_length": 8192}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        FakeModel.seen.append(body)
        msgs = body.get("messages", [])
        tool_msgs = [m for m in msgs if m.get("role") == "tool"]
        if not tool_msgs:
            msg = {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function",
                   "function": {"name": "Bash", "arguments": json.dumps({"command": "touch /tmp/should-not-exist-nodeyard"})}}]}
            fin = "tool_calls"
        else:
            msg = {"role": "assistant", "content": "got: " + str(tool_msgs[-1].get("content"))}
            fin = "stop"
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            delta = dict(msg)
            if "tool_calls" in delta:
                delta["tool_calls"] = [dict(delta["tool_calls"][0], index=0)]
            for chunk in ({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                          {"choices": [{"index": 0, "delta": {}, "finish_reason": fin}],
                           "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}):
                self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self._send({"choices": [{"index": 0, "message": msg, "finish_reason": fin}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})


class FrontendTests(unittest.TestCase):
    def test_remote_tool_waits_for_the_answer(self):
        out = []
        fe = serve.JsonFrontend(out.append)

        def answer():
            while not out:
                pass
            fe.reply({"type": "remote_result", "id": out[0]["id"], "output": "hello\n", "is_error": False})
        threading.Thread(target=answer, daemon=True).start()
        res = fe.remote_tool("Read", {"path": "a.txt", "_private_ok": True}, None)
        self.assertEqual(out[0]["type"], "remote_tool")
        self.assertEqual(out[0]["input"], {"path": "a.txt"})
        self.assertEqual(res.text, "hello\n")
        self.assertFalse(res.error)

    def test_remote_error_and_timeout(self):
        out = []
        fe = serve.JsonFrontend(out.append)
        old = serve.REMOTE_WAIT
        serve.REMOTE_WAIT = 0.3
        try:
            res = fe.remote_tool("Bash", {"command": "ls"}, None)
        finally:
            serve.REMOTE_WAIT = old
        self.assertTrue(res.error)
        self.assertIn("didn't answer", res.text)

    def test_setup_drops_local_tools_not_run_remotely(self):
        class T:
            def __init__(self, n):
                self.name = n

        class Ctx:
            pass

        class Ag:
            tools = {n: T(n) for n in ("Read", "Bash", "MultiEdit", "Python", "Calculator", "CreateMusicPlaylist")}
            ctx = Ctx()
        ag = Ag()
        serve._remote_setup(ag, ["Read", "Bash"])
        self.assertEqual(sorted(ag.tools), ["Bash", "Calculator", "CreateMusicPlaylist", "Read"])
        self.assertEqual(ag.ctx.remote_tools, {"Read", "Bash"})


class EndToEndTests(unittest.TestCase):
    def test_bash_goes_to_the_client(self):
        marker = "/tmp/should-not-exist-nodeyard"
        if os.path.exists(marker):
            os.unlink(marker)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session", "--tools", "Bash",
                              "--remote-tools", "Bash", "--api-base", "http://127.0.0.1:%d/v1" % srv.server_address[1], "--model", "m",
                              "--permission-mode", "bypassPermissions", "--no-color", "--cwd", home],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(l) for l in p.stdout], daemon=True).start()
        try:
            events = []

            def until(kind):
                while True:
                    ev = json.loads(lines.get(timeout=30))
                    events.append(ev)
                    if ev.get("type") == kind:
                        return ev
            ready = until("ready")
            self.assertIn("Bash", ready["tools"])
            p.stdin.write(json.dumps({"type": "user", "text": "make a file"}) + "\n")
            p.stdin.flush()
            req = until("remote_tool")
            self.assertEqual(req["name"], "Bash")
            self.assertEqual(req["input"]["command"], "touch " + marker)
            p.stdin.write(json.dumps({"type": "remote_result", "id": req["id"], "output": "ran on laptop", "is_error": False}) + "\n")
            p.stdin.flush()
            done = until("done")
            self.assertIn("ran on laptop", done["text"])
            self.assertFalse(os.path.exists(marker), "the command ran on this machine")
        finally:
            p.kill()
            p.wait()
            p.stdout.close()
            p.stderr.close()
            p.stdin.close()
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
