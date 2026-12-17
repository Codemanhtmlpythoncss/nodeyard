"""Pair a user's nodeyard-bridge and pass chat jobs to that computer.

The dashboard stores only hashes of bridge tokens. Bridge jobs live in memory and
are scoped to the same owner key used by the AI chat.
"""
import hashlib
import json
import os
import queue
import secrets
import threading
import time


PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
PAIR_SECONDS = 10 * 60
CONNECTED_SECONDS = 40
POLL_SECONDS = 25
CLAIM_LIMIT = 10
CLAIM_WINDOW = 60
# The dashboard has one password, so one user: every signed-in browser shares the paired computers. (The chat code
# passes its session cookie as "owner"; it must never be stored, and a new sign-in must not lose the pairing.)
OWNER = "dashboard"


class BridgeService:
    def __init__(self, state_dir):
        self.path = os.path.join(state_dir, "bridges.json")
        self.lock = threading.RLock()
        self.tokens = self._load()
        self.codes = {}
        self.failures = {}
        self.jobs = {}
        self.pending = {}

    def _load(self):
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, dict)}
        except (OSError, ValueError):
            pass
        return {}

    def _save(self):
        os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.tokens, f, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)
        os.chmod(self.path, 0o600)

    @staticmethod
    def token_hash(token):
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def pair(self, owner):
        owner = OWNER
        with self.lock:
            now = time.time()
            self.codes = {c: v for c, v in self.codes.items() if v["expires"] > now}
            code = "".join(secrets.choice(PAIR_ALPHABET) for _ in range(8))
            while code in self.codes:
                code = "".join(secrets.choice(PAIR_ALPHABET) for _ in range(8))
            expires = now + PAIR_SECONDS
            self.codes[code] = {"owner": owner, "expires": expires}
        return {"ok": True, "code": code, "expires": int(expires)}

    def claim(self, code, name, folder, peer):
        now = time.time()
        with self.lock:
            failures = [at for at in self.failures.get(peer, []) if now - at < CLAIM_WINDOW]
            self.failures[peer] = failures
            if len(failures) >= CLAIM_LIMIT:
                return None, 429
            entry = self.codes.get(code)
            if entry is None or entry["expires"] <= now:
                self.codes.pop(code, None)
                failures.append(now)
                self.failures[peer] = failures
                return None, 403
            self.codes.pop(code, None)
            token = secrets.token_urlsafe(32)
            key = self.token_hash(token)
            self.tokens[key] = {"owner": entry["owner"], "name": str(name)[:100], "folder": str(folder)[:500],
                                "created": now, "last_seen": now}
            self._save()
            return {"ok": True, "token": token}, 200

    def authenticate(self, token):
        if not isinstance(token, str) or not token:
            return None
        key = self.token_hash(token)
        with self.lock:
            rec = self.tokens.get(key)
            if rec is None:
                return None
            rec["last_seen"] = time.time()
            self._save()
            return key, rec["owner"], dict(rec)

    def status(self, owner):
        owner = OWNER
        now = time.time()
        with self.lock:
            choices = [(r.get("last_seen", 0), r) for r in self.tokens.values() if r.get("owner") == owner]
        if not choices:
            return {"ok": True, "connected": False}
        seen, rec = max(choices, key=lambda x: x[0])
        if now - seen > CONNECTED_SECONDS:
            return {"ok": True, "connected": False}
        return {"ok": True, "connected": True, "name": rec.get("name", ""), "folder": rec.get("folder", ""), "last_seen": seen}

    def forget(self, owner):
        owner = OWNER
        with self.lock:
            self.tokens = {k: v for k, v in self.tokens.items() if v.get("owner") != owner}
            self.codes = {k: v for k, v in self.codes.items() if v.get("owner") != owner}
            self._save()
            self._cancel_locked(lambda p: p["owner"] == owner)

    def enqueue(self, owner, chat, job):
        owner = OWNER
        status = self.status(owner)
        if not status.get("connected"):
            return None
        job_id = secrets.token_hex(12)
        item = {"owner": owner, "chat": chat, "job": dict(job, id=job_id), "event": threading.Event(), "result": None,
                "bridge_name": status.get("name", "")}
        with self.lock:
            self.pending[job_id] = item
            self.jobs.setdefault(owner, queue.Queue()).put(job_id)
        return item

    def wait(self, item, timeout):
        if not item["event"].wait(timeout):
            with self.lock:
                self.pending.pop(item["job"]["id"], None)
            return None
        return item["result"]

    def take(self, owner, timeout=POLL_SECONDS):
        end = time.time() + timeout
        q = self.jobs.setdefault(owner, queue.Queue())
        while True:
            remaining = end - time.time()
            if remaining <= 0:
                return None
            try:
                job_id = q.get(timeout=remaining)
            except queue.Empty:
                return None
            with self.lock:
                item = self.pending.get(job_id)
                if item is not None and item["owner"] == owner:
                    return dict(item["job"])

    def result(self, owner, job_id, payload):
        with self.lock:
            item = self.pending.get(job_id)
            if item is None or item["owner"] != owner:
                return False
            item["result"] = payload
            item["event"].set()
            self.pending.pop(job_id, None)
            return True

    def cancel_chat(self, owner, chat):
        owner = OWNER
        with self.lock:
            self._cancel_locked(lambda p: p["owner"] == owner and p["chat"] == chat)

    def _cancel_locked(self, predicate):
        for job_id, item in list(self.pending.items()):
            if predicate(item):
                item["result"] = {"cancelled": True}
                item["event"].set()
                self.pending.pop(job_id, None)


