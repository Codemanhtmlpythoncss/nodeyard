"""Named API keys: extra keys for the control API (/api/v1), each with its own models, permissions and limits.

The one shared server API key keeps full access. A named key can only do what it was given:
  chat      POST /api/v1/chat/completions, /api/v1/web/tool
  list      GET  /api/v1/status, targets, models, jobs, search, files
  load      POST /api/v1/models/load, models/unload
  download  POST /api/v1/models/download
Its models list ([] = every model) limits chat and load, and what /api/v1/models shows it. Limits are
requests per minute, requests per day and tokens per day (0 = none). Usage is counted per key, per day
and per model.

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
PERMS = (
    ("chat", "Chat", "Send chats to the models it may use (and the web search tool)."),
    ("list", "See models", "See which models exist, what is loaded and task progress."),
    ("load", "Load and unload", "Load or unload the models it may use (changes what the cluster runs)."),
    ("download", "Download", "Download new model files from Hugging Face."),
)
PERM_IDS = tuple(p[0] for p in PERMS)
DEFAULT_PERMS = {"chat": True, "list": True, "load": False, "download": False}
LIMITS = ("rpm", "rpd", "tpd")
ROUTE_PERMS = {
    ("POST", "chat/completions"): "chat", ("POST", "web/tool"): "chat",
    ("GET", "status"): "list", ("GET", "targets"): "list", ("GET", "models"): "list",
    ("GET", "jobs"): "list", ("GET", "search"): "list", ("GET", "files"): "list",
    ("POST", "models/load"): "load", ("POST", "models/unload"): "load",
    ("POST", "models/download"): "download",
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
    names = {"rpm": "Requests per minute", "rpd": "Requests per day", "tpd": "Tokens per day"}
    for k, n in v.items():
        if k not in LIMITS:
            raise KeyError_("Unknown limit %r (use: %s)." % (k, ", ".join(LIMITS)))
        limits[k] = _int(n, names[k])
    return limits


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
        self.recent = {}          # id -> request times in the last minute (not saved)
        self.dirty_at = 0.0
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
        except FileNotFoundError:
            self.keys = []
        except (OSError, ValueError):
            self.keys = []

    def _save(self):
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = self.path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"keys": self.keys}, f, indent=1, sort_keys=True)
        os.replace(tmp, self.path)
        self.dirty_at = 0.0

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
        return {f: k.get(f) for f in ("id", "name", "prefix", "created", "last_used", "disabled", "models", "perms", "limits", "usage")}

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
        secret = "ny_" + secrets.token_urlsafe(30)[:40]
        with self.lock:
            if len(self.keys) >= MAX_KEYS:
                raise KeyError_("You already have %d API keys. Delete one first." % MAX_KEYS)
            ids = {k["id"] for k in self.keys}
            key_id = "k_" + secrets.token_hex(4)
            while key_id in ids:
                key_id = "k_" + secrets.token_hex(4)
            k = {"id": key_id, "name": name, "prefix": secret[:10], "hash": _hash(secret), "created": int(time.time()),
                 "last_used": 0, "disabled": False, "models": models, "perms": perms, "limits": limits}
            self._usage(k)
            self.keys.append(k)
            self._save()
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
            k.update(new)
            self._save()
            return json.loads(json.dumps(self.public(k)))

    def delete(self, key_id):
        with self.lock:
            k = self._find(str(key_id or ""))
            self.keys.remove(k)
            self.recent.pop(k["id"], None)
            self._save()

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
            if k.get("disabled"):
                return "This API key is turned off. Turn it on again in the dashboard (Settings > API keys)."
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

    def answer(h, fn):
        try:
            fn()
        except KeyError_ as e:
            h._json({"ok": False, "error": str(e)}, 404 if "No API key" in str(e) else 400)

    def listing(h, q):
        names = []
        if models_fn is not None:
            try:
                names = models_fn()
            except Exception:  # noqa: BLE001 -- the key list still shows without the model list
                names = []
        h._json({"ok": True, "keys": store.list(), "models": names,
                 "perms": [{"id": i, "label": label, "help": hlp} for i, label, hlp in PERMS]})

    def create(h, body):
        def go():
            secret, entry = store.create(body)
            h._json({"ok": True, "key": secret, "entry": entry})
        answer(h, go)

    def update(h, body):
        answer(h, lambda: h._json({"ok": True, "entry": store.update(body)}))

    def delete(h, body):
        def go():
            store.delete(body.get("id"))
            h._json({"ok": True})
        answer(h, go)

    def reset(h, body):
        answer(h, lambda: h._json({"ok": True, "entry": store.reset_usage(body.get("id"))}))

    ctx.get_routes["/api/apikeys"] = listing
    ctx.post_routes.update({"/api/apikeys/create": create, "/api/apikeys/update": update,
                            "/api/apikeys/delete": delete, "/api/apikeys/reset-usage": reset})
    return store
