"""Plugins for the dashboard chat: the AI can search the web, look things up, read your music library and history,
create playlists, calculate, and use tools on your computer through nodeyard-bridge.

Each chat gets its own `yardcode --serve-json` process (JSON lines in and out, see yardcode/src/yardcode/serve.py). Music tools
read the signed-in user's local Nodeyard music data; playlist writes ask first. Code and file tools run on the computer
of the person using the chat, through nodeyard-bridge. Every change asks first (a card with Allow / Deny in the chat).
"""
import hashlib
import json
import os
import queue
import re
import secrets
import shutil
import stat
import subprocess
import sys
import threading
import time

import aisearch
import reindent
import turns

HERE = os.path.dirname(os.path.abspath(__file__))
# How yardcode's errors start when the model can't be reached (its client.py); web/ai.js knows them too
CUT_OFF = ("Can't reach the model API", "The model API stopped answering", "The connection to the model broke")

PLUGINS = [
    # id, label, what it does, tools, uses the connected computer
    ("web", "Web search", "Searches the internet and reads pages (with sources)", ["WebSearch", "WebFetch"], False),
    ("wikipedia", "Wikipedia", "Looks things up on Wikipedia", ["Wikipedia"], False),
    ("arxiv", "arXiv", "Finds research papers", ["Arxiv"], False),
    ("weather", "Weather", "Current weather and a 3-day forecast for any place", ["Weather"], False),
    ("calculator", "Calculator", "Exact maths instead of guessing", ["Calculator"], False),
    ("tasks", "Task list", "Keeps a visible to-do list for bigger jobs", ["TodoWrite"], False),
    ("music", "Music", "Reads your liked songs and listening history and can create playlists from your own music", ["MusicLibrary", "CreateMusicPlaylist"], False),
    ("workfolder", "Work folder", "Makes, reads and edits files in its own folder for this chat, on this server (not your computer)",
     ["Read", "Write", "Edit", "LS", "Glob", "Grep"], False),
    ("python", "Code interpreter", "Runs Python the AI writes on your computer, like a notebook (asks you first)", ["Python"], True),
    ("files", "Files and shell", "Reads and edits files and runs commands on your computer (asks you first)", ["Read", "Write", "Edit", "LS", "Glob", "Grep", "Bash"], True),
]
BY_ID = {p[0]: p for p in PLUGINS}
# How much the chat's AI may do without asking (AI › Permissions), saved with the dashboard's settings. Each is one of
# yardcode's own modes; "auto" also has this server answer its everyday requests (see auto_ok).
PERM_KEY = "ai_permissions"
PERM_MODES = {"ask": "default", "auto": "acceptEdits", "all": "bypassPermissions"}
MAX_PROCS = 3
IDLE_SECONDS = 20 * 60
# Each chat's work folder (the "workfolder" skill): yardcode --workspace keeps every file path inside it. It outlives the
# chat's helper (so the files are still there after an unload) and goes when the chat is cleared or deleted, or after
# WORK_KEEP_SECONDS untouched. Limits match yardcode's (tools/base.py Context.check_room).
WORK_ROOT = "/tmp/yardcode-dash-work"   # (only where the dashboard's state folder can't be written: see work_root_for)
WORK_KEEP_SECONDS = 3 * 24 * 3600
WORK_ALL_MAX = 300 * 1000 * 1000     # every chat's folder together
WORK_FILE_MAX = 1000000
WORK_TOTAL_MAX = 20000000
WORK_FILES_MAX = 200
PASTE_LINES, PASTE_CHARS = 30, 1500  # pasted code at least this big is also saved as a file
FILE_TAG = re.compile(r'<file path="([^"\n]{1,240})">\n(.*?)\n?</file>', re.S)   # how web/ai.js sends an attached file (apiContent)
FENCE = re.compile(r"(?m)^```([A-Za-z0-9_+#.-]*)[^\n]*\n(.*?)\n```[ \t]*$", re.S)
EXT = {"js": "js", "javascript": "js", "node": "js", "jsx": "jsx", "ts": "ts", "typescript": "ts", "tsx": "tsx", "py": "py", "python": "py",
       "html": "html", "css": "css", "json": "json", "sh": "sh", "bash": "sh", "shell": "sh", "zsh": "sh", "c": "c", "h": "h", "cpp": "cpp",
       "c++": "cpp", "cs": "cs", "csharp": "cs", "java": "java", "kotlin": "kt", "go": "go", "rust": "rs", "rs": "rs", "ruby": "rb", "rb": "rb",
       "php": "php", "swift": "swift", "lua": "lua", "sql": "sql", "yaml": "yml", "yml": "yml", "toml": "toml", "xml": "xml", "md": "md",
       "markdown": "md", "ini": "ini", "csv": "csv", "r": "r"}


def find_yardcode():
    for cand in (os.path.join(HERE, "..", "..", "..", "yardcode", "bin", "yardcode"), os.path.join(HERE, "yardcode", "bin", "yardcode")):
        cand = os.path.abspath(cand)
        if os.path.isfile(cand):
            return cand
    return ""


class AgentError(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.code = code


class Proc:
    """One chat's agent process, with its events collected in a queue."""

    def __init__(self, owner, signature, argv, env):
        self.owner, self.signature = owner, signature
        self.q = queue.Queue()
        self.send_lock = threading.Lock()
        self.last = time.time()
        self.busy = False
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1, env=env, start_new_session=True)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            try:
                self.q.put(json.loads(line))
            except ValueError:
                continue
        self.q.put({"type": "exit"})

    def send(self, obj):
        self.last = time.time()
        with self.send_lock:
            try:
                self.p.stdin.write(json.dumps(obj) + "\n")
                self.p.stdin.flush()
            except (OSError, ValueError):
                raise AgentError("The AI's helper stopped. Send your message again.", 410)

    @property
    def alive(self):
        return self.p.poll() is None

    def stop(self):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.p.terminate()
        except OSError:
            pass


def _safe_name(name, fallback="file.txt"):
    """A plain file name for the work folder: no folders, no dots in front, nothing odd."""
    base = os.path.basename(str(name or "").replace("\\", "/")).strip()
    base = re.sub(r"[^A-Za-z0-9._ +-]", "_", base).strip(" .")[:120]
    return base or fallback


