import gzip
import http.client
import json
import sys
import threading
import unittest
import zlib
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import controlapi  # noqa: E402
import httpcache  # noqa: E402
import server  # noqa: E402

KEY = "test-key"
PATH = "/api/v1/echo"
LIMIT = 4096
BEARER = {"Authorization": "Bearer " + KEY, "Content-Type": "application/json"}


class GunzipTests(unittest.TestCase):
    def test_round_trip_up_to_the_limit(self):
        for body in (b"", b"{}", b"a" * 1000):
            self.assertEqual(httpcache.gunzip_bytes(gzip.compress(body), 1000), body)

    def test_stops_at_the_limit(self):
        with self.assertRaises(OverflowError):
            httpcache.gunzip_bytes(gzip.compress(b"a" * 1001), 1000)
        with self.assertRaises(OverflowError):   # 50 MB in about 50 KB: never unpacked
            httpcache.gunzip_bytes(gzip.compress(b"\0" * 50_000_000), 1000)

    def test_damaged_data(self):
        good = gzip.compress(b'{"a": 1}')
        bad_sum = good[:-8] + bytes([good[-8] ^ 1]) + good[-7:]
        for raw in (b"", b"plain", good[:-1], good[:-8], good + b"x", good + good, bad_sum, zlib.compress(b"{}")):
            with self.assertRaises(ValueError, msg=repr(raw)):
                httpcache.gunzip_bytes(raw, 1000)


class _Auth:
    """A password-protected dashboard where one cookie is signed in."""

    def retry_after(self, ip, public=False):
        return 0

    def login(self, ip, password, public=False):
        return None

    def check(self, token):
        return token == "ok"


class RequestGzipTests(unittest.TestCase):
    def setUp(self):
        self.got = []

        def echo(h, body):
            self.got.append(body)
            h._json({"ok": True})

        backend = SimpleNamespace(api_key=lambda: KEY)
        ctx = SimpleNamespace(auth=_Auth(), remember=None, port=None, v1_gate=controlapi.KeyGate(backend),
                              get_routes={}, post_routes={PATH: echo}, post_limits={PATH: LIMIT})
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.httpd.daemon_threads = True
        self.httpd.ctx, self.httpd.verbose = ctx, False
        patches = [mock.patch.object(server.Handler, "_authed", lambda h: "signed=in" in (h.headers.get("Cookie") or "")),
                   mock.patch.object(server.Handler, "_funnel_leak", lambda h: False)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=5)
        self.addCleanup(self.conn.close)

    def post(self, body, headers=None, path=PATH):
        self.conn.request("POST", path, body, dict(BEARER, **(headers or {})))
        r = self.conn.getresponse()
        return r.status, json.loads(r.read())

    def test_plain_json_still_works(self):
        for headers in ({}, {"Content-Encoding": "identity"}, {"Content-Type": "text/plain"}):
            self.assertEqual(self.post(b'{"a": 1}', headers), (200, {"ok": True}))
        self.assertEqual(self.got, [{"a": 1}] * 3)
        self.assertEqual(self.post(b"nope"), (400, {"ok": False, "error": "Not valid JSON."}))

    def test_both_ways_to_say_gzip(self):
        raw = gzip.compress(json.dumps({"text": "héllo " * 50}).encode())
        for headers in ({"Content-Encoding": "gzip"}, {"Content-Encoding": " GZIP "},
                        {"Content-Type": "application/gzip"}, {"Content-Type": "Application/GZIP; x=1"},
                        {"Content-Type": "application/gzip", "Content-Encoding": "gzip"}):
            self.assertEqual(self.post(raw, headers), (200, {"ok": True}), headers)
        self.assertEqual(self.got, [{"text": "héllo " * 50}] * 5)

    def test_bad_bodies_leave_the_connection_usable(self):
        good = gzip.compress(b'{"a": 1}')
        cases = [(b'{"a": 1}', "gzip", 400, "Bad compressed data."),
                 (good[:-3], "gzip", 400, "Bad compressed data."),
                 (good + good, "gzip", 400, "Bad compressed data."),
                 (gzip.compress(b"nope"), "gzip", 400, "Not valid JSON."),
                 (gzip.compress(b"[1]"), "gzip", 400, "Expected a JSON object."),
                 (gzip.compress(b" " * (LIMIT + 1)), "gzip", 413, "Request too large."),
                 (b"x" * 100, "br", 415, "Send the body as plain JSON or gzip."),
                 (good, "gzip, gzip", 415, "Send the body as plain JSON or gzip.")]
        self.post(b"{}")
        sock = self.conn.sock
        for body, enc, code, error in cases:
            self.assertEqual(self.post(body, {"Content-Encoding": enc}), (code, {"ok": False, "error": error}))
            self.assertIs(self.conn.sock, sock)   # the same connection
        self.assertEqual(self.got, [{}])
        self.assertEqual(self.post(good, {"Content-Encoding": "gzip"}), (200, {"ok": True}))
        self.assertIs(self.conn.sock, sock)

    def test_too_big_before_unpacking(self):
        status, body = self.post(b"x" * (LIMIT + 1), {"Content-Encoding": "gzip"})
        self.assertEqual((status, body["error"]), (413, "Request too large."))

    def test_needs_the_api_key(self):
        raw = gzip.compress(b'{"a": 1}')
        status, _ = self.post(raw, {"Authorization": "Bearer wrong", "Content-Encoding": "gzip"})
        self.assertEqual(status, 401)
        self.conn.close()
        # a signed-in page: its body is never unpacked, and the gzip type is still refused
        page = {"Authorization": "", "Cookie": "signed=in", "X-Nodeyard": "1"}
        self.assertEqual(self.post(raw, dict(page, **{"Content-Encoding": "gzip"}))[0], 400)
        self.assertEqual(self.post(raw, dict(page, **{"Content-Type": "application/gzip"}))[0], 403)
        self.assertEqual(self.got, [])

    def test_login_never_unpacks(self):
        raw = gzip.compress(b'{"password": "x"}')
        status, body = self.post(raw, {"X-Nodeyard": "1", "Content-Encoding": "gzip"}, "/api/login")
        self.assertEqual((status, body["error"]), (400, "Not valid JSON."))

    def test_the_key_counts_for_one_request_only(self):
        """A proxy can send different people's requests down one connection."""
        self.assertEqual(self.post(b"{}")[0], 200)
        sock = self.conn.sock
        self.assertEqual(self.post(b"{}", {"Authorization": "", "Cookie": "signed=in"})[0], 403)
        self.assertIs(self.conn.sock, sock)
        self.assertEqual(self.got, [{}])


if __name__ == "__main__":
    unittest.main()
