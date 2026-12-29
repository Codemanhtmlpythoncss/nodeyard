"""yardcode --workspace (the dashboard chat's work folder): every path lands in the folder, file:// and /tmp paths too,
nothing outside it opens, file edits there need no OK, WebFetch on a file path is refused without an Allow card, and a
reply that only announces its next step gets one nudge to take it."""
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

from yardcode import agent, perms, serve                 # noqa: E402
from yardcode.client import Completion                   # noqa: E402
from yardcode.loopguard import LoopGuard                 # noqa: E402
from yardcode.tools.base import Context, ToolError       # noqa: E402
from yardcode.tools.files import Edit, Read, Write       # noqa: E402
from yardcode.tools.web import WebFetch                  # noqa: E402


class Settings(dict):
    def get(self, key, default=None):
        return super().get(key, default)


def ctx_for(ws):
    return Context(Settings(workspace=ws), cwd=ws)


class PathTests(unittest.TestCase):
    def setUp(self):
        self.ws = os.path.realpath(tempfile.mkdtemp())
        self.ctx = ctx_for(self.ws)

    def test_paths_map_into_the_folder(self):
        r = self.ctx.resolve
        j = lambda *p: os.path.join(self.ws, *p)
        self.assertEqual(r("app.js"), j("app.js"))
        self.assertEqual(r("/tmp/worstfish.js"), j("worstfish.js"))
        self.assertEqual(r("file:///tmp/worstfish.js"), j("worstfish.js"))
        self.assertEqual(r("~/notes/a.txt"), j("notes", "a.txt"))
        self.assertEqual(r(j("src", "x.py")), j("src", "x.py"))
        self.assertEqual(r("../../etc/passwd"), j("etc", "passwd"))
        self.assertEqual(r("/etc/passwd"), j("etc", "passwd"))
        self.assertEqual(r(""), self.ws)
        self.assertEqual(r("."), self.ws)

    def test_without_a_workspace_paths_are_as_before(self):
        d = tempfile.mkdtemp()
        c = Context(Settings(), cwd=d)
        self.assertIsNone(c.workspace)
        self.assertEqual(c.resolve("/etc/passwd"), "/etc/passwd")
        self.assertEqual(c.resolve("a.txt"), os.path.join(os.path.abspath(d), "a.txt"))

    def test_write_read_edit_in_the_folder(self):
        Write().run({"path": "/tmp/app.js", "content": "let n = 1\n"}, self.ctx)
        self.assertTrue(os.path.isfile(os.path.join(self.ws, "app.js")))
        self.assertIn("let n = 1", Read().run({"path": "file:///tmp/app.js"}, self.ctx).text)
        Edit().run({"path": "app.js", "old_string": "1", "new_string": "2"}, self.ctx)
        with open(os.path.join(self.ws, "app.js")) as f:
            self.assertEqual(f.read(), "let n = 2\n")

    def test_reading_a_folder_lists_it(self):
        Write().run({"path": "a.txt", "content": "a"}, self.ctx)
        r = Read().run({"path": "."}, self.ctx)
        self.assertFalse(r.error)
        self.assertIn("- a.txt", r.text)

    def test_pasted_files_count_as_read(self):
        code = "".join("let v%d = %d;\n" % (i, i) for i in range(40))
        with open(os.path.join(self.ws, "pasted-1.js"), "w") as f:
            f.write(code)
        serve.mark_seen(self.ctx, ["pasted-1.js", "../../etc/passwd", "nope.js", 5, ""])
        self.assertEqual(list(self.ctx.pasted), [os.path.join(self.ws, "pasted-1.js")])
        whole = Read().run({"path": "pasted-1.js", "limit": 2000}, self.ctx)     # the whole file: it's in the message already
        self.assertIn("exactly as pasted (40 lines)", whole.text)
        self.assertNotIn("v39", whole.text)
        part = Read().run({"path": "pasted-1.js", "offset": 3, "limit": 2}, self.ctx)
        self.assertIn("let v2 = 2;", part.text)
        Edit().run({"path": "pasted-1.js", "old_string": "let v5 = 5;", "new_string": "let v5 = 50;"}, self.ctx)
        self.assertIn("v5 = 50", Read().run({"path": "pasted-1.js"}, self.ctx).text)    # changed: a normal read again

    def test_edit_notes_a_name_it_left_behind(self):
        Write().run({"path": "ui.js", "content": "ui.again = el('button');\nui.side = el('select');\nui.again.onclick = go;\nrun(ui.side);\n"}, self.ctx)
        Read().run({"path": "ui.js"}, self.ctx)
        r = Edit().run({"path": "ui.js", "old_string": "ui.again = el('button');\n", "new_string": ""}, self.ctx)
        self.assertIn("[Check: this change took out where ui.again is set, but the file still uses it (line 2).", r.text)
        r = Edit().run({"path": "ui.js", "old_string": "ui.again.onclick = go;\n", "new_string": ""}, self.ctx)
        self.assertNotIn("[Check", r.text)
        r = Edit().run({"path": "ui.js", "old_string": "ui.side = el('select');", "new_string": "ui.side = el('div');"}, self.ctx)
        self.assertNotIn("[Check", r.text)     # still set: nothing to say

    def test_seen_needs_a_work_folder(self):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "a.js"), "w") as f:
            f.write("x")
        c = Context(Settings(), cwd=d)
        serve.mark_seen(c, ["a.js"])
        self.assertEqual(c.read_state, {})
        serve.mark_seen(self.ctx, "pasted-1.js")       # not a list: ignored
        self.assertEqual(self.ctx.read_state, {})

    def test_size_limits(self):
        with self.assertRaises(ToolError):
            Write().run({"path": "big.txt", "content": "x" * (Context.WORK_FILE_MAX + 1)}, self.ctx)
        old = Context.WORK_FILES_MAX
        Context.WORK_FILES_MAX = 2
        try:
            Write().run({"path": "a.txt", "content": "a"}, self.ctx)
            Write().run({"path": "b.txt", "content": "b"}, self.ctx)
            with self.assertRaises(ToolError):
                Write().run({"path": "c.txt", "content": "c"}, self.ctx)
            Read().run({"path": "a.txt"}, self.ctx)
            Write().run({"path": "a.txt", "content": "again"}, self.ctx)   # overwriting is fine
        finally:
            Context.WORK_FILES_MAX = old