def _folder_stats(d):
    total, count = 0, 0
    for root, _dirs, files in os.walk(d):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                continue
            count += 1
    return total, count


class Pasted(list):
    """The names save_pasted saved (a list), with .text: the message, with code that came with no indentation at all
    indented (the AI edits what it sees in the message, so the two must match), and .notes: what to tell the user."""
    text, notes = "", ()


def save_pasted(folder, text):
    """Attached files and big pasted code blocks in TEXT, saved in the chat's work folder so the AI can open and edit
    them by name. Returns the names saved (the message tells the AI), as a Pasted."""
    saved, total, count = Pasted(), None, 0
    saved.text, saved.notes = text, []

    def put(name, body):
        nonlocal total, count
        data = body.encode("utf-8", "replace")
        if total is None:
            total, count = _folder_stats(folder)
        full = os.path.join(folder, name)
        if len(data) > WORK_FILE_MAX or total + len(data) > WORK_TOTAL_MAX or (count >= WORK_FILES_MAX and not os.path.exists(full)):
            return
        if os.path.islink(full):
            return
        tmp = full + ".part"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, full)
        total += len(data)
        count += 1
        saved.append(name)

    for m in FILE_TAG.finditer(text):
        if m.group(2).startswith("(not kept by the browser"):
            continue
        put(_safe_name(m.group(1)), m.group(2) + "\n")
    rest = FILE_TAG.sub("", text)
    blocks = [(m.group(2), EXT.get(m.group(1).lower(), "")) for m in FENCE.finditer(rest)]
    if not blocks:
        raw = split_pasted_code(rest)    # code pasted straight into the message, with no ``` around it
        if raw:
            blocks = [raw]
    n = 1
    for body, ext in blocks:
        if body.count("\n") + 1 < PASTE_LINES and len(body) < PASTE_CHARS:
            continue
        ext = ext or _guess_ext(rest, body)
        fixed = reindent.reindent(body, ext)
        if fixed is not None and body in saved.text:
            # it lost its indentation on the way (copied from somewhere that trims every line): the AI would keep
            # the file as flat as it came, so it gets it indented
            saved.text = saved.text.replace(body, fixed, 1)
            body = fixed
            saved.notes.append("Your pasted code came with no indentation (it was lost when it was copied), so the "
                               "dashboard indented it before the AI saw it.")
        elif ext == "py" and reindent.flat(body, braces=False) and re.search(r"(?m):\s*$", body):
            saved.notes.append("Your pasted Python came with no indentation (it was lost when it was copied), and "
                               "Python needs it to run. Copy it again from the original file, or attach the file with "
                               "the paper clip.")
        same = _same_paste(folder, ext, body + "\n")
        if same:   # (the same message again, say a retry: no second copy)
            saved.append(same)
            continue
        while os.path.exists(os.path.join(folder, "pasted-%d.%s" % (n, ext))):
            n += 1
        put("pasted-%d.%s" % (n, ext), body + "\n")
        n += 1
    return saved


# Code pasted with no ``` around it ("edit this file: /* ... */"): where it starts, and which lines look like code.
CODE_START = re.compile(r"(?:/\*|//|#!|#include\b|import\s|from\s+\S+\s+import\b|export\s|(?:async\s+)?function\b|(?:var|let|const)\s+[\w{\[]|"
                        r"\(\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)|"
                        r"class\s+\w|def\s+\w|package\s+\w|using\s+\w|public\s|<\?php|<!DOCTYPE|<html|<script|<\?xml|\"use strict\"|'use strict')", re.I)
CODE_MARK = re.compile(r"[{};]|\w\(.*\)|\s=\s|=>|==|^\s*[*#@}\])]|^\s*(?:return|if|else|elif|for|while|try|catch|except|switch|case|"
                       r"pass|break|continue|print|echo|end|fi|done)\b|[,:(\[`]\s*$")
PROSE = re.compile(r"^[A-Za-z][A-Za-z ,'\u2019-]*[A-Za-z.!?]$")


def _code_line(line):
    t = line.strip()
    return bool(CODE_START.match(t) or CODE_MARK.search(t))


def split_pasted_code(text):
    """(code, "") for a big piece of code pasted into TEXT with no ``` fences around it, else None. The code starts at
    the first line (of the first 15) that opens like code, or after "...:" on a line of words; trailing lines of
    plain words ("thanks!") are left out."""
    lines = text.split("\n")
    if len(lines) < PASTE_LINES and len(text) < PASTE_CHARS:
        return None
    for i, line in enumerate(lines[:15]):
        t = line.strip()
        col = None
        if CODE_START.match(t):
            col = len(line) - len(line.lstrip())
        else:
            m = re.search(r"[A-Za-z].*?[:.!?]\s+(?=%s)" % CODE_START.pattern, line)
            if m:
                col = m.end()
        if col is None:
            continue
        body = [line[col:]] + lines[i + 1:]
        while body and (not body[-1].strip() or (PROSE.match(body[-1].strip()) and not _code_line(body[-1]))):
            body.pop()
        filled = [b for b in body if b.strip()]
        code = sum(1 for b in filled if _code_line(b))
        if len(filled) >= 20 and code >= 0.6 * len(filled):
            return "\n".join(body), ""
    return None


def _guess_ext(prose, code):
    """The file type of pasted code: a type named in the message ("this js file", "app.py"), else from the code."""
    head = prose.split(code[:40])[0] if code[:40] in prose else prose[:400]
    for m in re.finditer(r"\.([A-Za-z+]{1,10})\b|\b([A-Za-z+#]+)\s+(?:file|code|script|program)\b", head):
        ext = EXT.get((m.group(1) or m.group(2) or "").lower())
        if ext:
            return ext
    if re.search(r"<\?php", code):
        return "php"
    if re.search(r"(?i)<!DOCTYPE html|<html", code):
        return "html"
    if re.search(r"(?m)^#include\b", code):
        return "c"
    if re.search(r"(?m)^\s*def \w+\(.*\):\s*$|^(?:from \S+ )?import \w[\w.]*(?: as \w+)?\s*$", code) and not re.search(r";\s*$", code, re.M):
        return "py"
    if re.search(r"\b(?:function|const|let|var)\b|=>|console\.log|require\(", code):
        return "js"
    return "txt"


