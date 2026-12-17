"""How much the dashboard shrinks the prompts that API apps (Hermes and other agents) send, before the model reads them.

A cluster of small machines reads a prompt at a few dozen tokens a second, and an agent's system prompt plus its tool
list is often thousands of tokens: minutes before the first word. The result is deterministic (same input, same
output), so llama.cpp can still reuse its cache of the prompt between requests.
  off    as sent (ctxfit still cuts it when it doesn't fit the loaded context)
  lean   shorter tool descriptions, tidied whitespace (the default)
  tight  also no parameter descriptions, and a very long system prompt cut to its start and end

  GET  /api/ai/agentprompt   {"mode": "off"|"lean"|"tight"}
  POST /api/ai/agentprompt   {"mode": ...}
"""
import re

import ctxfit

KEY = "ai_agent_prompt"
MODES = ("off", "lean", "tight")
DEFAULT = "lean"
TIGHT_SYSTEM_CHARS = 6000   # about 2,000 tokens


def mode(ctx):
    s = getattr(ctx, "settings", None)
    try:
        v = (s.prefs() if s else {}).get(KEY)
    except Exception:  # noqa: BLE001 -- unreadable settings: the default
        v = None
    return v if v in MODES else DEFAULT


def _tidy(text):
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return re.sub(r"[ \t]{2,}", " ", text).strip()


def shrink(messages, tools, how):
    """(messages, tools, saved_tokens) for the mode. Only system/developer messages and tool schemas change."""
    if how not in ("lean", "tight"):
        return messages, tools, 0
    before = sum(ctxfit.msg_tokens(m) for m in messages) + ctxfit.tokens(tools)
    out = []
    for m in messages:
        c = m.get("content")
        if m.get("role") in ("system", "developer") and isinstance(c, str):
            c = _tidy(c)
            if how == "tight" and len(c) > TIGHT_SYSTEM_CHARS:
                c = ctxfit._cut(c, TIGHT_SYSTEM_CHARS)
            m = dict(m, content=c)
        out.append(m)
    if tools:
        tools = ctxfit.lean_tools(tools) if how == "lean" else ctxfit.lean_tools(tools, desc=80, param=0)
    after = sum(ctxfit.msg_tokens(m) for m in out) + ctxfit.tokens(tools)
    return out, tools, max(0, before - after)


def register(ctx, args):
    def get(h, q):
        h._json({"ok": True, "mode": mode(ctx)})

    def post(h, body):
        m = body.get("mode")
        if m not in MODES:
            return h._json({"ok": False, "error": "Pick off, lean or tight."}, 400)
        if h._forwarded() is not None:
            return h._json({"ok": False, "error": "Change this over Tailscale or your own network, not through public access."}, 403)
        s = getattr(ctx, "settings", None)
        if s is None:
            return h._json({"ok": False, "error": "Settings aren't available."}, 503)
        with s.lock:
            prefs = s.prefs()
            prefs[KEY] = m
            s._save_prefs(prefs)
        h._json({"ok": True, "mode": m})

    ctx.get_routes["/api/ai/agentprompt"] = get
    ctx.post_routes["/api/ai/agentprompt"] = post
