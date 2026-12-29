"""The machine interface: events as JSON lines on stdout, commands as JSON lines on stdin.

Used by `yardcode -p ... --output-format stream-json` and by the nodeyard dashboard, which runs an agent per
conversation through `yardcode --serve-json`.

Out (one JSON object per line):
  ready {version, model, context, tools, mode}      text {delta}           thinking {delta}        text_end
  tool_use {id, name, summary, input, depth}         tool_result {id, name, ok, summary, text, preview, diff, depth}
  permission {id, tool, summary, reason, risk, suggest, command, diff}      -> wait for permission_reply
  ask {id, questions}                                 -> wait for ask_reply
  plan {id, plan}                                     -> wait for plan_reply
  todos {items}  usage {prompt, completion, tok_s, context}  info/warn/error {text}  compacting/compacted  mode {mode}  done {text}
  injected {id, text}   (an inject message went into the conversation)
In:
  {"type": "user", "text": "...", "seen": ["pasted-1.js"]}    {"type": "interrupt"}    {"type": "quit"}
                                                   seen: work-folder files whose whole text is in this message
                                                   (pasted code): they count as read, so Edit needs no Read first
  {"type": "inject", "id": "...", "text": "..."}   a message sent while an answer is being written: the model reads it
                                                   before its next step (dropped if the answer ends first: send it again)
  {"type": "permission_reply", "id": "...", "decision": "allow|deny", "scope": "once|session|project", "feedback": ""}
  {"type": "ask_reply", "id": "...", "answers": {...}}      {"type": "plan_reply", "id": "...", "decision": "auto|ask|no"}
  {"type": "command", "name": "compact|clear|mode|max_tokens|model", "arg": "..."}

Remote tools (--remote-tools Read,Bash,...): those tools don't run here. Out: remote_tool {id, name, input};
in: {"type": "remote_result", "id": "...", "output": "...", "is_error": false, "summary": ""}. No answer in 180 s = an error.
"""
import json
import os
import queue
import time
import sys
import threading
import uuid

from . import __version__, util
from .frontend import Frontend
from .tools.base import Result

REMOTE_WAIT = 180
# Tools that touch files or run code: with --remote-tools, any of these not run remotely is removed (nothing falls back to this machine).
LOCAL_TOOLS = {"Read", "Write", "Edit", "MultiEdit", "LS", "Glob", "Grep", "Bash", "BashOutput", "KillShell", "Python", "NotebookEdit", "Terminal"}


