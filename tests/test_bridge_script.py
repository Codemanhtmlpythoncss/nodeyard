"""nodeyard-bridge.py: its tools stay inside the work folder, and it pairs, polls and answers jobs."""
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("nodeyard_bridge", ROOT / "share" / "nodeyard" / "bridge" / "nodeyard-bridge.py")
nb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(nb)


class FolderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "work")
        os.makedirs(self.root)
        self.outside = os.path.join(self.tmp.name, "secret.txt")
        Path(self.outside).write_text("top secret\n")
        self.f = nb.Folder(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def tool(self, name, **a):
        return nb.do_tool(self.f, name, a)

    def test_write_read_edit(self):
        self.assertFalse(self.tool("Write", path="sub/a.txt", content="one\ntwo\n")["is_error"])
        r = self.tool("Read", path="sub/a.txt")
        self.assertIn("     1\tone", r["output"])
        self.assertFalse(self.tool("Edit", path="sub/a.txt", old_string="two", new_string="TWO")["is_error"])
        self.assertEqual(Path(self.root, "sub/a.txt").read_text(), "one\nTWO\n")
        r = self.tool("MultiEdit", path="sub/a.txt", edits=[{"old_string": "one", "new_string": "1"}, {"old_string": "TWO", "new_string": "2"}])
        self.assertFalse(r["is_error"], r)
        self.assertEqual(Path(self.root, "sub/a.txt").read_text(), "1\n2\n")

    def test_edit_needs_unique_text(self):
        self.tool("Write", path="a.txt", content="x x")
        self.assertTrue(self.tool("Edit", path="a.txt", old_string="x", new_string="y")["is_error"])
        self.assertFalse(self.tool("Edit", path="a.txt", old_string="x", new_string="y", replace_all=True)["is_error"])

    def test_dotdot_and_absolute_paths_outside_are_refused(self):
        for p in ("../secret.txt", self.outside, "sub/../../secret.txt", "~/x", "/etc/passwd"):
            r = self.tool("Read", path=p)
            self.assertTrue(r["is_error"], p)
            self.assertNotIn("top secret", r["output"])
        self.assertTrue(self.tool("Write", path="../evil.txt", content="x")["is_error"])
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "evil.txt")))

    def test_symlink_pointing_out_is_refused(self):
        os.symlink(self.outside, os.path.join(self.root, "link.txt"))
        os.symlink(self.tmp.name, os.path.join(self.root, "linkdir"))
        self.assertTrue(self.tool("Read", path="link.txt")["is_error"])
        self.assertTrue(self.tool("Write", path="link.txt", content="pwned")["is_error"])
        self.assertTrue(self.tool("Read", path="linkdir/secret.txt")["is_error"])
        self.assertTrue(self.tool("LS", path="linkdir")["is_error"])
        self.assertEqual(Path(self.outside).read_text(), "top secret\n")

    def test_ls_glob_grep(self):
        self.tool("Write", path="a.py", content="print('hi')\n")
        self.tool("Write", path="d/b.py", content="x = 1\nprint(x)\n")
        self.assertIn("a.py", self.tool("LS")["output"])
        g = self.tool("Glob", pattern="**/*.py")["output"]
        self.assertIn("a.py", g)
        self.assertIn("d/b.py", g)
        r = self.tool("Grep", pattern="print", output_mode="files_with_matches")["output"]
        self.assertIn("d/b.py", r)
        r = self.tool("Grep", pattern="x = 1")["output"]
        self.assertIn("d/b.py:1:x = 1", r)

    def test_bash_runs_in_the_folder(self):
        r = self.tool("Bash", command="pwd && echo hi")
        self.assertFalse(r["is_error"], r)
        self.assertIn(os.path.realpath(self.root), r["output"])
        r = self.tool("Bash", command="exit 3")
        self.assertTrue(r["is_error"])
        self.assertIn("exit code 3", r["output"])
        self.assertTrue(self.tool("Bash", command="sleep 1", run_in_background=True)["is_error"])

    def test_python_keeps_state(self):
        w = nb.PythonWorker(self.f.root)
        self.assertFalse(nb.do_tool(self.f, "Python", {"code": "x = 20"}, w)["is_error"])
        r = nb.do_tool(self.f, "Python", {"code": "x + 22"}, w)
        self.assertEqual(r["output"].strip(), "42")
        r = nb.do_tool(self.f, "Python", {"code": "1/0"}, w)
        self.assertTrue(r["is_error"])
        self.assertIn("ZeroDivisionError", r["output"])

    def test_no_exec(self):
        self.assertTrue(nb.do_tool(self.f, "Bash", {"command": "echo hi"}, allow_exec=False)["is_error"])

    def test_run_job(self):
        r = nb.run_job(self.f, {"lang": "python", "code": "print(input()[::-1])", "stdin": "abc\n"})
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["out"].strip(), "cba")

    def test_cap(self):
        text, cut = nb.cap("x" * 50000)
        self.assertTrue(cut)
        self.assertLess(len(text), 21000)


class FakeDashboard(BaseHTTPRequestHandler):
    jobs = []
    results = []

    def log_message(self, *a):
        pass

    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer tok":
            return self._json(401, {"ok": False})
        self._json(200, {"ok": True, "job": FakeDashboard.jobs.pop(0) if FakeDashboard.jobs else None})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        if self.path == "/api/ai/bridge/claim":
            return self._json(200, {"ok": True, "token": "tok"}) if body.get("code") == "ABCD2345" else self._json(403, {"ok": False, "error": "Wrong code."})
        FakeDashboard.results.append(body)
        self._json(200, {"ok": True})


class ProtocolTests(unittest.TestCase):
    def test_pair_poll_and_answer(self):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeDashboard)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = "http://127.0.0.1:%d" % srv.server_address[1]
        tmp = tempfile.mkdtemp()
        old = os.environ.get("XDG_CONFIG_HOME")
        os.environ["XDG_CONFIG_HOME"] = tmp
        try:
            with self.assertRaises(SystemExit):
                nb.pair(url, "WRONG111", tmp, "laptop")
            self.assertEqual(nb.pair(url, "abcd2345", tmp, "laptop"), "tok")
            Path(tmp, "hello.txt").write_text("hi there\n")
            FakeDashboard.jobs[:] = [{"id": "j1", "kind": "tool", "name": "Read", "input": {"path": "hello.txt"}},
                                     {"id": "j2", "kind": "run", "lang": "python", "code": "print(6*7)"}]
            api = nb.Api(url, "tok")
            f = nb.Folder(tmp)

            class O:
                ask = False
                no_exec = False
            for _ in range(2):
                st, r = api.call("GET", "/api/ai/bridge/poll")
                self.assertEqual(st, 200)
                nb.handle(api, f, r["job"], nb.PythonWorker(f.root), O, threading.Lock())
            res = {r["id"]: r for r in FakeDashboard.results}
            self.assertIn("hi there", res["j1"]["output"])
            self.assertFalse(res["j1"]["is_error"])
            self.assertEqual(res["j2"]["out"].strip(), "42")
            self.assertEqual(nb.Api(url, "bad").call("GET", "/api/ai/bridge/poll")[0], 401)
            nb.save_config({"url": url, "token": "tok", "folder": tmp})
            p = nb.config_path(url)
            self.assertEqual(os.stat(p).st_mode & 0o777, 0o600)
        finally:
            if old is None:
                os.environ.pop("XDG_CONFIG_HOME", None)
            else:
                os.environ["XDG_CONFIG_HOME"] = old
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
