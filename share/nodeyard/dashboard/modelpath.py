"""Why can't the model be reached? Checks every step between this server and the model, in order, and names the one
that broke, in plain words and with what to do about it.

    1. machine  its machine is in the cluster (Ready)
    2. server   the model's server (its pod) runs there and has loaded the model
    3. link     this server reaches that machine at all (its kubelet's port), over the LAN or Tailscale
    4. podnet   connections get through the pod network to the model's port
    5. there    (deep check) the model answers when asked on its own machine
    6. answer   the model answers from here

A ping that works while connections don't is its own case. Ping has no checksum the network card fills in, so it still
gets through a pod network whose other packets arrive with a wrong checksum and are thrown away; that happens when
cluster traffic is redirected over Tailscale (see lib/modules/tsfallback.sh, tsfb_checksums).

diagnose() with the default probes takes about 3 seconds at worst, so a failed chat can say why. The deep check also
runs a short helper pod on the model's machine (nodeexec.py: its answer comes back through the Kubernetes API, so it
arrives even when the pod network is dead).
"""
import argparse
import concurrent.futures
import http.client
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time

SPLIT_NS, SPLIT_SVC, SPLIT_PORT = "ai-split", "llama", 8080
OLLAMA_NS, OLLAMA_PORT = "ai-inference", 11434
KUBELET_PORT = 10250
PROBE_SECONDS = 3
RECENT = 600                   # a stop this recent explains a failed request
NOTE_EVERY = 600               # the same trouble goes into the two-day record this often at most
HELPER_SECONDS = 40
WAY_CAUSES = ("machine", "link", "podnet", "checksum", "blocked", "service")    # the model may be fine: the way to it isn't
K3S_BIN = "/var/lib/rancher/k3s/data/current/bin"

CSUM_AWK = ('awk \'$1=="Udp:"{if(!h){h=1;for(i=1;i<=NF;i++)k[i]=$i}else for(i=1;i<=NF;i++)if(k[i]=="InCsumErrors")print $i}\' '
            "/host/proc/1/net/snmp")


# --------------------------------------------------------------------------- probes

def _why(e):
    if isinstance(e, (socket.timeout, TimeoutError)):
        return "timed out"
    if isinstance(e, ConnectionRefusedError):
        return "refused"
    return str(getattr(e, "strerror", None) or e or type(e).__name__)


def parse_bad_sums(text):
    """UDP packets thrown away for a wrong checksum, from /proc/net/snmp; None when it isn't there."""
    rows = [ln.split() for ln in text.splitlines() if ln.startswith("Udp:")]
    if len(rows) >= 2 and "InCsumErrors" in rows[0]:
        try:
            return int(rows[1][rows[0].index("InCsumErrors")])
        except (IndexError, ValueError):
            pass
    return None


class Probe:
    """The real network, seen from this machine."""
    def __init__(self, slots=None):
        self.slots = slots          # () -> {"processing": bool}: is the model working on a request

    def tcp(self, host, port, timeout):
        t = time.time()
        try:
            socket.create_connection((host, port), timeout=timeout).close()
            return {"ok": True, "ms": round((time.time() - t) * 1000)}
        except OSError as e:
            return {"ok": False, "why": _why(e)}

    def health(self, host, port, path, timeout):
        t = time.time()
        conn = http.client.HTTPConnection(host, port, timeout=timeout)
        try:
            conn.request("GET", path, headers={"User-Agent": "nodeyard-dashboard"})
            status = conn.getresponse().status
            return {"status": status, "ms": round((time.time() - t) * 1000)}
        except (OSError, http.client.HTTPException) as e:
            return {"why": _why(e)}
        finally:
            conn.close()

    def ping(self, host, timeout):
        """True: it answers. False: it doesn't. None: this machine can't ping."""
        exe = shutil.which("ping")
        if not exe or not sys.platform.startswith("linux"):
            return None
        rc = subprocess.run([exe, "-c", "1", "-W", str(int(timeout)), host], capture_output=True, timeout=timeout + 2).returncode
        return {0: True, 1: False}.get(rc)

    def offload(self):
        """Does the network card fill in the pod network's checksums? "on", "off" or "" (can't tell)."""
        exe = shutil.which("ethtool") or os.path.join(K3S_BIN, "ethtool")
        if not os.path.exists(exe):
            return ""
        out = subprocess.run([exe, "-k", "flannel.1"], capture_output=True, text=True, timeout=3).stdout
        m = re.search(r"tx-checksum-ip-generic:\s*(on|off)", out)
        return m.group(1) if m else ""

    def bad_sums(self):
        try:
            with open("/proc/net/snmp", encoding="ascii", errors="replace") as f:
                return parse_bad_sums(f.read())
        except OSError:
            return None

    def is_local(self, ip):
        try:
            fam = socket.AF_INET6 if ipaddress.ip_address(ip).version == 6 else socket.AF_INET
            with socket.socket(fam, socket.SOCK_DGRAM) as s:
                s.bind((ip, 0))
            return True
        except (OSError, ValueError):
            return False

    def busy(self):
        return bool((self.slots() or {}).get("processing")) if self.slots else None


