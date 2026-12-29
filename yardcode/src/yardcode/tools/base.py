"""What every tool is: a name, a description the model reads, a JSON schema for its arguments, and a run()."""
import json
import os

from .. import util


class ToolError(Exception):
    """The tool couldn't do it; the message goes back to the model so it can try something else."""


class Result:
    def __init__(self, text="", error=False, summary="", preview=None, diff=None, meta=None):
        self.text = text            # what the model sees
        self.error = error
        self.summary = summary      # one line for the screen ("Read 120 lines")
        self.preview = preview or []  # a few lines of output for the screen
        self.diff = diff            # (lines, adds, dels) for edits
        self.meta = meta or {}


class Context:
    """What tools may touch: the working directory, what has been read, background shells, the todo list..."""

    def __init__(self, settings, cwd=None, frontend=None):
        self.settings = settings
        self.cwd = os.path.abspath(cwd or os.getcwd())
        self.frontend = frontend
        self.read_state = {}        # path -> mtime when the model last read it (edits need a fresh read)
        self.pasted = {}            # path -> mtime of a file whose whole text is in the user's message (no need to read it)
        self.pastes = {}            # path -> that text, until it is taken out of the conversation to make room
        self.shells = {}            # background shells
        self.todos = []
        self.checkpoint = None      # set by the session: callable(path) saving a file's old content before it changes
        self.extra_dirs = [os.path.abspath(os.path.expanduser(d)) for d in settings.get("additional_dirs", []) or []]
        self.python = None          # the persistent Python worker
        self.agent = None           # the running Agent (the Task tool starts sub-agents through it)
        self.plan_mode_exit = None
        self.modelapi = None
        self.depth = 0              # 0 = the main agent, 1+ = a sub-agent
        self.abort = None           # threading.Event set when the user interrupts
        # A work folder (--workspace, the dashboard's chats): every file path lands inside it, whatever the model writes.
        self.workspace, self.workspace_names = None, []
        ws = settings.get("workspace")
        if ws:
            ws = os.path.abspath(os.path.expanduser(str(ws)))
            os.makedirs(ws, mode=0o700, exist_ok=True)
            self.workspace = os.path.realpath(ws)
            self.workspace_names = sorted({ws, self.workspace}, key=len, reverse=True)

    def resolve(self, path):
        if self.workspace:
            return self.in_workspace(path)
        path = os.path.expanduser(str(path or ""))
        if not os.path.isabs(path):
            path = os.path.join(self.cwd, path)
        return os.path.normpath(path)

    # Where models put scratch files on other machines: those paths mean the work folder here.
    SCRATCH_ROOTS = ("/tmp", "/private/tmp", "/var/tmp", "/mnt/data", "/workspace", "/home/user")

    def in_workspace(self, path):
        """PATH as a file in the work folder: file:// is dropped, /tmp/x, ~/x and the folder's own path all map to it,
        any other absolute path is taken as a name inside it, and .. can't climb out. Never raises: a bad path just
        names a file that isn't there."""
        p = str(path or "").strip()
        if p[:7].lower() == "file://":
            p = p[7:]
            if p[:1] != "/":            # file://host/path
                p = "/" + p.split("/", 1)[-1] if "/" in p else ""
        if p == "~" or p.startswith("~/"):
            p = p[2:]
        elif p.startswith("~"):         # ~user/x
            p = p[1:].split("/", 1)[-1] if "/" in p else ""
        elif os.path.isabs(p):
            n = os.path.normpath(p)
            for root in self.workspace_names + [os.path.realpath(self.cwd), os.path.expanduser("~")] + list(self.SCRATCH_ROOTS):
                root = root.rstrip("/")
                if root and (n == root or n.startswith(root + "/")):
                    n = n[len(root):]
                    break
            p = n
        rel = os.path.normpath("/" + p).lstrip("/")
        return self.workspace if rel in ("", ".") else os.path.join(self.workspace, rel)

    def in_work_folder(self, path):
        """True when PATH really is in the work folder (links followed)."""
        if not self.workspace:
            return False
        p = os.path.realpath(path)
        return p == self.workspace or p.startswith(self.workspace + os.sep)

    WORK_FILE_MAX = 1000000      # one file
    WORK_TOTAL_MAX = 20000000    # the whole folder
    WORK_FILES_MAX = 200

    def check_room(self, path, new_text):
        """Before a write in the work folder: refuse files and folders that grow too big (a model in a loop could fill the disk)."""
        if not self.workspace:
            return
        size = len(new_text.encode("utf-8", "replace"))
        if size > self.WORK_FILE_MAX:
            raise ToolError("That file would be %s; files in the work folder can be up to %s. Make it smaller or split it."
                            % (util.human_bytes(size), util.human_bytes(self.WORK_FILE_MAX)))
        total, count, target = 0, 0, os.path.realpath(path)
        for root, _dirs, files in os.walk(self.workspace):
            for f in files:
                fp = os.path.join(root, f)
                if fp == target:
                    continue
                try:
                    total += os.lstat(fp).st_size
                except OSError:
                    continue
                count += 1
        if total + size > self.WORK_TOTAL_MAX:
            raise ToolError("The work folder is full (%s of %s). Ask the user to start a new chat, or overwrite a file you don't need."
                            % (util.human_bytes(total), util.human_bytes(self.WORK_TOTAL_MAX)))
        if count >= self.WORK_FILES_MAX and not os.path.exists(path):
            raise ToolError("The work folder already has %d files, the most it holds. Overwrite one you don't need." % count)

    def inside(self, path):
        """True when PATH is in the working directory or an added directory."""
        p = os.path.realpath(path)
        for root in [self.cwd] + self.extra_dirs + ([self.workspace] if self.workspace else []):
            r = os.path.realpath(root)
            if p == r or p.startswith(r + os.sep):
                return True
        return False

    def interrupted(self):
        return bool(self.abort is not None and self.abort.is_set())

    def limit(self):
        return int(self.settings.get("tool_output_limit", 16000) or 16000)


