"""Quick answers for "Max for RAM": the largest context a model gets when it loads with --ctx max.

The exact figure comes from a dry-run plan (`nodeyard ai split plan --ctx max`), the same sizing
the load does. It reads every node's memory and the model's GGUF header, and on a cluster with a
node that keeps dropping out it took minutes. The dialog showed an empty box meanwhile, so people
gave up on Max and started the model with the 8k in the box. So now:

  * the plan runs in the background, at most one per question, and its answer is kept on disk;
  * an ask waits a moment for it, then gets the best quick estimate: the last answer to the same
    question, or one for another KV cache type scaled to this one (the cache per token is all
    that changes between them);
  * with nothing to go on it says it is still working it out. It never makes a number up, and a
    load asked for with "max" sizes the context itself whatever this says.
"""
import json
import os
import re
import threading
import time

import ctxplan

FRESH = 120           # seconds an exact answer is given as it is
FIRST_WAIT = 2.5      # seconds an ask waits for the exact answer before it gets an estimate
PLAN_TIMEOUT = 300    # a background plan's time limit
RETRY_AFTER = 30      # a failed plan is reported for this long before it is tried again
KEEP = 200            # answers kept on disk (the oldest go first)


def parse(text):
    """{"ctx": N, "max": M[, "trained": T][, "ram": {...}]} from a --ctx max plan's output, or None.
    "ram" is what the slider needs to say how much memory a context leaves free (_ram)."""
    full = _full_answer(text)
    if full is not None:
        return full
    m = re.search(r"Context: (\d+) tokens", text) or re.search(r"Context set to (\d+) tokens", text)
    if not m:
        return None
    ctx = int(m.group(1))
    top = re.search(r"could hold up to (\d+)", text)
    out = {"ctx": ctx, "max": max(ctx, int(top.group(1))) if top else ctx}
    trained = re.search(r"Trained context: (\d+) tokens", text)
    if trained and int(trained.group(1)) > 0:
        out["trained"] = int(trained.group(1))
    return out


def _full_answer(text):
    """The answer in the plan's "Context plan: N {json}" line (ai_split.sh prints it for NODEYARD_SPLIT_PLAN_JSON=1),
    or None when there is none or it doesn't read."""
    m = re.search(r"^Context plan: (\d+) (\{.*\})\s*$", text, re.M)
    if not m:
        return None
    try:
        plan = json.loads(m.group(2))
        ctx = int(m.group(1))
        out = {"ctx": ctx, "max": max(ctx, int(plan["max"])), "ram": _ram(plan)}
        if int(plan.get("n_ctx_train") or 0) > 0:
            out["trained"] = int(plan["n_ctx_train"])
        return out
    except (KeyError, TypeError, ValueError):
        return None


def _ram(plan):
    """What the slider needs: the cache's bytes per token, and for each machine (or graphics card) that holds a part of
    the model its MiB in total, free, for the model, for other buffers, and the least to leave free."""
    out = {"kv_per_tok": float(plan["kv_per_tok"]), "places": []}
    for p in plan["places"]:
        row = {k: int(p[k]) for k in ("total", "free", "model", "other", "card", "vram", "least")}
        out["places"].append(dict(row, name=str(p["name"]), gpu=bool(p["gpu"]), share=float(p["share"])))
    if int(plan.get("fast") or 0) > 0:
        out["fast"] = int(plan["fast"])   # tokens up to which the whole model stays on the graphics card
    return out


def question(p):
    """The cache key for a plan's parameters."""
    return json.dumps(p, sort_keys=True)


