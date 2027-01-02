"""Named API keys: extra keys for the control API (/api/v1), each with its own models, permissions and limits.

The one shared server API key keeps full access. A named key can only do what it was given:
  chat      POST /api/v1/chat/completions, /api/v1/web/tool
  list      GET  /api/v1/status, targets, models, jobs, search, files
  load      POST /api/v1/models/load, models/unload
  download  POST /api/v1/models/download
Its models list ([] = every model) limits chat and load, and what /api/v1/models shows it. Limits are
requests per minute, requests per day, tokens per day and the longest reply (0 = none). Usage is counted
per key, per day and per model. A key can also have an end date, after which it stops working.

Without "load", a chat can't start a model either: asking for one that isn't loaded is refused instead of
switching the cluster over to it.

App sign-in: a key with the "app" permission can sign in to the Nodeyard iPhone app (the server address and
the key, no password). It then reaches only the parts of the dashboard API its app permissions allow (see
APP_ROUTES), never settings, passwords or these keys.

The secret ("ny_" + 40 characters) is shown once; only its sha256 is kept, in apikeys.json (mode 600).
The dashboard routes (/api/apikeys*) need a signed-in dashboard session: no API key can reach them.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time

FILE = "apikeys.json"
MAX_KEYS = 100
MAX_MODELS = 200
UNLOCK_SECONDS = 600   # how long the API keys card stays open after the password
APP_FAIL_LIMIT, APP_FAIL_WINDOW = 10, 300   # wrong app keys from one address before it must wait
PERMS = (
    ("chat", "Chat", "Send chats to the models it may use (and the web search tool)."),
    ("list", "See models", "See which models exist, what is loaded and task progress."),
    ("load", "Load and unload", "Load, unload or switch the models it may use (changes what the cluster runs). "
                                "Without it, a chat for a model that isn't loaded is refused instead of loading it."),
    ("download", "Download", "Download new model files from Hugging Face."),
    ("app", "Sign in to the app", "Sign in to the Nodeyard iPhone app with the server address and this key, no password. "
                                  "The app then shows only what the app permissions below allow; chat uses the permissions above."),
    ("view", "App: overview", "See the machines, pods, charts, storage and jobs (read only)."),
    ("logs", "App: logs", "Read pod logs, the dashboard log and the audit log."),
    ("music", "App: music", "Play and search music and change playlists."),
    ("manage", "App: actions", "Wake machines, clean up, restart the dashboard, check and install updates, change devices and services."),
    ("terminal", "App: terminal", "A shell on the machines and nodeyard commands: full control. Only for people you trust."),
)
PERM_IDS = tuple(p[0] for p in PERMS)
APP_PERMS = ("app", "view", "logs", "music", "manage", "terminal")
DEFAULT_PERMS = {"chat": True, "list": True, "load": False, "download": False,
                 "app": False, "view": False, "logs": False, "music": False, "manage": False, "terminal": False}
LIMITS = ("rpm", "rpd", "tpd", "reply")
LIMIT_NAMES = {"rpm": "Requests per minute", "rpd": "Requests per day", "tpd": "Tokens per day", "reply": "Longest reply (tokens)"}
ROUTE_PERMS = {
    ("POST", "chat/completions"): "chat", ("POST", "web/tool"): "chat",
    ("GET", "status"): "list", ("GET", "targets"): "list", ("GET", "models"): "list",
    ("GET", "jobs"): "list", ("GET", "search"): "list", ("GET", "files"): "list",
    ("POST", "models/load"): "load", ("POST", "models/unload"): "load",
    ("POST", "models/download"): "download",
    ("GET", "usage"): "list",
}
# What a key signed in to the app may reach: dashboard API path (and everything under it) -> app permission.
# The longest match wins. "" = any key that may sign in. Anything not listed (settings, passwords, API keys,
# the web AI chat, ...) is refused. A POST to a "view" path changes something, so it needs "manage".
APP_ROUTES = {
    "/api/auth": "", "/api/logout": "",
    "/api/state": "view", "/api/stream": "view", "/api/history": "view", "/api/dashboard/version": "view",
    "/api/memory": "view", "/api/memory/action": "manage", "/api/hwcare": "view", "/api/hwcare/probe": "manage",
    "/api/storage/usage": "view", "/api/storage/scan": "manage", "/api/updates": "view", "/api/updates/check": "manage",
    "/api/updates/apply": "manage", "/api/update/run": "manage", "/api/job": "view", "/api/job/cancel": "manage",
    "/api/doctor": "view", "/api/homelab": "manage", "/api/homelab/services": "view", "/api/devices": "manage",
    "/api/devices/connections": "view", "/api/cleanup": "view", "/api/cleanup/run": "manage", "/api/cleanup/auto": "manage",
    "/api/refresh-all": "manage", "/api/dashboard/restart": "manage",
    "/api/logs": "logs", "/api/diag/log": "logs", "/api/audit": "logs",
    "/api/music": "music",
    "/api/term": "terminal", "/api/run": "terminal", "/api/commands": "terminal",
}
ID_RE = re.compile(r"^k_[0-9a-f]{8}$")
SAVE_EVERY = 10.0      # usage is written within this many seconds (settings changes at once)


class KeyError_(ValueError):
    """A bad request to the key store; the message is shown to the user."""


def _hash(secret):
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _today(now=None):
    return time.strftime("%Y-%m-%d", time.localtime(now if now is not None else time.time()))


def _int(v, name, low=0, high=10 ** 12):
    if isinstance(v, bool) or v in (None, ""):
        v = 0 if v in (None, "") else v
    try:
        n = int(v)
    except (TypeError, ValueError):
        raise KeyError_("%s must be a whole number." % name) from None
    if not low <= n <= high:
        raise KeyError_("%s must be between %d and %d." % (name, low, high))
    return n


def _clean_name(v):
    name = str(v or "").strip()
    if not 1 <= len(name) <= 60:
        raise KeyError_("Give the key a name of 1 to 60 characters.")
    return name


def _clean_models(v):
    if v in (None, ""):
        return []
    if not isinstance(v, list) or len(v) > MAX_MODELS:
        raise KeyError_("models must be a list of at most %d model names ([] = every model)." % MAX_MODELS)
    out = []
    for m in v:
        m = str(m or "").strip()
        if not m or len(m) > 240:
            raise KeyError_("Each model name must be 1 to 240 characters.")
        if m not in out:
            out.append(m)
    return out


def _clean_perms(v, base=None):
    perms = dict(base or DEFAULT_PERMS)
    if v is None:
        return perms
    if not isinstance(v, dict):
        raise KeyError_("perms must be an object like {\"chat\": true}.")
    for k, on in v.items():
        if k not in PERM_IDS:
            raise KeyError_("Unknown permission %r (use: %s)." % (k, ", ".join(PERM_IDS)))
        perms[k] = bool(on)
    return perms


def _clean_limits(v, base=None):
    limits = dict(base or {k: 0 for k in LIMITS})
    if v is None:
        return limits
    if not isinstance(v, dict):
        raise KeyError_("limits must be an object like {\"rpd\": 1000}.")
    for k, n in v.items():
        if k not in LIMITS:
            raise KeyError_("Unknown limit %r (use: %s)." % (k, ", ".join(LIMITS)))
        limits[k] = _int(n, LIMIT_NAMES[k], high=10 ** 6 if k == "reply" else 10 ** 12)
    return limits


def _clean_expires(v):
    """The key's end: 0 = never, a unix time, or a "YYYY-MM-DD" day (the key works to the end of it)."""
    if v in (None, "", 0, False):
        return 0
    if isinstance(v, str) and re.match(r"^\d{4}-\d{2}-\d{2}$", v.strip()):
        try:
            day = time.strptime(v.strip(), "%Y-%m-%d")
        except ValueError:
            raise KeyError_("The end date must be a real day (YYYY-MM-DD).") from None
        return int(time.mktime(day)) + 86399
    return _int(v, "The end date", low=1, high=4102444800)