# --------------------------------------------------------------------------- what the cluster says

def find(state, target):
    """Where a chat target runs, from the cluster's state; None when there is no such model."""
    pods, ai = state.get("pods") or [], state.get("ai") or {}
    if target == "split":
        sp = ai.get("split")
        if not sp:
            return None
        mine = [p for p in pods if p.get("namespace") == SPLIT_NS and str(p.get("name", "")).startswith("llama-main")]
        # while it is being replaced there are two: the running one is the one to look at
        pod = next((p for p in mine if p.get("status") == "Running"), mine[0] if mine else None)
        svc = next((s for s in state.get("services") or [] if s.get("namespace") == SPLIT_NS and s.get("name") == SPLIT_SVC), None)
        t = {"label": sp.get("alias") or sp.get("model") or "the model", "ns": SPLIT_NS, "port": SPLIT_PORT, "path": "/health", "split": sp,
             "service": (svc or {}).get("cluster_ip") or "", "node": (pod or {}).get("node") or sp.get("main_node") or ""}
    else:
        m = re.match(r"^ollama:([a-z0-9-]+):(.+)$", target or "")
        pod = next((p for p in pods if m and p.get("namespace") == OLLAMA_NS and p.get("name") == m.group(1)), None)
        if not pod:
            return None
        t = {"label": m.group(2), "ns": OLLAMA_NS, "port": OLLAMA_PORT, "path": "/api/version", "split": None, "service": "", "node": pod.get("node") or ""}
    t["pod"] = pod
    t["ip"] = (pod or {}).get("ip") or ""
    t["machine"] = next((n for n in state.get("nodes") or [] if n.get("name") == t["node"]), None)
    return t


def ago(seconds):
    s = max(0, int(seconds))
    return "%d s ago" % s if s < 90 else "%d min ago" % round(s / 60) if s < 5400 else "%d h ago" % round(s / 3600)


def _stopped_why(reason):
    return {"OOMKilled": "its machine ran out of memory", "Error": "it hit an error", "Completed": "it exited"}.get(reason, reason or "no reason given")


# --------------------------------------------------------------------------- the check

def quietly(fn, *a, default=None):
    try:
        return fn(*a)
    except Exception:  # noqa: BLE001 -- a probe that can't run here means "not checked", never a failed diagnosis
        return default


def _remote_script(ip, port, path):
    return ('n(){ %s 2>/dev/null; }\na=$(n)\nif o=$(wget -q -T 6 -O - "http://%s:%d%s" 2>&1); then echo "health ok"; else echo "health no" $o; fi\n'
            'sleep 4\nb=$(n)\necho "bad_sums $((${b:-0} - ${a:-0}))"\necho end\n') % (CSUM_AWK, ip, port, path)


