#!/usr/bin/env python3
"""nodeyard-bridge: lets the nodeyard dashboard's AI use THIS computer, inside one folder you pick.

It connects out to your dashboard (no open port here), waits for jobs (read a file, run a command, ...),
does them in the folder and sends back the result. Python 3.8+, standard library only. macOS, Linux, Windows.

First time (get the code from AI > Your computer > Pair this computer):
    python3 nodeyard-bridge.py --url https://NAME.ts.net --code ABCD2345 --folder ~/nodeyard-work
After that:
    python3 nodeyard-bridge.py
Options: --ask (confirm every change or command here), --no-exec (no Bash / Python / run), --forget (unpair).

Files stay inside the folder: paths outside it are refused. Bash and Python start in the folder, but a command can
reach the rest of the computer like any program you run, so use --ask or --no-exec if you want to check them.
"""
import argparse
import ast
import fnmatch
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "1"
OUT_LIMIT = 20000
POLL_TIMEOUT = 40
MAX_JOBS = 4
TEXT_LIMIT = 2 * 1024 * 1024
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".tox", "dist", "build", ".idea"}
TYPE_EXT = {"py": (".py",), "js": (".js", ".mjs", ".cjs", ".jsx"), "ts": (".ts", ".tsx"), "go": (".go",), "rust": (".rs",),
            "java": (".java",), "c": (".c", ".h", ".cc", ".cpp", ".hpp"), "md": (".md",), "json": (".json",),
            "yaml": (".yaml", ".yml"), "sh": (".sh", ".bash")}
CHANGES = {"Write", "Edit", "MultiEdit", "Bash", "Python"}
EXEC = {"Bash", "Python"}


class ToolError(Exception):
    pass


def cap(text, limit=OUT_LIMIT):
    """(text, cut?) with the middle left out when it is too long."""
    if len(text) <= limit:
        return text, False
    head, tail = limit * 3 // 5, limit * 3 // 10
    return text[:head] + "\n... [%d characters left out] ...\n" % (len(text) - head - tail) + text[-tail:], True


# ---- the folder --------------------------------------------------------------------------------------------

class Folder:
    def __init__(self, root):
        self.root = os.path.realpath(os.path.abspath(os.path.expanduser(root)))

    def path(self, p, default="."):
        """The real path of P inside the folder, or ToolError."""
        p = str(p if p not in (None, "") else default)
        if p.startswith("~"):
            raise ToolError("Use a path inside the work folder (%s), not ~." % self.root)
        full = p if os.path.isabs(p) else os.path.join(self.root, p)
        real = os.path.realpath(full)
        if real != self.root and not real.startswith(self.root.rstrip(os.sep) + os.sep):
            raise ToolError("%s is outside the work folder (%s). Only files in that folder can be used." % (p, self.root))
        return real

    def show(self, real):
        rel = os.path.relpath(real, self.root)
        return "." if rel == "." else rel.replace(os.sep, "/")


# ---- tools (same arguments and much the same output as yardcode's own) -------------------------------------

def read_text(path):
    with open(path, "rb") as f:
        data = f.read(TEXT_LIMIT + 1)
    if b"\0" in data[:8192]:
        raise ToolError("%s looks like a binary file." % os.path.basename(path))
    return data[:TEXT_LIMIT].decode("utf-8", "replace"), len(data) > TEXT_LIMIT


def t_read(f, a):
    path = f.path(a.get("path", a.get("file_path")), default="")
    if os.path.isdir(path):
        raise ToolError("%s is a directory. Use LS to list it." % f.show(path))
    if not os.path.exists(path):
        raise ToolError("No such file: %s." % f.show(path))
    text, big = read_text(path)
    lines = text.split("\n")
    total = len(lines) - (1 if lines and lines[-1] == "" else 0)
    if total == 0:
        return "(the file is empty)", "Read 0 lines"
    offset = max(1, int(a.get("offset") or 1))
    limit = max(1, min(int(a.get("limit") or 2000), 4000))
    chunk = [l if len(l) <= 2000 else l[:2000] + " ...[line cut]" for l in lines[offset - 1:min(total, offset - 1 + limit)]]
    out = "\n".join("%6d\t%s" % (i, l.rstrip("\r")) for i, l in enumerate(chunk, offset))
    more = offset - 1 + len(chunk) < total
    if more:
        out += "\n\n[showing lines %d-%d of %d; use offset=%d to continue]" % (offset, offset + len(chunk) - 1, total, offset + len(chunk))
    if big:
        out += "\n[the file is larger than 2 MB; only the start was loaded]"
    return out, "Read %d line%s" % (len(chunk), "" if len(chunk) == 1 else "s")