def _ollama_model(name):
    """"ollama:<pod>:<model>" (a chat target) -> "<model>"; anything else -> ""."""
    parts = str(name or "").split(":", 2)
    return parts[2] if len(parts) == 3 and parts[0] == "ollama" and parts[1].startswith("ollama") else ""


def model_names(target, display_id=""):
    """Every name a chat target may be allowed by: the internal id, the bare file/model and the shown id."""
    t = str(target or "")
    names = {t, str(display_id or "")}
    for pre in ("split:", "ollama:"):
        if t.startswith(pre):
            names.add(t[len(pre):])
    names.add(_ollama_model(t))
    for n in list(names):
        base = os.path.basename(n)
        names.add(base)
        if base.endswith(".gguf"):
            names.add(base[:-5])
    names.discard("")
    return names


class Store:
    """apikeys.json: the named keys, their settings and usage. Thread-safe."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.keys = []
        self.server = {"id": "server", "name": "Server key"}   # usage of the shared key (and signed-in API calls)
        self.recent = {}          # id -> request times in the last minute (not saved)
        self.dirty_at = 0.0
        # The full keys, so Settings can show them again after the password: a separate root-only file,
        # apikeys.json itself keeps only hashes. Keys made before this was kept have no entry here.
        self.secrets_path = os.path.join(os.path.dirname(path), "apikeys-secrets.json")
        self.secrets = {}
        self._load()
        self._flusher = None

    def start_flusher(self):
        """Writes counted usage to disk every SAVE_EVERY seconds, so a restart loses at most that much."""
        if self._flusher is not None:
            return

        def loop():
            while True:
                time.sleep(SAVE_EVERY)
                try:
                    self.flush()
                except OSError:
                    pass
        self._flusher = threading.Thread(target=loop, name="apikeys-flush", daemon=True)
        self._flusher.start()

    # ---------------------------------------------------------------- file
    def _load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
            keys = data.get("keys", []) if isinstance(data, dict) else []
            self.keys = [k for k in keys if isinstance(k, dict) and ID_RE.match(str(k.get("id", ""))) and k.get("hash")]
            srv = data.get("server") if isinstance(data, dict) else None
            if isinstance(srv, dict) and isinstance(srv.get("usage"), dict):
                self.server["usage"] = srv["usage"]
        except FileNotFoundError:
            self.keys = []
        except (OSError, ValueError):
            self.keys = []
        try:
            with open(self.secrets_path, encoding="utf-8") as f:
                data = json.load(f)
            ids = {k["id"] for k in self.keys}
            self.secrets = {i: v for i, v in (data.items() if isinstance(data, dict) else ())
                            if i in ids and isinstance(v, str) and v.startswith("ny_")}
        except (OSError, ValueError):
            self.secrets = {}

    def _save(self):
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = self.path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"keys": self.keys, "server": {"usage": self.server.get("usage") or {}}}, f, indent=1, sort_keys=True)
        os.replace(tmp, self.path)
        self.dirty_at = 0.0

    def _save_secrets(self):
        d = os.path.dirname(self.secrets_path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = self.secrets_path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(self.secrets, f, indent=1, sort_keys=True)
        os.replace(tmp, self.secrets_path)

    def _maybe_save(self):
        now = time.time()
        if not self.dirty_at:
            self.dirty_at = now
        if now - self.dirty_at >= SAVE_EVERY:
            try:
                self._save()
            except OSError:
                pass

    def flush(self):
        with self.lock:
            if self.dirty_at:
                self._save()

    # ---------------------------------------------------------------- views
    @staticmethod
    def _usage(k, now=None):
        u = k.setdefault("usage", {})
        today = _today(now)
        if (u.get("today") or {}).get("day") != today:
            u["today"] = {"day": today, "requests": 0, "prompt_tokens": 0, "completion_tokens": 0}
        u.setdefault("total", {"requests": 0, "prompt_tokens": 0, "completion_tokens": 0})
        u.setdefault("by_model", {})
        return u

    def public(self, k):
        self._usage(k)
        out = {f: k.get(f) for f in ("id", "name", "prefix", "created", "last_used", "disabled", "models", "perms", "limits", "usage")}
        out["expires"] = int(k.get("expires") or 0)
        out["expired"] = bool(out["expires"] and out["expires"] < time.time())
        out["revealable"] = k.get("id") in self.secrets
        return out

    def list(self):
        with self.lock:
            return [json.loads(json.dumps(self.public(k))) for k in self.keys]

    def _find(self, key_id):
        for k in self.keys:
            if k["id"] == key_id:
                return k
        raise KeyError_("No API key with that id.")

    # ---------------------------------------------------------------- changes
    def create(self, body):
        name = _clean_name(body.get("name"))
        models = _clean_models(body.get("models"))
        perms = _clean_perms(body.get("perms"))
        limits = _clean_limits(body.get("limits"))
        expires = _clean_expires(body.get("expires"))
        secret = "ny_" + secrets.token_urlsafe(30)[:40]
        with self.lock:
            if len(self.keys) >= MAX_KEYS:
                raise KeyError_("You already have %d API keys. Delete one first." % MAX_KEYS)
            ids = {k["id"] for k in self.keys}
            key_id = "k_" + secrets.token_hex(4)
            while key_id in ids:
                key_id = "k_" + secrets.token_hex(4)
            k = {"id": key_id, "name": name, "prefix": secret[:10], "hash": _hash(secret), "created": int(time.time()),
                 "last_used": 0, "disabled": False, "models": models, "perms": perms, "limits": limits, "expires": expires}
            self._usage(k)
            self.keys.append(k)
            self._save()
            self.secrets[key_id] = secret
            self._save_secrets()
            return secret, json.loads(json.dumps(self.public(k)))

    def reveal(self, key_id):
        """The full key, or None for a key made before full keys were kept."""
        with self.lock:
            k = self._find(str(key_id or ""))
            return self.secrets.get(k["id"])

    def roll(self, key_id):
        """A new secret for the key (same name, permissions and usage); the old one stops working."""
        secret = "ny_" + secrets.token_urlsafe(30)[:40]
        with self.lock:
            k = self._find(str(key_id or ""))
            k["prefix"], k["hash"] = secret[:10], _hash(secret)
            self._save()
            self.secrets[k["id"]] = secret
            self._save_secrets()
            return secret, json.loads(json.dumps(self.public(k)))

    def update(self, body):
        with self.lock:
            k = self._find(str(body.get("id", "")))
            new = dict(k)
            if "name" in body:
                new["name"] = _clean_name(body["name"])
            if "models" in body:
                new["models"] = _clean_models(body["models"])
            if "perms" in body:
                new["perms"] = _clean_perms(body["perms"], k.get("perms"))
            if "limits" in body:
                new["limits"] = _clean_limits(body["limits"], k.get("limits"))
            if "disabled" in body:
                new["disabled"] = bool(body["disabled"])
            if "expires" in body:
                new["expires"] = _clean_expires(body["expires"])
            k.update(new)
            self._save()
            return json.loads(json.dumps(self.public(k)))

    def delete(self, key_id):
        with self.lock:
            k = self._find(str(key_id or ""))
            self.keys.remove(k)
            self.recent.pop(k["id"], None)
            self._save()
            if self.secrets.pop(k["id"], None) is not None:
                self._save_secrets()

    def reset_usage(self, key_id):
        with self.lock:
            k = self._find(str(key_id or ""))
            k["usage"] = {}
            self._usage(k)
            self._save()
            return json.loads(json.dumps(self.public(k)))

    # ---------------------------------------------------------------- the gate
    def match(self, supplied):
        """The key entry for a supplied secret, or None. Compares hashes in constant time."""
        if not supplied.startswith("ny_"):
            return None
        want = _hash(supplied)
        found = None
        with self.lock:
            for k in self.keys:
                if hmac.compare_digest(str(k.get("hash", "")), want):
                    found = k
        return found

    @staticmethod
    def may(k, perm):
        return bool((k.get("perms") or {}).get(perm))

    @staticmethod
    def blocked(k, now=None):
        """Why this key can't be used at all right now (turned off, past its end date), or ""."""
        if k.get("disabled"):
            return "This API key is turned off. Turn it on again in the dashboard (Settings > API keys)."
        end = int(k.get("expires") or 0)
        if end and end < (time.time() if now is None else now):
            return "This API key ended on %s. Give it a later end date in the dashboard (Settings > API keys)." % (
                time.strftime("%Y-%m-%d", time.localtime(end)))
        return ""

    def still_signed_in(self, k, key_hash=None, now=None):
        """A key the app signed in with earlier on this request: still here, same secret, on, may sign in."""
        with self.lock:
            here = any(x is k for x in self.keys) and (key_hash is None or k.get("hash") == key_hash)
        return here and not self.blocked(k, now) and self.may(k, "app")

    @staticmethod
    def reply_cap(k):
        """The longest reply (tokens) this key may ask for, 0 = no cap."""
        try:
            return max(0, int((k.get("limits") or {}).get("reply") or 0))
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def app_view(k):
        """What GET /api/auth tells the app about a signed-in key: its name and what it may use."""
        perms = k.get("perms") or {}
        return {"name": k.get("name"), "prefix": k.get("prefix"), "expires": int(k.get("expires") or 0),
                "perms": {p: bool(perms.get(p)) for p in PERM_IDS}, "models": list(k.get("models") or [])}

    @staticmethod
    def allows_model(k, names):
        allowed = k.get("models") or []
        if not allowed:
            return True
        wide = set(allowed) | {_ollama_model(a) for a in allowed}   # an Ollama model allowed on one node: on any
        wide.discard("")
        return any(n in wide for n in names)

    def admit(self, k, now=None):
        """Counts one request against the key's limits. Returns an error sentence, or "" when it may go on."""
        now = time.time() if now is None else now
        with self.lock:
            why = self.blocked(k, now)
            if why:
                return why
            lim = k.get("limits") or {}
            u = self._usage(k, now)
            t = u["today"]
            if lim.get("rpd") and t["requests"] >= lim["rpd"]:
                return "This API key has used its %d requests for today. It resets at midnight (server time)." % lim["rpd"]
            if lim.get("tpd") and t["prompt_tokens"] + t["completion_tokens"] >= lim["tpd"]:
                return "This API key has used its %d tokens for today. It resets at midnight (server time)." % lim["tpd"]
            recent = [x for x in self.recent.get(k["id"], []) if now - x < 60]
            if lim.get("rpm") and len(recent) >= lim["rpm"]:
                self.recent[k["id"]] = recent
                return "This API key may send %d requests a minute. Wait a moment and try again." % lim["rpm"]
            recent.append(now)
            self.recent[k["id"]] = recent
            t["requests"] += 1
            u["total"]["requests"] += 1
            k["last_used"] = int(now)
            self._maybe_save()
            return ""

    def count_request(self, k, now=None):
        """Counts one request with no limits (the shared key has none)."""
        now = time.time() if now is None else now
        with self.lock:
            u = self._usage(k, now)
            u["today"]["requests"] += 1
            u["total"]["requests"] += 1
            k["last_used"] = int(now)
            self._maybe_save()

    def usage_report(self, k=None):
        """What GET /api/v1/usage answers: one named key's own usage, or (k None: the shared key or a
        signed-in session) the shared key's usage plus every named key's."""
        with self.lock:
            if k is not None:
                self._usage(k)
                return json.loads(json.dumps({"key": {f: k.get(f) for f in ("name", "prefix", "last_used", "limits", "usage")}}))
            self._usage(self.server)
            for x in self.keys:
                self._usage(x)
            return json.loads(json.dumps({
                "key": {"name": "Server key", "last_used": self.server.get("last_used"), "limits": {}, "usage": self.server["usage"]},
                "keys": [{f: x.get(f) for f in ("name", "prefix", "last_used", "disabled", "limits", "usage")} for x in self.keys]}))

    def touch(self, k, now=None):
        with self.lock:
            k["last_used"] = int(time.time() if now is None else now)
            self._maybe_save()

    def record(self, k, model, prompt_tokens, completion_tokens, now=None):
        """Adds one answer's tokens to the key's usage (the request itself was counted by admit)."""
        p, c = max(0, int(prompt_tokens or 0)), max(0, int(completion_tokens or 0))
        with self.lock:
            u = self._usage(k, now)
            for bucket in (u["today"], u["total"]):
                bucket["prompt_tokens"] += p
                bucket["completion_tokens"] += c
            m = u["by_model"].setdefault(str(model or "?")[:240], {"requests": 0, "tokens": 0})
            m["requests"] += 1
            m["tokens"] += p + c
            if len(u["by_model"]) > 400:      # keep the file small: drop the least used
                for name, _ in sorted(u["by_model"].items(), key=lambda kv: kv[1]["tokens"])[:100]:
                    u["by_model"].pop(name, None)
            self._maybe_save()


