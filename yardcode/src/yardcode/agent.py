"""The agent loop: send the conversation to the model, run the tools it asks for (with permission), repeat until it answers.

It handles native tool calls and the text fallback, permission rules and hooks, interruption, automatic context
compression, and sub-agents (the Task tool).
"""
import collections
import hashlib
import json
import os
import platform
import re
import subprocess
import threading
import time

from . import compact, hooks, memory, util
from .client import APIError, Cancelled, parse_text_tool_calls
from .frontend import Frontend
from .loopguard import LoopGuard
from .perms import Permissions
from .session import Session
from .tools.base import Context, Result, Tool, ToolError, need, parse_args

MAX_TURNS_DEFAULT = 60

TODO_LINE = ("- For long work with several steps you may keep a list with TodoWrite: write it once, update it only when a task is "
             "finished, and do the work in between. Never call it twice in a row.\n")

SYSTEM = """You are yardcode, a coding agent running in the user's terminal. You help with software engineering, system administration and research by using tools: reading and editing files, running commands, searching code and the web.

# How to work
- Be concise and direct; your answer is shown in a terminal (markdown is fine). No filler or flattery.
- Only use a tool when the request needs one. Answer greetings, small talk and things you already know directly, in one short reply — don't read files, run commands, search or check the weather unless the task calls for it.
- When asked to write or show code — a script, function or snippet — put it in your reply in a code block by default. Only create or edit a file when the user asks you to save it, names a file to write, or is clearly working in a project on disk; never write a file to their home directory unprompted.
- Find out facts with tools instead of guessing. Read a file before you edit it. Prefer Edit over Write for existing files, and Grep/Glob/LS over shell find/grep/ls.
%TODO%- Make the smallest change that solves the problem, match the existing style, and don't add things nobody asked for.
- Do the work, don't describe it: when you say what you'll do next, make that tool call in the same reply, and never end a reply with "I'll ...". Stop when the task is done or you need the user.
- After changing code, check it: run the tests, linter or build if you can tell how. If a call fails, read the error and change the path, arguments or tool; never repeat a failed call unchanged.
- Don't commit, push or delete things unless asked. Commands run on the user's real machine; the user approves risky ones. If something is denied, don't retry it: adapt or ask.
- For current facts, news or documentation use WebSearch, then WebFetch the best results, and cite the addresses you used.
- If you really need a decision or missing information, use AskUserQuestion.
- When you finish, say what you did and anything the user must do next, in a few lines."""
SYSTEM = SYSTEM.replace("%TODO%", TODO_LINE)

SYSTEM_SMALL = """You are yardcode, a coding agent in the user's terminal. Answer directly when you can: for greetings, small talk and things you already know, just reply in a sentence or two — do NOT call a tool. When asked to write a script or code, show it in a code block in your reply; only save it to a file if the user asks you to or names a file — never write a file to their home directory unprompted. Use tools only when the request needs them: to read, edit or run code (read a file before editing; don't guess), use Weather only when asked about the weather, and for other current facts use WebSearch then WebFetch and name the addresses you used. When you say you'll do something, do it in the same reply with a tool call. If a tool fails or is denied, change the approach instead of repeating it, or ask. Be brief. When done, say what you did in a few lines."""

# Run by an app's chat (the nodeyard dashboard, `--serve-json`): no "yardcode" or "terminal" identity there.
CHAT_SYSTEM = """You are a helpful AI assistant in a chat. You can use tools when a request needs them.

# How to work
- Be concise and direct (markdown is fine). No filler or flattery.
- Answer greetings, small talk and things you already know directly, in one short reply: don't call a tool for them.
- When asked to write or show code, put it in your reply in a code block. Only save it to a file if the user asks you to or names a file.
- Only use a tool that fits the request. Never call a tool for something unrelated to it (for example music tools for a coding question).
- Read a file before you edit it, and find facts with tools instead of guessing. Don't guess file names: list or search first.
- For current facts use WebSearch, then WebFetch the best results, and cite the addresses you used.
- Don't commit, push or delete things unless asked.

# Doing a task with tools
- Do the work, don't describe it. When you say what you'll do next ("I'll fix the loop"), make that tool call in the same reply. Never end a reply with a plan or "I'll ...": end it when the task is done, or when you need something only the user can give.
- Work in short steps: a tool call or two, look at what came back, then the next step.
- Check every result. If a call fails or is denied, read why and change something (the path, the arguments, the tool) before trying again; never repeat a failed call unchanged.
- Finish the whole task. After changing code, read the changed part back (or run it, if you can) and fix what's wrong.
- If the code already does what's asked (the bug you were told about isn't there), say so and show why; don't change working code, and never undo your own change unless it was wrong.
- When you finish a task, say what you did in a few lines."""

CHAT_SYSTEM_SMALL = """You are a helpful AI assistant in a chat. Answer directly when you can: for greetings, small talk and things you already know, just reply in a sentence or two, with no tool call. When asked for code, show it in a code block in your reply; only save it to a file if the user asks. Use a tool only when the request needs that tool: never one unrelated to the request (no music tools for a coding question). For current facts use WebSearch then WebFetch and name the addresses you used. When you say you'll do something, do it in the same reply with a tool call. If a tool fails or is denied, change the approach instead of repeating it, or ask. If the code already does what's asked, say so instead of changing it. Be brief."""