def _ask_there(t, probe, remote):
    """Ask the model from its own machine, while this server keeps knocking so damaged packets show up in its count."""
    try:
        ipaddress.IPv4Address(t["ip"])
    except ValueError:
        return {"error": "the model has no address yet"}
    stop = threading.Event()

    def knock():
        end = time.time() + HELPER_SECONDS * 2
        while not stop.is_set() and time.time() < end:
            quietly(probe.tcp, t["ip"], t["port"], 1)
            stop.wait(0.5)
    threading.Thread(target=knock, name="modelpath-knock", daemon=True).start()
    try:
        text = remote(t["node"], _remote_script(t["ip"], t["port"], t["path"]))
    except Exception as e:  # noqa: BLE001 -- no helper: say so and go on with what is known
        return {"error": str(e)[:200] or "the helper didn't run"}
    finally:
        stop.set()
    health = re.search(r"^health (ok|no)(.*)$", text or "", re.M)
    sums = re.search(r"^bad_sums (\d+)$", text or "", re.M)
    if not health:
        return {"error": "the helper on %s gave no answer" % t["node"]}
    return {"ok": health.group(1) == "ok", "why": health.group(2).strip()[:160], "bad_sums": int(sums.group(1)) if sums else None}


def gather(t, probe, remote=None):
    """Everything the network says about the way to the model."""
    node_ip = (t["machine"] or {}).get("internal_ip") or ""
    local = bool(node_ip and quietly(probe.is_local, node_ip))
    before = quietly(probe.bad_sums)
    no = {"ok": False, "why": "not checked"}
    front = t["service"] or t["ip"]
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        jobs = {}
        if node_ip and not local:
            jobs["kubelet"] = pool.submit(quietly, probe.tcp, node_ip, KUBELET_PORT, PROBE_SECONDS, default=no)
        if t["ip"]:
            jobs["pod"] = pool.submit(quietly, probe.tcp, t["ip"], t["port"], PROBE_SECONDS, default=no)
            jobs["ping"] = pool.submit(quietly, probe.ping, t["ip"], 2)
        if t["service"]:
            jobs["service"] = pool.submit(quietly, probe.tcp, t["service"], t["port"], PROBE_SECONDS, default=no)
        if front:
            jobs["health"] = pool.submit(quietly, probe.health, front, t["port"], t["path"], PROBE_SECONDS, default={"why": "not checked"})
        f = {k: j.result() for k, j in jobs.items()}
    f["local"], f["offload"] = local, quietly(probe.offload, default="") or ""
    if (f.get("health") or {}).get("status") == 200 and t["split"]:
        f["busy"] = quietly(probe.busy)
    if remote and t["node"] and (t["machine"] or {}).get("ready"):
        f["there"] = _ask_there(t, probe, remote)
    after = quietly(probe.bad_sums)
    f["bad_sums"] = max(0, after - before) if before is not None and after is not None else 0
    return f


