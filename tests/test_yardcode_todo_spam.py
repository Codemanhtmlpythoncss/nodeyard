"""A model that only ever rewrites its TodoWrite list gets told the list is unchanged, then TodoWrite is
paused until it does other work."""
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
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "yardcode" / "src"))


class Model(BaseHTTPRequestHandler):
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
        if not body.get("messages"):
            return self._send({"choices": [{"index": 0, "message": {"role": "assistant", "content": "x"}, "finish_reason": "stop"}]})
        Model.seen.append(body)
        n = len(Model.seen)
        if n <= 5:   # five turns of nothing but a (changing) task list
            args = json.dumps({"todos": [{"content": "step %d" % n, "status": "in_progress"}]})
            msg = {"role": "assistant", "content": "", "tool_calls": [
                {"index": 0, "id": "c%d" % n, "type": "function", "function": {"name": "TodoWrite", "arguments": args}}]}
            reason = "tool_calls"
        else:
            msg, reason = {"role": "assistant", "content": "done"}, "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk in ({"choices": [{"index": 0, "delta": msg, "finish_reason": None}]},
                          {"choices": [{"index": 0, "delta": {}, "finish_reason": reason}], "usage": usage}):
                self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self._send({"choices": [{"index": 0, "message": msg, "finish_reason": reason}], "usage": usage})


class TodoSpamTests(unittest.TestCase):
    def test_unchanged_list_is_not_redone(self):
        from yardcode.tools.misc import TodoWrite
        ctx = SimpleNamespace(todos=None, frontend=None)
        args = {"todos": [{"content": "a", "status": "in_progress"}]}
        self.assertNotEqual(TodoWrite().run(args, ctx).summary, "Unchanged")
        self.assertEqual(TodoWrite().run(args, ctx).summary, "Unchanged")

    def test_todo_only_turns_get_paused(self):
        Model.seen = []
        srv = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session",
                              "--tools", "Read,TodoWrite",
                              "--api-base", "http://127.0.0.1:%d/v1" % srv.server_address[1], "--model", "m",
                              "--permission-mode", "bypassPermissions", "--no-color", "--cwd", home],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(l) for l in p.stdout], daemon=True).start()
        try:
            while json.loads(lines.get(timeout=30)).get("type") != "ready":
                pass
            p.stdin.write(json.dumps({"type": "user", "text": "plan then build a thing"}) + "\n")
            p.stdin.flush()
            while json.loads(lines.get(timeout=60)).get("type") != "done":
                pass
            last = Model.seen[-1]["messages"]
            results = [m["content"] for m in last if m.get("role") == "tool"]
            self.assertEqual(len(results), 5)
            self.assertTrue(all("Todos updated" in r for r in results[:2]), results)
            self.assertTrue(all("paused" in r for r in results[2:]), results)
        finally:
            p.kill()
            p.wait()
            srv.shutdown()


if __name__ == "__main__":
    unittest.main()