class PermTests(unittest.TestCase):
    def setUp(self):
        self.ws = os.path.realpath(tempfile.mkdtemp())
        self.ctx = ctx_for(self.ws)
        self.p = perms.Permissions(Settings(permission_mode="default"), self.ctx)

    def test_work_folder_edits_need_no_ok(self):
        d = self.p.decide(Write(), {"path": "/tmp/app.js", "content": "x"})
        self.assertEqual(d.action, "allow")
        self.assertEqual(self.p.decide(Read(), {"path": "~/.ssh/id_rsa"}).action, "allow")   # (it's the folder's own .ssh, not the server's)

    def test_a_link_out_of_the_folder_is_refused(self):
        os.symlink("/etc", os.path.join(self.ws, "out"))
        d = self.p.decide(Read(), {"path": "out/hosts"})
        self.assertEqual(d.action, "deny")
        self.assertIn("work folder", d.reason)
        bypass = perms.Permissions(Settings(permission_mode="bypassPermissions"), self.ctx)
        self.assertEqual(bypass.decide(Read(), {"path": "out/hosts"}).action, "deny")

    def test_webfetch_on_a_file_is_refused_without_a_card(self):
        for url in ("file:///tmp/worstfish.js", "/tmp/worstfish.js", "~/a.txt", "./x.js"):
            d = self.p.decide(WebFetch(), {"url": url})
            self.assertEqual(d.action, "deny", url)
            self.assertIn("Read", d.reason)
        self.assertEqual(self.p.decide(WebFetch(), {"url": "https://example.com/x"}).action, "ask")
        self.assertEqual(perms.not_a_web_address("example.com:8080/x"), "")
        self.assertEqual(perms.not_a_web_address("localhost:3000"), "")


class PromptTests(unittest.TestCase):
    def test_announce_detector(self):
        yes = ["I'll edit the JavaScript file to fix the bug.", "Here it is.\n\nNow I'll run it to check.", "Okay, let me read the file first.",
               "I will now go ahead and update app.js:"]
        no = ["Let me know if you want more.", "I'll be happy to help!", "Done: the loop bound was wrong.", "Should I edit it?",
              "I fixed it. Run it with:\n\n```\nnode app.js\n```"]
        for t in yes:
            self.assertTrue(agent.announces_only(t), t)
        for t in no:
            self.assertFalse(agent.announces_only(t), t)

    def test_chat_prompt_says_act_and_recover(self):
        self.assertIn("Do the work, don't describe it", agent.CHAT_SYSTEM)
        self.assertIn("never repeat a failed call", agent.CHAT_SYSTEM)
        self.assertIn("work folder", agent.WORK_NOTE)

    def test_prompt_tokens_count_the_cached_part(self):
        c = Completion()
        c.timings = {"prompt_n": 19, "cache_n": 10967}
        self.assertEqual(c.prompt_tokens, 10986)
        self.assertEqual(c.read_tokens, 19)
        c.usage = {"prompt_tokens": 19}
        self.assertEqual(c.prompt_tokens, 10986)
        c2 = Completion()
        c2.usage = {"prompt_tokens": 500}
        self.assertEqual(c2.prompt_tokens, 500)