def judge(t, f, now):
    """(cause, summary, what to do) from what was found. No I/O."""
    node, pod, sp, me = t["node"] or "its machine", t["pod"] or {}, t["split"], t["machine"]
    health, there = f.get("health") or {}, f.get("there") or {}
    tcp, svc, kubelet = f.get("pod") or {}, f.get("service"), f.get("kubelet")
    stopped = pod.get("last_finished") or 0
    crashed = bool(stopped and now - stopped < RECENT)
    ready = str(pod.get("ready", "")).split("/")[0] not in ("", "0")
    if sp and not sp.get("loaded"):
        return "unloaded", "The model isn't in memory.", "Press Load into memory on the AI page (or: nodeyard ai split load)."
    if me is None or not me.get("ready"):
        return ("machine", "%s, where the model runs, isn't reporting to the cluster, so nothing can reach the model." % node,
                "Check that %s is on and on the network. The model comes back by itself once it is." % node)
    if health.get("status") == 200:
        if crashed:
            return ("restarted", "The model's server stopped %s (%s) and is back now." % (ago(now - stopped), _stopped_why(pod.get("last_reason"))),
                    "Try again." + (" If it keeps happening, use a shorter context or a smaller model." if pod.get("last_reason") == "OOMKilled" else ""))
        return "ok", "The model answers now (in %d ms)." % health.get("ms", 0), ""
    if not pod or pod.get("status") != "Running" or not ready:
        if pod.get("last_reason") and (crashed or "Crash" in str(pod.get("status"))):
            oom = pod["last_reason"] == "OOMKilled"
            return ("crashed", "The model's server on %s keeps stopping: %s (%d restarts)." % (node, _stopped_why(pod["last_reason"]), pod.get("restarts") or 0),
                    "Load it with a shorter context or pick a smaller model." if oom else "Look at its log lines (nodeyard ai split status), then unload and load it again.")
        return "loading", "The model is still loading on %s." % node, "Wait for it. Its progress is on the AI page."
    if sp and sp.get("stale"):
        return "stale", "The model needs reloading: %s." % sp["stale"].get("why", "a part of it is gone"), "The dashboard reloads it when it's idle; Full refresh does it now."
    if health.get("status") == 503:
        return "loading", "The model's server on %s answers, but it is still loading the model." % node, "Wait a minute, then try again."
    if health.get("status"):
        return "odd", "The model's server answered HTTP %d to a health check." % health["status"], "Unload the model and load it again."
    hung = "Unload the model and load it again (nodeyard ai split unload, then load)." if sp else "Restart it: sudo k3s kubectl -n %s delete pod %s" % (t["ns"], pod.get("name", ""))
    if there.get("ok") is False:
        return "hung", "The model's server on %s doesn't answer, not even on %s itself." % (node, node), hung
    if tcp.get("ok"):
        if svc and not svc.get("ok"):
            return ("service", "The model can be reached directly, but not through its cluster address (%s)." % t["service"],
                    "Kubernetes' address rules on this server are out of date. Restart k3s here: sudo systemctl restart k3s")
        return "hung", "The model's server on %s takes the connection but doesn't answer." % node, hung
    if tcp.get("why") == "refused":
        return "hung", "The model's server on %s isn't listening." % node, hung
    if kubelet and not kubelet.get("ok"):
        return ("link", "This server can't reach %s (%s: %s)." % (node, me.get("internal_ip") or "no address", kubelet.get("why")),
                "Check its network. If both machines have Tailscale, nodeyard switches to it by itself: nodeyard tailscale-fallback status")
    if f.get("ping"):
        damaged = (there.get("bad_sums") or 0) + (f.get("bad_sums") or 0)
        if damaged or (me.get("server_path") == "tailscale" and f.get("offload") != "off"):
            return ("checksum", "Ping reaches the model on %s, but connections don't: their packets arrive with a wrong checksum and are thrown away." % node,
                    "nodeyard fixes this by itself within half a minute when this server and %s both have this version and its timer. "
                    "If it stays, run this on both: sudo nodeyard relink-watch install" % node)
        return ("blocked", "Ping reaches the model on %s, but connections to it don't get through." % node,
                "Something between the machines drops them. Check the firewall on both (nodeyard doctor), and that UDP port 8472 is open between them.")
    return ("podnet", "This server reaches %s, but not the pod network on it, where the model runs." % node,
            "Check that UDP port 8472 is open between the machines, then restart k3s on %s: sudo systemctl restart k3s-agent" % node)


