"""A model stuck making the same tool calls (one call over and over, or two taking turns) is told it already has
the result, then refused, then the answer is stopped with a note for the user. Real repeats (reading a file again
after editing it, re-running a command whose output changed) still run."""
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

from yardcode.loopguard import LoopGuard, signature  # noqa: E402

CALC = ("Calculator", {"expression": "0b1010100101 << 2"})
TODOS = {"todos": [{"content": "a", "status": "completed"}, {"content": "b", "status": "completed"}]}


class GuardTests(unittest.TestCase):
    def call(self, g, name, args, kind, text):
        verdict, prior = g.before(name, args, kind)
        if verdict == g.RUN:
            g.after(name, args, kind, text)
        return verdict

    def test_same_read_call_is_reused_then_refused(self):
        g = LoopGuard()
        self.assertEqual(self.call(g, *CALC, "read", "2708"), g.RUN)
        self.assertEqual(self.call(g, *CALC, "read", "2708"), g.REUSE)
        self.assertEqual(self.call(g, *CALC, "read", "2708"), g.REFUSE)
        self.assertFalse(g.end_step())
        self.assertEqual(self.call(g, *CALC, "read", "2708"), g.REFUSE)
        self.assertTrue(g.end_step())          # refused again on a later step: stop
        self.assertIn("Calculator", g.describe())

    def test_two_calls_taking_turns_are_caught(self):
        g = LoopGuard()
        seen = []
        for step in range(6):
            seen.append(self.call(g, *CALC, "read", "2708"))
            seen.append(self.call(g, "WebSearch", {"query": "x"}, "net", "results"))
            if g.end_step():
                break
        self.assertLessEqual(step, 3)
        self.assertIn(g.REFUSE, seen)

    def test_spacing_and_private_keys_dont_hide_a_repeat(self):
        self.assertEqual(signature("Calculator", {"expression": "1 +  1 "}), signature("Calculator", {"expression": "1 + 1", "_private_ok": True}))

    def test_read_after_an_edit_runs_again(self):
        g = LoopGuard()
        self.assertEqual(self.call(g, "Read", {"file_path": "a.py"}, "read", "v1"), g.RUN)
        self.assertEqual(self.call(g, "Edit", {"file_path": "a.py", "old_string": "1", "new_string": "2"}, "edit", "edited"), g.RUN)
        self.assertEqual(self.call(g, "Read", {"file_path": "a.py"}, "read", "v2"), g.RUN)
        self.assertEqual(self.call(g, "Read", {"file_path": "a.py"}, "read", "v2"), g.REUSE)

    def test_a_command_may_run_again_while_its_output_changes(self):
        g = LoopGuard()
        for i in range(6):
            self.assertEqual(self.call(g, "Bash", {"command": "make"}, "exec", "error %d" % i), g.RUN)
            self.assertFalse(g.end_step())

    def test_same_command_same_output_is_refused_on_the_fourth_try(self):
        g = LoopGuard()
        got = [self.call(g, "Bash", {"command": "curl -s localhost/health"}, "exec", "down") for _ in range(4)]
        self.assertEqual(got, [g.RUN, g.RUN, g.RUN, g.REFUSE])

    def test_failures_are_not_answered_from_memory(self):
        g = LoopGuard()
        g.after("WebFetch", {"url": "file:///x"}, "net", "denied", error=True)
        self.assertEqual(g.before("WebFetch", {"url": "file:///x"}, "net")[0], g.RUN)

    def test_unchanged_todo_list_counts_as_a_repeat(self):
        from yardcode.tools.misc import TodoWrite
        ctx = SimpleNamespace(todos=None, frontend=None)
        g = LoopGuard()
        first = TodoWrite().run(TODOS, ctx)
        g.after("TodoWrite", TODOS, "read", first.text, summary=first.summary)
        again = TodoWrite().run(TODOS, ctx)
        self.assertTrue(again.meta.get("noop"))
        self.assertIn("Don't call it again", g.after("TodoWrite", TODOS, "read", again.text, noop=True))
        self.assertEqual(g.before("TodoWrite", TODOS, "read")[0], g.REFUSE)

    def test_empty_todo_list_sent_again_is_a_no_op(self):
        from yardcode.tools.misc import TodoWrite
        ctx = SimpleNamespace(todos=[], frontend=None)
        self.assertEqual(TodoWrite().run({"todos": []}, ctx).summary, "Unchanged")


# ---- end to end: yardcode --serve-json against a model that loops ----------------------------------------------

class ReadTokensTests(unittest.TestCase):
    def test_tokens_read_leaves_out_the_cache(self):
        from yardcode.client import Completion
        c = Completion()
        c.timings = {"prompt_n": 40, "cache_n": 900}
        self.assertEqual((c.read_tokens, c.cached_tokens), (40, 900))
        c = Completion()        # a server with no llama.cpp timings: work it out from usage
        c.usage = {"prompt_tokens": 1000, "prompt_tokens_details": {"cached_tokens": 960}}
        self.assertEqual((c.read_tokens, c.cached_tokens), (40, 960))
        c.usage = {"prompt_tokens": 500}
        self.assertEqual((c.read_tokens, c.cached_tokens), (500, 0))


