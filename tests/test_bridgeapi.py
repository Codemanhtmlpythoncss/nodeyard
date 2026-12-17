import io
import json
import os
import tempfile
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import bridgeapi
import server


class Handler:
    def __init__(self, ctx, owner="owner-a", token="", peer="100.64.0.2"):
        self.ctx = ctx
        self.owner = owner
        self.client_address = (peer, 1234)
        self.headers = {"Authorization": "Bearer " + token}
        self.responses = []

    def _token(self):
        return self.owner if self.owner != "local" else ""

    def _forwarded(self):
        return None

    def _host_ok(self):
        return True

    def _json(self, payload, status=200, extra=None):
        self.responses.append((payload, status, extra))
        return payload


class BridgeApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ctx = SimpleNamespace(auth=object(), get_routes={}, post_routes={})
        bridgeapi.register(self.ctx, SimpleNamespace(state_dir=self.tmp.name))

    def tearDown(self):
        self.tmp.cleanup()

    def pair(self, owner="owner-a"):
        h = Handler(self.ctx, owner=owner)
        self.ctx.post_routes["/api/ai/bridge/pair"](h, {})
        return h.responses[-1][0]

    def claim(self, code, owner="owner-a", peer="100.64.0.2"):
        h = Handler(self.ctx, owner=owner, peer=peer)
        self.ctx.post_routes["/api/ai/bridge/claim"](h, {"code": code, "name": "Laptop", "folder": "~/work"})
        return h.responses[-1][0], h.responses[-1][1]

    def test_pair_code_is_single_use_and_expires(self):
        paired = self.pair()
        self.assertEqual(len(paired["code"]), 8)
        self.assertTrue(set(paired["code"]) <= set(bridgeapi.PAIR_ALPHABET))
        bad, code = self.claim("WRONG234")
        self.assertEqual(code, 403)
        first, code = self.claim(paired["code"])
        self.assertEqual(code, 200)
        self.assertTrue(first["ok"])
        self.assertGreaterEqual(len(first["token"]), 32)
        again, code = self.claim(paired["code"])
        self.assertEqual(code, 403)

        expired = self.pair("owner-b")["code"]
        self.ctx.bridge.codes[expired]["expires"] = time.time() - 1
        result, code = self.claim(expired, "owner-b", "100.64.0.3")
        self.assertEqual(code, 403)
        self.assertFalse(result["ok"])

    def test_claim_failures_are_rate_limited_by_peer(self):
        for _ in range(bridgeapi.CLAIM_LIMIT):
            _, status = self.claim("NOPE2345", peer="192.0.2.10")
            self.assertEqual(status, 403)
        _, status = self.claim("NOPE2345", peer="192.0.2.10")
        self.assertEqual(status, 429)

    def test_token_auth_and_one_user(self):
        # The dashboard has one user: a bridge paired from one sign-in serves the next one too,
        # and the session cookie used as "owner" is never written to disk.
        token = self.claim(self.pair("cookie-secret-a")["code"])[0]["token"]
        self.assertIsNone(self.ctx.bridge.authenticate("not-a-token"))
        self.assertTrue(self.ctx.bridge.status("cookie-secret-b").get("connected"))
        self.ctx.bridge.enqueue("cookie-secret-b", "chat-b", {"kind": "tool", "name": "Read", "input": {"path": "x"}})
        h = Handler(self.ctx, token=token)
        self.ctx.get_routes["/api/ai/bridge/poll"](h, {})
        result = h.responses[-1][0]
        self.assertEqual(result["job"]["name"], "Read")
        self.assertEqual(result["job"]["kind"], "tool")
        bad = Handler(self.ctx, token="bad")
        self.ctx.get_routes["/api/ai/bridge/poll"](bad, {})
        self.assertEqual(bad.responses[-1][1], 401)
        saved = Path(self.tmp.name, "bridges.json").read_text()
        self.assertNotIn("cookie-secret", saved)
        self.assertNotIn(token, saved)

    def test_result_wakes_waiting_job(self):
        token = self.claim(self.pair()["code"])[0]["token"]
        item = self.ctx.bridge.enqueue("owner-a", "chat-a", {"kind": "tool", "name": "Read", "input": {}})
        received = []
        waiter = threading.Thread(target=lambda: received.append(self.ctx.bridge.wait(item, 1)))
        waiter.start()
        h = Handler(self.ctx, token=token)
        self.ctx.post_routes["/api/ai/bridge/result"](h, {"id": item["job"]["id"], "output": "hello", "is_error": False})
        waiter.join(1)
        self.assertEqual(h.responses[-1][0], {"ok": True})
        self.assertEqual(received[0], {"output": "hello", "is_error": False})
        self.assertTrue(os.stat(self.ctx.bridge.path).st_mode & 0o777 == 0o600)
        with open(self.ctx.bridge.path, "r", encoding="utf-8") as f:
            saved = f.read()
        self.assertNotIn(token, saved)
        self.assertIn(bridgeapi.BridgeService.token_hash(token), saved)

    def test_timeout_and_forget(self):
        paired = self.pair()
        token = self.claim(paired["code"])[0]["token"]
        item = self.ctx.bridge.enqueue("owner-a", "chat-a", {"kind": "tool", "name": "Read", "input": {}})
        self.assertIsNone(self.ctx.bridge.wait(item, 0.01))
        forget = self.ctx.post_routes["/api/ai/bridge/forget"]
        h = Handler(self.ctx)
        forget(h, {})
        self.assertEqual(h.responses[-1][0], {"ok": True})
        self.assertIsNone(self.ctx.bridge.authenticate(token))
        self.assertFalse(self.ctx.bridge.status("owner-a")["connected"])

    def test_bearer_routes_pass_sign_in_gate_without_csrf(self):
        class Auth:
            def valid(self, _token):
                return False

        ctx = SimpleNamespace(auth=Auth(), remember=None, port=None, v1_gate=None, get_routes={}, post_routes={}, post_limits={})
        bridgeapi.register(ctx, SimpleNamespace(state_dir=self.tmp.name))
        pair = ctx.bridge.pair("owner-a")

        class Handler(server.Handler):
            def __init__(self, method, path, ctx, body=b"", headers=None):
                self.command, self.path, self.server = method, path, SimpleNamespace(ctx=ctx)
                self.headers = dict(headers or {})
                self.client_address = ("100.64.0.2", 1234)
                self.rfile, self.unread = io.BytesIO(body), len(body)
                self.response = None

            def _funnel_leak(self):
                return False

            def _json(self, payload, status=200, extra=None):
                self.response = (payload, status)
                return payload

        claim = Handler("POST", "/api/ai/bridge/claim", ctx, json.dumps({"code": pair["code"], "name": "Laptop", "folder": "~/work"}).encode(), {"Content-Type": "application/json"})
        claim.do_POST()
        self.assertEqual(claim.response[1], 200)
        token = claim.response[0]["token"]

        status = Handler("GET", "/api/ai/bridge/status", ctx)
        status.do_GET()
        self.assertEqual(status.response[1], 401)

        item = ctx.bridge.enqueue("owner-a", "chat-a", {"kind": "tool", "name": "Read", "input": {}})
        auth = {"Authorization": "Bearer " + token}
        poll = Handler("GET", "/api/ai/bridge/poll", ctx, headers=auth)
        poll.do_GET()
        self.assertEqual(poll.response[1], 200)
        self.assertEqual(poll.response[0]["job"]["id"], item["job"]["id"])

        body = json.dumps({"id": item["job"]["id"], "output": "ok", "is_error": False}).encode()
        result = Handler("POST", "/api/ai/bridge/result", ctx, body, dict(auth, **{"Content-Type": "application/json"}))
        result.do_POST()
        self.assertEqual(result.response[1], 200)
        self.assertEqual(ctx.bridge.wait(item, 0.1), {"output": "ok", "is_error": False})


if __name__ == "__main__":
    unittest.main()
