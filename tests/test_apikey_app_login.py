"""Signing in to the iPhone app with a named API key: only the app permissions the key was given."""
import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import apikeys  # noqa: E402

PASSWORD = "test-pass-1234"


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class AppPermTests(unittest.TestCase):
    def test_routes_map_to_app_permissions(self):
        cases = [
            ("GET", "/api/auth", ""), ("POST", "/api/logout", ""),
            ("GET", "/api/state", "view"), ("GET", "/api/stream?x=1", "view"), ("POST", "/api/state", "manage"),
            ("GET", "/api/homelab/services", "view"), ("POST", "/api/homelab/wol", "manage"),
            ("GET", "/api/music/art/abc", "music"), ("POST", "/api/music/like", "music"),
            ("GET", "/api/logs", "logs"), ("POST", "/api/term/open", "terminal"), ("POST", "/api/run", "terminal"),
            ("POST", "/api/memory/action", "manage"), ("GET", "/api/memory", "view"),
        ]
        for method, path, want in cases:
            self.assertEqual(apikeys.app_perm(method, path), want, path)

    def test_admin_routes_are_never_reachable(self):
        for method, path in (("GET", "/api/settings"), ("POST", "/api/settings/password"), ("POST", "/api/settings/signout-all"),
                             ("GET", "/api/apikeys"), ("POST", "/api/apikeys/create"), ("GET", "/api/ai/chats"),
                             ("GET", "/api/stateful"), ("GET", "/api/musicx"), ("GET", "/"), ("GET", "/api/v1/models")):
            self.assertIsNone(apikeys.app_perm(method, path), path)

    def test_end_date_and_reply_cap(self):
        store = apikeys.Store(os.path.join(tempfile.mkdtemp(), "apikeys.json"))
        _, entry = store.create({"name": "phone", "expires": "2020-01-01", "limits": {"reply": 300}})
        k = store._find(entry["id"])
        self.assertTrue(entry["expired"])
        self.assertIn("ended on 2020-01-01", store.blocked(k))
        self.assertIn("ended", store.admit(k))
        self.assertEqual(apikeys.Store.reply_cap(k), 300)
        entry = store.update({"id": k["id"], "expires": 0})
        self.assertFalse(entry["expired"])
        self.assertEqual(store.blocked(k), "")
        with self.assertRaises(apikeys.KeyError_):
            store.update({"id": k["id"], "expires": "2020-02-31"})
        self.assertFalse(any(entry["perms"][p] for p in apikeys.APP_PERMS))   # app access is off until given


class AppLoginServerTests(unittest.TestCase):
    """A real dashboard (demo data) with a password: a key signs in and reaches only what it may."""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        pw = os.path.join(cls.dir, "pw")
        Path(pw).write_text(PASSWORD)
        cls.port = _free_port()
        cls.proc = subprocess.Popen([sys.executable, str(DASHBOARD / "server.py"), "--demo", "--port", str(cls.port),
                                     "--state-dir", cls.dir, "--password-file", pw],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                if cls.call("GET", "/api/health")[0] == 200:
                    break
            except OSError:
                pass
            time.sleep(0.1)
        code, _, headers = cls.call("POST", "/api/login", {"password": PASSWORD})
        assert code == 200, code
        cls.cookie = "; ".join(c.split(";", 1)[0] for c in headers.get_all("Set-Cookie") or [])
        code, body, _ = cls.call("POST", "/api/apikeys/unlock", {"password": PASSWORD}, cookie=cls.cookie)
        assert code == 200, body

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(10)

    @classmethod
    def call(cls, method, path, body=None, key="", cookie=""):
        conn = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10)
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
            if not key:
                headers["X-Nodeyard"] = "1"
        if key:
            headers["Authorization"] = "Bearer " + key
        if cookie:
            headers["Cookie"] = cookie
        conn.request(method, path, data, headers)
        r = conn.getresponse()
        raw = r.read()
        conn.close()
        try:
            out = json.loads(raw or b"{}")
        except ValueError:
            out = {"raw": raw[:200]}
        return r.status, out, r.headers

    def make_key(self, **perms):
        code, body, _ = self.call("POST", "/api/apikeys/create", {"name": "phone", "perms": perms}, cookie=self.cookie)
        self.assertEqual(code, 200, body)
        return body["key"], body["entry"]["id"]

    def test_key_without_app_permission_cant_sign_in(self):
        key, _ = self.make_key()
        code, body, _ = self.call("GET", "/api/auth", key=key)
        self.assertEqual(code, 401)   # the app goes back to its sign-in screen and shows why
        self.assertIn("Sign in to the app", body["error"])

    def test_wrong_key_is_refused(self):
        code, body, _ = self.call("GET", "/api/state", key="ny_" + "x" * 40)
        self.assertEqual(code, 401)
        self.assertTrue(body.get("auth"))

    def test_key_reaches_only_its_areas(self):
        key, key_id = self.make_key(app=True, view=True)
        code, body, _ = self.call("GET", "/api/auth", key=key)
        self.assertEqual(code, 200, body)
        self.assertTrue(body["authenticated"])
        self.assertEqual(body["key"]["name"], "phone")
        self.assertTrue(body["key"]["perms"]["view"])
        self.assertFalse(body["key"]["perms"]["terminal"])
        self.assertEqual(self.call("GET", "/api/state", key=key)[0], 200)
        code, body, _ = self.call("GET", "/api/logs?ns=default&pod=x", key=key)
        self.assertEqual((code, body.get("perm")), (403, "logs"))
        self.assertEqual(self.call("POST", "/api/term/open", {}, key=key)[0], 403)
        self.assertEqual(self.call("GET", "/api/settings", key=key)[0], 403)
        self.assertEqual(self.call("GET", "/api/apikeys", key=key)[0], 403)
        self.assertEqual(self.call("POST", "/api/settings/password", {"password": "x"}, key=key)[0], 403)
        self.assertEqual(self.call("GET", "/", key=key)[0] in (302, 401, 403), True)   # the web page still needs the password
        # Turned off in the dashboard: refused straight away.
        code, body, _ = self.call("POST", "/api/apikeys/update", {"id": key_id, "disabled": True}, cookie=self.cookie)
        self.assertEqual(code, 200, body)
        code, body, _ = self.call("GET", "/api/state", key=key)
        self.assertEqual(code, 401)
        self.assertIn("turned off", body["error"])

    def test_terminal_key_opens_a_terminal_without_the_password(self):
        key, _ = self.make_key(app=True, terminal=True)
        code, body, _ = self.call("GET", "/api/term/targets", key=key)
        self.assertEqual(code, 200, body)
        target = body["targets"][0]
        code, body, _ = self.call("POST", "/api/term/open", {"target": target["id"], "method": target["methods"][0], "cols": 80, "rows": 24}, key=key)
        self.assertNotEqual(code, 401, body)
        self.assertNotIn("password", str(body.get("error", "")).lower())
        if code == 200:
            self.call("POST", "/api/term/close", {"id": body["id"]}, key=key)

    def test_post_needs_no_csrf_header_with_a_key(self):
        key, _ = self.make_key(app=True, view=True)
        self.assertEqual(self.call("POST", "/api/logout", {}, key=key)[0], 200)


if __name__ == "__main__":
    unittest.main()