def t_write(f, a):
    if "content" not in a:
        raise ToolError("Missing required argument: content")
    path = f.path(a.get("path", a.get("file_path")), default="")
    if os.path.isdir(path):
        raise ToolError("%s is a directory." % f.show(path))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    existed = os.path.exists(path)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(str(a["content"]))
    n = str(a["content"]).count("\n") + (0 if str(a["content"]).endswith("\n") or not a["content"] else 1)
    return "%s %s (%d lines)." % ("Overwrote" if existed else "Created", f.show(path), n), ("Wrote %d lines" % n)


def _replace(text, old, new, replace_all, name):
    if old == "":
        raise ToolError("old_string is empty.")
    if old == new:
        raise ToolError("old_string and new_string are the same.")
    n = text.count(old)
    if n == 0:
        raise ToolError("old_string isn't in %s. Read the file again and copy the text exactly." % name)
    if n > 1 and not replace_all:
        raise ToolError("old_string is in %s %d times. Add more of the text around it, or set replace_all." % (name, n))
    return text.replace(old, new) if replace_all else text.replace(old, new, 1), (n if replace_all else 1)


def _edit(f, a, edits):
    path = f.path(a.get("path", a.get("file_path")), default="")
    if not os.path.isfile(path):
        raise ToolError("No such file: %s." % f.show(path))
    text, big = read_text(path)
    if big:
        raise ToolError("%s is too big to edit here." % f.show(path))
    total = 0
    for e in edits:
        text, n = _replace(text, str(e.get("old_string", "")), str(e.get("new_string", "")), bool(e.get("replace_all")), f.show(path))
        total += n
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
    return "Edited %s (%d replacement%s)." % (f.show(path), total, "" if total == 1 else "s"), "Edited %s" % f.show(path)


def t_edit(f, a):
    return _edit(f, a, [a])


def t_multiedit(f, a):
    edits = a.get("edits")
    if not isinstance(edits, list) or not edits:
        raise ToolError("edits must be a list of {old_string, new_string}.")
    return _edit(f, a, edits)


def t_ls(f, a):
    root = f.path(a.get("path"))
    if not os.path.isdir(root):
        raise ToolError("%s isn't a directory." % f.show(root))
    ignore = [str(x) for x in (a.get("ignore") or [])]
    out, count = [], [0]

    def walk(d, depth):
        try:
            names = sorted(os.listdir(d))
        except OSError as e:
            out.append("  " * depth + "(can't open: %s)" % e.strerror)
            return
        for n in names:
            if n in SKIP_DIRS or any(fnmatch.fnmatch(n, g) for g in ignore):
                continue
            p = os.path.join(d, n)
            count[0] += 1
            if count[0] > 500:
                return
            if os.path.isdir(p):
                out.append("  " * depth + n + "/")
                if depth < 1:
                    walk(p, depth + 1)
            else:
                out.append("  " * depth + n)
    walk(root, 0)
    head = f.show(root) + "/"
    return (head + "\n" + "\n".join(out)) if out else head + "\n(empty)", "Listed %d entries" % count[0]


def _files(root):
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS and not os.path.islink(os.path.join(d, x))]
        for n in files:
            yield os.path.join(d, n)


