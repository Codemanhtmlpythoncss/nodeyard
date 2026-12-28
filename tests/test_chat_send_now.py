"""Messages sent while the AI is answering: the dashboard's "Send now" hands one to the running yardcode
(/api/ai/agent/inject -> {"type": "inject"} on its stdin), and the model reads it before its next step."""
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import agentapi  # noqa: E402

CALC = ("Calculator", {"expression": "2 + 2"})
SAID = "also give me the answer in hex"


class H:
    def __init__(self, token="me"):
        self.token, self.response = token, None

    def _token(self):
        return self.token

    def _json(self, payload, status=200, extra=None):
        self.response = (payload, status)


class InjectRouteTests(unittest.TestCase):
    def setUp(self):
        self.ag = agentapi.Agents(SimpleNamespace(ai=object()), SimpleNamespace(demo=True))
        self.pr = agentapi.DemoProc("me", "|")
        self.ag.procs["c1"] = self.pr

    def test_busy_helper_gets_the_message(self):
        self.pr.busy = True
        h = H()
        self.ag.inject(h, {"chat": "c1", "id": "q1", "text": SAID})
        self.assertEqual(h.response, ({"ok": True}, 200))
        self.assertEqual(self.pr.inbox.get_nowait(), {"type": "inject", "id": "q1", "text": SAID})

    def test_idle_helper_says_so_so_the_page_sends_it_normally(self):
        h = H()
        self.ag.inject(h, {"chat": "c1", "id": "q1", "text": SAID})
        payload, status = h.response
        self.assertEqual(status, 409)
        self.assertTrue(payload.get("idle"))
        self.assertTrue(self.pr.inbox.empty())

    def test_not_your_chat_and_empty_text_are_refused(self):
        self.pr.busy = True
        h = H("someone else")
        self.ag.inject(h, {"chat": "c1", "id": "q1", "text": SAID})
        self.assertEqual(h.response[1], 409)
        h = H()
        self.ag.inject(h, {"chat": "c1", "id": "q1", "text": "   "})
        self.assertEqual(h.response[1], 400)
        self.assertTrue(self.pr.inbox.empty())


class Model(BaseHTTPRequestHandler):
    """A model that makes the calls in `script` for each step and, while it answers step `inject_at`, has the
    test send an inject message (the user pressing Send now)."""
    seen, script, inject_at, on_inject = [], None, 0, None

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
        self._send({"object": "list", "data": [{"id": "m", "object": "model", "context_length": 32768}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        if not body.get("messages"):
            return self._send({"choices": [{"index": 0, "message": {"role": "assistant", "content": "x"}, "finish_reason": "stop"}]})
        Model.seen.append(body)
        n = len(Model.seen)
        if n == Model.inject_at:
            Model.on_inject()
            time.sleep(0.4)          # (the helper's stdin reader takes it while the model is still answering)
        calls = Model.script(n)
        if calls:
            msg = {"role": "assistant", "content": "", "tool_calls": [
                {"index": i, "id": "c%d_%d" % (n, i), "type": "function", "function": {"name": name, "arguments": json.dumps(a)}}
                for i, (name, a) in enumerate(calls)]}
            reason = "tool_calls"
        else:
            msg, reason = {"role": "assistant", "content": "answer %d" % n}, "stop"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk in ({"choices": [{"index": 0, "delta": msg, "finish_reason": None}]},
                      {"choices": [{"index": 0, "delta": {}, "finish_reason": reason}], "usage": {"prompt_tokens": 10, "completion_tokens": 1}}):
            self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


class SendNowTests(unittest.TestCase):
    def run_agent(self, script, inject_at=0, before=()):
        Model.seen, Model.script, Model.inject_at = [], staticmethod(script), inject_at
        srv = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session", "--tools", "Calculator",
                              "--api-base", "http://127.0.0.1:%d/v1" % srv.server_address[1], "--model", "m",
                              "--permission-mode", "bypassPermissions", "--no-color", "--cwd", home],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        lock = threading.Lock()

        def write(obj):
            with lock:
                p.stdin.write(json.dumps(obj) + "\n")
                p.stdin.flush()
        Model.on_inject = staticmethod(lambda: write({"type": "inject", "id": "q1", "text": SAID}))
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(l) for l in p.stdout], daemon=True).start()
        events = []
        try:
            while json.loads(lines.get(timeout=30)).get("type") != "ready":
                pass
            for obj in before:
                write(obj)
            write({"type": "user", "text": "what is 2 + 2?"})
            while True:
                ev = json.loads(lines.get(timeout=60))
                events.append(ev)
                if ev.get("type") == "done":
                    break
        finally:
            p.kill()
            p.wait()
            for f in (p.stdin, p.stdout, p.stderr):
                f.close()
            srv.shutdown()
            srv.server_close()
        return events

    @staticmethod
    def users(body):
        return [m["content"] for m in body["messages"] if m.get("role") == "user"]

    def test_message_sent_during_a_tool_step_is_read_at_the_next_step(self):
        events = self.run_agent(lambda n: [CALC] if n == 1 else [], inject_at=1)
        injected = [e for e in events if e.get("type") == "injected"]
        self.assertEqual([(e["id"], e["text"]) for e in injected], [("q1", SAID)], events)
        self.assertEqual(len(Model.seen), 2)
        self.assertFalse(any(SAID in u for u in self.users(Model.seen[0])))
        self.assertTrue(any(SAID in u for u in self.users(Model.seen[1])), Model.seen[1]["messages"])
        # it comes after the tool's answer, so every call still has its result right after it
        roles = [m["role"] for m in Model.seen[1]["messages"]]
        self.assertEqual(roles[-2:], ["tool", "user"])
        self.assertLess(events.index(injected[0]), len(events) - 1)   # (before done)

    def test_message_sent_while_it_writes_the_answer_gets_an_answer_too(self):
        # the model was already writing its final answer: it reads the new message and answers again
        events = self.run_agent(lambda n: [], inject_at=1)
        self.assertEqual(len(Model.seen), 2, events)
        self.assertTrue(any(SAID in u for u in self.users(Model.seen[1])))
        self.assertEqual([e["id"] for e in events if e.get("type") == "injected"], ["q1"])
        self.assertEqual(events[-1].get("text"), "answer 2")

    def test_message_left_from_an_earlier_answer_is_dropped(self):
        # sent after the last answer ended: the page sends it again as a normal message, so the helper drops it
        events = self.run_agent(lambda n: [], before=({"type": "inject", "id": "old", "text": SAID},))
        self.assertFalse([e for e in events if e.get("type") == "injected"], events)
        self.assertEqual(len(Model.seen), 1)
        self.assertFalse(any(SAID in u for u in self.users(Model.seen[0])))


if __name__ == "__main__":
    unittest.main()