class Model(BaseHTTPRequestHandler):
    """Answers from `script`: a dict = one tool call {name: args}, a string = that text as the answer."""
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
        self._send({"object": "list", "data": [{"id": "m", "object": "model", "context_length": 32768}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        if not body.get("messages"):
            return self._send({"choices": [{"index": 0, "message": {"role": "assistant", "content": "x"}, "finish_reason": "stop"}]})
        Model.seen.append(body)
        n = len(Model.seen)
        step = Model.script[n - 1] if n <= len(Model.script) else "done"
        if isinstance(step, dict):
            (name, args), = step.items()
            msg = {"role": "assistant", "content": "", "tool_calls": [
                {"index": 0, "id": "c%d" % n, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
            reason = "tool_calls"
        else:
            msg, reason = {"role": "assistant", "content": step}, "stop"
        self._send({"choices": [{"index": 0, "message": msg, "finish_reason": reason}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}})


class Chat:
    def __init__(self, script, tools="Read,Write,Edit,LS,Glob,Grep,WebFetch", mode="default", extra=()):
        Model.seen, Model.script = [], list(script)
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        home = tempfile.mkdtemp()
        self.ws = os.path.join(home, "work", "chat1")
        env = dict(os.environ, HOME=home, YARDCODE_HOME=home + "/y", YARDCODE_DATA=home + "/d", YARDCODE_API_KEY="x", NO_COLOR="1")
        self.p = subprocess.Popen([sys.executable, str(ROOT / "yardcode" / "bin" / "yardcode"), "--serve-json", "--no-session", "--tools", tools,
                                   "--api-base", "http://127.0.0.1:%d/v1" % self.srv.server_address[1], "--model", "m",
                                   "--permission-mode", mode, "--no-color", "--workspace", self.ws, "--cwd", self.ws] + list(extra),
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        self.lines = queue.Queue()
        threading.Thread(target=lambda: [self.lines.put(l) for l in self.p.stdout], daemon=True).start()
        while json.loads(self.lines.get(timeout=30)).get("type") != "ready":
            pass

    def say(self, text, seen=None):
        msg = {"type": "user", "text": text}
        if seen is not None:
            msg["seen"] = seen
        self.p.stdin.write(json.dumps(msg) + "\n")
        self.p.stdin.flush()
        events = []
        while True:
            ev = json.loads(self.lines.get(timeout=60))
            events.append(ev)
            if ev.get("type") == "permission":
                raise AssertionError("asked for permission: %r" % ev)
            if ev.get("type") == "done":
                return events

    def close(self):
        self.p.kill()
        self.p.wait()
        for f in (self.p.stdin, self.p.stdout, self.p.stderr):
            f.close()
        self.srv.shutdown()
        self.srv.server_close()


class ServeTests(unittest.TestCase):
    def test_write_then_fix_a_bug_in_the_work_folder(self):
        bug = "for (let i = 0; i <= xs.length; i++) t += xs[i];"
        chat = Chat([{"Write": {"path": "/tmp/app.js", "content": "let t = 0;\n" + bug + "\n"}},
                     {"WebFetch": {"url": "file:///tmp/app.js"}},
                     {"Read": {"path": "file:///tmp/app.js"}},
                     {"Edit": {"path": "app.js", "old_string": "<=", "new_string": "<"}},
                     "Fixed: the loop now stops at i < xs.length."])
        try:
            events = chat.say("write a JS file, then fix a bug in it")
        finally:
            chat.close()
        with open(os.path.join(chat.ws, "app.js")) as f:
            self.assertIn("i < xs.length", f.read())
        results = [e for e in events if e.get("type") == "tool_result"]
        self.assertEqual([r["name"] for r in results], ["Write", "WebFetch", "Read", "Edit"])
        self.assertEqual([r["ok"] for r in results], [True, False, True, True])
        self.assertIn("use Read", results[1]["text"])
        self.assertEqual(results[0].get("file"), "app.js")
        self.assertEqual(results[3].get("file"), "app.js")
        self.assertIn("# Your work folder", Model.seen[0]["messages"][0]["content"])

    def test_no_shell_or_python_with_a_work_folder(self):
        chat = Chat(["hi"], tools="Read,Write,Bash,Python")
        try:
            chat.say("hello")
        finally:
            chat.close()
        names = [t["function"]["name"] for t in Model.seen[0].get("tools") or []]
        self.assertIn("Write", names)
        self.assertNotIn("Bash", names)
        self.assertNotIn("Python", names)

    def test_remote_python_keeps_local_work_folder_tools(self):
        chat = Chat(["hi"], tools="Read,Write,Python", extra=["--remote-tools", "Python"])
        try:
            chat.say("hello")
        finally:
            chat.close()
        names = [t["function"]["name"] for t in Model.seen[0].get("tools") or []]
        self.assertTrue({"Read", "Write", "Python"} <= set(names), names)

    def test_announcing_without_acting_gets_one_nudge(self):
        chat = Chat(["I'll edit app.js to fix the loop.", {"Write": {"path": "app.js", "content": "ok\n"}}, "Done.",
                     "I'll edit it again.", "still talking"])
        try:
            chat.say("fix it")
            self.assertEqual(len(Model.seen), 3)
            last = Model.seen[1]["messages"][-1]
            self.assertEqual(last["role"], "user")
            self.assertIn("didn't do it", last["content"])
            self.assertTrue(os.path.isfile(os.path.join(chat.ws, "app.js")))
            chat.say("again")   # a new answer: one nudge again, and only one
            self.assertEqual(len(Model.seen), 5)
        finally:
            chat.close()

    def test_edits_going_back_and_forth_are_stopped(self):
        # (what the real model did when told about a bug the code didn't have: 1 -> 2 -> 1 -> 2 ... ten times)
        one, two = {"path": "app.js", "old_string": "a = 1", "new_string": "a = 2"}, {"path": "app.js", "old_string": "a = 2", "new_string": "a = 1"}
        chat = Chat([{"Write": {"path": "app.js", "content": "a = 1\n"}}, {"Read": {"path": "app.js"}},
                     {"Edit": one}, {"Edit": two}, {"Edit": one}, {"Edit": two}, "It already worked."])
        try:
            events = chat.say("fix the bug")
        finally:
            chat.close()
        results = [e for e in events if e.get("type") == "tool_result"]
        self.assertEqual([r["ok"] for r in results], [True, True, True, True, True, False])
        self.assertNotIn("back exactly", results[2]["text"])
        self.assertIn("back exactly as it was", results[3]["text"])    # the first undo: a note
        self.assertIn("back exactly as it was", results[4]["text"])
        self.assertIn("Not run", results[5]["text"])                   # the second: no more changes to it
        with open(os.path.join(chat.ws, "app.js")) as f:
            self.assertEqual(f.read(), "a = 2\n")

    def test_guard_stop_gets_one_last_step_to_answer(self):
        # (the real model, told about a bug the code didn't have: it saw the code was right but kept reading the file)
        reads = [{"Read": {"path": "stats.js"}}] * 4
        chat = Chat([{"Write": {"path": "stats.js", "content": "x = 0\n"}}] + reads + ["The code already returns 0 for []."])
        try:
            events = chat.say("average([]) gives NaN, fix it")
        finally:
            chat.close()
        self.assertFalse([e for e in events if e.get("stop")], events)
        self.assertIn("Stop using tools now", Model.seen[-1]["messages"][-1]["content"])
        self.assertEqual(events[-1].get("text"), "The code already returns 0 for [].")

    def test_pasted_code_is_edited_without_reading_it_again(self):
        code = "".join("const n%d = %d;\n" % (i, i) for i in range(60))
        chat = Chat([{"Read": {"path": "pasted-1.js"}}, {"Edit": {"path": "pasted-1.js", "old_string": "const n7 = 7;", "new_string": "const n7 = 70;"}},
                     "Changed n7 to 70."])
        try:
            os.makedirs(chat.ws, exist_ok=True)
            with open(os.path.join(chat.ws, "pasted-1.js"), "w") as f:
                f.write(code)
            events = chat.say("change n7 to 70:\n" + code, seen=["pasted-1.js"])
        finally:
            chat.close()
        results = [e for e in events if e.get("type") == "tool_result"]
        self.assertEqual([(r["name"], r["ok"]) for r in results], [("Read", True), ("Edit", True)])
        self.assertIn("already", results[0]["text"])
        self.assertLess(len(results[0]["text"]), 400)
        with open(os.path.join(chat.ws, "pasted-1.js")) as f:
            self.assertIn("const n7 = 70;", f.read())

    def test_pasted_code_moves_out_when_the_chat_gets_too_big(self):
        code = "".join("const value%d = compute(%d, 'some words to make the line longer');\n" % (i, i) for i in range(400))
        chat = Chat([{"Read": {"path": "pasted-1.js", "limit": 2000}}, "ok"], extra=["--context", "8000"])
        try:
            os.makedirs(chat.ws, exist_ok=True)
            with open(os.path.join(chat.ws, "pasted-1.js"), "w") as f:
                f.write(code)
            events = chat.say("tidy this up:\n" + code, seen=["pasted-1.js"])
        finally:
            chat.close()
        sent = Model.seen[0]["messages"][-1]["content"]
        self.assertNotIn("value399", sent)
        self.assertIn("tidy this up:", sent)
        self.assertIn("(400 lines) is in your work folder as pasted-1.js", sent)
        self.assertTrue([e for e in events if e.get("type") == "info" and "Took the pasted code out" in e.get("text", "")], events)
        read = [e for e in events if e.get("type") == "tool_result"][0]
        self.assertNotIn("exactly as pasted", read["text"])     # moved out: Read gives the file again
        self.assertIn("const value0 =", read["text"])

    def test_without_seen_an_edit_still_needs_a_read(self):
        chat = Chat([{"Edit": {"path": "p.js", "old_string": "a", "new_string": "b"}}, "ok"])
        try:
            os.makedirs(chat.ws, exist_ok=True)
            with open(os.path.join(chat.ws, "p.js"), "w") as f:
                f.write("a\n")
            events = chat.say("change a to b")
        finally:
            chat.close()
        results = [e for e in events if e.get("type") == "tool_result"]
        self.assertFalse(results[0]["ok"])
        self.assertIn("Read", results[0]["text"])

    def test_tool_calls_after_the_last_step_note_are_not_run(self):
        reads = [{"Read": {"path": "stats.js"}}] * 4
        chat = Chat([{"Write": {"path": "stats.js", "content": "x = 0\n"}}] + reads + [{"Write": {"path": "stats.js", "content": "y\n"}}])
        try:
            events = chat.say("fix it")
        finally:
            chat.close()
        stops = [e for e in events if e.get("stop") == "loop"]
        self.assertEqual(len(stops), 1, events)
        self.assertEqual(len([e for e in events if e.get("type") == "tool_result"]), 5)
        with open(os.path.join(chat.ws, "stats.js")) as f:
            self.assertEqual(f.read(), "x = 0\n")


class FlipTests(unittest.TestCase):
    def test_guard_notices_a_file_back_to_an_earlier_state(self):
        g = LoopGuard()
        self.assertEqual(g.file_changed("Edit", "/w/a.js", "A", "B"), "")
        self.assertEqual(g.file_changed("Edit", "/w/a.js", "B", "C"), "")
        self.assertIn("back exactly", g.file_changed("Edit", "/w/a.js", "C", "A"))
        self.assertEqual(g.file_blocked("Edit", "/w/a.js"), "")
        self.assertEqual(g.file_changed("Edit", "/w/a.js", "A", "A"), "")    # (no change: nothing to say)
        self.assertEqual(g.file_changed("Edit", "/w/b.js", "", "X"), "")     # another file, new
        self.assertIn("back exactly", g.file_changed("Edit", "/w/a.js", "A", "B"))
        self.assertIn("Not run", g.file_blocked("Edit", "/w/a.js"))
        self.assertEqual(g.file_blocked("Edit", "/w/b.js"), "")
        g.reset()    # a new answer starts afresh
        self.assertEqual(g.file_blocked("Edit", "/w/a.js"), "")
        self.assertEqual(g.file_changed("Edit", "/w/a.js", "B", "A"), "")

    def test_prompts_say_leave_working_code_alone(self):
        self.assertIn("already does what's asked", agent.CHAT_SYSTEM)
        self.assertIn("already does what's asked", agent.CHAT_SYSTEM_SMALL)
        self.assertIn("no shell", agent.WORK_NOTE)


if __name__ == "__main__":
    unittest.main()