def _glob_rx(pat):
    out, i = "", 0
    while i < len(pat):
        c = pat[i]
        if pat.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
            continue
        if pat.startswith("**", i):
            out += ".*"
            i += 2
            continue
        if c == "*":
            out += "[^/]*"
        elif c == "?":
            out += "[^/]"
        elif c == "{" and "}" in pat[i:]:
            j = pat.index("}", i)
            out += "(?:" + "|".join(re.escape(x) for x in pat[i + 1:j].split(",")) + ")"
            i = j
        else:
            out += re.escape(c)
        i += 1
    return re.compile(out + r"\Z")


def t_glob(f, a):
    pat = str(a.get("pattern") or "")
    if not pat:
        raise ToolError("Missing required argument: pattern")
    root = f.path(a.get("path"))
    rx = _glob_rx(pat if "/" in pat else "**/" + pat)
    hits = []
    for p in _files(root):
        if rx.match(os.path.relpath(p, root).replace(os.sep, "/")):
            try:
                hits.append((os.path.getmtime(p), p))
            except OSError:
                pass
    hits.sort(reverse=True)
    shown = [f.show(p) for _, p in hits[:200]]
    if not shown:
        return "No files match %s." % pat, "0 files"
    more = "\n[%d more]" % (len(hits) - 200) if len(hits) > 200 else ""
    return "\n".join(shown) + more, "%d file%s" % (len(hits), "" if len(hits) == 1 else "s")


def t_grep(f, a):
    pat = str(a.get("pattern") or "")
    if not pat:
        raise ToolError("Missing required argument: pattern")
    root = f.path(a.get("path"))
    mode = a.get("output_mode") or "content"
    try:
        rx = re.compile(pat, (re.I if a.get("-i") else 0) | re.M)
    except re.error as e:
        raise ToolError("Bad regular expression: %s" % e)
    around = int(a.get("-C") or 0)
    limit = int(a.get("head_limit") or 200)
    gl = a.get("glob")
    exts = TYPE_EXT.get(a.get("type") or "")
    paths = [root] if os.path.isfile(root) else _files(root)
    out, nfiles = [], 0
    for p in paths:
        if gl and not fnmatch.fnmatch(os.path.basename(p), gl) and not fnmatch.fnmatch(os.path.relpath(p, root), gl):
            continue
        if exts and not p.endswith(exts):
            continue
        try:
            text, _ = read_text(p)
        except (ToolError, OSError):
            continue
        lines = text.split("\n")
        hit = [i for i, l in enumerate(lines) if rx.search(l)]
        if not hit:
            continue
        nfiles += 1
        shown = f.show(p)
        if mode == "files_with_matches":
            out.append(shown)
        elif mode == "count":
            out.append("%s:%d" % (shown, len(hit)))
        else:
            keep = sorted({j for i in hit for j in range(max(0, i - around), min(len(lines), i + around + 1))})
            for j in keep:
                out.append("%s:%d%s%s" % (shown, j + 1, ":" if j in hit else "-", lines[j][:300]))
        if len(out) >= limit:
            break
    if not out:
        return "No matches for %s." % pat, "0 matches"
    cut = len(out) > limit
    out = out[:limit]
    return "\n".join(out) + ("\n[stopped at %d lines; use head_limit for more]" % limit if cut else ""), "%d file%s" % (nfiles, "" if nfiles == 1 else "s")


def _shell():
    if os.name == "nt" and not shutil.which("bash"):
        return lambda cmd: ["cmd", "/c", cmd]
    return lambda cmd: [shutil.which("bash") or "/bin/sh", "-c", cmd]


def run_proc(argv, cwd, timeout, stdin=""):
    """(rc, output, seconds, timed_out)."""
    t0 = time.time()
    env = dict(os.environ, PYTHONUNBUFFERED="1", NO_COLOR="1")
    try:
        p = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    except OSError as e:
        raise ToolError("Couldn't start %s: %s" % (argv[0], e))
    try:
        out, _ = p.communicate((stdin or "").encode(), timeout=timeout)
        timed = False
    except subprocess.TimeoutExpired:
        p.kill()
        out, _ = p.communicate()
        timed = True
    return p.returncode, out.decode("utf-8", "replace"), round(time.time() - t0, 1), timed