def explain_steps(t, f, cause, now):
    """The steps, each ok, fail, warn or skip (not checked), with what was seen."""
    node, me, pod = t["node"] or "?", t["machine"] or {}, t["pod"] or {}
    tcp, svc, kubelet, health, there = (f.get(k) or {} for k in ("pod", "service", "kubelet", "health", "there"))
    up = health.get("status") == 200
    out = []

    def add(sid, label, state, detail):
        out.append({"id": sid, "label": label, "state": state, "detail": detail})
    add("machine", "%s is in the cluster" % node, "ok" if me.get("ready") else "fail", "Ready" if me.get("ready") else "Kubernetes hasn't heard from it")
    run = pod.get("status") == "Running" and str(pod.get("ready", "")).split("/")[0] not in ("", "0")
    seen = "%s, %s" % (pod.get("status") or "not there", "ready" if run else "not ready")
    if pod.get("restarts"):
        seen += ", %d restart%s" % (pod["restarts"], "" if pod["restarts"] == 1 else "s")
    if pod.get("last_finished"):
        seen += "; last stopped %s: %s" % (ago(now - pod["last_finished"]), _stopped_why(pod.get("last_reason")))
    add("server", "The model's server runs there", "ok" if run and cause != "restarted" else "warn" if run or cause == "loading" else "fail", seen)
    via = " over Tailscale (its LAN address doesn't answer)" if me.get("server_path") == "tailscale" else ""
    if f.get("local"):
        add("link", "This server reaches %s" % node, "ok", "same machine")
    elif kubelet:
        add("link", "This server reaches %s" % node, "ok" if kubelet.get("ok") else "fail",
            ("%s answered in %d ms%s" % (me.get("internal_ip"), kubelet.get("ms", 0), via)) if kubelet.get("ok") else "%s: %s%s" % (me.get("internal_ip"), kubelet.get("why"), via))
    else:
        add("link", "This server reaches %s" % node, "skip", "its address isn't known")
    bits = []
    if tcp:
        bits.append("%s:%d %s" % (t["ip"], t["port"], "answered in %d ms" % tcp.get("ms", 0) if tcp.get("ok") else tcp.get("why")))
    if svc and svc.get("ok") != tcp.get("ok"):
        bits.append("cluster address %s %s" % (t["service"], "answered" if svc.get("ok") else svc.get("why")))
    if tcp and not tcp.get("ok") and f.get("ping") is not None:
        bits.append("ping %s" % ("gets through" if f["ping"] else "doesn't get through either"))
    if f.get("bad_sums"):
        bits.append("%d damaged packets arrived here meanwhile" % f["bad_sums"])
    if there.get("bad_sums"):
        bits.append("%d damaged packets arrived on %s meanwhile" % (there["bad_sums"], node))
    if f.get("offload") == "on" and via and not tcp.get("ok"):
        bits.append("the network card here still fills in checksums")
    through = up or (tcp.get("ok") and (not svc or svc.get("ok")))
    add("podnet", "Connections reach the model's port", "ok" if through else "skip" if not tcp and not svc else "fail", "; ".join(bits) or "the model has no address")
    if there:
        add("there", "It answers on its own machine", "skip" if "ok" not in there else "ok" if there["ok"] else "fail",
            there.get("error") or ("yes" if there["ok"] else there.get("why") or "no answer"))
    if up:
        add("answer", "The model answers", "ok", "in %d ms%s" % (health.get("ms", 0), "; it's working on another request right now, so yours may wait" if f.get("busy") else ""))
    elif not through:
        add("answer", "The model answers", "skip", "nothing gets that far")
    else:
        add("answer", "The model answers", "fail", "HTTP %d" % health["status"] if health.get("status") else str(health.get("why") or "no answer"))
    return out


def clean_log(text, keep=6):
    lines = [re.sub(r"^\d{4}-\d\d-\d\dT[\d:.]+Z\s?", "", ln).rstrip() for ln in (text or "").splitlines()]
    return [ln[:300] for ln in lines if ln.strip()][-keep:]


def diagnose(state, target="split", probe=None, now=None, remote=None, logs=None):
    """{"ok", "cause", "summary", "fix", "steps", "log", ...}. remote(node, script) and logs(ns, pod) make it the deep check."""
    now = now or time.time()
    t0 = time.time()
    t = find(state or {}, target)
    if t is None:
        return {"ok": False, "cause": "none", "summary": "There is no such model on the cluster.", "fix": "Pick one on the AI page.", "steps": [],
                "log": [], "target": target, "node": "", "model": "", "deep": bool(remote), "time": now, "took": 0}
    f = {} if t["split"] and not t["split"].get("loaded") else gather(t, probe or Probe(), remote)
    cause, summary, fix = judge(t, f, now)
    log = clean_log(quietly(logs, t["ns"], t["pod"]["name"], default="")) if logs and t["pod"] else []
    return {"ok": cause in ("ok", "restarted"), "cause": cause, "summary": summary, "fix": fix, "steps": explain_steps(t, f, cause, now) if f else [], "log": log,
            "target": target, "node": t["node"], "model": t["label"], "deep": bool(remote), "time": now, "took": round(time.time() - t0, 1)}


