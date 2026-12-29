"""Catches a model that is stuck making the same tool calls.

Small local models sometimes fall into a loop: the same call with the same arguments again and again, or two calls
taking turns (A, B, A, B...), each getting the same answer as last time. Nothing new comes of it and the chat fills
with identical rows. The guard looks at every call in one answer (one user message):

- a read-only call it has already seen, when nothing has changed since: not run again; the model gets the result it
  already has, with a note to use it and move on;
- a call that has already given the same result `refuse_after` times: refused, with a short note saying why;
- the model makes a refused call again on a later step, or `stale_limit` calls in a row bring nothing new: the answer
  is stopped and the user is told why (see Agent._until_answer).

A call "may change something" when its tool isn't read-only (Edit, Bash...). After such a call gives a new result,
earlier results are no longer trusted, so reading a file after editing it is never refused.

Edits that undo each other (A to B, then B back to A) each look new, so the guard also remembers the states a file
has had in this answer: a change that puts it back to an earlier state gets a note, and after the second such change
the file isn't changed again in this answer.
"""
import hashlib
import json
import os
import re

PURE_KINDS = ("read", "net")   # tools that only look: running one twice changes nothing
# Read-only tools whose result can differ from one call to the next, or that the user answers: never answered from memory.
NO_REUSE = {"TodoWrite", "AskUserQuestion", "ExitPlanMode", "BashOutput"}


def _norm(v):
    if isinstance(v, str):
        return re.sub(r"\s+", " ", v).strip()
    if isinstance(v, dict):
        return {k: _norm(x) for k, x in v.items() if not str(k).startswith("_") and x is not None}
    if isinstance(v, list):
        return [_norm(x) for x in v]
    return v


def signature(name, args):
    """The same tool with the same arguments (spacing and empty values aside) gives the same signature."""
    try:
        a = json.dumps(_norm(args or {}), sort_keys=True, ensure_ascii=False)
    except (TypeError, ValueError):
        a = repr(args)
    return name + "\x00" + a


def _digest(text):
    return hashlib.sha1((text or "").encode("utf-8", "replace")).hexdigest()


class LoopGuard:
    RUN, REUSE, REFUSE = "run", "reuse", "refuse"

    def __init__(self, refuse_after=2, stale_limit=8):
        self.refuse_after = max(1, int(refuse_after))   # identical results a read-only call may get before it is refused
        self.stale_limit = max(2, int(stale_limit))
        self.reset()

    def reset(self):
        """A new answer: forget the last one's calls."""
        self.seen = {}           # signature -> {digest, text, summary, error, same, epoch}
        self.epoch = 0           # goes up each time a call that may change something gives a new result
        self.stale = 0          # calls in a row that brought nothing new
        self.refused_steps = 0   # model steps in which a call was refused
        self._refused_now = False
        self.repeats = {}        # tool name -> repeated calls, for the note to the user
        self.files = {}          # path -> digests of the states the file has had in this answer
        self.flips = {}          # path -> changes that put it back to an earlier state

    # ---- one call ---------------------------------------------------------------------------------------------
    def before(self, name, args, kind):
        """What to do with a call: (RUN, None), (REUSE, earlier result) or (REFUSE, the note the model gets)."""
        s = self.seen.get(signature(name, args))
        if s is None:
            return self.RUN, None
        pure = kind in PURE_KINDS
        unchanged = s["epoch"] == self.epoch
        if unchanged and s["same"] >= self.refuse_after + (0 if pure else 1):
            self._count(name, refused=True)
            return self.REFUSE, ("Not run: you have made this exact %s call %d times already and got the same result each time. "
                                 "Calling it again won't change anything. Use the result you have: do the next step, or give your answer now." % (name, s["same"]))
        if unchanged and pure and name not in NO_REUSE and not s["error"]:
            s["same"] += 1
            self._count(name)
            return self.REUSE, s
        return self.RUN, None

    def after(self, name, args, kind, text, error=False, summary="", noop=False):
        """Record what a call gave. Returns a note to add to its result when it was a repeat, else ""."""
        sig, d = signature(name, args), _digest(text)
        s = self.seen.get(sig)
        if s is not None and s["digest"] == d:
            s["same"] += 1
        else:
            s = self.seen[sig] = {"digest": d, "text": text, "summary": summary, "error": bool(error), "same": 2 if noop else 1}
            if not error and kind not in PURE_KINDS:
                self.epoch += 1     # something may have changed: earlier results no longer count
        s["epoch"] = self.epoch
        if s["same"] < 2:
            self.stale = 0
            return ""
        self._count(name)
        if error:
            return ""   # (failures get their own nudge in Agent._exec)
        return ("\n[You have now made this exact call %d times and got the same result. You already have it: use it to do the next step, "
                "or give your answer. Don't call it again.]" % s["same"])

    # ---- files changed back and forth ----------------------------------------------------------------------------
    FLIP_LIMIT = 2

    def file_blocked(self, name, path):
        """Before a change to PATH: the note the model gets when it has already undone its own changes to it FLIP_LIMIT
        times in this answer (the call isn't run), else ""."""
        n = self.flips.get(path, 0)
        if n < self.FLIP_LIMIT:
            return ""
        self._count(name, refused=True)
        return ("Not run: you have changed %s back to an earlier version %d times in this answer, so your edits cancel each "
                "other out. It isn't changed again now. Give your answer: say what the file does now, and what (if anything) "
                "is still wrong." % (os.path.basename(path), n))

    def file_changed(self, name, path, before, after):
        """After a call changed PATH from content digest BEFORE to AFTER. Returns a note when the file is now exactly as
        it was earlier in this answer (the model is undoing its own edits), else ""."""
        if not after or after == before:
            return ""
        states = self.files.setdefault(path, [])
        if before and before not in states:
            states.append(before)
        if after not in states:
            states.append(after)
            return ""
        self.flips[path] = self.flips.get(path, 0) + 1
        self._count(name)
        return ("\n[This change put %s back exactly as it was earlier in this answer: your edits are going back and forth "
                "and cancel each other out. Stop changing it. If it already does what was asked, say so; if not, read it "
                "once, make one final change, and answer.]" % os.path.basename(path))

    def reused_text(self, s):
        return ("(Same call as earlier in this answer, so it wasn't run again. Here is the result you already have:)\n%s\n"
                "[Use this result: do the next step, or give your answer. Don't call it again.]" % s["text"])

    def _count(self, name, refused=False):
        self.stale += 1
        self.repeats[name] = self.repeats.get(name, 0) + 1
        if refused:
            self._refused_now = True

    # ---- one model step ---------------------------------------------------------------------------------------
    def end_step(self):
        """After the calls of one model step. True when the answer should stop: the model made a refused call again
        on a later step, or a long run of calls brought nothing new."""
        if self._refused_now:
            self.refused_steps += 1
            self._refused_now = False
        return self.refused_steps >= 2 or self.stale >= self.stale_limit

    def describe(self):
        """'Calculator ×4, TodoWrite ×3': the tools the model kept repeating, most first."""
        top = sorted(self.repeats.items(), key=lambda kv: -kv[1])[:3]
        return ", ".join("%s \u00d7%d" % (n, c + 1) for n, c in top)