def scale(answer, from_kv, to_kv):
    """An answer worked out for one KV cache type, for another: what each node can spend on the cache
    doesn't depend on the type, only the bytes per token do. Rounded down like the planner, and never
    over the model's trained context when that is known."""
    ratio = ctxplan.KV_ELEM_BYTES[from_kv] / ctxplan.KV_ELEM_BYTES[to_kv]
    cap = int(answer.get("trained") or 0) or ctxplan.CTX_HARD_CAP

    def one(n):
        return min(cap, int(int(n) * ratio) // ctxplan.CTX_STEP * ctxplan.CTX_STEP)

    ctx = one(answer["ctx"])
    if ctx < ctxplan.CTX_MIN:
        return None
    out = {"ctx": ctx, "max": max(ctx, one(answer.get("max") or answer["ctx"]))}
    if answer.get("trained"):
        out["trained"] = answer["trained"]
    ram = answer.get("ram")
    if ram:
        out["ram"] = dict(ram, kv_per_tok=ram["kv_per_tok"] / ratio)
        if ram.get("fast"):
            out["ram"]["fast"] = one(ram["fast"])
    return out


class CtxMax:
    """Background "Max for RAM" plans and their answers, for /api/ai/ctxmax.

    backend: has run("plan", p[, env=...]), job(id, since), cancel_job(id) and optionally
    model_location(file) -> (node, bytes). loaded_model() -> the split model holding memory now, or ""."""

    def __init__(self, backend, path="", clock=time.time, sleep=time.sleep, extra_key=lambda: [], loaded_model=lambda: ""):
        self.backend = backend
        self.path = path
        self.clock = clock
        self.sleep = sleep
        self.extra_key = extra_key    # Tuning's per-node reserve/threads change the answer: part of the key
        self.loaded_model = loaded_model
        self.lock = threading.Lock()
        self.answers = self._load()   # key -> {"at": time, "answer": {...}}
        self.running = {}             # key -> threading.Event, set when that plan ends
        self.failed = {}              # key -> (time, error)

    # -- the store on disk ------------------------------------------------------------------

    def _load(self):
        if not self.path:
            return {}
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {}
        out = {}
        for key, hit in (data.get("answers") or {}).items() if isinstance(data, dict) else ():
            try:
                answer = hit["answer"]
                if int(answer["ctx"]) >= ctxplan.CTX_MIN and float(hit["at"]) > 0:
                    out[key] = {"at": float(hit["at"]), "answer": answer}
            except (KeyError, TypeError, ValueError):
                continue
        return out

    def _save(self):
        """Under self.lock."""
        if not self.path:
            return
        keep = dict(sorted(self.answers.items(), key=lambda kv: kv[1]["at"])[-KEEP:])
        self.answers = keep
        tmp = self.path + ".tmp"
        try:
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"answers": keep}, f)
            os.replace(tmp, self.path)
        except OSError:
            pass   # only a cache: the next plan works it out again

    # -- asking ------------------------------------------------------------------------------

    def _key(self, p):
        return question(dict(p, tuning=list(self.extra_key() or [])))

    def ask(self, p, wait=FIRST_WAIT):
        """The answer for these plan parameters (file, local/repo, kv_cache, nodes; ctx "max").
        Returns {"ctx", "max", "exact": True} when it's known, an estimate ({"estimate": True, "pending": ...})
        while a plan works it out, {"pending": True} with nothing to go on yet, or {"error": ...}."""
        key = self._key(p)
        with self.lock:
            out = self._exact(key)
            if out is not None:
                return out
            done = self.running.get(key)
            failed = self.failed.get(key)
            if done is None and not (failed and self.clock() - failed[0] < RETRY_AFTER):
                done = self._start(key, p)
        if done is not None and wait > 0:
            done.wait(wait)
        with self.lock:
            out = self._exact(key)
            if out is not None:
                return out
            pending = key in self.running
            failed = self.failed.get(key)
            out = self._estimate(key, p)
        if out is not None:
            out["pending"] = pending
            if failed and not pending:
                out["note"] = failed[1]
            return out
        if pending:
            return {"pending": True}
        return {"error": failed[1] if failed else "Couldn't work out the max."}

    def _exact(self, key):
        """Under self.lock."""
        hit = self.answers.get(key)
        if hit and self.clock() - hit["at"] < FRESH:
            return dict(hit["answer"], exact=True, age=max(0, int(self.clock() - hit["at"])))
        return None

    def _estimate(self, key, p):
        """Under self.lock: the last answer to this question (any age), else one for another KV cache type."""
        hit = self.answers.get(key)
        if hit:
            return dict(hit["answer"], exact=False, estimate=True, basis="earlier", age=max(0, int(self.clock() - hit["at"])))
        kv = str(p.get("kv_cache") or "f16")
        best = None
        for other in ctxplan.KV_ELEM_BYTES:
            if other == kv:
                continue
            hit = self.answers.get(self._key(dict(p, kv_cache=other)))
            if hit and (best is None or hit["at"] > best[1]["at"]):
                best = (other, hit)
        if best is None:
            return None
        scaled = scale(best[1]["answer"], best[0], kv)
        if scaled is None:
            return None
        if best[1]["answer"].get("measured_with"):
            scaled["measured_with"] = best[1]["answer"]["measured_with"]
        return dict(scaled, exact=False, estimate=True, basis=best[0], age=max(0, int(self.clock() - best[1]["at"])))

    # -- the background plan -----------------------------------------------------------------

    def _start(self, key, p):
        """Under self.lock."""
        done = threading.Event()
        self.running[key] = done
        self.failed.pop(key, None)
        threading.Thread(target=self._plan, args=(key, dict(p), done), name="nodeyard-ctxmax", daemon=True).start()
        return done

    def _env(self, p):
        """What the plan is told: to print the memory numbers too, and where a downloaded file is (from the disk
        inventory, so it needn't scan every disk)."""
        env = {"NODEYARD_SPLIT_PLAN_JSON": "1"}
        where = getattr(self.backend, "model_location", None)
        if not (p.get("local") is True and callable(where)):
            return env
        try:
            found = where(str(p.get("file") or ""))
        except Exception:  # noqa: BLE001 -- only a shortcut: without it the plan scans the disks
            return env
        if found:
            node, size = found
            env["NODEYARD_SPLIT_LOCAL_AT"] = "%s %d" % (node, int(size))
        return env

    def _plan(self, key, p, done):
        answer, error = None, None
        try:
            jid = self.backend.run("plan", p, env=self._env(p))
            lines, since, status, end = [], 0, "running", time.monotonic() + PLAN_TIMEOUT
            while True:
                v = self.backend.job(jid, since)
                if v is None:
                    status = "failed"
                    break
                lines += [x if isinstance(x, str) else str((x or {}).get("text", "")) for x in v.get("lines") or []]
                since, status = v.get("next", since), v.get("status") or "failed"
                if status != "running" or time.monotonic() >= end:
                    break
                self.sleep(1)
            if status == "running":
                try:
                    self.backend.cancel_job(jid)
                except Exception:  # noqa: BLE001
                    pass
                error = "Working out the max took over %d minutes. The model still sizes its context to the RAM when it loads." % (PLAN_TIMEOUT // 60)
            else:
                answer = parse("\n".join(lines))
                if answer is None:
                    last = next((ln.strip() for ln in reversed(lines) if ln.strip()), "")
                    error = "Couldn't work out the max%s" % (": " + last[:200] if last else ".")
        except Exception as e:  # noqa: BLE001 -- AIError (busy, nodeyard missing) or anything else: say it, don't die
            error = str(e) or "Couldn't work out the max."
        if answer is not None:
            try:
                model = self.loaded_model()
            except Exception:  # noqa: BLE001
                model = ""
            if model:
                answer["measured_with"] = model   # its memory is counted as free: it unloads before the new one loads
        with self.lock:
            if answer is not None:
                self.answers[key] = {"at": self.clock(), "answer": answer}
                self.failed.pop(key, None)
                self._save()
            else:
                self.failed[key] = (self.clock(), error)
            self.running.pop(key, None)
        done.set()