def paste_note(names):
    """What the AI is told about the files saved from the user's message (their text is in the message already)."""
    one = len(names) == 1
    return ("[%s in your work folder as %s, exactly as in the message above, and count%s as read: change %s with Edit (old_string "
            "copied exactly from the code above) without reading %s first. When you finish, say what you changed and show only the "
            "changed parts: the user downloads the whole file from the chat.]"
            % ("That code is" if one else "Those files are", ", ".join(names), "s" if one else "", "it" if one else "them",
               "it" if one else "them"))


def _same_paste(folder, ext, body):
    """The name of a pasted-N.EXT already holding exactly BODY, if there is one."""
    want = body.encode("utf-8", "replace")
    try:
        names = [x for x in os.listdir(folder) if re.match(r"^pasted-\d+\.%s$" % re.escape(ext), x)]
    except OSError:
        return ""
    for x in sorted(names):
        full = os.path.join(folder, x)
        try:
            if os.path.isfile(full) and not os.path.islink(full) and os.path.getsize(full) == len(want):
                with open(full, "rb") as f:
                    if f.read() == want:
                        return x
        except OSError:
            continue
    return ""


def work_root_for(args):
    """Where the chats' work folders go: next to the dashboard's saved state, so they outlive a restart (its service
    has a private /tmp, emptied every time it starts, which took every chat's files with it), else WORK_ROOT."""
    base = getattr(args, "state_dir", "") or "/var/lib/nodeyard/dashboard"
    if os.path.isdir(base) and os.access(base, os.W_OK):
        return os.path.join(base, "ai-work")
    return WORK_ROOT