def t_bash(f, a):
    cmd = str(a.get("command") or "")
    if not cmd.strip():
        raise ToolError("Missing required argument: command")
    if a.get("run_in_background"):
        raise ToolError("Background commands aren't available on the bridge. Run it in the foreground with a timeout.")
    timeout = max(1, min(int(a.get("timeout") or 120), 900))
    rc, out, secs, timed = run_proc(_shell()(cmd), f.root, timeout)
    text, _ = cap(out.rstrip("\n"))
    if timed:
        text += "\n[stopped after %d s]" % timeout
    elif rc != 0:
        text += "\n[exit code %d]" % rc
    return (text or "(no output)"), rc != 0 or timed, "Ran in %.1f s%s" % (secs, " · exit code %d" % rc if rc and not timed else "")


# The AI's Python tool: runs the code it writes, in a child process started in the work folder. exec/eval are the point of
# it (like a notebook); the user chose to run the bridge, and --ask / --no-exec are there to check or stop it.
WORKER = r'''
import ast, contextlib, io, json, sys, traceback
g = {"__name__": "__main__"}
for line in sys.stdin:
    code = json.loads(line)["code"]
    buf = io.StringIO()
    ok = True
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        try:
            tree = ast.parse(code, "<ai>", "exec")
            last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
            exec(compile(tree, "<ai>", "exec"), g)
            if last is not None:
                v = eval(compile(ast.Expression(last.value), "<ai>", "eval"), g)
                if v is not None:
                    print(repr(v))
        except BaseException:
            ok = False
            traceback.print_exc()
    sys.__stdout__.write(json.dumps({"out": buf.getvalue(), "ok": ok}) + "\n")
    sys.__stdout__.flush()
'''


class PythonWorker:
    """One interpreter kept between calls, like a notebook. Restarted (state lost) after a timeout."""

    def __init__(self, cwd):
        self.cwd = cwd
        self.p = None
        self.lock = threading.Lock()

    def _start(self):
        self.p = subprocess.Popen([sys.executable, "-u", "-c", WORKER], cwd=self.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, env=dict(os.environ, PYTHONUNBUFFERED="1"))
        self.q = queue.Queue()
        out = self.p.stdout
        threading.Thread(target=lambda: [self.q.put(l) for l in out] + [self.q.put(None)], daemon=True).start()

    def run(self, code, timeout):
        with self.lock:
            if self.p is None or self.p.poll() is not None:
                self._start()
            self.p.stdin.write(json.dumps({"code": code}) + "\n")
            self.p.stdin.flush()
            try:
                line = self.q.get(timeout=timeout)
            except queue.Empty:
                self.p.kill()
                self.p = None
                return "[stopped after %d s; the interpreter was restarted, so earlier variables are gone]" % timeout, False
            if line is None:
                self.p = None
                return "[the interpreter stopped; earlier variables are gone]", False
            r = json.loads(line)
            return r["out"], r["ok"]


def t_python(f, a, worker):
    code = str(a.get("code") or "")
    if not code.strip():
        raise ToolError("Missing required argument: code")
    timeout = max(1, min(int(a.get("timeout") or 60), 600))
    out, ok = worker.run(code, timeout)
    text, _ = cap(out.rstrip("\n"))
    return text or "(no output)", not ok, "Ran Python" if ok else "Python error"


RUNNERS = {"python": lambda code: [sys.executable, "-c", code], "bash": lambda code: _shell()(code), "javascript": lambda code: ["node", "-e", code]}


def run_job(f, job):
    lang = job.get("lang")
    if lang not in RUNNERS:
        return {"rc": 127, "out": "I can run python, bash and javascript.", "seconds": 0, "truncated": False}
    if lang == "javascript" and not shutil.which("node"):
        return {"rc": 127, "out": "Node.js isn't installed on this computer.", "seconds": 0, "truncated": False}
    rc, out, secs, timed = run_proc(RUNNERS[lang](str(job.get("code") or "")), f.root, 30, str(job.get("stdin") or ""))
    text, cut = cap(out)
    if timed:
        text += "\n[stopped after 30 s]"
    return {"rc": rc if not timed else 124, "out": text, "seconds": secs, "truncated": cut}