class JsonFrontend(Frontend):
    def __init__(self, emit, interactive=True):
        self.emit = emit
        self.interactive = interactive
        self.waiters = {}
        self.lock = threading.Lock()
        self.agent = None
        self._gen, self._gen_t = 0, 0.0      # tool-call tokens not sent yet, and when they last were

    def _wait(self, kind, payload):
        rid = uuid.uuid4().hex[:10]
        q = queue.Queue()
        with self.lock:
            self.waiters[rid] = q
        self.emit(dict(payload, type=kind, id=rid))
        try:
            return q.get(timeout=3600)
        except queue.Empty:
            return None
        finally:
            with self.lock:
                self.waiters.pop(rid, None)

    def reply(self, msg):
        with self.lock:
            q = self.waiters.get(msg.get("id"))
        if q is not None:
            q.put(msg)

    def remote_tool(self, name, args, ctx):
        """Hand a tool call to the client (the dashboard passes it to the user's nodeyard-bridge) and wait for its answer."""
        rid = uuid.uuid4().hex[:12]
        q = queue.Queue()
        with self.lock:
            self.waiters[rid] = q
        self.emit({"type": "remote_tool", "id": rid, "name": name, "input": {k: v for k, v in args.items() if not k.startswith("_")}})
        end = time.time() + REMOTE_WAIT
        try:
            while True:
                if ctx is not None and ctx.interrupted():
                    return Result("Stopped.", error=True, summary="Stopped")
                left = end - time.time()
                if left <= 0:
                    return Result("Your computer didn't answer in time. Is nodeyard-bridge running?", error=True, summary="No answer")
                try:
                    r = q.get(timeout=min(0.5, left))
                    break
                except queue.Empty:
                    continue
        finally:
            with self.lock:
                self.waiters.pop(rid, None)
        out = str(r.get("output") or "")
        err = bool(r.get("is_error"))
        first = out.strip().splitlines()[0][:80] if out.strip() else ""
        summary = str(r.get("summary") or "")[:120] or ("Failed: " + first if err else "Done on your computer")
        return Result(out, error=err, summary=summary, preview=out.splitlines()[:6])

    def on_text(self, delta):
        self.emit({"type": "text", "delta": delta})

    def on_thinking(self, delta):
        self.emit({"type": "thinking", "delta": delta})

    def end_text(self):
        self.emit({"type": "text_end"})

    def waiting(self, label, tokens=0):
        self.emit({"type": "waiting", "label": label})

    def progress(self, done, total, cached=0):
        self.emit({"type": "progress", "done": done, "total": total, "cached": cached})

    def tool_tokens(self, n=1):
        # A token at a time would be one event per token: send them a few times a second instead.
        self._gen += n
        if time.monotonic() - self._gen_t >= 0.25:
            self._flush_gen()

    def _flush_gen(self):
        if self._gen:
            self.emit({"type": "gen", "n": self._gen})
            self._gen = 0
        self._gen_t = time.monotonic()

    def tool_use(self, call_id, name, summary, args, depth=0):
        self._flush_gen()
        shown = {k: (v if not isinstance(v, str) or len(v) <= 2000 else v[:2000] + "…") for k, v in args.items() if not k.startswith("_")}
        self.emit({"type": "tool_use", "id": call_id, "name": name, "summary": summary, "input": shown, "depth": depth})

    def tool_progress(self, call_id, line):
        self.emit({"type": "tool_progress", "id": call_id, "line": line[:200]})

    def tool_result(self, call_id, name, result, depth=0):
        d = None
        if result.diff:
            from .ui import strip_ansi
            d = {"lines": [strip_ansi(l) for l in result.diff[0][:80]], "adds": result.diff[1], "dels": result.diff[2]}
        ev = {"type": "tool_result", "id": call_id, "name": name, "ok": not result.error, "summary": result.summary,
              "text": result.text[:6000], "preview": result.preview[:6], "diff": d, "depth": depth}
        f = result.meta.get("file")
        if f:
            ev["file"] = f   # a file it wrote in the work folder (the app can offer it as a download)
        self.emit(ev)

    def request_permission(self, tool, args, decision, summary):
        diff = None
        try:
            if tool.kind == "edit" and self.agent:
                d = tool.preview_diff(args, self.agent.ctx)
                if d:
                    from .ui import strip_ansi
                    diff = {"lines": [strip_ansi(l) for l in d[0][:80]], "adds": d[1], "dels": d[2]}
        except Exception:
            diff = None
        spec = tool.specifier(args, self.agent.ctx) if self.agent else ""
        r = self._wait("permission", {"tool": tool.name, "summary": summary, "reason": decision.reason, "risk": decision.risk, "suggest": decision.suggest,
                                      "command": args.get("command") if tool.name == "Bash" else (args.get("code") if tool.name == "Python" else None),
                                      "target": spec if tool.kind in ("edit", "read") else None, "diff": diff})
        if not r:
            return "deny", "once", "no answer"
        return r.get("decision", "deny"), r.get("scope", "once"), r.get("feedback", "")

    def todos(self, items):
        self.emit({"type": "todos", "items": items})

    def ask_user(self, questions):
        r = self._wait("ask", {"questions": questions})
        return (r or {}).get("answers")

    def approve_plan(self, plan):
        r = self._wait("plan", {"plan": plan})
        return (r or {}).get("decision", "no")

    def usage(self, comp, session, context):
        self._flush_gen()
        self.emit({"type": "usage", "prompt": comp.prompt_tokens, "completion": comp.completion_tokens, "tok_s": round(comp.tokens_per_second, 1),
                   "seconds": round(comp.seconds, 1), "context": context, "read": comp.read_tokens, "cached": comp.cached_tokens})

    def info(self, text):
        self.emit({"type": "info", "text": text})

    def warn(self, text):
        self.emit({"type": "warn", "text": text})

    def stopped(self, reason, text):
        self.emit({"type": "warn", "text": text, "stop": reason})   # (a warn, so older pages still show it)

    def injected(self, mid, text):
        self.emit({"type": "injected", "id": mid, "text": text})

    def error(self, text):
        self.emit({"type": "error", "text": text})

    def compacting(self, label):
        self.emit({"type": "compacting", "label": label})

    def compacted(self, before, after, summary):
        self.emit({"type": "compacted", "before": before, "after": after})

    def mode_changed(self, mode):
        self.emit({"type": "mode", "mode": mode})

    def end_turn(self, final_text):
        self.emit({"type": "done", "text": final_text})


def make_emitter(stream=None):
    out = stream or sys.stdout
    lock = threading.Lock()

    def emit(obj):
        line = json.dumps(obj, ensure_ascii=False)
        with lock:
            try:
                out.write(line + "\n")
                out.flush()
            except (BrokenPipeError, ValueError, OSError):
                pass
    return emit


