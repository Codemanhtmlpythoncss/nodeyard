"""A proxy can send different people's requests down one kept-open connection, so whatever the answer, the server
must have dealt with the whole body (or closed the connection) before it reads the next request."""
import json
import re
import socket
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import controlapi  # noqa: E402
import server  # noqa: E402

KEY = "test-key"
PATH = "/api/v1/echo"
LIMIT = 64
BEARER = {"Authorization": "Bearer " + KEY}
PAGE = {"Content-Type": "application/json", "X-Nodeyard": "1"}
SIGNED_IN = {"Cookie": "signed=in"}
BODY = b"GET /api/auth HTTP/1.1\r\n\r\n"   # if any of this is left behind, there is an extra answer


def request(line, headers=(), body=b"", length=True):
    lines = ["%s HTTP/1.1" % line, "Host: 127.0.0.1"] + ["%s: %s" % h for h in dict(headers).items()]
    if length and body:
        lines.append("Content-Length: %d" % len(body))
    return "\r\n".join(lines + ["", ""]).encode("latin-1") + body


# the next person's request: the server closes after answering it, so a test can read to the end
LAST = request("POST " + PATH, dict(BEARER, Connection="close", **PAGE), b'{"last": 1}')


def read_answers(data, head=False):
    """[(status, JSON)] for the answers in data, which must be whole answers and nothing else."""
    out = []
    while data:
        top, _, data = data.partition(b"\r\n\r\n")
        status = re.match(rb"HTTP/1\.1 (\d{3}) ", top)
        size = re.search(rb"\r\nContent-Length: (\d+)", top)
        if not (status and size):
            raise AssertionError("not an answer: %r" % top[:200])
        n = 0 if head and not out else int(size[1])
        if len(data) < n:
            raise AssertionError("an answer was cut short: %r" % data[:200])
        out.append((int(status[1]), json.loads(data[:n]) if n else None))
        data = data[n:]
    return out


class _Auth:
    wait = 0

    def retry_after(self, ip, public=False):
        return self.wait

    def login(self, ip, password, public=False):
        return None

    def logout(self, token):
        pass


