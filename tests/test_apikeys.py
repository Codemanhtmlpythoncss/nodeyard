import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import apikeys  # noqa: E402
import controlapi  # noqa: E402


class _Handler:
    def __init__(self, ctx, path, method="POST", authorization=""):
        self.ctx = ctx
        self.path = path
        self.command = method
        self.headers = {"Authorization": authorization} if authorization else {}
        self.client_address = ("10.50.0.9",)
        self.sent = None

    def _authed(self):
        return False

    def _forwarded(self):
        return None

    def _json(self, obj, code=200, extra=None):
        self.sent = (obj, code)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.store = apikeys.Store(os.path.join(self.dir, "apikeys.json"))

    def test_secret_shown_once_and_only_hash_saved(self):
        secret, entry = self.store.create({"name": "Hermes", "models": ["qwen"], "perms": {"load": True}})
        self.assertTrue(secret.startswith("ny_"))
        self.assertEqual(len(secret), 43)
        text = Path(self.store.path).read_text()
        self.assertNotIn(secret, text)
        self.assertNotIn("hash", entry)
        self.assertEqual(oct(os.stat(self.store.path).st_mode & 0o777), "0o600")
        self.assertTrue(entry["perms"]["load"] and entry["perms"]["chat"] and not entry["perms"]["download"])
        self.assertEqual(self.store.match(secret)["id"], entry["id"])
        self.assertIsNone(self.store.match(secret + "x"))
        again = apikeys.Store(self.store.path)    # survives a restart
        self.assertEqual(again.match(secret)["name"], "Hermes")

    def test_bad_input_is_refused(self):
        for body in ({"name": ""}, {"name": "x" * 61}, {"name": "a", "perms": {"root": True}},
                     {"name": "a", "limits": {"rpm": -1}}, {"name": "a", "models": "qwen"}):
            with self.assertRaises(apikeys.KeyError_):
                self.store.create(body)
        with self.assertRaises(apikeys.KeyError_):
            self.store.update({"id": "k_00000000", "name": "b"})

    def test_limits_and_usage(self):
        _, entry = self.store.create({"name": "a", "limits": {"rpm": 2, "tpd": 100}})
        k = self.store._find(entry["id"])
        self.assertEqual(self.store.admit(k, now=1000), "")
        self.assertEqual(self.store.admit(k, now=1001), "")
        self.assertIn("a minute", self.store.admit(k, now=1002))
        self.assertEqual(self.store.admit(k, now=1070), "")
        self.store.record(k, "qwen", 60, 50, now=1100)
        self.assertIn("tokens", self.store.admit(k, now=1200))
        pub = self.store.public(k)
        self.assertEqual(pub["usage"]["total"]["completion_tokens"], 50)
        self.assertEqual(pub["usage"]["by_model"]["qwen"], {"requests": 1, "tokens": 110})
        self.assertEqual(self.store.reset_usage(entry["id"])["usage"]["total"]["requests"], 0)

    def test_server_key_usage(self):
        srv = self.store.server
        self.store.count_request(srv)
        self.store.record(srv, "qwen", 10, 5)
        secret, entry = self.store.create({"name": "app"})
        rep = self.store.usage_report()
        self.assertEqual(rep["key"]["usage"]["total"], {"requests": 1, "prompt_tokens": 10, "completion_tokens": 5})
        self.assertEqual([k["name"] for k in rep["keys"]], ["app"])
        self.assertNotIn("hash", json.dumps(rep))
        self.assertIsNone(self.store.match("server"))
        self.store.flush()
        again = apikeys.Store(self.store.path)    # kept over a restart, never a key
        self.assertEqual(again.server["usage"]["total"]["requests"], 1)
        self.assertEqual(len(again.keys), 1)
        own = self.store.usage_report(self.store.match(secret))
        self.assertEqual(own["key"]["name"], "app")
        self.assertNotIn("keys", own)

    def test_disabled_key(self):
        _, entry = self.store.create({"name": "a"})
        self.store.update({"id": entry["id"], "disabled": True})
        self.assertIn("turned off", self.store.admit(self.store._find(entry["id"])))

    def test_stream_usage(self):
        frames = [json.dumps({"choices": [{"delta": {"content": "x" * 40}}]}).encode(), b"[DONE]"]
        self.assertEqual(apikeys.stream_usage(frames), (0, 10, False))
        frames.insert(1, json.dumps({"choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 3}}).encode())
        self.assertEqual(apikeys.stream_usage(frames), (7, 3, True))

    def test_route_perms(self):
        self.assertEqual(apikeys.route_perm("POST", "/api/v1/chat/completions"), "chat")
        self.assertEqual(apikeys.route_perm("GET", "/api/v1/models?x=1"), "list")
        self.assertEqual(apikeys.route_perm("POST", "/api/v1/models/download"), "download")
        self.assertIsNone(apikeys.route_perm("GET", "/api/v1/chats"))
        self.assertEqual(apikeys.route_perm("GET", "/api/v1/usage"), "list")


class GateTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.ctx = SimpleNamespace(auth=object(), apikeys=apikeys.Store(os.path.join(self.dir, "k.json")))
        self.gate = controlapi.KeyGate(SimpleNamespace(api_key=lambda: "SERVERKEY1234567890"))
        self.secret, self.entry = self.ctx.apikeys.create({"name": "app", "models": ["qwen3-8b"]})

    def call(self, path, method="POST", key=None):
        h = _Handler(self.ctx, path, method, "Bearer " + (key or self.secret))
        return self.gate(h), h

    def test_shared_key_has_everything(self):
        ok, h = self.call("/api/v1/models/download", key="SERVERKEY1234567890")
        self.assertTrue(ok)
        self.assertIsNone(h.v1_key)

    def test_named_key_permissions(self):
        ok, h = self.call("/api/v1/chat/completions")
        self.assertTrue(ok)
        self.assertEqual(h.v1_key["id"], self.entry["id"])
        ok, h = self.call("/api/v1/models/download")
        self.assertFalse(ok)
        self.assertEqual(h.sent[1], 403)
        ok, h = self.call("/api/v1/chats", "GET")
        self.assertFalse(ok)
        self.assertEqual(h.sent[1], 403)

    def test_wrong_key_still_401(self):
        ok, h = self.call("/api/v1/chat/completions", key="ny_nope")
        self.assertFalse(ok)
        self.assertEqual(h.sent[1], 401)

    def test_rpd_limit(self):
        self.ctx.apikeys.update({"id": self.entry["id"], "limits": {"rpd": 1}})
        self.assertTrue(self.call("/api/v1/chat/completions")[0])
        ok, h = self.call("/api/v1/chat/completions")
        self.assertFalse(ok)
        self.assertEqual(h.sent[1], 429)

    def test_model_names(self):
        backend = SimpleNamespace(store=SimpleNamespace(snapshot=lambda: {"state": {"ai": {"split": {"model": "/m/qwen3-8b.gguf", "alias": "q"}}}}))
        names = controlapi.key_model_names(backend, "split")
        self.assertIn("qwen3-8b", names)
        self.assertIn("qwen3-8b", controlapi.key_model_names(backend, "split:qwen3-8b.gguf"))
        self.assertIn("llama3", controlapi.key_model_names(backend, "ollama:llama3"))
        self.assertTrue(apikeys.Store.allows_model(self.entry, names))
        self.assertFalse(apikeys.Store.allows_model(self.entry, {"ollama:llama3", "llama3"}))
        olla = {"models": ["ollama:ollama-yard-1:llama3.2:3b"]}
        self.assertTrue(apikeys.Store.allows_model(olla, controlapi.key_model_names(backend, "ollama:llama3.2:3b")))
        self.assertTrue(apikeys.Store.allows_model(olla, controlapi.key_model_names(backend, "ollama:ollama-yard-2:llama3.2:3b")))
        self.assertFalse(apikeys.Store.allows_model(olla, controlapi.key_model_names(backend, "ollama:ollama-yard-2:phi4")))


class RoutesTests(unittest.TestCase):
    def test_dashboard_routes(self):
        ctx = SimpleNamespace(get_routes={}, post_routes={})
        apikeys.register(ctx, SimpleNamespace(state_dir=tempfile.mkdtemp()), lambda: ["qwen3-8b"])
        h = _Handler(ctx, "/api/apikeys/create")
        ctx.post_routes["/api/apikeys/create"](h, {"name": "x"})
        self.assertTrue(h.sent[0]["key"].startswith("ny_"))
        kid = h.sent[0]["entry"]["id"]
        ctx.get_routes["/api/apikeys"](h, {})
        self.assertEqual(h.sent[0]["models"], ["qwen3-8b"])
        self.assertEqual(len(h.sent[0]["keys"]), 1)
        self.assertNotIn("hash", h.sent[0]["keys"][0])
        ctx.post_routes["/api/apikeys/delete"](h, {"id": "k_ffffffff"})
        self.assertEqual(h.sent[1], 404)
        ctx.post_routes["/api/apikeys/delete"](h, {"id": kid})
        self.assertTrue(h.sent[0]["ok"])

    def test_password_unlocks_card(self):
        import auth
        ctx = SimpleNamespace(get_routes={}, post_routes={}, auth=auth.Auth("correct horse battery"))
        apikeys.register(ctx, SimpleNamespace(state_dir=tempfile.mkdtemp()), lambda: [])
        h = _Handler(ctx, "/api/apikeys")
        h._token = lambda: "session-a"
        ctx.get_routes["/api/apikeys"](h, {})
        self.assertTrue(h.sent[0]["locked"])
        self.assertEqual(h.sent[0]["keys"], [])
        ctx.post_routes["/api/apikeys/create"](h, {"name": "x"})
        self.assertEqual(h.sent[1], 403)
        ctx.post_routes["/api/apikeys/unlock"](h, {"password": "wrong"})
        self.assertEqual(h.sent[1], 401)
        ctx.post_routes["/api/apikeys/unlock"](h, {"password": "correct horse battery"})
        self.assertTrue(h.sent[0]["ok"])
        ctx.post_routes["/api/apikeys/create"](h, {"name": "x"})
        secret, kid = h.sent[0]["key"], h.sent[0]["entry"]["id"]
        ctx.post_routes["/api/apikeys/reveal"](h, {"id": kid})
        self.assertEqual(h.sent[0]["key"], secret)
        other = _Handler(ctx, "/api/apikeys/reveal")   # another browser hasn't typed it
        other._token = lambda: "session-b"
        ctx.post_routes["/api/apikeys/reveal"](other, {"id": kid})
        self.assertEqual(other.sent[1], 403)
        ctx.post_routes["/api/apikeys/roll"](h, {"id": kid})
        new = h.sent[0]["key"]
        self.assertNotEqual(new, secret)
        self.assertIsNone(ctx.apikeys.match(secret))
        self.assertEqual(ctx.apikeys.match(new)["id"], kid)
        self.assertNotIn(new, Path(ctx.apikeys.path).read_text())
        self.assertEqual(oct(os.stat(ctx.apikeys.secrets_path).st_mode & 0o777), "0o600")
        ctx.post_routes["/api/apikeys/lock"](h, {})
        ctx.get_routes["/api/apikeys"](h, {})
        self.assertTrue(h.sent[0]["locked"])


if __name__ == "__main__":
    unittest.main()