def sentence(result):
    """The result as one line, for a failed chat or the log."""
    if result["cause"] == "ok":
        return "It answers again now, so this was a short drop-out: try again."
    return " ".join(x for x in (result["summary"], result["fix"]) if x)


class Checker:
    """diagnose() for the dashboard: one deep check at a time, the last result kept, trouble noted in the two-day record."""
    def __init__(self, ctx, kubeconfig="", slots=None):
        self.ctx, self.kubeconfig, self.slots = ctx, kubeconfig, slots
        self.lock, self.deep_lock = threading.Lock(), threading.Lock()
        self.last, self.noted = None, ("", 0.0)

    def _remote(self, node, script):
        import nodeexec
        return nodeexec.run(self.kubeconfig, node, script, host=False, deadline=HELPER_SECONDS, kind="modelcheck")

    def _logs(self, ns, pod):
        from diaglog import redact
        return redact(self.ctx.source.logs(ns, pod, "", 40))

    def probe(self):
        return Probe(self.slots)

    def check(self, target="split", deep=False):
        state = self.ctx.store.snapshot().get("state") or {}
        if not deep:
            return self._keep(diagnose(state, target, self.probe()))
        if not self.deep_lock.acquire(blocking=False):
            raise RuntimeError("A deep check is already running.")
        try:
            return self._keep(diagnose(state, target, self.probe(), remote=self._remote, logs=self._logs))
        finally:
            self.deep_lock.release()

    def _keep(self, r):
        rec = getattr(self.ctx, "diaglog", None)
        with self.lock:
            self.last = r
            fresh = r["cause"] not in ("ok", "none", "unloaded", "loading") and (r["cause"] != self.noted[0] or r["time"] - self.noted[1] > NOTE_EVERY)
            if fresh:
                self.noted = (r["cause"], r["time"])
        if fresh and rec is not None:
            seen = "; ".join("%s: %s (%s)" % (s["label"], s["state"], s["detail"]) for s in r["steps"])
            quietly(lambda: rec.note("model-unreachable", r["summary"], detail=seen[:1500], level="warning", ref=r["target"], node=r["node"]))
        return r

    def explain(self, target):
        """One line on why a request to the model just failed; "" when that can't be told. Never raises."""
        r = quietly(self.check, target)
        return sentence(r) if r else ""


# --------------------------------------------------------------------------- nodeyard ai split diagnose

MARK = {"ok": "OK  ", "fail": "FAIL", "warn": "NOTE", "skip": "-   "}


def text_report(r):
    out = ["%s  %s: %s" % (MARK[s["state"]], s["label"], s["detail"]) for s in r["steps"]]
    out += [""] * bool(out) + [r["summary"]]
    if r["fix"]:
        out.append("What to do: " + r["fix"])
    if r["log"]:
        out += ["", "The model's last log lines:"] + ["  " + ln for ln in r["log"]]
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="modelpath.py")
    ap.add_argument("--kubeconfig", default="")
    ap.add_argument("--demo", action="store_true")
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    import types
    import demo
    import kube
    try:
        source = demo.DemoSource() if a.demo else kube.KubeSource(a.kubeconfig)
        state = source.collect()
    except kube.KubeError as e:
        print("Couldn't read the cluster: %s" % e, file=sys.stderr)
        return 1
    ctx = types.SimpleNamespace(store=types.SimpleNamespace(snapshot=lambda: {"state": state}), source=source)
    if a.demo:
        import demoai
        checker = demoai.DemoPath(ctx, demoai.DemoAI(ctx.store))
    else:
        checker = Checker(ctx, a.kubeconfig)
    r = checker.check("split", deep=not a.quick)
    print(json.dumps(r) if a.json else text_report(r))
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