def _owner(h):
    return h._token() or "local"


def _bridge_bearer(h):
    raw = h.headers.get("Authorization", "")
    if not raw.startswith("Bearer "):
        return ""
    return raw[7:].strip()


def _allow_bridge_transport(h):
    """Bearer endpoints are tailnet/local only and keep the no-password host check."""
    if h._forwarded() is not None:
        h._json({"ok": False, "error": "Not available through public access."}, 403)
        return False
    if getattr(h.ctx, "auth", None) is None and not h._host_ok():
        h._json({"ok": False, "error": "This dashboard only answers on localhost."}, 403)
        return False
    return True


def _auth(h):
    if not _allow_bridge_transport(h):
        return None
    auth = h.ctx.bridge.authenticate(_bridge_bearer(h))
    if auth is None:
        h._json({"ok": False, "error": "Invalid bridge token."}, 401)
        return None
    return auth


def register(ctx, args):
    state_dir = getattr(args, "state_dir", "") or "/var/lib/nodeyard/dashboard"
    service = ctx.bridge = BridgeService(state_dir)

    def pair(h, body):
        if h._forwarded() is not None:
            return h._json({"ok": False, "error": "Pair over Tailscale or your own network, not through public access."}, 403)
        h._json(service.pair(_owner(h)))

    def claim(h, body):
        if not _allow_bridge_transport(h):
            return
        code = str(body.get("code") or "").strip().upper()
        result, status = service.claim(code, str(body.get("name") or "Computer"), str(body.get("folder") or ""), h.client_address[0])
        if status == 429:
            return h._json({"ok": False, "error": "Too many pairing attempts. Try again in a minute."}, 429, {"Retry-After": "60"})
        if status != 200:
            return h._json({"ok": False, "error": "That pairing code is invalid or expired."}, status)
        h._json(result)

    def poll(h, q):
        auth = _auth(h)
        if auth is None:
            return
        _, owner, _ = auth
        job = service.take(owner)
        # The long poll itself is a recent heartbeat even when no job arrived.
        h._json({"ok": True, "job": job})

    def result(h, body):
        auth = _auth(h)
        if auth is None:
            return
        _, owner, _ = auth
        job_id = str(body.get("id") or "")[:64]
        if not job_id:
            return h._json({"ok": False, "error": "Missing job id."}, 400)
        payload = dict(body)
        payload.pop("id", None)
        if not service.result(owner, job_id, payload):
            return h._json({"ok": False, "error": "That job is no longer waiting."}, 404)
        h._json({"ok": True})

    def status(h, q):
        if h._forwarded() is not None:
            return h._json({"ok": False, "error": "Not available through public access."}, 403)
        h._json(service.status(_owner(h)))

    def forget(h, body):
        if h._forwarded() is not None:
            return h._json({"ok": False, "error": "Forget this computer over Tailscale or your own network."}, 403)
        service.forget(_owner(h))
        h._json({"ok": True})

    def script(h, q):
        path = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", "bridge", "nodeyard-bridge.py"))
        if not os.path.isfile(path):
            return h._send(404, "Bridge script not found", "text/plain; charset=utf-8")
        with open(path, "rb") as f:
            data = f.read()
        h._send(200, data, "text/x-python; charset=utf-8", {"Content-Disposition": 'attachment; filename="nodeyard-bridge.py"', "Cache-Control": "no-store"})

    ctx.get_routes["/api/ai/bridge/poll"] = poll
    ctx.get_routes["/api/ai/bridge/status"] = status
    ctx.get_routes["/api/ai/bridge/script"] = script
    ctx.post_routes["/api/ai/bridge/pair"] = pair
    ctx.post_routes["/api/ai/bridge/claim"] = claim
    ctx.post_routes["/api/ai/bridge/result"] = result
    ctx.post_routes["/api/ai/bridge/forget"] = forget

