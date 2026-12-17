"""yardcode --serve-json (an app's chat) is a plain assistant, not "yardcode in your terminal", and music tools only
reach the model once the chat is about music."""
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
        Model.seen.append(body)
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk in ({"choices": [{"index": 0, "delta": {"role": "assistant", "content": "hi"}, "finish_reason": None}]},
                          {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                           "usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}}):
                self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self._send({"choices": [{"index": 0, "message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}})


def tool_names(body):
    return {t["function"]["name"] for t in body.get("tools") or []}


class ChatPersonaTests(unittest.TestCase):
    def test_serve_json_chat(self):
        Model.seen = []
        srv = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session",
                              "--tools", "Read,Calculator,MusicLibrary,CreateMusicPlaylist",
                              "--api-base", "http://127.0.0.1:%d/v1" % srv.server_address[1], "--model", "m",
                              "--permission-mode", "bypassPermissions", "--no-color", "--cwd", home],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(l) for l in p.stdout], daemon=True).start()

        def until(kind):
            while True:
                ev = json.loads(lines.get(timeout=30))
                if ev.get("type") == kind:
                    return ev

        def say(text):
            p.stdin.write(json.dumps({"type": "user", "text": text}) + "\n")
            p.stdin.flush()
            until("done")
            return [b for b in Model.seen if b.get("messages")][-1]
        try:
            until("ready")
            first = say("sup")
            system = first["messages"][0]["content"]
            self.assertEqual(first["messages"][0]["role"], "system")
            self.assertNotIn("yardcode", system)
            self.assertNotIn("terminal", system)
            self.assertNotIn("CreateMusicPlaylist", tool_names(first))
            self.assertNotIn("MusicLibrary", tool_names(first))
            self.assertIn("Calculator", tool_names(first))
            music = say("make me a playlist of my liked songs")
            self.assertIn("CreateMusicPlaylist", tool_names(music))
            self.assertIn("MusicLibrary", tool_names(music))
        finally:
            p.kill()
            p.wait()
            srv.shutdown()


class TerminalPersonaTests(unittest.TestCase):
    def test_cli_keeps_yardcode_prompt(self):
        sys.path.insert(0, str(ROOT / "yardcode" / "src"))
        from yardcode import agent
        self.assertIn("You are yardcode", agent.SYSTEM)
        self.assertNotIn("yardcode", agent.CHAT_SYSTEM + agent.CHAT_SYSTEM_SMALL)


if __name__ == "__main__":
    unittest.main()
