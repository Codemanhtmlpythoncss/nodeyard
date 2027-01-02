"""The dashboard chat's work folder: one per user and chat, passed to yardcode as --workspace, pasted code saved in it,
files downloadable by their owner only, and gone when the chat is cleared."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "share" / "nodeyard" / "dashboard"))

import agentapi  # noqa: E402


class H:
    def __init__(self, token):
        self.token, self.response, self.sent = token, None, None

    def _token(self):
        return self.token

    def _json(self, payload, status=200, extra=None):
        self.response = (payload, status)

    def _send(self, status, data, ctype, headers=None):
        self.sent = (status, data, ctype, headers or {})


def agents():
    ag = agentapi.Agents(SimpleNamespace(ai=object()), SimpleNamespace(demo=True))
    ag.work_root = os.path.join(tempfile.mkdtemp(), "work")
    return ag


class WorkFolderTests(unittest.TestCase):
    def test_one_private_folder_per_user_and_chat(self):
        ag = agents()
        a, b, c = ag.work_dir("me", "chat-1"), ag.work_dir("me", "chat-2"), ag.work_dir("you", "chat-1")
        self.assertEqual(len({a, b, c}), 3)
        self.assertTrue(a.startswith(ag.work_root + os.sep))
        self.assertEqual(os.stat(ag.work_root).st_mode & 0o777, 0o700)
        self.assertEqual(ag.work_dir("me", "../../etc"), os.path.join(os.path.dirname(a), "______etc"))

    def test_work_folders_outlive_a_restart(self):
        # the dashboard's service has a private /tmp that is emptied each start: the folders go with its saved state
        state = tempfile.mkdtemp()
        self.assertEqual(agentapi.work_root_for(SimpleNamespace(state_dir=state)), os.path.join(state, "ai-work"))
        self.assertEqual(agentapi.work_root_for(SimpleNamespace(state_dir=os.path.join(state, "missing"))), agentapi.WORK_ROOT)

    def test_argv_passes_the_folder(self):
        ag = agents()
        ag._model = lambda target="split": ("http://127.0.0.1:1/v1", "", "m")
        ag.perm_mode = lambda: "ask"
        argv, _ = ag._argv(["workfolder", "web"], 0, work="/w/x")
        self.assertIn("--workspace", argv)
        self.assertEqual(argv[argv.index("--workspace") + 1], "/w/x")
        self.assertEqual(argv[argv.index("--cwd") + 1], "/w/x")
        self.assertIn("Write", argv[argv.index("--tools") + 1].split(","))
        argv, _ = ag._argv(["web"], 0)
        self.assertNotIn("--workspace", argv)
        self.assertEqual(argv[argv.index("--cwd") + 1], "/tmp")
        argv, _ = ag._argv(["workfolder", "python"], 0, work="/w/x")   # one --append-system-prompt for both notes
        self.assertEqual(argv.count("--append-system-prompt"), 1)
        self.assertIn("Python runs on the user's computer", argv[argv.index("--append-system-prompt") + 1])

    def test_files_on_your_computer_win_over_the_work_folder(self):
        ag = agents()
        listing = [{"id": p[0], "label": p[1], "available": True, "why": ""} for p in agentapi.PLUGINS]
        ag.listing = lambda h: listing
        self.assertNotIn("workfolder", ag.request_plugins(H("me"), {"auto_skills": True}))
        listing[[p["id"] for p in listing].index("files")]["available"] = False
        self.assertIn("workfolder", ag.request_plugins(H("me"), {"auto_skills": True}))
        self.assertEqual(ag.request_plugins(H("me"), {"plugins": ["workfolder"]}), ["workfolder"])

    def test_pasted_code_and_attachments_are_saved(self):
        d = tempfile.mkdtemp()
        big = "\n".join("line %d;" % i for i in range(40))
        text = "fix this\n\n```javascript\n" + big + "\n```\n\nsmall:\n```js\nx()\n```\n\n" + '<file path="../worst fish.js">\nlet a = 1;\n</file>'
        names = agentapi.save_pasted(d, text)
        self.assertEqual(sorted(names), ["pasted-1.js", "worst fish.js"])
        with open(os.path.join(d, "pasted-1.js")) as f:
            self.assertEqual(f.read(), big + "\n")
        with open(os.path.join(d, "worst fish.js")) as f:
            self.assertEqual(f.read(), "let a = 1;\n")
        self.assertEqual(sorted(agentapi.save_pasted(d, text)), ["pasted-1.js", "worst fish.js"])   # the same again: no second copy
        self.assertEqual(sorted(os.listdir(d)), ["pasted-1.js", "worst fish.js"])
        self.assertEqual(agentapi.save_pasted(d, '<file path="a.js">\n(not kept by the browser: attach it again)\n</file>'), [])

    def test_code_pasted_without_fences_is_saved(self):
        d = tempfile.mkdtemp()
        code = "/*\n * Thing: does stuff.\n */\n(function () {\n  'use strict';\n" + "".join(
            "  const v%d = document.querySelector('#a%d');\n  if (v%d) { v%d.remove(); }\n" % (i, i, i, i) for i in range(20)) + "})();"
        text = "edit this js file to drop the warning : " + code + "\n\nthanks!"
        self.assertEqual(agentapi.save_pasted(d, text), ["pasted-1.js"])
        with open(os.path.join(d, "pasted-1.js")) as f:
            self.assertEqual(f.read(), code + "\n")
        flat = "\n".join(l.strip() for l in code.split("\n"))        # (pasted with the indentation lost)
        self.assertEqual(agentapi.split_pasted_code("fix this:\n" + flat), (flat, ""))

    def test_code_that_lost_its_indentation_is_indented(self):
        d = tempfile.mkdtemp()
        code = "(function () {\n  'use strict';\n" + "".join(
            "  function f%d(a) {\n    if (a) {\n      return a + %d;\n    }\n  }\n" % (i, i) for i in range(6)) + "})();"
        flat = "\n".join(l.strip() for l in code.split("\n"))
        got = agentapi.save_pasted(d, "edit this js file to add a reset : " + flat + "\n\nthanks!")
        self.assertEqual(got, ["pasted-1.js"])
        with open(os.path.join(d, "pasted-1.js")) as f:
            self.assertEqual(f.read(), code + "\n")
        self.assertEqual(got.text, "edit this js file to add a reset : " + code + "\n\nthanks!")   # what the AI sees matches the file
        self.assertIn("no indentation", got.notes[0])
        py = "import os\n" + "".join("def f%d(x):\nif x:\nreturn %d\n" % (i, i) for i in range(12))
        got = agentapi.save_pasted(d, "fix this:\n```python\n" + py + "\n```")
        self.assertEqual(got.text, "fix this:\n```python\n" + py + "\n```")   # (Python can't be guessed: only a note)
        self.assertIn("Python needs it", got.notes[0])
        self.assertEqual(agentapi.save_pasted(d, "fix this:\n```js\n" + code + "\n```").notes, [])

    def test_prose_and_logs_are_not_taken_for_code(self):
        essay = "\n".join("This is sentence number %d of a long story about a dog who liked walks." % i for i in range(40))
        log = "\n".join("2026-12-29 10:%02d:00 INFO request served in %d ms from node debian-1" % (i, i * 3) for i in range(40))
        for text in (essay, "what does this log mean?\n" + log, "short: x = 1;"):
            self.assertIsNone(agentapi.split_pasted_code(text), text[:40])
        self.assertEqual(agentapi.save_pasted(tempfile.mkdtemp(), essay), [])

    def test_the_file_type_of_unfenced_code(self):
        py = "import os\n\n" + "".join("def f%d(x):\n    return x + %d\n\n" % (i, i) for i in range(15))
        self.assertEqual(agentapi._guess_ext("please fix:\n" + py, py), "py")
        self.assertEqual(agentapi._guess_ext("fix my python code:\nx = 1", "x = 1"), "py")
        self.assertEqual(agentapi._guess_ext("here\nconst a = () => 1;", "const a = () => 1;"), "js")
        self.assertEqual(agentapi._guess_ext("hm\n<?php echo 1;", "<?php echo 1;"), "php")

    def test_the_note_about_saved_paste(self):
        one = agentapi.paste_note(["pasted-1.js"])
        self.assertIn("That code is in your work folder as pasted-1.js", one)
        self.assertIn("counts as read", one)
        two = agentapi.paste_note(["pasted-1.js", "a.py"])
        self.assertIn("Those files are in your work folder as pasted-1.js, a.py", two)
        self.assertIn("count as read: change them", two)

    def test_download_only_your_own_files_inside_the_folder(self):
        ag = agents()
        d = ag.work_dir("me", "c1")
        with open(os.path.join(d, "app.js"), "w") as f:
            f.write("ok")
        os.symlink("/etc/hosts", os.path.join(d, "hosts"))
        h = H("me")
        ag.file(h, {"chat": ["c1"], "path": ["app.js"]})
        self.assertEqual(h.sent[0], 200)
        self.assertEqual(h.sent[1], b"ok")
        self.assertIn('filename="app.js"', h.sent[3]["Content-Disposition"])
        for who, path in (("you", "app.js"), ("me", "../../../../etc/hosts"), ("me", "hosts"), ("me", "nope.js")):
            h = H(who)
            ag.file(h, {"chat": ["c1"], "path": [path]})
            self.assertIsNone(h.sent, (who, path))
            self.assertEqual(h.response[1], 404)

    def test_clearing_the_chat_drops_its_folder_unloading_keeps_it(self):
        ag = agents()
        d = ag.work_dir("me", "c1")
        ag.reset(H("me"), {"chat": "c1"})
        self.assertTrue(os.path.isdir(d))
        ag.reset(H("you"), {"chat": "c1", "forget": True})
        self.assertTrue(os.path.isdir(d))
        ag.reset(H("me"), {"chat": "c1", "forget": True})
        self.assertFalse(os.path.exists(d))

    def test_sweep_drops_old_folders(self):
        ag = agents()
        old, new = ag.work_dir("me", "old"), ag.work_dir("me", "new")
        with open(os.path.join(old, "a.txt"), "w") as f:
            f.write("x")
        t = os.path.getmtime(old) - agentapi.WORK_KEEP_SECONDS - 60
        os.utime(os.path.join(old, "a.txt"), (t, t))
        os.utime(old, (t, t))
        ag._sweep_work(os.path.getmtime(new) + 1)
        self.assertFalse(os.path.exists(old))
        self.assertTrue(os.path.isdir(new))

    def test_demo_writes_a_file_and_says_which(self):
        ag = agents()
        ag.ctx.ai = SimpleNamespace(cut_off=None)
        pr, _ = ag.get(H("me"), "c9", ["workfolder"], 0)
        pr.send({"type": "user", "text": "write a file"})
        evs = []
        while not evs or evs[-1]["type"] != "done":
            evs.append(pr.q.get(timeout=5))
        self.assertEqual([e.get("file") for e in evs if e["type"] == "tool_result"], ["app.js", "app.js"])
        self.assertTrue(os.path.isfile(os.path.join(ag.work_dir("me", "c9"), "app.js")))


if __name__ == "__main__":
    unittest.main()
