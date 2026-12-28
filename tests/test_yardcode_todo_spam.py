"""A model that only ever rewrites its TodoWrite list: the list is said to be unchanged, then TodoWrite is taken
away for the rest of the chat, the model is told to do the work, and the answer stops soon if it still won't."""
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
    """Answers from `script`: "todo" = a TodoWrite call (a new list each time), "read" = a Read call, any other
    text = that text as the answer. Past the end of the script it answers "done"."""
    seen = []
    script = []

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
        step = Model.script[n - 1] if n <= len(Model.script) else "done"
        if step in ("todo", "read"):
            name, args = ("TodoWrite", {"todos": [{"content": "step %d" % n, "status": "in_progress"}]}) if step == "todo" \
                else ("Read", {"file_path": "nofile-%d.txt" % n})
            msg = {"role": "assistant", "content": "", "tool_calls": [
                {"index": 0, "id": "c%d" % n, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
            reason = "tool_calls"
        else:
            msg, reason = {"role": "assistant", "content": step}, "stop"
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


def tool_names(body):
    return [t["function"]["name"] for t in body.get("tools") or []]


class Chat:
    """One `yardcode --serve-json` chat against the fake model."""

    def __init__(self, script):
        Model.seen, Model.script = [], list(script)
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        self.p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session",
                                   "--tools", "Read,TodoWrite",
                                   "--api-base", "http://127.0.0.1:%d/v1" % self.srv.server_address[1], "--model", "m",
                                   "--permission-mode", "bypassPermissions", "--no-color", "--cwd", home],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        self.lines = queue.Queue()
        threading.Thread(target=lambda: [self.lines.put(l) for l in self.p.stdout], daemon=True).start()
        while json.loads(self.lines.get(timeout=30)).get("type") != "ready":
            pass

    def say(self, text):
        """Send one user message; the events until its answer is done."""
        self.p.stdin.write(json.dumps({"type": "user", "text": text}) + "\n")
        self.p.stdin.flush()
        events = []
        while True:
            ev = json.loads(self.lines.get(timeout=60))
            events.append(ev)
            if ev.get("type") == "done":
                return events

    def close(self):
        self.p.kill()
        self.p.wait()
        for f in (self.p.stdin, self.p.stdout, self.p.stderr):
            f.close()
        self.srv.shutdown()
        self.srv.server_close()


class TodoSpamTests(unittest.TestCase):
    def test_unchanged_list_is_not_redone(self):
        from yardcode.tools.misc import TodoWrite
        ctx = SimpleNamespace(todos=None, frontend=None)
        args = {"todos": [{"content": "a", "status": "in_progress"}]}
        self.assertNotEqual(TodoWrite().run(args, ctx).summary, "Unchanged")
        self.assertEqual(TodoWrite().run(args, ctx).summary, "Unchanged")

    def test_system_prompt_line_can_be_left_out(self):
        from yardcode import agent
        self.assertIn(agent.TODO_LINE, agent.SYSTEM)
        self.assertNotIn("%TODO%", agent.SYSTEM)
        self.assertNotIn("TodoWrite", agent.SYSTEM.replace(agent.TODO_LINE, ""))

    def test_spam_turns_todowrite_off_and_stops_soon(self):
        chat = Chat(["todo"] * 20)
        try:
            events = chat.say("plan then build a thing")
            seen = Model.seen
            # two lists are kept, the third turn is refused, the fourth ends the answer: not 20 turns
            self.assertEqual(len(seen), 4)
            results = [m["content"] for m in seen[-1]["messages"] if m.get("role") == "tool"]
            self.assertTrue(all("Todos updated" in r for r in results[:2]), results)
            self.assertIn("turned off for this chat", results[2])
            # TodoWrite is offered until it is turned off, then not any more
            self.assertEqual([("TodoWrite" in tool_names(b)) for b in seen], [True, True, True, False])
            # after the refusal the model is told, as the user, to stop planning and do the work
            self.assertEqual(seen[3]["messages"][-1]["role"], "user")
            self.assertIn("Stop planning", seen[3]["messages"][-1]["content"])
            warns = [e for e in events if e.get("type") == "warn"]
            self.assertTrue(any("now off" in e["text"] for e in warns), warns)
            self.assertTrue(any(e.get("stop") == "loop" and "task list" in e["text"] for e in warns), warns)
        finally:
            chat.close()

    def test_off_for_the_rest_of_the_chat_and_work_goes_on(self):
        # answer 1: three task lists, then (told to do the work) a real answer; answer 2: a stray TodoWrite, then work
        chat = Chat(["todo", "todo", "todo", "here is the changed code", "todo", "read", "second answer"])
        try:
            events = chat.say("change this code")
            self.assertEqual(events[-1]["text"], "here is the changed code")
            self.assertFalse(any(e.get("stop") for e in events), events)
            n1 = len(Model.seen)
            self.assertEqual(n1, 4)
            events = chat.say("stop spamming todowrite. just do it")
            self.assertEqual(events[-1]["text"], "second answer")
            later = Model.seen[n1:]
            self.assertTrue(all("TodoWrite" not in tool_names(b) for b in later))
            # the stray call was refused, the Read after it ran
            tools = [e for e in events if e.get("type") == "tool_result"]
            self.assertEqual([t["name"] for t in tools], ["TodoWrite", "Read"])
            self.assertFalse(tools[0]["ok"])
            self.assertFalse(any(e.get("stop") for e in events), events)
        finally:
            chat.close()

    def test_lists_between_real_work_are_fine(self):
        chat = Chat(["todo", "read", "todo", "read", "todo", "read", "todo", "all done"])
        try:
            events = chat.say("do three things")
            self.assertEqual(events[-1]["text"], "all done")
            self.assertTrue(all("TodoWrite" in tool_names(b) for b in Model.seen))
            self.assertFalse(any(e.get("type") == "warn" for e in events), events)
        finally:
            chat.close()


if __name__ == "__main__":
    unittest.main()