def slim(node, limit=52):
    """The schema without long parameter descriptions: every token here is paid on every request, and small models read short hints fine."""
    if isinstance(node, dict):
        out = {}
        for k, v in node.items():
            if k == "description" and isinstance(v, str):
                if len(v) > limit:
                    v = v.split(". ")[0].split(" (")[0]
                    if len(v) > limit:
                        continue
                out[k] = v
            else:
                out[k] = slim(v, limit)
        return out
    if isinstance(node, list):
        return [slim(x, limit) for x in node]
    return node


class Tool:
    name = ""
    description = ""
    parameters = {"type": "object", "properties": {}}
    kind = "read"          # read | edit | exec | net | other (what it may do, for permissions)
    read_only = True       # allowed in plan mode and for read-only sub-agents
    enabled = True

    def schema(self):
        return {"type": "function", "function": {"name": self.name, "description": self.description, "parameters": slim(self.parameters)}}

    def specifier(self, args, ctx):
        """What a permission rule is matched against (a command, a path, a domain), or None."""
        return None

    def summary(self, args, ctx):
        s = self.specifier(args, ctx)
        s = util.shorten_path(s, ctx.cwd) if (s and self.kind in ("read", "edit") and os.path.isabs(str(s))) else s
        s = (s or "")
        s = s.replace("\n", " ")
        if len(s) > 100:
            s = s[:97] + "..."
        return "%s(%s)" % (self.name, s)

    def preview_diff(self, args, ctx):
        """For edits: (diff lines, adds, dels) shown when asking permission. None when there is no diff."""
        return None

    def run(self, args, ctx):  # pragma: no cover - overridden
        raise NotImplementedError


def need(args, key, typ=str, default=None):
    v = args.get(key, default)
    if v is None:
        raise ToolError("Missing required argument: %s" % key)
    if typ is str and not isinstance(v, str):
        v = str(v)
    if typ is int:
        try:
            v = int(v)
        except (TypeError, ValueError):
            raise ToolError("%s must be a whole number" % key)
    return v


def parse_args(raw):
    """Tool arguments from the model: usually a JSON string, sometimes already a dict, sometimes broken."""
    if isinstance(raw, dict):
        return raw
    raw = (raw or "").strip()
    if not raw:
        return {}
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else {"value": v}
    except ValueError:
        pass
    # common slips: trailing commas, single quotes, a missing closing brace
    import re
    fixed = re.sub(r",\s*([}\]])", r"\1", raw)
    for candidate in (fixed, fixed + "}", fixed + '"}'):
        try:
            v = json.loads(candidate)
            if isinstance(v, dict):
                return v
        except ValueError:
            continue
    raise ToolError("The tool arguments weren't valid JSON: %s" % raw[:200])