class Agents:
    def __init__(self, ctx, args):
        self.ctx = ctx
        self.demo = bool(getattr(args, "demo", False))
        self.bin = find_yardcode()
        self.procs = {}
        self.lock = threading.Lock()
        self.work_root = work_root_for(args) if not self.demo else os.path.join(WORK_ROOT, "demo-%d" % os.getpid())
        threading.Thread(target=self._reaper, daemon=True).start()

    def _reaper(self):
        n = 0
        while True:
            time.sleep(60)
            now = time.time()
            with self.lock:
                for cid, pr in list(self.procs.items()):
                    if not pr.alive or (not pr.busy and now - pr.last > IDLE_SECONDS):
                        self._cancel_jobs(pr)
                        pr.stop()
                        self.procs.pop(cid, None)
            n += 1
            if n % 10 == 1:
                try:
                    self._sweep_work(now)
                except Exception:   # (never let a sweep stop the reaper)
                    pass

    # ---- work folders ------------------------------------------------------------------------------------------
    def _root(self):
        """WORK_ROOT, made by this user and only readable by it (a folder someone else made there is refused)."""
        os.makedirs(self.work_root, mode=0o700, exist_ok=True)
        st = os.lstat(self.work_root)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or (hasattr(os, "getuid") and st.st_uid != os.getuid()):
            raise AgentError("The AI's work folder %s isn't safe to use (made by someone else)." % self.work_root, 500)
        if st.st_mode & 0o077:
            os.chmod(self.work_root, 0o700)
        return self.work_root

    def work_dir(self, owner, cid, create=True):
        """This chat's work folder: one per user (a hash of their sign-in) and chat."""
        who = hashlib.sha256(str(owner).encode()).hexdigest()[:16]
        chat = re.sub(r"[^A-Za-z0-9_-]", "_", str(cid))[:64] or "chat"
        d = os.path.join(self._root() if create else self.work_root, who, chat)
        if create:
            os.makedirs(d, mode=0o700, exist_ok=True)
        return d

    def _sweep_work(self, now):
        """Drop work folders untouched for WORK_KEEP_SECONDS, then the oldest while all of them take more than WORK_ALL_MAX."""
        if not os.path.isdir(self.work_root):
            return
        with self.lock:
            live = [pr for pr in self.procs.values() if pr.alive]
        busy = {os.path.realpath(getattr(pr, "work", "") or "") for pr in live}
        found = []
        for who in os.listdir(self.work_root):
            wd = os.path.join(self.work_root, who)
            if os.path.islink(wd) or not os.path.isdir(wd):
                continue
            chats = os.listdir(wd)
            for chat in chats:
                d = os.path.join(wd, chat)
                if os.path.islink(d) or not os.path.isdir(d):
                    continue
                newest, size = os.path.getmtime(d), 0
                for root, _dirs, files in os.walk(d):
                    for f in files:
                        try:
                            st = os.lstat(os.path.join(root, f))
                        except OSError:
                            continue
                        newest, size = max(newest, st.st_mtime), size + st.st_size
                found.append((newest, size, d))
            if not chats:
                try:
                    os.rmdir(wd)
                except OSError:
                    pass
        found.sort()
        total = sum(x[1] for x in found)
        for newest, size, d in found:
            if os.path.realpath(d) in busy:
                continue
            if now - newest > WORK_KEEP_SECONDS or total > WORK_ALL_MAX:
                shutil.rmtree(d, ignore_errors=True)
                total -= size

    def file(self, h, q):
        """GET /api/ai/agent/file?chat=ID&path=NAME: a file from this user's chat work folder, as a download."""
        cid = str((q.get("chat") or [""])[0])[:64]
        rel = str((q.get("path") or [""])[0])[:400]
        owner = h._token() or "local"
        if not cid or not rel:
            return h._json({"ok": False, "error": "Say which chat and file."}, 400)
        d = os.path.realpath(self.work_dir(owner, cid, create=False))
        full = os.path.realpath(os.path.join(d, rel.lstrip("/")))
        if not full.startswith(d + os.sep) or not os.path.isfile(full):
            return h._json({"ok": False, "error": "No such file in this chat's work folder."}, 404)
        with open(full, "rb") as f:
            data = f.read(WORK_FILE_MAX * 5)
        name = _safe_name(os.path.basename(full)).replace('"', "_")
        h._send(200, data, "application/octet-stream", {"Content-Disposition": 'attachment; filename="%s"' % name, "Cache-Control": "no-store",
                                                         "X-Content-Type-Options": "nosniff"})

    def _cancel_jobs(self, pr):
        self._cancel_chat_jobs(pr.owner, getattr(pr, "chat_id", ""))

    def _cancel_chat_jobs(self, owner, cid):
        bridge = getattr(self.ctx, "bridge", None)
        if bridge is not None:
            bridge.cancel_chat(owner, cid)

    # ---- what can be switched on ------------------------------------------------------------------------
    # ---- permissions -----------------------------------------------------------------------------------------
    def perm_mode(self):
        st = getattr(self.ctx, "settings", None)
        mode = ((st.prefs() if st else {}).get(PERM_KEY) or {}).get("mode")
        return mode if mode in PERM_MODES else "ask"

    def perm_view(self, h):
        ok, why = self.code_ok(h)
        return {"mode": self.perm_mode(), "user": "", "code": ok, "code_why": why, "demo": self.demo}

    def set_perm_mode(self, h, body):
        mode = body.get("mode")
        if mode not in PERM_MODES:
            raise AgentError("Pick ask, auto or all.")
        if h._forwarded() is not None:
            raise AgentError("Change what the AI may do over Tailscale or your own network, not through public access.", 403)
        st = self.ctx.settings
        with st.lock:
            prefs = st.prefs()
            prefs[PERM_KEY] = {"mode": mode}
            st._save_prefs(prefs)
        return self.perm_view(h)

    @staticmethod
    def auto_ok(ev):
        """In "auto": a request the server says yes to by itself. Not when yardcode flags a risk (deleting lots of
        files, sudo, installing software...), and not for secrets, sensitive files or anything outside the work folder."""
        why = str(ev.get("reason") or "").lower()
        return not ev.get("risk") and not any(w in why for w in ("sensitive", "secret", "outside", "your rule"))

    def code_ok(self, h):
        if self.demo:
            return True, ""
        if h._forwarded() is not None:
            return False, "not available through public access"
        bridge = getattr(self.ctx, "bridge", None)
        if bridge is None or not bridge.status(h._token() or "local").get("connected"):
            return False, "connect your computer: AI > Your computer"
        return True, ""

    def listing(self, h):
        have = bool(self.demo or self.bin)
        out = []
        for pid, label, desc, tools, code in PLUGINS:
            ok, why = (True, "")
            if not have:
                ok, why = False, "yardcode isn't installed next to nodeyard on this server"
            elif code:
                ok, why = self.code_ok(h)
            reg = getattr(self.ctx, "plugins", None)
            if ok and reg is not None and not reg.skill_enabled(pid):
                ok, why = False, "turned off in Settings › Plugins"
            if ok and pid in aisearch.SEARCH_PLUGINS and not aisearch.allowed(self.ctx):
                ok, why = False, "web search is turned off (AI › Permissions)"
            out.append({"id": pid, "label": label, "desc": desc, "tools": tools, "code": code, "available": ok, "why": why})
        return out

    def request_plugins(self, h, body):
        """Resolve the chat's selected tools, or every skill available in automatic mode."""
        requested = body.get("plugins") if isinstance(body.get("plugins"), list) else []
        selected = [p for p in requested if isinstance(p, str) and p in BY_ID]
        available = {p["id"]: p for p in self.listing(h)}
        if not aisearch.allowed(self.ctx, body):    # (this message only: "/nosearch")
            selected = [p for p in selected if p not in aisearch.SEARCH_PLUGINS]
            available = {k: (v if k not in aisearch.SEARCH_PLUGINS else dict(v, available=False)) for k, v in available.items()}
        if body.get("auto_skills") is True:
            out = [pid for pid, info in available.items() if info["available"]]
        else:
            for pid in selected:
                if not available[pid]["available"]:
                    raise AgentError("%s: %s." % (available[pid]["label"], available[pid]["why"]), 403)
            out = [pid for pid in selected if available[pid]["available"]]
        if "files" in out and "workfolder" in out:   # (the same tools: on the connected computer wins)
            out.remove("workfolder")
        return out

    # ---- processes ----------------------------------------------------------------------------------------
    def _model(self, target="split"):
        """Where the chat's model is, from inside this machine: address, port and the key if it needs one.
        The chat's own choice (the split model or one Ollama model on one node), never a hard-wired default."""
        backend = self.ctx.ai
        try:
            host, port, headers, model = backend._resolve(target)
        except Exception as e:  # noqa: BLE001 -- aiapi.AIError: say it the same way to the page
            raise AgentError(str(e), getattr(e, "code", 400))
        key = (headers.get("Authorization") or "").replace("Bearer ", "", 1).strip()
        return "http://%s:%d/v1" % (host, port), key, model

    def _argv(self, plugins, max_tokens, target="split", music_cookie="", work=""):
        tools = sorted({t for p in plugins for t in BY_ID[p][3]})
        base, key, model = self._model(target)
        remote_tools = sorted({t for p in plugins if BY_ID[p][4] for t in BY_ID[p][3]})
        music_enabled = "music" in plugins
        env = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8", "YARDCODE_API_KEY": key, "YARDCODE_HOME": "/tmp/yardcode-dash",
               "YARDCODE_DATA": "/tmp/yardcode-dash-data", "HOME": "/tmp"}
        if music_enabled:
            addrs = getattr(self.ctx, "listen_addrs", []) or ["127.0.0.1"]
            address = next((a for a in addrs if a not in ("0.0.0.0", "::", "::1")), "127.0.0.1")
            if "::" in addrs and not any(a in ("0.0.0.0", "127.0.0.1") for a in addrs):
                address = "::1"
            elif address == "127.0.0.1" and "::1" in addrs and "127.0.0.1" not in addrs:
                address = "::1"
            host = "[%s]" % address if ":" in address else address
            env["NODEYARD_MUSIC_URL"] = "http://%s:%d" % (host, int(getattr(self.ctx, "port", 9092) or 9092))
            env["NODEYARD_MUSIC_COOKIE"] = str(music_cookie or "")[:2048]
        cmd = [sys.executable, self.bin, "--serve-json", "--no-session", "--tools", ",".join(tools), "--api-base", base, "--model", model, "--max-tokens", str(max_tokens or 0),
               "--permission-mode", PERM_MODES[self.perm_mode()], "--no-color"]
        if remote_tools:
            cmd += ["--remote-tools", ",".join(remote_tools)]
        notes = []
        no_search = not any(p in aisearch.SEARCH_PLUGINS for p in plugins)
        if no_search:   # (web search off, or this chat doesn't use it: say so, and refuse the tools if asked anyway)
            cmd += ["--disallowedTools", " ".join(aisearch.SEARCH_TOOLS)]
            notes.append(aisearch.NOTE)
        if work:
            cmd += ["--workspace", work, "--cwd", work]
            if "python" in plugins:
                notes.append("Python runs on the user's computer, so it can't open files in your work folder: put the code itself in the Python call.")
        else:
            cmd += ["--cwd", "/tmp"]
        if notes:
            cmd += ["--append-system-prompt", "\n".join(notes)]
        return cmd, env

    def get(self, h, cid, plugins, max_tokens, create=True, target="split", music_cookie=""):
        owner = h._token() or "local"
        # A different model (or the split model running something else) needs a new helper.
        sig = ",".join(sorted(plugins)) + "|" + str(max_tokens or 0) + "|" + target + "|" + self._model_id(target) + "|" + self.perm_mode() + "|" + aisearch.mode(self.ctx)
        with self.lock:
            pr = self.procs.get(cid)
            if pr and (pr.owner != owner or not pr.alive or pr.signature != sig):
                self._cancel_jobs(pr)
                pr.stop()
                self.procs.pop(cid, None)
                pr = None
            if pr is None and create:
                if len([p for p in self.procs.values() if p.alive]) >= MAX_PROCS:
                    raise AgentError("%d AI helpers are busy already. Close a chat or wait." % MAX_PROCS, 429)
                if self.demo:
                    pr = DemoProc(owner, sig, self.ctx.ai.cut_off)
                    pr.work = self.work_dir(owner, cid) if "workfolder" in plugins else ""
                else:
                    if not self.bin:
                        raise AgentError("yardcode isn't installed next to nodeyard on this server.", 501)
                    work = self.work_dir(owner, cid) if "workfolder" in plugins else ""
                    argv, env = self._argv(plugins, max_tokens, target, music_cookie, work)
                    pr = Proc(owner, sig, argv, env)
                    pr.work = work
                pr.chat_id = cid
                self.procs[cid] = pr
            return pr, owner

    def _model_id(self, target):
        if target != "split" or self.demo:
            return ""
        st = (self.ctx.store.snapshot().get("state") or {})
        return ((st.get("ai") or {}).get("split") or {}).get("model", "")

    # ---- the routes ------------------------------------------------------------------------------------------
    def run(self, h, body):
        cid = str(body.get("chat") or "")[:64]
        text = str(body.get("text") or "")
        target = str(body.get("target") or "split")[:240]
        if target != "split" and not target.startswith("ollama:"):
            return h._json({"ok": False, "error": "Choose a model for this chat first."}, 400)
        try:
            plugins = self.request_plugins(h, body)
        except AgentError as e:
            return h._json({"ok": False, "error": str(e)}, e.code)
        if not cid or not text.strip() or not plugins:
            message = "No AI skills are available here." if body.get("auto_skills") is True else "Say which chat, what to do and which plugins."
            return h._json({"ok": False, "error": message}, 400)
        if len(text) > 200000:
            return h._json({"ok": False, "error": "That message is too long."}, 413)
        owner = h._token() or "local"
        tid = str(body.get("turn") or "")[:64] or secrets.token_hex(8)
        existing = turns.of(self.ctx).get(tid, owner)
        if existing is not None:
            # the page sent the same message again (its first try lost the connection): follow the answer already
            # being written instead of giving the AI the message twice
            turns.send_headers(h, existing)
            return existing.follow(h, 0)
        try:
            pr, _ = self.get(h, cid, plugins, int(body.get("max_tokens") or 0), target=target,
                             music_cookie=h.headers.get("Cookie", "") if "music" in plugins else "")
        except AgentError as e:
            return h._json({"ok": False, "error": str(e)}, e.code)
        names = []
        if "workfolder" in plugins:
            try:
                names = save_pasted(self.work_dir(owner, cid), text)
            except (OSError, AgentError):
                names = []
            text = getattr(names, "text", "") or text
            if names:
                text += "\n\n" + paste_note(names)
        notes = list(getattr(names, "notes", ()))
        fresh = not getattr(pr, "started", False)
        pr.started = True
        history = body.get("history")
        if fresh and isinstance(history, list) and history:
            lines = []
            for m in history[-8:]:
                if isinstance(m, dict) and m.get("role") in ("user", "assistant") and isinstance(m.get("content"), str):
                    lines.append("%s: %s" % (m["role"].upper(), m["content"][:1500]))
            if lines:
                text = "<earlier_conversation>\n%s\n</earlier_conversation>\n\n%s" % ("\n\n".join(lines), text)
        prev = getattr(pr, "turn", None)
        if pr.busy and prev is not None and prev.readers == 0:
            # the page lost the last answer and asked again: stop that one rather than refuse
            if prev.cancel:
                prev.cancel()
            for _ in range(50):
                if not pr.busy:
                    break
                time.sleep(0.1)
        with self.lock:
            if pr.busy:
                return h._json({"ok": False, "error": "The AI is still answering the last message."}, 409)
            turn, existing = turns.of(self.ctx).start(tid, owner, "agent")
            if turn is None:
                return h._json({"ok": False, "error": "That answer id is taken."}, 409)
            pr.busy, pr.turn = True, turn
        threading.Thread(target=self._work, args=(pr, turn, text, target, list(names), notes), name="agent-" + tid[:8], daemon=True).start()
        try:
            turns.send_headers(h, turn)
        except OSError:
            return
        turn.follow(h, 0)

    def _work(self, pr, turn, text, target, seen=(), notes=()):
        """One turn of the chat's agent, into a Turn (turns.py): it carries on if the page's connection drops, and the
        page picks up the events it missed when it reconnects."""
        lifecycle = getattr(self.ctx, "lifecycle", None)
        token = lifecycle.begin(target) if lifecycle else None   # the model is in use until this turn ends
        mode = self.perm_mode()

        def cancel():
            self._cancel_jobs(pr)
            try:
                pr.send({"type": "interrupt"})
            except AgentError:
                pass
        turn.cancel = cancel
        result, detail = "done", ""
        try:
            while not pr.q.empty():   # leftovers of an interrupted turn
                pr.q.get_nowait()
            pr.send({"type": "user", "text": text, "seen": list(seen)})   # (files in the message: they count as read)
            for note in notes:   # (what the dashboard did to the message on the way: shown under the answer)
                turn.push({"type": "warn", "text": note})
            while True:
                try:
                    ev = pr.q.get(timeout=15)
                except queue.Empty:
                    if turn.finished:          # stopped as nobody was reading (see turns.Turns.reap)
                        return
                    if not pr.alive:
                        ev = {"type": "exit"}
                    else:
                        continue
                if ev.get("type") == "remote_tool":
                    bridge = getattr(self.ctx, "bridge", None)
                    item = bridge.enqueue(pr.owner, getattr(pr, "chat_id", ""), {
                        "kind": "tool", "name": str(ev.get("name") or "")[:80],
                        "input": ev.get("input") if isinstance(ev.get("input"), dict) else {},
                    }) if bridge is not None else None
                    shown = dict(ev)
                    if item and item.get("bridge_name"):
                        shown["bridge_name"] = item["bridge_name"]
                    turn.push(shown)
                    if item is None:
                        output, is_error = "Your computer isn't connected. Open AI > Your computer and start nodeyard-bridge.", True
                    else:
                        remote = bridge.wait(item, 170)
                        if remote is None:
                            output, is_error = "Your computer isn't connected. Open AI > Your computer and start nodeyard-bridge.", True
                        elif remote.get("cancelled"):
                            output, is_error = "Tool request cancelled.", True
                        else:
                            output = str(remote.get("output") or "")[:1000000]
                            is_error = bool(remote.get("is_error"))
                    pr.send({"type": "remote_result", "id": str(ev.get("id") or ""), "output": output, "is_error": is_error})
                    continue
                if ev.get("type") == "permission" and mode == "auto" and ev.get("id") and self.auto_ok(ev):
                    # auto-accept: say yes here, and show the page what went ahead instead of asking
                    pr.send({"type": "permission_reply", "id": str(ev["id"]), "decision": "allow", "scope": "once", "feedback": ""})
                    ev = {"type": "auto_allowed", "tool": ev.get("tool", ""), "summary": ev.get("summary") or ev.get("command") or "", "reason": ev.get("reason", "")}
                if ev.get("type") == "error" and str(ev.get("text") or "").startswith(CUT_OFF):
                    ev = dict(ev, text=(ev["text"] + " " + self.ctx.ai.explain_failure(target)).strip())
                turn.push(ev)
                if ev.get("type") == "exit":
                    result, detail = "error", "the AI's helper process ended"
                if ev.get("type") in ("done", "exit"):
                    break
        except AgentError as e:
            turn.push({"type": "error", "text": str(e)})
            result, detail = "error", str(e)
        except Exception as e:  # noqa: BLE001 -- one failed answer must never take the dashboard down
            import traceback
            traceback.print_exc()
            turn.push({"type": "error", "text": "The dashboard hit an error while answering: %s" % e})
            result, detail = "error", repr(e)
        finally:
            pr.busy = False
            turn.finish(result, detail)
            if lifecycle:
                lifecycle.end(token)

    # ---- running the code the AI wrote (the Run button on code blocks) -------------------------------------------------------
    RUNNERS = {"python": "python", "bash": "bash", "node": "javascript"}
    run_slots = threading.BoundedSemaphore(2)

    def run_code(self, h, body):
        lang, code = str(body.get("lang") or ""), str(body.get("code") or "")
        stdin = str(body.get("stdin") or "")
        if lang not in self.RUNNERS:
            return h._json({"ok": False, "error": "I can run python, bash and javascript."}, 400)
        if not code.strip() or len(code) > 60000:
            return h._json({"ok": False, "error": "Send between 1 and 60,000 characters of code."}, 400)
        if len(stdin) > 100000:
            return h._json({"ok": False, "error": "Keep the input under 100,000 characters."}, 400)
        if not self.demo and h._forwarded() is not None:
            return h._json({"ok": False, "error": "Running code is off: not available through public access."}, 403)
        if not self.run_slots.acquire(blocking=False):
            return h._json({"ok": False, "error": "Two programs are running already. Wait for one to finish."}, 429)
        t0 = time.time()
        try:
            if self.demo:   # nothing runs in the demo
                time.sleep(0.3)
                shown = ("\n[it was given input]" if stdin else "")
                return h._json({"ok": True, "rc": 0, "out": "(demo) the %s code was not run.%s\n42" % (lang, shown), "seconds": 0.3, "truncated": False})
            bridge = getattr(self.ctx, "bridge", None)
            owner = h._token() or "local"
            if bridge is None or not bridge.status(owner).get("connected"):
                return h._json({"ok": False, "error": "Connect your computer to run code (AI > Your computer)."}, 409)
            chat = str(body.get("chat") or "run-code")[:64]
            item = bridge.enqueue(owner, chat, {"kind": "run", "lang": self.RUNNERS[lang], "code": code, "stdin": stdin})
            if item is None:
                return h._json({"ok": False, "error": "Connect your computer to run code (AI > Your computer)."}, 409)
            result = bridge.wait(item, 170)
            if result is None:
                return h._json({"ok": False, "error": "Your computer did not reply in time. Start nodeyard-bridge and try again."}, 504)
            if result.get("cancelled"):
                return h._json({"ok": False, "error": "Code run cancelled."}, 409)
            try:
                rc = int(result.get("rc", -1))
                seconds = max(0.0, float(result.get("seconds", time.time() - t0)))
            except (TypeError, ValueError):
                return h._json({"ok": False, "error": "Your computer returned an invalid result."}, 502)
            out = str(result.get("out") or "")
            return h._json({"ok": True, "rc": rc, "out": out[:1000000], "seconds": round(seconds, 1), "truncated": bool(result.get("truncated"))})
        finally:
            self.run_slots.release()

    def reply(self, h, body):
        pr, _ = self.get(h, str(body.get("chat") or "")[:64], [], 0, create=False) if False else (self.procs.get(str(body.get("chat") or "")[:64]), None)
        if pr is None or pr.owner != (h._token() or "local"):
            return h._json({"ok": False, "error": "No such conversation."}, 404)
        pr.send({"type": "permission_reply", "id": str(body.get("id") or ""), "decision": "allow" if body.get("decision") == "allow" else "deny",
                 "scope": "session" if body.get("scope") == "session" else "once", "feedback": str(body.get("feedback") or "")[:300]})
        h._json({"ok": True})

    def inject(self, h, body):
        """Send now: a message for the answer being written. The model reads it before its next step and the page
        sees an injected event; if the answer ends first, the page sends it as the next message."""
        cid, text = str(body.get("chat") or "")[:64], str(body.get("text") or "")
        if not text.strip() or len(text) > 200000:
            return h._json({"ok": False, "error": "Send between 1 and 200,000 characters."}, 400)
        pr = self.procs.get(cid)
        if pr is None or pr.owner != (h._token() or "local") or not pr.alive or not pr.busy:
            return h._json({"ok": False, "error": "The AI isn't answering in this chat right now.", "idle": True}, 409)
        try:
            pr.send({"type": "inject", "id": str(body.get("id") or "")[:64], "text": text})
        except AgentError as e:
            return h._json({"ok": False, "error": str(e)}, 502)
        h._json({"ok": True})

    def stop(self, h, body):
        cid = str(body.get("chat") or "")[:64]
        owner = h._token() or "local"
        self._cancel_chat_jobs(owner, cid)
        pr = self.procs.get(cid)
        if pr is not None and pr.owner == owner:
            pr.send({"type": "interrupt"})
        h._json({"ok": True})

    def loaded(self, h):
        """Chats of this user that still hold a running AI helper (each one keeps memory and a slot)."""
        me = h._token() or "local"
        with self.lock:
            return sorted(cid for cid, pr in self.procs.items() if pr.owner == me and pr.alive)

    def reset(self, h, body):
        cid = str(body.get("chat") or "")[:64]
        owner = h._token() or "local"
        self._cancel_chat_jobs(owner, cid)
        with self.lock:
            pr = self.procs.get(cid)
            if pr is not None and pr.owner == owner:
                self.procs.pop(cid, None)
        if pr is not None and pr.owner == owner:
            pr.stop()
        if body.get("forget") is True:   # the chat was cleared or deleted: its work folder goes too
            shutil.rmtree(self.work_dir(owner, cid, create=False), ignore_errors=True)
        h._json({"ok": True})