# With a work folder (--workspace) these run here, on files in that folder only.
WORKSPACE_TOOLS = {"Read", "Write", "Edit", "MultiEdit", "LS", "Glob", "Grep"}


def _remote_setup(ag, remote):
    ws = getattr(ag.ctx, "workspace", None)
    if not remote and not ws:
        return
    if remote:
        ag.ctx.remote_tools = set(remote)
    for name in list(ag.tools):   # nothing that runs code or touches files outside the work folder runs on this machine
        if name in LOCAL_TOOLS and name not in remote and not (ws and name in WORKSPACE_TOOLS and name not in remote):
            del ag.tools[name]


def serve(app, window, remote=None):
    """Run until stdin closes: one conversation, driven by JSON commands."""
    emit = make_emitter()
    app.settings.data["web"] = dict(app.settings.data.get("web") or {}, via="local")   # (this IS the server: no detour)
    fe = JsonFrontend(emit, interactive=True)
    app.tui = fe
    ag = app.new_agent(window=window)
    ag.fe = fe
    ag.ctx.frontend = fe
    fe.agent = ag
    fe.remote = list(remote or [])
    _remote_setup(ag, fe.remote)
    inbox = queue.Queue()

    def reader():
        for line in sys.stdin:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            t = msg.get("type")
            if t == "interrupt":
                ag.interrupt()
            elif t == "inject":
                (fe.agent or ag).add_message(str(msg.get("text", "")), str(msg.get("id", "")))
            elif t in ("permission_reply", "ask_reply", "plan_reply", "remote_result"):
                fe.reply(msg)
            else:
                inbox.put(msg)
        inbox.put(None)
        ag.interrupt()

    threading.Thread(target=reader, daemon=True).start()
    emit({"type": "ready", "version": __version__, "model": app.client.model, "context": ag.context_window, "mode": ag.perms.mode,
          "tools": sorted(ag.tools), "session": app.session.id, "max_tokens": int(app.settings.get("max_tokens", 0) or 0)})
    while True:
        msg = inbox.get()
        if msg is None or msg.get("type") == "quit":
            break
        t = msg.get("type")
        try:
            if t == "user":
                mark_seen(ag.ctx, msg.get("seen"))
                ag.run(str(msg.get("text", "")))
            elif t == "command":
                command(app, ag, fe, msg)
        except Exception as e:  # keep the conversation alive
            emit({"type": "error", "text": "%s: %s" % (type(e).__name__, e)})
            emit({"type": "done", "text": ""})
    app.shutdown()


def mark_seen(ctx, names):
    """Files in the work folder that the user's message holds in full (the dashboard saves pasted code there):
    the model has their text already, so they count as read."""
    if not ctx.workspace or not isinstance(names, list):
        return
    for name in names[:20]:
        if not isinstance(name, str) or not name.strip():
            continue
        path = ctx.resolve(name)
        if ctx.in_work_folder(path) and os.path.isfile(path):
            ctx.read_state[path] = ctx.pasted[path] = os.path.getmtime(path)
            try:
                with open(path, encoding="utf-8") as f:
                    ctx.pastes[path] = f.read(ctx.WORK_FILE_MAX)
            except (OSError, UnicodeDecodeError):
                pass


def command(app, ag, fe, msg):
    name, arg = msg.get("name"), msg.get("arg", "")
    if name == "compact":
        try:
            ag.maybe_compact(force=True, instructions=str(arg), reason="manual")
        except ValueError as e:
            fe.warn(str(e))
        fe.emit({"type": "done", "text": ""})
    elif name == "clear":
        window = ag.context_window
        ag = app.new_agent(window=window)
        ag.fe = fe
        ag.ctx.frontend = fe
        fe.agent = ag
        _remote_setup(ag, getattr(fe, "remote", None))
        fe.info("New conversation.")
    elif name == "mode":
        if arg in ("default", "acceptEdits", "plan"):
            ag.perms.mode = arg
            fe.mode_changed(arg)
    elif name == "max_tokens":
        try:
            app.settings.overrides["max_tokens"] = max(0, int(arg))
            app.settings.data["max_tokens"] = max(0, int(arg))
        except (TypeError, ValueError):
            pass
    elif name == "model":
        app.client.model = str(arg)
    elif name == "compact_settings":
        app.settings.data["compact"] = dict(app.settings.data.get("compact") or {}, **(arg if isinstance(arg, dict) else {}))


_ = util