TOOLS = {"Read": t_read, "Write": t_write, "Edit": t_edit, "MultiEdit": t_multiedit, "LS": t_ls, "Glob": t_glob, "Grep": t_grep, "Bash": t_bash}


def do_tool(f, name, args, worker=None, allow_exec=True):
    """{"output", "is_error", "summary"} for one tool call."""
    args = args if isinstance(args, dict) else {}
    try:
        if name in EXEC and not allow_exec:
            raise ToolError("Running commands is turned off on this computer (nodeyard-bridge --no-exec).")
        if name == "Python":
            out, err, summary = t_python(f, args, worker or PythonWorker(f.root))
        elif name == "Bash":
            out, err, summary = t_bash(f, args)
        elif name in TOOLS:
            out, summary = TOOLS[name](f, args)
            err = False
        else:
            raise ToolError("The bridge can't do %s." % name)
    except ToolError as e:
        return {"output": str(e), "is_error": True, "summary": "Failed"}
    except (OSError, ValueError, TypeError) as e:
        return {"output": "%s: %s" % (type(e).__name__, e), "is_error": True, "summary": "Failed"}
    out, _ = cap(out)
    return {"output": out, "is_error": bool(err), "summary": summary}


# ---- talking to the dashboard ------------------------------------------------------------------------------

def config_path(url):
    host = urllib.parse.urlsplit(url).netloc.replace(":", "_") or "dashboard"
    base = os.environ.get("APPDATA") if os.name == "nt" else os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return os.path.join(base or os.path.expanduser("~"), "nodeyard-bridge", host + ".json")


def last_config():
    d = os.path.dirname(config_path("http://x"))
    try:
        files = [os.path.join(d, n) for n in os.listdir(d) if n.endswith(".json")]
    except OSError:
        return None
    if not files:
        return None
    files.sort(key=os.path.getmtime, reverse=True)
    with open(files[0]) as fh:
        return json.load(fh)


def save_config(cfg):
    p = config_path(cfg["url"])
    os.makedirs(os.path.dirname(p), exist_ok=True)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(cfg, fh, indent=1)
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass


class Api:
    def __init__(self, url, token=""):
        self.url = url.rstrip("/")
        self.token = token

    def call(self, method, path, body=None, timeout=30):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method)
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", "nodeyard-bridge/" + VERSION)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if self.token:
            req.add_header("Authorization", "Bearer " + self.token)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"{}")
            except ValueError:
                return e.code, {}
            finally:
                e.close()


def log(msg):
    print(time.strftime("%H:%M:%S ") + msg, flush=True)


def describe(job):
    if job.get("kind") == "run":
        return "run %s (%d chars)" % (job.get("lang"), len(str(job.get("code") or "")))
    a = job.get("input") or {}
    what = a.get("command") or a.get("path") or a.get("file_path") or a.get("pattern") or (str(a.get("code") or "")[:60])
    return "%s %s" % (job.get("name"), str(what or "")[:100].replace("\n", " "))


def confirm(job, lock):
    with lock:
        detail = (job.get("input") or {}).get("command") or (job.get("input") or {}).get("code") or job.get("code") or ""
        if detail:
            print("-----\n" + str(detail)[:2000] + "\n-----")
        try:
            return input("Allow %s? [y/N] " % describe(job)).strip().lower() in ("y", "yes")
        except EOFError:
            return False


def handle(api, f, job, worker, opts, ask_lock):
    jid = job.get("id")
    log("-> " + describe(job))
    kind = job.get("kind")
    risky = kind == "run" or job.get("name") in CHANGES
    if opts.ask and risky and not confirm(job, ask_lock):
        res = {"output": "The user said no on their computer.", "is_error": True, "summary": "Denied"}
        if kind == "run":
            res = {"rc": 126, "out": "The user said no on their computer.", "seconds": 0, "truncated": False}
    elif kind == "run":
        res = run_job(f, job) if not opts.no_exec else {"rc": 126, "out": "Running code is turned off on this computer.", "seconds": 0, "truncated": False}
    else:
        res = do_tool(f, job.get("name"), job.get("input"), worker, allow_exec=not opts.no_exec)
    res["id"] = jid
    for _ in range(3):
        try:
            api.call("POST", "/api/ai/bridge/result", res)
            break
        except (OSError, ValueError):
            time.sleep(2)
    log("<- %s %s" % ("error" if res.get("is_error") or res.get("rc") else "ok", res.get("summary", "")))