class LoopingModel(BaseHTTPRequestHandler):
    seen = []
    script = None   # n -> list of (name, arguments) for model step n; [] answers in text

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
        LoopingModel.seen.append(body)
        n = len(LoopingModel.seen)
        calls = LoopingModel.script(n)
        if calls:
            msg = {"role": "assistant", "content": "", "tool_calls": [
                {"index": i, "id": "c%d_%d" % (n, i), "type": "function", "function": {"name": name, "arguments": json.dumps(a)}}
                for i, (name, a) in enumerate(calls)]}
            reason = "tool_calls"
        else:
            msg, reason = {"role": "assistant", "content": "done"}, "stop"
        usage = {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk in ({"choices": [{"index": 0, "delta": msg, "finish_reason": None}]},
                          {"choices": [{"index": 0, "delta": {}, "finish_reason": reason}], "usage": usage,
                           "timings": {"prompt_n": 7, "cache_n": 3, "predicted_n": 1, "predicted_per_second": 50.0}}):
                self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self._send({"choices": [{"index": 0, "message": msg, "finish_reason": reason}], "usage": usage})


class EndToEndTests(unittest.TestCase):
    def run_agent(self, script, tools="Calculator,TodoWrite", extra=()):
        LoopingModel.seen, LoopingModel.script = [], staticmethod(script)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), LoopingModel)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session", "--tools", tools,
                              "--api-base", "http://127.0.0.1:%d/v1" % srv.server_address[1], "--model", "m",
                              "--permission-mode", "bypassPermissions", "--no-color", "--cwd", home, *extra],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(l) for l in p.stdout], daemon=True).start()
        events = []
        try:
            while json.loads(lines.get(timeout=30)).get("type") != "ready":
                pass
            p.stdin.write(json.dumps({"type": "user", "text": "edit the javascript file"}) + "\n")
            p.stdin.flush()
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

    def test_calculator_and_todo_loop_is_stopped(self):
        # the loop from the bug report: the same Calculator call and the same task list, step after step
        events = self.run_agent(lambda n: [CALC, ("TodoWrite", TODOS)])
        stops = [e for e in events if e.get("type") == "warn" and e.get("stop") == "loop"]
        self.assertEqual(len(stops), 1, events)
        self.assertIn("Calculator", stops[0]["text"])
        self.assertLessEqual(len(LoopingModel.seen), 5)          # not 30 steps
        uses = [e for e in events if e.get("type") == "tool_use"]
        self.assertLessEqual(len(uses), 10)
        results = [e for e in events if e.get("type") == "tool_result"]
        self.assertTrue(any(r["summary"] == "Repeated call, not run" for r in results), results)
        # every call the model made has an answer, so the chat can carry on
        last = LoopingModel.seen[-1]["messages"]
        asked = {c["id"] for m in last if m.get("role") == "assistant" for c in m.get("tool_calls") or []}
        answered = {m["tool_call_id"] for m in last if m.get("role") == "tool"}
        self.assertLessEqual(asked, answered)

    def test_model_that_moves_on_is_left_alone(self):
        # repeats once, gets the earlier result back, then answers: no stop note
        events = self.run_agent(lambda n: [CALC] if n <= 2 else [])
        self.assertFalse([e for e in events if e.get("stop")], events)
        results = [e for e in events if e.get("type") == "tool_result"]
        self.assertEqual([r["summary"] for r in results], ["2708", "Same result as before"])
        self.assertEqual(events[-1].get("text"), "done")

    def test_tool_call_tokens_and_tokens_read_are_reported(self):
        # tokens of a tool call count in the live speed ("gen"), and each step says how much of the prompt it read
        events = self.run_agent(lambda n: [CALC] if n == 1 else [])
        gen = [e for e in events if e.get("type") == "gen"]
        self.assertTrue(gen and all(e["n"] >= 1 for e in gen), events)
        first_use = next(i for i, e in enumerate(events) if e.get("type") == "tool_use")
        self.assertLess(events.index(gen[0]), first_use)          # sent before the call runs, not after
        usage = [e for e in events if e.get("type") == "usage"]
        self.assertTrue(usage, events)
        self.assertTrue(all(u["read"] == 7 and u["cached"] == 3 for u in usage), usage)

    def test_step_limit_says_so(self):
        events = self.run_agent(lambda n: [("Calculator", {"expression": "%d + 1" % n})], extra=("--max-turns", "3"))
        stops = [e for e in events if e.get("stop") == "steps"]
        self.assertEqual(len(stops), 1, events)
        self.assertIn("3 steps", stops[0]["text"])


if __name__ == "__main__":
    unittest.main()