class UnreadBodyTests(unittest.TestCase):
    def setUp(self):
        self.got, self.timeouts = [], []

        def echo(h, body):
            self.got.append(body)
            self.timeouts.append(h.connection.gettimeout())
            h._json({"ok": True})

        self.ctx = SimpleNamespace(auth=_Auth(), remember=None, port=None, get_routes={}, post_routes={PATH: echo},
                                   v1_gate=controlapi.KeyGate(SimpleNamespace(api_key=lambda: KEY)), post_limits={PATH: LIMIT})
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.httpd.daemon_threads = True
        self.httpd.ctx, self.httpd.verbose = self.ctx, False
        for p in (mock.patch.object(server.Handler, "_authed", lambda h: "signed=in" in (h.headers.get("Cookie") or "")),
                  mock.patch.object(server.Handler, "_funnel_leak", lambda h: False)):
            p.start()
            self.addCleanup(p.stop)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)

    def connect(self):
        c = socket.create_connection(self.httpd.server_address, timeout=5)
        self.addCleanup(c.close)
        return c

    def to_the_end(self, c, head=False):
        """Every answer until the server closes the connection (a test fails if it stays open)."""
        data = b""
        while True:
            got = c.recv(65536)
            if not got:
                return read_answers(data, head)
            data += got

    def send(self, data, head=False):
        c = self.connect()
        c.sendall(data)
        return self.to_the_end(c, head)

    def check_next_is_clean(self, first, status, head=False):
        self.got.clear()
        answers = self.send(first + LAST, head)
        self.assertEqual([a[0] for a in answers], [status, 200])
        self.assertEqual(answers[1][1], {"ok": True})
        self.assertEqual(self.got, [{"last": 1}])

    def check_closed(self, first, status):
        self.got.clear()
        self.assertEqual([a[0] for a in self.send(first)], [status])
        self.assertEqual(self.got, [])

    def test_answers_that_never_read_the_body(self):
        cases = [("POST " + PATH, {}, 401),                                       # no key
                 ("POST " + PATH, {"Authorization": "Bearer wrong"}, 401),
                 ("POST " + PATH, SIGNED_IN, 403),                                # signed in, but no page headers
                 ("POST /api/nothing", PAGE, 401),                                # not signed in
                 ("POST /api/nothing", dict(PAGE, **SIGNED_IN), 405),
                 ("POST /api/login", {}, 403),
                 ("POST /api/logout", SIGNED_IN, 403),
                 ("POST /api/logout", dict(PAGE, **SIGNED_IN), 200),
                 ("POST /public-api/v1/state", {}, 404),                             # not in the public API
                 ("GET /api/auth", {}, 200),
                 ("GET /api/state", {}, 401),
                 ("PUT /api/auth", {}, 405),
                 ("DELETE /api/auth", {}, 405)]
        for line, headers, status in cases:
            with self.subTest(line=line, headers=headers):
                self.check_next_is_clean(request(line, headers, BODY), status)
        with self.subTest("HEAD"):
            self.check_next_is_clean(request("HEAD /api/auth", {}, BODY), 200, head=True)

    def test_login_answers_that_never_read_the_body(self):
        self.ctx.auth.wait = 30
        self.check_next_is_clean(request("POST /api/login", PAGE, BODY), 429)
        self.ctx.auth = None   # no password set
        self.check_next_is_clean(request("POST /api/login", PAGE, BODY), 200)

    def test_bodies_that_are_read(self):
        for body, status in ((b'{"a": 1}', 200), (b"nope", 400), (b"[1]", 400)):
            answers = self.send(request("POST " + PATH, BEARER, body) + LAST)
            self.assertEqual([a[0] for a in answers], [status, 200])
        self.assertEqual(self.got, [{"a": 1}, {"last": 1}, {"last": 1}, {"last": 1}])

    def test_chunked_bodies_are_refused(self):
        chunks = b"2\r\n{}\r\n0\r\n\r\n"
        for line in ("POST " + PATH, "POST /api/login", "GET /api/auth", "PUT /api/auth"):
            for headers in ({}, BEARER, {"Content-Length": len(chunks)}):
                for coding in ("chunked", "Chunked", "gzip, chunked", "identity", ""):
                    with self.subTest(line=line, headers=headers, coding=coding):
                        first = request(line, dict(headers, **{"Transfer-Encoding": coding}), chunks, length=False)
                        self.check_closed(first + LAST, 411)

    def test_unclear_lengths_are_refused(self):
        for line in ("POST " + PATH, "GET /api/auth"):
            for size in ("", "+2", "-1", "2, 2", "0x2", "1_0", "2 2", "two", "\xb2", "9" * 5000):
                with self.subTest(line=line, size=size[:9]):
                    self.check_closed(request(line, dict(BEARER, **{"Content-Length": size}), b"{}", length=False) + LAST, 400)
            for size in ("2", "0"):
                with self.subTest(line=line, twice=size):
                    headers = dict(BEARER, **{"Content-Length": "2", "content-length": size})
                    self.check_closed(request(line, headers, b"{}", length=False) + LAST, 400)

    def test_over_the_limit_closes(self):
        self.check_closed(request("POST " + PATH, BEARER, b"x" * (LIMIT + 1)) + LAST, 413)   # over this page's limit
        self.check_closed(request("POST " + PATH, {"Content-Length": server.MAX_BODY + 1}), 401)   # too much to skip

    def test_a_long_body_is_skipped(self):
        self.check_next_is_clean(request("POST " + PATH, {}, b"x" * 200_000), 401)

    def test_a_late_body_is_skipped_and_the_timeout_put_back(self):
        first = request("POST " + PATH, {}, BODY)
        c = self.connect()
        c.sendall(first[:-len(BODY)])
        answer = b""
        while not answer.endswith(b"}"):
            answer += c.recv(65536)
        self.assertEqual([a[0] for a in read_answers(answer)], [401])
        c.sendall(BODY[:5])
        c.sendall(BODY[5:] + LAST)
        self.assertEqual(self.to_the_end(c), [(200, {"ok": True})])
        self.assertEqual((self.got, self.timeouts), ([{"last": 1}], [None]))

    def test_a_body_that_never_arrives_closes(self):
        first = request("POST " + PATH, {"Content-Length": 100}, BODY, length=False)
        with mock.patch.object(server, "SKIP_SECONDS", 0.2):
            self.check_closed(first, 401)
        for headers, status in (({}, 401), (BEARER, 400)):   # the sender stops halfway: skipped, then read
            c = self.connect()
            c.sendall(request("POST " + PATH, dict(headers, **{"Content-Length": 60}), BODY, length=False))
            c.shutdown(socket.SHUT_WR)
            self.assertEqual([a[0] for a in self.to_the_end(c)], [status])
        self.assertEqual(self.got, [])


if __name__ == "__main__":
    unittest.main()