def route_perm(method, path):
    """The permission a control API call needs, or None for a call no named key may make."""
    rest = path.split("?", 1)[0]
    if not rest.startswith("/api/v1/"):
        return None
    return ROUTE_PERMS.get((method, rest[len("/api/v1/"):].rstrip("/")))


def app_perm(method, path):
    """The app permission a dashboard API call needs for a key signed in to the app: "" (any such key), a
    permission id, or None when no key may make it."""
    rest = path.split("?", 1)[0].rstrip("/") or "/"
    best = None
    for prefix, perm in APP_ROUTES.items():
        if (rest == prefix or rest.startswith(prefix + "/")) and (best is None or len(prefix) > len(best[0])):
            best = (prefix, perm)
    if best is None:
        return None
    perm = best[1]
    if perm == "view" and method not in ("GET", "HEAD"):
        return "manage"
    return perm


def estimate_tokens(obj):
    """A rough token count (4 characters a token) for when the model reports none."""
    try:
        text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
    except (TypeError, ValueError):
        return 0
    return (len(text) + 3) // 4


def stream_usage(frames):
    """(prompt, completion, reported) from an OpenAI stream's frames: the usage event when the model sent one,
    else the answer's characters / 4."""
    chars = 0
    for raw in frames:
        try:
            ev = json.loads(raw) if isinstance(raw, (bytes, str)) and raw not in (b"[DONE]", "[DONE]") else None
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        u = ev.get("usage")
        if isinstance(u, dict) and (u.get("prompt_tokens") or u.get("completion_tokens")):
            return int(u.get("prompt_tokens") or 0), int(u.get("completion_tokens") or 0), True
        for ch in ev.get("choices") or []:
            d = ch.get("delta") if isinstance(ch, dict) else None
            if isinstance(d, dict):
                for f in ("content", "reasoning_content"):
                    if isinstance(d.get(f), str):
                        chars += len(d[f])
                for tc in d.get("tool_calls") or []:
                    if isinstance(tc, dict):
                        chars += len(json.dumps(tc.get("function") or {}))
    return 0, (chars + 3) // 4, False