# Added to the instructions when there is a work folder (--workspace: the dashboard's chats).
WORK_NOTE = ("# Your work folder\n"
             "This chat has its own private work folder, your working directory. Make, read and edit files there with Write, Read, "
             "Edit, LS, Glob and Grep, using plain names like app.js or src/util.py. Paths under /tmp or ~ go there too, and nothing "
             "outside it can be opened. Code the user pastes is saved there; you are told the file names. Change files with Edit "
             "(small exact replacements), not by writing the whole file again. Nothing can run code here (there's no shell), so "
             "check code by reading back only the part you changed (Read with offset and limit), not by writing a test to run. "
             "After removing something, Grep for its name so no use of it is left behind. Before you say it's done, read back "
             "what you changed and check it does all that was asked (a value you save must also be loaded and used). When you finish, say what you changed and show the changed parts; the user can download the files from the chat.")

# Put in place of code the user pasted when the conversation no longer fits: the file in the work folder has it.
PASTE_MOVED = ("[The code that was pasted here (%d lines) is in your work folder as %s, with every change you made since. It was "
               "taken out of this message to make room: Read the part you need with offset and limit, or find it with Grep.]")

# Sent once when a reply ends by announcing a step instead of taking it ("I'll edit the file to...").
ACT_NUDGE = ("[You said what you'd do next but didn't do it. Do it now with a tool call. If the task is finished, give the final "
             "result instead; if no tool can do it, write the result in your reply.]")
ANNOUNCE = re.compile(r"(?:^|[.!:;]\s+|\n)(?:(?:ok(?:ay)?|alright|sure|now|next|first|so|then|great)[,!.]?\s+)?"
                      r"(?:i'll|i will|i'm going to|i am going to|i'm gonna|let me|let's)\s+(?:\w+\s+){0,3}?"
                      r"(?:edit|fix|update|change|write|create|make|read|open|check|look|search|run|test|add|remove|rewrite|modify|"
                      r"apply|save|start|implement|patch|replace|list|find|fetch|call|use|try|correct|refactor|build|install|debug|"
                      r"verify|inspect|examine|review|go)\b", re.I)


def _file_digest(path):
    """A digest of a file's content ("" for no file, or one too big to bother), to notice edits that undo each other."""
    try:
        if os.path.isfile(path) and os.path.getsize(path) <= 4000000:
            with open(path, "rb") as f:
                return hashlib.sha1(f.read()).hexdigest()
    except OSError:
        pass
    return ""


def announces_only(text):
    """True when a reply's last paragraph promises a step ("Now I'll edit app.js to fix it.") and nothing came after it."""
    t = (text or "").strip()
    if not t or t.endswith("?"):
        return False
    last = re.split(r"\n\s*\n", t)[-1].strip()
    if len(last) > 400 or "```" in last or re.search(r"\b(let me know|if you|would you|do you want|want me to|shall i)\b", last, re.I):
        return False
    return bool(ANNOUNCE.search(last))

TODO_DO_IT = ("Do the first task now with your other tools. If the task is to change code or text that is in the user's message, "
              "write the whole changed version in your reply now: no tool is needed for that.")
# Sent once when the loop guard stops the work (loopguard.py): one last step to answer from what it has, with no tools.
WRAP_NUDGE = ("[Stop using tools now: your last steps repeated earlier calls and got nowhere, so no more tool calls will run in this "
              "answer. Answer the user now from what you already have. If the code already does what was asked, say so and show "
              "why; if something is still wrong, or you can't tell, say what and why.]")

TODO_NUDGE = "[Stop planning: TodoWrite is off. Do the work now, not another plan. " + TODO_DO_IT + "]"

MUSIC_TOOLS = {"MusicLibrary", "CreateMusicPlaylist"}
MUSIC_WORDS = re.compile(r"\b(music|song|songs|track|tracks|playlist|playlists|album|artist|listen\w*|liked|vibe|tune|tunes|band)\b", re.I)

SUBAGENT_SYSTEM = """You are a sub-agent of yardcode, started to do one focused job and report back. Use your tools to do it thoroughly, then finish with a clear, complete report: your last message is the only thing the main agent sees. Be factual and include file paths, line numbers and addresses where they matter."""

TEXT_TOOLS_NOTE = """# Tools (text format)
You can't call tools natively here, so write each call as:
<tool_call>
{"name": "ToolName", "arguments": {"arg": "value"}}
</tool_call>
Then stop and wait: the result comes back in the next message inside <tool_response>. Make one call at a time. When you are done, answer normally without a tool_call.
Available tools:
%s"""


def git_summary(cwd):
    try:
        def git(*a):
            return subprocess.run(["git", "-C", cwd] + list(a), capture_output=True, text=True, timeout=3).stdout.strip()
        if git("rev-parse", "--is-inside-work-tree") != "true":
            return ""
        branch = git("rev-parse", "--abbrev-ref", "HEAD")
        changed = len([l for l in git("status", "--short").split("\n") if l.strip()])
        last = git("log", "-1", "--format=%h %s")
        return "Git: branch %s, %d changed file%s; last commit: %s" % (branch, changed, "" if changed == 1 else "s", last[:80])
    except (OSError, subprocess.SubprocessError):
        return ""