def pair(url, code, folder, name):
    st, r = Api(url).call("POST", "/api/ai/bridge/claim", {"code": code.strip().upper(), "name": name, "folder": folder})
    if st != 200 or not r.get("token"):
        sys.exit("Pairing failed: %s" % (r.get("error") or "HTTP %d" % st))
    return r["token"]


def main(argv=None):
    ap = argparse.ArgumentParser(description="Let the nodeyard dashboard's AI use this computer, inside one folder.")
    ap.add_argument("--url", help="your dashboard, e.g. https://NAME.ts.net")
    ap.add_argument("--code", help="pairing code from AI > Your computer")
    ap.add_argument("--folder", help="the only folder the AI may use (default ~/nodeyard-work)")
    ap.add_argument("--name", default=socket.gethostname(), help="how this computer shows on the dashboard")
    ap.add_argument("--ask", action="store_true", help="ask here before every change, command or code run")
    ap.add_argument("--no-exec", action="store_true", help="never run commands or code (files only)")
    ap.add_argument("--forget", action="store_true", help="forget the saved pairing and stop")
    opts = ap.parse_args(argv)

    cfg = None
    if opts.url:
        try:
            with open(config_path(opts.url)) as fh:
                cfg = json.load(fh)
        except (OSError, ValueError):
            cfg = None
    else:
        cfg = last_config()
    if opts.forget:
        if cfg:
            os.unlink(config_path(cfg["url"]))
            print("Forgotten. Also press Forget on the dashboard.")
        return 0
    url = (opts.url or (cfg or {}).get("url") or "").rstrip("/")
    if not url:
        ap.error("give --url (and --code the first time)")
    if not re.match(r"^https?://", url):
        url = "https://" + url
    folder = os.path.realpath(os.path.expanduser(opts.folder or (cfg or {}).get("folder") or "~/nodeyard-work"))
    os.makedirs(folder, exist_ok=True)
    if opts.code:
        token = pair(url, opts.code, folder, opts.name)
        cfg = {"url": url, "token": token, "folder": folder, "name": opts.name}
        save_config(cfg)
        log("Paired with %s." % url)
    elif not cfg or not cfg.get("token"):
        sys.exit("Not paired yet. On the dashboard open AI > Your computer > Pair this computer, then run with --code.")
    elif opts.folder and folder != cfg.get("folder"):
        cfg["folder"] = folder
        save_config(cfg)
    f = Folder(folder)
    api = Api(url, cfg["token"])
    worker = PythonWorker(f.root)
    ask_lock = threading.Lock()
    slots = threading.Semaphore(1 if opts.ask else MAX_JOBS)
    log("Working in %s. Waiting for the AI (Ctrl+C to stop)." % f.root)
    wait = 1
    while True:
        try:
            st, r = api.call("GET", "/api/ai/bridge/poll", timeout=POLL_TIMEOUT)
        except (OSError, ValueError) as e:
            log("Can't reach the dashboard (%s). Trying again in %d s." % (getattr(e, "reason", e), wait))
            time.sleep(wait)
            wait = min(wait * 2, 30)
            continue
        if st == 401:
            sys.exit("The dashboard doesn't know this computer any more. Pair it again (AI > Your computer).")
        if st != 200:
            log("The dashboard said %d. Trying again in %d s." % (st, wait))
            time.sleep(wait)
            wait = min(wait * 2, 30)
            continue
        wait = 1
        job = r.get("job")
        if not job:
            continue
        slots.acquire()

        def go(job=job):
            try:
                handle(api, f, job, worker, opts, ask_lock)
            finally:
                slots.release()
        threading.Thread(target=go, daemon=True).start()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print()