def register(ctx, args, models_fn=None):
    """Adds the dashboard routes; the store goes on ctx.apikeys for the /api/v1 gate."""
    state_dir = getattr(args, "state_dir", "") or "/var/lib/nodeyard/dashboard"
    store = Store(os.path.join(state_dir, FILE))
    store.start_flusher()
    ctx.apikeys = store

    fails = {}     # ip -> times of wrong keys sent to the app sign-in
    flock = threading.Lock()

    def app_gate(h):
        """A request from the app signed in with a named key (Authorization: Bearer ny_...). True when it may
        go on (h.app_key is then the key); otherwise the answer has been sent."""
        ip = str((getattr(h, "client_address", None) or ("",))[0])
        fwd = h._forwarded() if hasattr(h, "_forwarded") else None
        if fwd:
            ip = "internet:" + fwd
        now = time.time()
        with flock:
            for i in [i for i, ts in fails.items() if not any(now - t < APP_FAIL_WINDOW for t in ts)]:
                del fails[i]
            recent = [t for t in fails.get(ip, []) if now - t < APP_FAIL_WINDOW]
        if len(recent) >= APP_FAIL_LIMIT:
            h._json({"ok": False, "error": "Too many wrong keys. Try again in a few minutes."}, 429, {"Retry-After": "300"})
            return False
        supplied = h.headers.get("Authorization", "")[7:].strip()
        entry = store.match(supplied)
        if entry is None:
            with flock:
                fails.setdefault(ip, []).append(now)
            time.sleep(0.3)
            h._json({"ok": False, "error": "That API key isn't right. Check it in the dashboard (Settings > API keys).", "auth": True}, 401)
            return False
        why = store.blocked(entry, now)
        if why:
            h._json({"ok": False, "error": why, "auth": True}, 401)   # 401: the app shows why and goes back to sign-in
            return False
        if not store.may(entry, "app"):
            h._json({"ok": False, "error": "This API key can't sign in to the app. Give it the \"Sign in to the app\" "
                                           "permission in the dashboard (Settings > API keys).", "auth": True}, 401)
            return False
        path = h.path.split("?", 1)[0]
        perm = app_perm(h.command, path)
        if perm is None:
            h._json({"ok": False, "error": "An API key can't use this part of the dashboard. Sign in with the password for it."}, 403)
            return False
        if perm and not store.may(entry, perm):
            label = {p[0]: p[1] for p in PERMS}[perm]
            h._json({"ok": False, "error": "This API key isn't allowed to use that. Give it the \"%s\" permission in the "
                                           "dashboard (Settings > API keys)." % label, "perm": perm}, 403)
            return False
        store.touch(entry, now)
        h.app_key = entry
        h.app_key_hash = entry.get("hash")
        h.v1_bearer = True    # a header no web page can make a browser send, so no cross-site check is needed
        return True

    ctx.app_gate = app_gate

    unlocks = {}   # sha256(session) -> expiry: browsers that typed the password for this card lately
    ulock = threading.Lock()

    def who(h):
        ident = h._token() if hasattr(h, "_token") else ""
        if not ident and hasattr(h, "_cookie"):
            ident = h._cookie("nd_remember") or ""
        ident = ident or "ip:" + str((getattr(h, "client_address", None) or ("",))[0])
        return hashlib.sha256(ident.encode()).hexdigest()

    def unlocked(h):
        if getattr(h.ctx, "auth", None) is None:   # no dashboard password: nothing to ask for
            return UNLOCK_SECONDS
        now = time.time()
        with ulock:
            for t in [t for t, e in unlocks.items() if e < now]:
                del unlocks[t]
            exp = unlocks.get(who(h))
        return int(exp - now) if exp else 0

    def locked(h):
        if unlocked(h):
            return False
        h._json({"ok": False, "locked": True, "error": "Type the dashboard password to see or change API keys."}, 403)
        return True

    def answer(h, fn):
        try:
            fn()
        except KeyError_ as e:
            h._json({"ok": False, "error": str(e)}, 404 if "No API key" in str(e) else 400)

    def listing(h, q):
        left = unlocked(h)
        perms_list = [{"id": i, "label": label, "help": hlp, "app": i in APP_PERMS} for i, label, hlp in PERMS]
        if not left:
            h._json({"ok": True, "locked": True, "count": len(store.keys), "keys": [], "models": [], "perms": perms_list})
            return
        names = []
        if models_fn is not None:
            try:
                names = models_fn()
            except Exception:  # noqa: BLE001 -- the key list still shows without the model list
                names = []
        h._json({"ok": True, "locked": False, "unlocked_for": left, "keys": store.list(), "models": names, "perms": perms_list,
                 "server": store.usage_report()["key"]})

    def unlock(h, body):
        auth = getattr(h.ctx, "auth", None)
        if auth is None:
            return h._json({"ok": True, "unlocked_for": UNLOCK_SECONDS})
        fwd = h._forwarded() if hasattr(h, "_forwarded") else None
        ip = ("internet:" + fwd) if fwd else str(h.client_address[0])
        wait = auth.retry_after(ip, public=fwd is not None)
        if wait:
            return h._json({"ok": False, "error": "Too many wrong passwords. Try again in %d seconds." % wait, "wait": wait}, 429)
        if not auth.check(ip, str(body.get("password", ""))[:200], public=fwd is not None):
            time.sleep(0.4)
            return h._json({"ok": False, "error": "That isn't the right password."}, 401)
        with ulock:
            unlocks[who(h)] = time.time() + UNLOCK_SECONDS
        h._json({"ok": True, "unlocked_for": UNLOCK_SECONDS})

    def relock(h, body):
        with ulock:
            unlocks.pop(who(h), None)
        h._json({"ok": True})

    def reveal(h, body):
        if locked(h):
            return
        def go():
            secret = store.reveal(body.get("id"))
            if secret is None:
                h._json({"ok": False, "error": "This key was made before full keys were kept, so it can't be shown. "
                                               "Use New secret to get one you can see (apps using the old one must change)."}, 404)
            else:
                h._json({"ok": True, "key": secret})
        answer(h, go)

    def roll(h, body):
        if locked(h):
            return
        def go():
            secret, entry = store.roll(body.get("id"))
            h._json({"ok": True, "key": secret, "entry": entry})
        answer(h, go)

    def create(h, body):
        if locked(h):
            return
        def go():
            secret, entry = store.create(body)
            h._json({"ok": True, "key": secret, "entry": entry})
        answer(h, go)

    def update(h, body):
        if locked(h):
            return
        answer(h, lambda: h._json({"ok": True, "entry": store.update(body)}))

    def delete(h, body):
        if locked(h):
            return
        def go():
            store.delete(body.get("id"))
            h._json({"ok": True})
        answer(h, go)

    def reset(h, body):
        if locked(h):
            return
        answer(h, lambda: h._json({"ok": True, "entry": store.reset_usage(body.get("id"))}))

    ctx.get_routes["/api/apikeys"] = listing
    ctx.post_routes.update({"/api/apikeys/create": create, "/api/apikeys/update": update,
                            "/api/apikeys/delete": delete, "/api/apikeys/reset-usage": reset,
                            "/api/apikeys/unlock": unlock, "/api/apikeys/lock": relock,
                            "/api/apikeys/reveal": reveal, "/api/apikeys/roll": roll})
    return store