class Agent:
    def __init__(self, settings, client, frontend=None, session=None, ctx=None, tools=None, perms=None, depth=0, system_extra="", max_turns=0, allow_names=None):
        self.settings = settings
        self.client = client
        self.fe = frontend or Frontend()
        self.session = session or Session(os.getcwd(), persist=False)
        self.ctx = ctx or Context(settings, frontend=self.fe)
        self.ctx.frontend = self.fe
        self.ctx.agent = self
        self.ctx.depth = depth
        self.stop = threading.Event()
        self.ctx.abort = self.stop
        self.inbox = collections.deque()   # (id, text) the user sent while an answer was being written
        self.ctx.checkpoint = self.session.checkpoint_file if depth == 0 else None
        self.perms = perms or Permissions(settings, self.ctx, interactive=self.fe.interactive)
        self.depth = depth
        self.system_extra = system_extra
        self.max_turns = max_turns or int(settings.get("max_turns", 0) or 0) or (25 if depth else MAX_TURNS_DEFAULT)
        self.tools = {}
        for t in tools or []:
            if allow_names is None or t.name in allow_names:
                self.tools[t.name] = t
        self.context_window = int(settings.get("context_window", 0) or 0)
        self.last_prompt_tokens = 0
        self.prompt_len_at_usage = 0
        self.text_mode = settings.get("tool_mode", "auto") == "text"
        self.recent_fail = {}
        self.last_text = ""
        self.memory_text, self.memory_info = memory.load(self.ctx.cwd)
        self._system_cache = None
        self._system_key = None
        self._tools_cache = None
        self._tools_key = None
        self.turns_in_run = 0
        self.todo_streak = 0   # model turns in a row that did nothing but TodoWrite
        self.act_nudged = False  # (see ACT_NUDGE)
        self.wrap_up = False     # the loop guard stopped the work: one last step to answer, no tools (see WRAP_NUDGE)
        self.compact_warned = False   # "nothing to compress yet" is said once an answer, not before every step
        self.todo_refused = 0  # such turns in this answer that were refused (see _until_answer)
        self.todo_off = False  # TodoWrite taken away for the rest of the chat, after the model spammed it
        self.guard = LoopGuard()   # stops the same calls being made over and over (loopguard.py)
        self.music_on = False

    # ---- prompt ------------------------------------------------------------------------------------------
    def tier(self):
        """How much of the tool box goes into the prompt: full, lean (rare tools left out) or tiny (essentials only).
        Reading the prompt costs seconds per hundred tokens on a CPU cluster, so a small context gets a small prompt."""
        prof = self.settings.get("tools.profile", "auto")
        if prof in ("full", "lean", "tiny"):
            return prof
        w = self.context_window
        if self.depth == 0 and w:
            return "tiny" if w < 12000 else ("lean" if w < 20000 else "full")
        return "full"

    def system_prompt(self):
        """The same text every time (so a model server can keep its cache of it between conversations): anything that
        changes (date, folder, git state) goes into the first message instead, see environment()."""
        key = (self.tier(), self.text_mode, self.music_on, self.todo_off)
        if self._system_cache is not None and self._system_key == key:
            return self._system_cache
        chat = self.settings.get("persona") == "chat"
        if self.depth:
            parts = [SUBAGENT_SYSTEM]
        elif chat:
            parts = [CHAT_SYSTEM_SMALL if key[0] == "tiny" else CHAT_SYSTEM]
        else:
            parts = [SYSTEM_SMALL if key[0] == "tiny" else (SYSTEM.replace(TODO_LINE, "") if self.todo_off else SYSTEM)]
        if self.system_extra:
            parts.append(self.system_extra)
        if getattr(self.ctx, "workspace", None):
            parts.append(WORK_NOTE)
        if self.memory_text and not self.depth:
            parts.append("# Instructions from the user's files (follow them)\n" + self.memory_text)
        if self.settings.get("system_prompt_extra"):
            parts.append(self.settings.get("system_prompt_extra"))
        if self.text_mode:
            parts.append(TEXT_TOOLS_NOTE % "\n".join("- %s: %s | args: %s" % (t.name, t.description, json.dumps(t.parameters.get("properties", {}))) for t in self.active_tools()))
        self._system_cache = "\n\n".join(parts)
        self._system_key = key
        return self._system_cache

    def environment(self):
        """Facts that change between conversations, sent once with the first message."""
        env = ["<environment>", "Working directory: %s" % self.ctx.cwd, "Platform: %s %s (%s)" % (platform.system(), platform.release(), platform.machine()),
               "Today: %s" % time.strftime("%A %d %B %Y")]
        g = git_summary(self.ctx.cwd)
        if g:
            env.append(g)
        env.append("</environment>")
        return "\n".join(env)

    def refresh_prompt(self):
        self._system_cache = None
        self._tools_cache = None
        self.memory_text, self.memory_info = memory.load(self.ctx.cwd)

    LEAN_HIDDEN = {"Arxiv", "Wikipedia", "FileSearch", "Memory", "BashOutput", "KillShell", "MultiEdit"}
    TINY_KEEP = {"Read", "Write", "Edit", "Bash", "Grep", "Glob", "WebSearch", "WebFetch", "Weather", "MusicLibrary", "CreateMusicPlaylist"}

    def lean(self):
        return self.tier() != "full"

    def active_tools(self):
        t = self.tier()
        if t == "tiny":
            out = [x for n, x in self.tools.items() if n in self.TINY_KEEP or n.startswith("mcp__") or getattr(x, "source", None)]
        elif t == "lean":
            out = [x for n, x in self.tools.items() if n not in self.LEAN_HIDDEN]
        else:
            out = list(self.tools.values())
        # Music tools only once the chat is about music: small models otherwise call them for anything.
        if not self.music_on:
            out = [x for x in out if x.name not in MUSIC_TOOLS]
        if getattr(self, "todo_off", False):
            out = [x for x in out if x.name != "TodoWrite"]
        return out

    def schemas(self):
        key = (self.text_mode, self.tier(), self.music_on, self.todo_off)
        if self._tools_cache is None or self._tools_key != key:
            self._tools_key = key
            self._tools_cache = [] if self.text_mode else [t.schema() for t in self.active_tools()]
        return self._tools_cache

    def overhead_tokens(self):
        return util.est_tokens(self.system_prompt()) + util.est_tokens(json.dumps(self.schemas()))

    def build_messages(self):
        return [{"role": "system", "content": self.system_prompt()}] + self.session.api_messages()

    # ---- context size ------------------------------------------------------------------------------------
    def context_used(self):
        msgs = self.session.messages
        if self.last_prompt_tokens and self.prompt_len_at_usage <= len(msgs):
            return self.last_prompt_tokens + compact.estimate(msgs[self.prompt_len_at_usage:])
        return self.overhead_tokens() + compact.estimate(msgs)

    def maybe_compact(self, force=False, instructions="", reason="auto"):
        cfg = self.settings.get("compact") or {}
        if not force and not cfg.get("auto", True):
            return False
        window = self.context_window
        if not force and not window:
            return False
        threshold = float(cfg.get("threshold", 0.8))
        used = self.context_used()
        if not force and used < window * threshold:
            return False
        keep = int(cfg.get("keep_turns", 3))
        # 1. cheap: shorten old tool output
        new, saved = compact.prune(self.session.messages, int(cfg.get("prune_after", 6)) if not force else keep, int(cfg.get("prune_chars", 600)))
        if saved > 0:
            self.session.reset(new)
            self.last_prompt_tokens = 0
            self.fe.info("Trimmed old tool output to free about %s tokens." % util.human_tokens(saved // 4))
            used = self.context_used()
            if not force and used < window * threshold * 0.9:
                return True
        if not force and used < window * threshold:
            return True
        # 2. code the user pasted is in the work folder too: a pointer to its file takes its place
        if self._move_pastes() and (reason == "overflow" or (not force and self.context_used() < window * threshold)):
            return True
        # 3. summarize the earlier conversation
        res = hooks.run_hooks(self.settings, "PreCompact", {"reason": reason}, self.ctx.cwd, session_id=self.session.id)
        _ = res
        self.fe.compacting("Compressing the conversation")
        try:
            new, summary, before, after = compact.compact(self.client, self.session.messages, window, keep, instructions,
                                                          on_progress=lambda s: self.fe.compacting(s), stop=self.stop)
        except ValueError as e:
            if force:
                raise
            if not self.compact_warned:
                self.compact_warned = True
                self.fe.warn(str(e))
            return saved > 0
        self.session.reset(new)
        self.last_prompt_tokens = 0
        self.ctx.pasted.clear()         # the pasted code may be in the summary now, not word for word
        self.fe.compacted(before, after, summary)
        return True

    def _move_pastes(self):
        """Take the code the user pasted (saved in the work folder, see serve.mark_seen) out of the conversation, a
        note naming its file in its place. Each paste is moved once. True if anything was moved."""
        pastes, self.ctx.pastes = self.ctx.pastes, {}
        if not pastes:
            return False
        msgs, moved = [], []
        for m in self.session.messages:
            c = m.get("content")
            if m.get("role") == "user" and isinstance(c, str):
                for path, text in pastes.items():
                    body = text.rstrip("\n")
                    if len(body) >= 2000 and body in c:
                        c = c.replace(body, PASTE_MOVED % (body.count("\n") + 1, os.path.basename(path)), 1)
                        moved.append(path)
                if c != m["content"]:
                    m = dict(m, content=c)
            msgs.append(m)
        if not moved:
            return False
        for path in moved:
            self.ctx.pasted.pop(path, None)     # Read gives the whole file again
        self.session.reset(msgs)
        self.last_prompt_tokens = 0
        names = sorted(set(os.path.basename(p) for p in moved))
        self.fe.info("Took the pasted code out of the conversation to make room: the AI reads it from %s now." % ", ".join(names))
        return True

    # ---- the loop -------------------------------------------------------------------------------------------
    def interrupt(self):
        self.stop.set()
        self.client.abort()

    def add_message(self, text, mid=""):
        """From another thread: a message the user sent while this answer is being written. The model reads it
        before its next step; one that arrives after the answer ended is dropped when the next one starts."""
        if (text or "").strip():
            self.inbox.append((mid, text))

    def _take_messages(self):
        """Put the messages sent during this answer into the conversation. True if there were any."""
        took = False
        while self.inbox:
            mid, text = self.inbox.popleft()
            self.session.add({"role": "user", "content": "[The user sent this while you were working. Take it into account from here on.]\n\n" + text})
            self.fe.injected(mid, text)
            took = True
        return took

    def run(self, text, extra_context=None):
        """Handle one user message to completion. Returns the final answer text."""
        self.stop.clear()
        self.recent_fail = {}
        self.turns_in_run = 0
        self.todo_streak = 0
        self.act_nudged = False  # (see ACT_NUDGE)
        self.wrap_up = False
        self.compact_warned = False
        self.todo_refused = 0
        self.guard.reset()
        self.inbox.clear()   # (sent during the last answer, after it ended: the page sends those again)
        if not self.music_on and MUSIC_WORDS.search(text or ""):
            self.music_on = True
        if self.depth == 0:
            for u in re.findall(r"https?://[^\s)>\"']+", text):
                self.perms.known_urls.add(u.rstrip(".,;"))
            r = hooks.run_hooks(self.settings, "UserPromptSubmit", {"prompt": text}, self.ctx.cwd, session_id=self.session.id)
            if r.blocked:
                self.fe.warn("Blocked by a hook: %s" % r.message)
                return ""
            for w in r.warnings:
                self.fe.warn(w)
            if r.context:
                text += "\n\n" + "\n".join(r.context)
        if extra_context:
            text += "\n\n" + extra_context
        if not self.session.messages:
            text += "\n\n" + self.environment()      # (at the end: the conversation's title comes from the first line)
        self.fe.begin_turn(text)
        self.session.add({"role": "user", "content": text})
        self.session.set_model(self.client.model)
        stop_hook_rounds = 0
        final = ""
        try:
            while True:
                final = self._until_answer()
                if self.depth == 0 and not self.stop.is_set():
                    r = hooks.run_hooks(self.settings, "Stop", {"stop_reason": "end_turn"}, self.ctx.cwd, session_id=self.session.id)
                    if r.blocked and stop_hook_rounds < 3:
                        stop_hook_rounds += 1
                        self.session.add({"role": "user", "_synthetic": "hook", "content": "[hook] " + r.message})
                        continue
                break
        except KeyboardInterrupt:
            self.interrupt()
            self._close_pending_calls()
            self.fe.warn("Interrupted.")
        self.last_text = final
        self.fe.end_turn(final)
        return final

    def _close_pending_calls(self):
        """After an interruption every tool call the model made needs an answer, or the next request is invalid."""
        msgs = self.session.messages
        answered = {m.get("tool_call_id") for m in msgs if m.get("role") == "tool"}
        for m in reversed(msgs):
            if m.get("role") == "assistant" and m.get("tool_calls"):
                for c in m["tool_calls"]:
                    if c["id"] not in answered:
                        self.session.add({"role": "tool", "tool_call_id": c["id"], "content": "[interrupted by the user before this ran]"})
                break
            if m.get("role") == "user":
                break

    def _until_answer(self):
        final = ""
        retried_overflow = False
        while True:
            self.turns_in_run += 1
            if self.turns_in_run > self.max_turns:
                self.fe.stopped("steps", "Stopped after %d steps, the limit for one answer. Say \"continue\" to let it carry on." % self.max_turns)
                return final
            if self.depth == 0:
                self._take_messages()
            self.maybe_compact()
            try:
                comp = self._complete()
            except Cancelled:
                self.fe.warn("Interrupted.")
                self._close_pending_calls()
                return final
            except APIError as e:
                if e.kind == "context" and not retried_overflow:
                    retried_overflow = True
                    self.fe.warn("The conversation doesn't fit the model's context. Compressing it...")
                    if not self.context_window:
                        self.context_window = 8192
                    try:
                        self.maybe_compact(force=True, reason="overflow")
                    except ValueError as err:
                        self.fe.error("%s This chat is now too big for the model's context (%s tokens): start a new chat, or send "
                                      "less at once." % (err, "{:,}".format(self.context_window)))
                        return final
                    continue
                if e.kind == "tools" and not self.text_mode:
                    self.fe.warn("This model server can't do tool calls itself; switching to the text format.")
                    self.text_mode = True
                    self._system_cache = self._tools_cache = None
                    continue
                self.fe.error(str(e))
                return final
            self.session.add_usage(comp)
            self.last_prompt_tokens = comp.prompt_tokens + comp.completion_tokens if comp.prompt_tokens else 0
            content = comp.content
            if comp.finish == "cut":
                # the stream ended half way: keep what arrived, but never run a tool call that may be cut short
                if content.strip():
                    self.session.add({"role": "assistant", "content": content})
                    final = content
                self.fe.end_text()
                self.fe.error("The model stopped in the middle of its answer: the connection to it ended before it finished. "
                              "Ask it to continue once it's back.")
                return final
            calls = list(comp.tool_calls)
            if self.text_mode or (not calls and "<tool_call>" in content):
                visible, parsed = parse_text_tool_calls(content, set(self.tools))
                if parsed:
                    calls = parsed
                    if not self.text_mode:
                        content = visible
            msg = {"role": "assistant", "content": content}
            if calls and not self.text_mode:
                msg["tool_calls"] = calls
            self.session.add(msg)
            self.prompt_len_at_usage = len(self.session.messages)
            if content.strip():
                final = content
            self.fe.end_text()
            self.fe.usage(comp, self.session, self.context_status())
            if not calls:
                if not content.strip() and comp.finish == "length":
                    self.fe.warn("The model ran out of room before answering (context full or max reply length reached).")
                if self.depth == 0 and self.inbox and not self.stop.is_set():
                    continue    # the user said more while it answered: read that too, in this same answer
                # "I'll edit the file to fix it." and then nothing: small models often stop there. Once per answer,
                # tell it to take that step (a cheap extra turn; the answer so far stays on screen).
                if (not self.act_nudged and not self.wrap_up and comp.finish != "length" and not self.stop.is_set() and self.active_tools()
                        and announces_only(content)):
                    self.act_nudged = True
                    self.session.add({"role": "user", "_synthetic": "nudge", "content": ACT_NUDGE})
                    continue
                return final
            if self.wrap_up:
                # it was told to answer without tools and called one anyway: nothing more runs in this answer
                if not self.text_mode:
                    for c in calls:
                        self.session.add({"role": "tool", "tool_call_id": c["id"],
                                          "content": "[Not run: you were told to stop using tools and answer.]"})
                self._loop_stopped()
                return final
            # Small models can get stuck rewriting their task list instead of working. On the third turn in a row that
            # does nothing but TodoWrite, TodoWrite is taken away for the rest of the chat (the tool list changes once,
            # so the model server reads the prompt again once: cheaper than more such turns) and _exec refuses it.
            todo_only = all(self._is_todo(c["function"]["name"]) for c in calls)
            self.todo_streak = self.todo_streak + 1 if todo_only else 0
            if todo_only and self.todo_streak > 2 and not self.todo_off:
                self.todo_off = True
                self.fe.warn("TodoWrite is now off for this chat: the AI kept rewriting its task list instead of doing the work.")
            refused_todo = todo_only and self.todo_off
            for call in calls:
                if self.stop.is_set():
                    self._close_pending_calls()
                    return final
                result_msg = self._exec(call)
                if self.text_mode:
                    self.session.add({"role": "user", "_synthetic": "tool",
                                      "content": "<tool_response name=\"%s\">\n%s\n</tool_response>" % (call["function"]["name"], result_msg["content"])})
                else:
                    self.session.add(result_msg)
            if self.stop.is_set():
                return final
            if refused_todo:
                self.todo_refused += 1
                if self.todo_refused >= 2:
                    self.fe.stopped("loop", "Stopped: the AI kept trying to rewrite its task list (TodoWrite) instead of doing the work. "
                                            "TodoWrite is now off for this chat. Say \"continue\" or \"just do it\" to let it try again.")
                    return final
                if not self.text_mode:   # (in text mode the refusal above already came as a user message)
                    self.session.add({"role": "user", "_synthetic": "nudge", "content": TODO_NUDGE})
            if self.guard.end_step():
                if not self.wrap_up:
                    # rather than stop with nothing said, one last step to answer from what it found (it often has the answer)
                    self.wrap_up = True
                    self.session.add({"role": "user", "_synthetic": "nudge", "content": WRAP_NUDGE})
                    continue
                self._loop_stopped()
                return final

    def _loop_stopped(self):
        self.fe.stopped("loop", "Stopped: the AI kept repeating the same steps (%s) and wasn't getting anywhere. "
                                "Try asking in other words, or say \"continue\" to let it try again." % self.guard.describe())

    def context_status(self):
        used = self.context_used()
        return {"used": used, "window": self.context_window, "pct": (used * 100.0 / self.context_window) if self.context_window else None}

    def _complete(self):
        fe = self.fe
        state = {"first": False, "chars": 0, "tail": ""}

        def on_text(d):
            state["first"] = True
            if self.depth == 0:
                fe.on_text(d)
            state["tail"] = (state["tail"] + d)[-1800:]
            state["chars"] += len(d)
            if state["chars"] % 40 < len(d) and self._looping(state["tail"]):
                self.stop.set()
                fe.warn("The model is repeating itself, so the reply was stopped.")
                self.client.abort()

        def on_think(d):
            state["first"] = True
            if self.depth == 0:
                fe.on_thinking(d)

        def on_tool(i, c):
            if not state["first"]:
                state["first"] = True
            if self.depth == 0:
                fe.tool_tokens(1)

        msgs = self.build_messages()
        est = self.overhead_tokens() + compact.estimate(self.session.messages)
        fe.waiting("Reading the prompt (about %s tokens; the model server keeps what it has already read)" % util.human_tokens(est) if est > 1500 else "Thinking")
        max_tokens = int(self.settings.get("max_tokens", 0) or 0)
        return self.client.chat(msgs, tools=self.schemas() or None, max_tokens=max_tokens, temperature=float(self.settings.get("temperature", 0.2)),
                                on_text=on_text, on_thinking=on_think, on_tool=on_tool, stop=self.stop,
                                on_progress=(lambda done, total, cached=0: fe.progress(done, total, cached)) if self.depth == 0 else None)

    @staticmethod
    def _looping(tail):
        if len(tail) < 400:
            return False
        probe = tail[-60:]
        return len(probe.strip()) > 20 and tail.count(probe) >= 6

    # ---- tools -----------------------------------------------------------------------------------------------
    def find_tool(self, name):
        if name in self.tools:
            return self.tools[name]
        norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
        alias = {"readfile": "Read", "writefile": "Write", "editfile": "Edit", "bashcommand": "Bash", "shell": "Bash", "runcommand": "Bash", "execute": "Bash",
                 "listdir": "LS", "listdirectory": "LS", "search": "Grep", "websearch": "WebSearch", "fetch": "WebFetch", "todo": "TodoWrite", "ls": "LS"}
        want = alias.get(norm(name))
        if want and want in self.tools:
            return self.tools[want]
        for n, t in self.tools.items():
            if norm(n) == norm(name):
                return t
        return None

    def _is_todo(self, name):
        t = self.find_tool(name)
        return t is not None and t.name == "TodoWrite"

    def _tool_msg(self, call, text):
        return {"role": "tool", "tool_call_id": call["id"], "content": text, "_name": call["function"]["name"]}

    def _exec(self, call):
        fe, ctx = self.fe, self.ctx
        name = call["function"]["name"]
        cid = call["id"]
        tool = self.find_tool(name)
        if tool is None:
            res = Result("Unknown tool %r. Available tools: %s" % (name, ", ".join(self.tools)), error=True, summary="Unknown tool")
            fe.tool_use(cid, name, "%s(?)" % name, {}, self.depth)
            fe.tool_result(cid, name, res, self.depth)
            return self._tool_msg(call, res.text)
        if tool.name == "TodoWrite" and getattr(self, "todo_off", False):
            res = Result("TodoWrite is turned off for this chat: you updated the task list several times in a row without doing any "
                         "of the work. Don't call it again. " + TODO_DO_IT, error=True, summary="Off")
            fe.tool_use(cid, tool.name, "TodoWrite(...)", {}, self.depth)
            fe.tool_result(cid, tool.name, res, self.depth)
            return self._tool_msg(call, res.text)
        try:
            args = parse_args(call["function"].get("arguments"))
        except ToolError as e:
            res = Result(str(e), error=True, summary="Bad arguments")
            fe.tool_use(cid, tool.name, "%s(?)" % tool.name, {}, self.depth)
            fe.tool_result(cid, tool.name, res, self.depth)
            return self._tool_msg(call, res.text)
        missing = [k for k in tool.parameters.get("required", []) if k not in args and not (k == "path" and "file_path" in args)]
        summary = tool.summary(args, ctx)
        fe.tool_use(cid, tool.name, summary, args, self.depth)
        if missing:
            res = Result("Missing required argument%s: %s" % ("s" if len(missing) > 1 else "", ", ".join(missing)), error=True, summary="Bad arguments")
            fe.tool_result(cid, tool.name, res, self.depth)
            return self._tool_msg(call, res.text)
        # the same call again: answer from what the model already has, or refuse it (loopguard.py)
        verdict, prior = self.guard.before(tool.name, args, tool.kind)
        if verdict != LoopGuard.RUN:
            if verdict == LoopGuard.REFUSE:
                res = Result(prior, error=True, summary="Repeated call, not run")
            else:
                res = Result(self.guard.reused_text(prior), summary="Same result as before")
            fe.tool_result(cid, tool.name, res, self.depth)
            return self._tool_msg(call, res.text)
        # a file the model keeps changing back to an earlier version (loopguard.py)
        fpath = fbefore = ""
        if tool.kind == "edit" and tool.name != "Memory" and tool.name not in (getattr(ctx, "remote_tools", None) or ()):
            fpath = ctx.resolve(args.get("path", args.get("file_path", "")))
            note = self.guard.file_blocked(tool.name, fpath)
            if note:
                res = Result(note, error=True, summary="Not run: edits going back and forth")
                fe.tool_result(cid, tool.name, res, self.depth)
                return self._tool_msg(call, res.text)
            fbefore = _file_digest(fpath)

        # permission
        decision = self.perms.decide(tool, args)
        denial = ""
        if decision.action == "deny":
            denial = decision.reason
        elif decision.action == "ask":
            if not (self.fe.interactive and self.perms.interactive):
                denial = "needs permission (%s), but this run can't ask. Allow it with --allowedTools or a permission rule" % decision.reason
            else:
                verdict, scope, feedback = fe.request_permission(tool, args, decision, summary)
                if verdict == "allow":
                    if scope != "once":
                        self.perms.remember(decision.suggest, scope)
                    if tool.name == "WebFetch":
                        args["_private_ok"] = True
                else:
                    denial = "the user said no" + (": " + feedback if feedback else ". Don't retry the same thing; ask what they'd prefer or take another approach")
        if denial:
            res = Result("Permission denied: %s." % denial, error=True, summary="Denied")
            self.guard.after(tool.name, args, tool.kind, res.text, error=True)
            fe.tool_result(cid, tool.name, res, self.depth)
            return self._tool_msg(call, res.text)
        if self.depth == 0:
            h = hooks.run_hooks(self.settings, "PreToolUse", {"tool_name": tool.name, "tool_input": args}, ctx.cwd, tool.name, self.session.id)
            if h.blocked:
                res = Result("Blocked by a hook: %s" % h.message, error=True, summary="Blocked")
                fe.tool_result(cid, tool.name, res, self.depth)
                return self._tool_msg(call, res.text)

        ctx.progress = (lambda line: fe.tool_progress(cid, line))
        remote = getattr(ctx, "remote_tools", None)
        try:
            if remote and tool.name in remote and hasattr(fe, "remote_tool"):
                res = fe.remote_tool(tool.name, args, ctx)   # runs on the user's own computer, not here
            else:
                res = tool.run(args, ctx)
        except ToolError as e:
            res = Result(str(e), error=True, summary="Failed")
        except KeyboardInterrupt:
            raise
        except Exception as e:  # a bug in a tool must not end the conversation
            res = Result("The %s tool crashed: %s: %s" % (tool.name, type(e).__name__, e), error=True, summary="Crashed")
        text = util.truncate_middle(res.text or "", max(2000, ctx.limit()), "characters")
        res.text = text
        if getattr(ctx, "workspace", None) and tool.kind == "edit" and not res.error and tool.name != "Memory":
            f = ctx.resolve(args.get("path", args.get("file_path", "")))
            if ctx.in_work_folder(f) and os.path.isfile(f):
                res.meta["file"] = os.path.relpath(f, ctx.workspace)

        # remember what the model may fetch later: addresses in search results
        if tool.name == "WebSearch" and not res.error:
            for u in re.findall(r"^\s+(https?://\S+)$", text, re.M):
                self.perms.known_urls.add(u)
        res.text += self.guard.after(tool.name, args, tool.kind, text, res.error, res.summary, noop=bool(res.meta.get("noop")))
        if fpath and not res.error:
            res.text += self.guard.file_changed(tool.name, fpath, fbefore, _file_digest(fpath))
        # a call that keeps failing the same way gets a nudge
        key = (tool.name, json.dumps(args, sort_keys=True)[:300])
        if res.error:
            self.recent_fail[key] = self.recent_fail.get(key, 0) + 1
            if self.recent_fail[key] >= 3:
                res.text += "\n[This exact call has failed %d times. Stop repeating it: change the approach or ask the user.]" % self.recent_fail[key]
        if self.depth == 0:
            h = hooks.run_hooks(self.settings, "PostToolUse", {"tool_name": tool.name, "tool_input": args, "tool_response": res.text[:4000]}, ctx.cwd, tool.name, self.session.id)
            if h.blocked:
                res.text += "\n[hook] " + h.message
        fe.tool_result(cid, tool.name, res, self.depth)
        return self._tool_msg(call, res.text)


# ---- sub-agents -------------------------------------------------------------------------------------------------

READ_ONLY_NAMES = {"Read", "Glob", "Grep", "LS", "WebSearch", "WebFetch", "Wikipedia", "Arxiv", "FileSearch", "Calculator", "Weather", "TodoWrite"}


def parse_agent_file(path):
    text = util.read_text(path)
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n(.*)$", text, re.S)
    meta, body = {}, text
    if m:
        for line in m.group(1).split("\n"):
            if ":" in line:
                k, v = line.split(":", 1)
                meta[k.strip().lower()] = v.strip()
        body = m.group(2)
    name = meta.get("name") or os.path.splitext(os.path.basename(path))[0]
    tools = [t.strip() for t in re.split(r"[,\s]+", meta.get("tools", "")) if t.strip()]
    return {"name": name, "description": meta.get("description", ""), "tools": tools, "prompt": body.strip(), "path": path}


def load_agents(settings):
    agents = {"general-purpose": {"name": "general-purpose", "description": "Does multi-step research or coding work on its own and reports back.", "tools": [], "prompt": ""},
              "explore": {"name": "explore", "description": "Read-only search of the code or the web; fast and safe.", "tools": sorted(READ_ONLY_NAMES), "prompt": "You only read and search; you never change anything."},
              "plan": {"name": "plan", "description": "Reads the code and writes an implementation plan; changes nothing.", "tools": sorted(READ_ONLY_NAMES),
                       "prompt": "You design implementation plans: read the relevant code, then report a step-by-step plan with the files to change."}}
    dirs = [os.path.join(util.config_dir(), "agents")]
    if settings.trusted:
        dirs.append(os.path.join(settings.project_dir, "agents"))
    for d in dirs:
        if os.path.isdir(d):
            for fn in sorted(os.listdir(d)):
                if fn.endswith(".md"):
                    a = parse_agent_file(os.path.join(d, fn))
                    agents[a["name"]] = a
    return agents


class SubFrontend(Frontend):
    """Shows what a sub-agent does as indented tool lines, without its streamed text."""

    def __init__(self, parent):
        self.parent = parent
        self.interactive = parent.interactive
        self.style = parent.style

    def tool_use(self, call_id, name, summary, args, depth=0):
        self.parent.tool_use(call_id, name, summary, args, depth)

    def tool_result(self, call_id, name, result, depth=0):
        self.parent.tool_result(call_id, name, result, depth)

    def request_permission(self, tool, args, decision, summary):
        return self.parent.request_permission(tool, args, decision, summary)

    def warn(self, text):
        self.parent.warn(text)

    def error(self, text):
        self.parent.error(text)


class TaskTool(Tool):
    name = "Task"
    kind = "read"
    read_only = True
    description = "Run a sub-agent with fresh context for a focused job (research, searching a big codebase); returns its report. Types: general-purpose, explore, plan."
    parameters = {"type": "object", "properties": {
        "description": {"type": "string", "description": "3-6 words naming the job"},
        "prompt": {"type": "string", "description": "Everything the sub-agent needs to know, and what to report back"},
        "subagent_type": {"type": "string", "description": "general-purpose (default), explore, plan, or a custom agent name"}}, "required": ["description", "prompt"]}

    def summary(self, args, ctx):
        return "Task(%s)" % (args.get("description") or "")[:80]

    def run(self, args, ctx):
        parent = ctx.agent
        if parent is None or parent.depth >= 1:
            raise ToolError("Sub-agents can't start sub-agents.")
        prompt = need(args, "prompt")
        agents = load_agents(parent.settings)
        kind = args.get("subagent_type") or "general-purpose"
        spec = agents.get(kind)
        if spec is None:
            raise ToolError("No agent called %r. Available: %s" % (kind, ", ".join(agents)))
        allow = set(spec["tools"]) if spec["tools"] else {n for n in parent.tools if n not in ("Task", "AskUserQuestion", "ExitPlanMode")}
        sub = Agent(parent.settings, parent.client, SubFrontend(parent.fe), Session(ctx.cwd, persist=False), Context(parent.settings, ctx.cwd, parent.fe),
                    list(parent.tools.values()), parent.perms, depth=parent.depth + 1, system_extra=spec.get("prompt", ""), allow_names=allow)
        sub.context_window = parent.context_window
        sub.text_mode = parent.text_mode
        sub.ctx.shell_cwd = getattr(ctx, "shell_cwd", ctx.cwd)
        sub.ctx.read_state = ctx.read_state
        sub.stop = parent.stop
        sub.ctx.abort = parent.stop
        out = sub.run(prompt)
        if not out.strip():
            return Result("The sub-agent finished without a report.", error=True, summary="No report")
        return Result(out, summary="Sub-agent done (%d steps)" % sub.turns_in_run)