class DemoProc:
    """A pretend agent for the demo and the tests: it searches, asks permission for code, and answers. Nothing leaves this computer."""

    def __init__(self, owner, signature, cut_off=None):
        self.owner, self.signature, self.cut_off = owner, signature, cut_off
        self.q = queue.Queue()
        self.busy = False
        self.last = time.time()
        self.started = False
        self.waiters = {}
        self.stopped = False
        self.inbox = queue.Queue()     # inject messages (Send now)

    @property
    def alive(self):
        return not self.stopped

    def stop(self):
        self.stopped = True

    def send(self, obj):
        self.last = time.time()
        t = obj.get("type")
        if t == "user":
            threading.Thread(target=self._turn, args=(obj.get("text", ""),), daemon=True).start()
        elif t == "permission_reply":
            w = self.waiters.get(obj.get("id"))
            if w:
                w.put(obj)
        elif t == "inject":
            self.inbox.put(obj)

    def emit(self, **ev):
        self.q.put(ev)

    def _turn(self, text):
        e = self.emit
        if self.cut_off and self.cut_off(text):
            e(type="error", text="Can't reach the model API at 10.42.2.76:8080 (timed out).")
            e(type="done", text="")
            return
        if "loop" in text.lower():
            return self._loop_demo()
        if "slow" in text.lower():
            return self._slow_demo(text)
        if getattr(self, "work", "") and "file" in text.lower():
            return self._file_demo()
        if "web" in plugins_in(self.signature):
            e(type="text", delta="I'll look that up. ")
            e(type="text_end")
            e(type="tool_use", id="t1", name="WebSearch", summary="WebSearch(%s)" % text[:40], input={"query": text[:80]}, depth=0)
            time.sleep(0.2)
            e(type="tool_result", id="t1", name="WebSearch", ok=True, summary="3 results (demo)", text="1. Demo result\n   https://example.com\n   nothing was searched", preview=["Demo result  example.com"], diff=None, depth=0)
        else:
            e(type="text", delta="(Web search is off, so this comes from what the model already knows.) ")
            e(type="text_end")
        if "python" in plugins_in(self.signature) and ("run" in text.lower() or "code" in text.lower() or "python" in text.lower()):
            rid = secrets.token_hex(4)
            w = queue.Queue()
            self.waiters[rid] = w
            e(type="permission", id=rid, tool="Python", summary="Python(print(6*7))", reason="it runs code", risk="", suggest="Python", command="print(6 * 7)", target=None, diff=None)
            r = w.get(timeout=120)
            if r.get("decision") == "allow":
                e(type="tool_use", id="t2", name="Python", summary="Python(print(6 * 7))", input={"code": "print(6 * 7)"}, depth=0)
                e(type="tool_result", id="t2", name="Python", ok=True, summary="Ran for 0.1s", text="42", preview=["42"], diff=None, depth=0)
            else:
                e(type="tool_result", id="t2", name="Python", ok=False, summary="Denied", text="Permission denied.", preview=[], diff=None, depth=0)
        e(type="text", delta="Here is the demo answer, built from what the tools found. With a real model this comes from your cluster.")
        e(type="text_end")
        e(type="usage", prompt=900, completion=40, tok_s=11.4, seconds=3.1, context={"used": 940, "window": 8192, "pct": 11}, read=900, cached=0)
        e(type="done", text="demo")


    def _loop_demo(self):
        """What a model stuck in a loop looks like: the same two calls each step, answered from memory, then refused,
        then the answer is stopped (yardcode's loopguard.py does this for a real model)."""
        e = self.emit
        e(type="text", delta="I'll work out the offset and update the task list.")
        e(type="text_end")
        e(type="todos", items=[{"content": "Read the file", "status": "completed", "activeForm": "Reading the file"},
                               {"content": "Work out the offset", "status": "completed", "activeForm": "Working out the offset"}])
        steps = [(("2708", True, "0b1010100101 << 2 = 2708  (hex 0xa94, binary 0b101010010100)"), ("2 of 2 done", True, "Todos updated (2 of 2 done).")),
                 (("Same result as before", True, "(Same call as earlier in this answer, so it wasn't run again.)"), ("Unchanged", True, "The task list is unchanged.")),
                 (("Repeated call, not run", False, "Not run: you have made this exact Calculator call 3 times already."), ("Repeated call, not run", False, "Not run: you have made this exact TodoWrite call 2 times already.")),
                 (("Repeated call, not run", False, "Not run: you have made this exact Calculator call 4 times already."), ("Repeated call, not run", False, "Not run: you have made this exact TodoWrite call 3 times already."))]
        for n, (calc, todo) in enumerate(steps):
            e(type="gen", n=24)        # the tokens of the two tool calls being written
            e(type="usage", prompt=900 + 60 * n, completion=24, tok_s=12.0, seconds=2.0, context={"used": 940 + 60 * n, "window": 8192, "pct": 12},
              read=900 if n == 0 else 60, cached=0 if n == 0 else 840 + 60 * n)
            for name, summary, (res, ok, out) in (("Calculator", "Calculator(0b1010100101 << 2)", calc), ("TodoWrite", "TodoWrite(2 items)", todo)):
                cid = "loop%d%s" % (n, name[0])
                e(type="tool_use", id=cid, name=name, summary=summary, input={}, depth=0)
                time.sleep(0.05)
                e(type="tool_result", id=cid, name=name, ok=ok, summary=res, text=out, preview=[], diff=None, depth=0)
        e(type="warn", stop="loop", text="Stopped: the AI kept repeating the same steps (Calculator \u00d74, TodoWrite \u00d74) and wasn't getting anywhere. "
                                         "Try asking in other words, or say \"continue\" to let it try again.")
        e(type="done", text="")


    def _file_demo(self):
        """Writes a small file in the chat's work folder (as yardcode --workspace does) and fixes a bug in it."""
        e = self.emit
        path = os.path.join(self.work, "app.js")
        with open(path, "w") as f:
            f.write("function total(xs) {\n  let t = 0;\n  for (let i = 0; i <= xs.length; i++) t += xs[i];\n  return t;\n}\n")
        e(type="tool_use", id="w1", name="Write", summary="Write(app.js)", input={"path": "app.js"}, depth=0)
        e(type="tool_result", id="w1", name="Write", ok=True, summary="Created app.js (5 lines)", text="Created app.js (5 lines).", preview=[], diff=None, depth=0, file="app.js")
        with open(path, "w") as f:
            f.write("function total(xs) {\n  let t = 0;\n  for (let i = 0; i < xs.length; i++) t += xs[i];\n  return t;\n}\n")
        e(type="tool_use", id="w2", name="Edit", summary="Edit(app.js)", input={"path": "app.js"}, depth=0)
        e(type="tool_result", id="w2", name="Edit", ok=True, summary="Updated app.js with 1 addition and 1 removal", text="Edited app.js (1 replacement).",
          preview=[], diff={"lines": ["-  for (let i = 0; i <= xs.length; i++) t += xs[i];", "+  for (let i = 0; i < xs.length; i++) t += xs[i];"], "adds": 1, "dels": 1}, depth=0, file="app.js")
        e(type="text", delta="I wrote `app.js` and fixed the off-by-one bug: the loop now stops at `i < xs.length`.")
        e(type="text_end")
        e(type="usage", prompt=700, completion=40, tok_s=9.0, seconds=4.0, context={"used": 740, "window": 8192, "pct": 9}, read=700, cached=0)
        e(type="done", text="demo")

    def _slow_demo(self, text):
        """A few slow steps, so a message can be queued or sent now while it works (what yardcode's Agent.add_message does)."""
        e = self.emit
        while not self.inbox.empty():
            self.inbox.get_nowait()
        e(type="text", delta="I'll check a few pages first.")
        e(type="text_end")
        heard = []
        for n in range(4):
            while not self.inbox.empty():
                m = self.inbox.get_nowait()
                heard.append(m.get("text", ""))
                e(type="injected", id=m.get("id", ""), text=m.get("text", ""))
                e(type="text", delta="Got it, I'll take that into account.")
                e(type="text_end")
            cid = "slow%d" % n
            e(type="tool_use", id=cid, name="WebFetch", summary="WebFetch(example.com/page%d)" % (n + 1), input={}, depth=0)
            time.sleep(1.5)
            if self.stopped:
                return
            e(type="tool_result", id=cid, name="WebFetch", ok=True, summary="2 KB (demo)", text="demo page", preview=[], diff=None, depth=0)
        e(type="text", delta="Done. " + ("You also said: " + "; ".join(heard) if heard else "Nothing else came in while I worked."))
        e(type="text_end")
        e(type="usage", prompt=900, completion=60, tok_s=10.0, seconds=6.0, context={"used": 960, "window": 8192, "pct": 12}, read=900, cached=0)
        e(type="done", text="demo")


def plugins_in(signature):
    return signature.split("|")[0].split(",")


def register(ctx, args):
    if getattr(ctx, "ai", None) is None:
        return
    ag = Agents(ctx, args)
    ctx.agents_api = ag

    def plugins(h, q):
        h._json({"ok": True, "plugins": ag.listing(h)})

    ctx.get_routes["/api/ai/plugins"] = plugins
    ctx.get_routes["/api/ai/agent/loaded"] = lambda h, q: h._json({"ok": True, "chats": ag.loaded(h), "max": MAX_PROCS})
    ctx.get_routes["/api/ai/agent/file"] = ag.file

    def permissions(h, body):
        try:
            h._json(dict(ag.set_perm_mode(h, body) if body is not None else ag.perm_view(h), ok=True))
        except AgentError as e:
            h._json({"ok": False, "error": str(e)}, e.code)
    ctx.get_routes["/api/ai/permissions"] = lambda h, q: permissions(h, None)
    ctx.post_routes["/api/ai/permissions"] = permissions
    ctx.post_routes.update({"/api/ai/run-code": ag.run_code, "/api/ai/agent": ag.run, "/api/ai/agent/reply": ag.reply, "/api/ai/agent/inject": ag.inject, "/api/ai/agent/stop": ag.stop, "/api/ai/agent/reset": ag.reset})
    ctx.post_limits["/api/ai/agent"] = 400000
    ctx.post_limits["/api/ai/agent/inject"] = 400000
