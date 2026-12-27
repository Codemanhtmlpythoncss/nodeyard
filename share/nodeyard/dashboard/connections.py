"""Device connections: each machine's Wi-Fi/LAN and Tailscale addresses, checked separately and followed across
address changes, with per-device manual overrides.

Where addresses come from (nothing registers itself, so nothing unauthenticated can claim to be a device):
  - the node agent (read-only DaemonSet, token-protected, host network): every interface with its IPv4 address,
    whether it is wireless, and Tailscale's interface;
  - Kubernetes' own node addresses (InternalIP, ExternalIP);
  - the addresses you type in (overrides), which automatic discovery never replaces.

A device is identified by its machine ID (from Kubernetes' nodeInfo), not by its name or address, so a new DHCP lease
or Tailscale address doesn't make it a different device. A changed address is only used once it has answered; until
then the last address that worked is kept (and shown as last known good).

Each path is checked on its own by connecting to what the dashboard really uses on that machine: the node agent
(port 9093) and, to tell "machine up, agent down" apart from "unreachable", the kubelet (port 10250). Checks run in
parallel with short timeouts, so one offline device doesn't slow the others. ICMP ping is not used: a firewall that
drops ping says nothing about whether the services work.

The address checked here is the one the dashboard uses (targets) and shows (annotate): one you typed goes first and is
never swapped for a discovered one.
"""
import concurrent.futures
import errno
import ipaddress
import json
import os
import random
import re
import socket
import tempfile
import threading
import time

AGENT_PORT, KUBELET_PORT = 9093, 10250
TAILSCALE_V4 = ipaddress.ip_network("100.64.0.0/10")
TAILSCALE_V6 = ipaddress.ip_network("fd7a:115c:a1e0::/48")
HOST_RE = re.compile(r"^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*\.?$")
DEFAULT_SETTINGS = {"discovery": True, "auto_update": True, "failover": True, "preference": "auto", "monitor": True,
                    "interval": 60, "timeout": 2.0, "lan_enabled": True, "tailscale_enabled": True, "lan_override": "", "tailscale_override": ""}
PATHS = ("lan", "tailscale")
TICK = 15
# Source ports that `nodeyard tailscale-fallback` never redirects (TSFB_PORTS in lib/modules/tsfallback.sh). Without them
# a check of a LAN address would travel over Tailscale while the fallback is on, and call the LAN fine.
DIRECT_PORTS = (28100, 28299)


class ConnectionError_(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.code = code


def is_tailscale(address):
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return ip in (TAILSCALE_V6 if ip.version == 6 else TAILSCALE_V4)


def valid_address(value):
    """An IP address or host name someone may type; never a URL, port, loopback, multicast or 'any' address."""
    value = str(value or "").strip()
    if not value:
        return ""
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        if HOST_RE.match(value) and not value.lower().startswith("localhost"):
            return value.rstrip(".")
        raise ConnectionError_("“%s” isn't an IP address or host name." % value[:80])
    if ip.is_loopback or ip.is_multicast or ip.is_unspecified or ip.is_link_local:
        raise ConnectionError_("%s can't be a device's address (loopback, multicast, link-local or unspecified)." % value)
    return str(ip)


def identity(node):
    return node.get("machine_id") or node.get("system_uuid") or ("name:" + node.get("name", ""))


def discover(node):
    """{'lan': [...], 'tailscale': [...]} addresses, best first, each {'address', 'iface', 'wireless', 'source'}."""
    found = {"lan": [], "tailscale": []}
    seen = set()

    def add(path, address, iface, wireless, source):
        if not address or address in seen:
            return
        seen.add(address)
        found[path].append({"address": address, "iface": iface, "wireless": bool(wireless), "source": source})

    nics = (((node.get("hw") or {}).get("hardware") or {}).get("nics")) or []
    for nic in sorted(nics, key=lambda n: (not n.get("cluster"), bool(n.get("wireless")), n.get("name", ""))):
        address = nic.get("ipv4") or ""
        if not address or nic.get("up") is False:
            continue
        name = nic.get("name", "")
        if name.startswith("tailscale") or is_tailscale(address):
            add("tailscale", address, name, False, "node agent")
        else:
            add("lan", address, name, nic.get("wireless"), "node agent")
    for a in node.get("addresses") or []:
        if a.get("type") in ("InternalIP", "ExternalIP"):
            address = a.get("address", "")
            add("tailscale" if is_tailscale(address) else "lan", address, "", False, "Kubernetes " + a["type"])
    if is_tailscale(node.get("tailscale_ip") or ""):      # what the machine itself reported (nodeyard/tailscale-ip)
        add("tailscale", node["tailscale_ip"], "", False, "Kubernetes")
    return found


def tcp_probe(address, port, timeout):
    """(ok, milliseconds, error) for one TCP connection."""
    t0 = time.monotonic()
    try:
        with socket.create_connection((address, port), timeout=timeout):
            return True, round((time.monotonic() - t0) * 1000, 1), ""
    except OSError as e:
        return False, None, (e.strerror or str(e) or e.__class__.__name__)[:120]


def direct_probe(address, port, timeout):
    """tcp_probe for a Wi-Fi/LAN address, kept off the Tailscale fallback's redirect (see DIRECT_PORTS)."""
    for _ in range(4):
        t0 = time.monotonic()
        try:
            with socket.create_connection((address, port), timeout=timeout, source_address=("", random.randint(*DIRECT_PORTS))):
                return True, round((time.monotonic() - t0) * 1000, 1), ""
        except OSError as e:
            if e.errno not in (errno.EADDRINUSE, errno.EADDRNOTAVAIL):      # (that source port is taken: try another)
                return False, None, (e.strerror or str(e) or e.__class__.__name__)[:120]
    return tcp_probe(address, port, timeout)


class Connections:
    def __init__(self, store, state_dir, probe=None, clock=time.time, demo=False):
        self.store = store
        self.path = os.path.join(state_dir, "devices.json")
        self.probe = probe or (self._demo_probe if demo else tcp_probe)
        self.lan_probe = probe or (self._demo_probe if demo else direct_probe)
        self.clock = clock
        self.lock = threading.RLock()
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=12, thread_name_prefix="nodeyard-connections")
        self.records = self._load()
        self.live = {}            # node name -> the id of its current record (an old record can have the same name)
        self.stop = threading.Event()
        self.thread = None
        self.active = None        # plugins.py: is device monitoring turned on?

    # -- storage ------------------------------------------------------------------------------------------------

    def _load(self):
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return data.get("devices", {}) if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self):
        try:
            os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
            fd, tmp = tempfile.mkstemp(prefix=".devices-", dir=os.path.dirname(self.path))
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"devices": self.records}, f)
            os.replace(tmp, self.path)
        except OSError:
            pass

    def _record(self, node):
        did = identity(node)
        rec = self.records.get(did)
        if rec is None:
            # A device seen before under another identity (e.g. before machine IDs were read) keeps its settings.
            old = next((k for k, r in self.records.items() if k.startswith("name:") and r.get("name") == node.get("name")), None)
            rec = self.records.pop(old) if old else {"settings": dict(DEFAULT_SETTINGS), "history": []}
            rec.update({"id": did})
            self.records[did] = rec
        rec["name"] = node.get("name", "")
        rec.setdefault("settings", dict(DEFAULT_SETTINGS))
        for k, v in DEFAULT_SETTINGS.items():
            rec["settings"].setdefault(k, v)
        for path in PATHS:
            rec.setdefault(path, {"address": "", "last_good": "", "verified_at": None, "candidate": "", "state": "unknown", "checked_at": None,
                                  "error": "", "ms": None, "agent": None, "kubelet": None, "detected": []})
        rec.setdefault("history", [])
        return rec

    def _event(self, rec, text):
        rec["history"].append({"time": self.clock(), "text": text})
        del rec["history"][:-20]

    # -- checking ------------------------------------------------------------------------------------------------

    def tick(self, now=None, force_ids=None):
        """Discover addresses and check every path that is due (or every path of FORCE_IDS)."""
        now = self.clock() if now is None else now
        nodes = (self.store.snapshot().get("state") or {}).get("nodes") or []
        jobs, live = [], {}
        with self.lock:
            for node in nodes:
                rec = self._record(node)
                live[rec["name"]] = rec["id"]
                s = rec["settings"]
                rec["k8s_ready"] = bool(node.get("ready"))
                detected = discover(node) if s["discovery"] else {"lan": [], "tailscale": []}
                for path in PATHS:
                    p = rec[path]
                    p["detected"] = detected[path]
                    if not s[path + "_enabled"]:
                        p.update(state="off", candidate="", error="")
                        continue
                    override = s[path + "_override"]
                    if override:
                        candidate = override
                        # A typed address is authoritative: use it straight away, without
                        # waiting for it to answer (the machine may be off right now). The
                        # probe below still reports whether it's reachable.
                        p["address"] = override
                    elif p["address"] and not s["auto_update"]:
                        candidate = p["address"]          # keep the address it has; changes are shown, not followed
                    else:
                        candidate = (detected[path][0]["address"] if detected[path] else "") or p["last_good"]
                    if candidate != p["candidate"]:
                        if p["candidate"] and candidate:
                            self._event(rec, "%s address %s → %s (%s); checking it" % (path_name(path), p["candidate"], candidate, "your override" if override else "discovered"))
                        p["candidate"] = candidate
                        p["checked_at"] = None          # check a new address now
                    if not candidate:
                        p.update(state="no address", error="")
                        continue
                    due = p["checked_at"] is None or now - p["checked_at"] >= s["interval"] or (force_ids and rec["id"] in force_ids)
                    if s["monitor"] and due or (force_ids and rec["id"] in force_ids):
                        jobs.append((rec["id"], path, candidate, float(s["timeout"])))
            self.live = live
        results = {}
        futs = {(rid, path): self.pool.submit(self._check, address, timeout, path) for rid, path, address, timeout in jobs}
        for key, fut in futs.items():
            try:
                results[key] = fut.result(timeout=30)
            except Exception as e:  # noqa: BLE001
                results[key] = {"agent": [False, None, str(e)], "kubelet": [False, None, str(e)]}
        with self.lock:
            for (rid, path), r in results.items():
                rec = self.records.get(rid)
                if rec:
                    self._apply(rec, path, r, now)
            for rec in self.records.values():
                if rec.get("name") in {n.get("name") for n in nodes}:
                    self._summarise(rec)
            self._save()
        return len(jobs)

    def _check(self, address, timeout, path="lan"):
        probe = self.lan_probe if path == "lan" else self.probe
        return {"agent": list(probe(address, AGENT_PORT, timeout)), "kubelet": list(probe(address, KUBELET_PORT, timeout))}

    def _apply(self, rec, path, r, now):
        p, s = rec[path], rec["settings"]
        agent_ok, kubelet_ok = r["agent"][0], r["kubelet"][0]
        p.update(checked_at=now, agent=agent_ok, kubelet=kubelet_ok, ms=r["agent"][1] if agent_ok else r["kubelet"][1])
        if agent_ok or kubelet_ok:
            p["state"] = "reachable" if agent_ok else "partial"
            p["error"] = "" if agent_ok else "The machine answers, but the node agent doesn't (%s)." % r["agent"][2]
            if p["candidate"] != p["address"]:
                self._event(rec, ("%s address verified: now %s (was %s)" % (path_name(path), p["candidate"], p["address"])) if p["address"]
                            else "%s address found: %s" % (path_name(path), p["candidate"]))
                p["address"] = p["candidate"]
            p["last_good"], p["verified_at"] = p["candidate"], now
        else:
            p["state"] = "unreachable"
            p["error"] = "No answer on %s (agent: %s; kubelet: %s)." % (p["candidate"], r["agent"][2], r["kubelet"][2])

    def _summarise(self, rec):
        lan, ts = rec["lan"]["state"], rec["tailscale"]["state"]
        ok = {path for path in PATHS if rec[path]["state"] == "reachable"}
        partial = {path for path in PATHS if rec[path]["state"] == "partial"}
        if ok == set(PATHS):
            status = "both"
        elif ok:
            status = next(iter(ok))
        elif partial:
            status = "partial"
        elif "unreachable" in (lan, ts):
            status = "unreachable"
        else:
            status = "unknown"
        pref = rec["settings"]["preference"]
        order = ["lan", "tailscale"] if pref in ("auto", "lan") else ["tailscale", "lan"]
        chosen = next((path for path in order if rec[path]["state"] == "reachable"), None)
        if pref in ("lan", "tailscale") and not rec["settings"]["failover"] and chosen != pref:
            chosen = pref if rec[pref]["state"] == "reachable" else None
        if rec.get("preferred") and chosen and rec["preferred"] != chosen:
            old = rec["preferred"]
            if rec[old]["state"] == "reachable":   # the preferred path came back
                self._event(rec, "Switched back to %s (it answers again)" % path_name(chosen))
            else:
                self._event(rec, "Switched to %s (%s is %s)" % (path_name(chosen), path_name(old), rec[old]["state"]))
        rec["preferred"] = chosen
        rec["status"] = status

    # -- what other parts and the pages use ----------------------------------------------------------------------

    def _current(self, node_name):
        """The record of the node called NODE_NAME: the live one, not an old one that had the same name."""
        rec = self.records.get(self.live.get(node_name) or "")
        return rec or next((r for r in self.records.values() if r.get("name") == node_name), None)

    def targets(self, node_name, default=""):
        """The addresses to reach a node on, in the order to try them. DEFAULT is Kubernetes' own address for it.

        A typed address replaces what was found for that path. The path you prefer goes first (Wi-Fi/LAN unless you chose
        Tailscale), except that one which failed its last check is tried last. With failover off, only the first is used."""
        with self.lock:
            rec = self._current(node_name)
            if not rec or "settings" not in rec:
                return [default] if default else []
            s = dict(DEFAULT_SETTINGS, **rec["settings"])
            own = "tailscale" if is_tailscale(default) else "lan"
            order = [p for p in (("tailscale", "lan") if s["preference"] == "tailscale" else PATHS) if s[p + "_enabled"]]
            groups = []
            for path in order if s["failover"] else order[:1]:
                p = rec.get(path) or {}
                if s[path + "_override"]:
                    found = [s[path + "_override"]]
                else:
                    found = [default if path == own else "", p.get("address") or p.get("last_good") or ""]
                groups.append((p.get("state") == "unreachable", found))
        ordered = [a for _down, found in sorted(groups, key=lambda g: g[0]) for a in found if a]
        out = list(dict.fromkeys(ordered))      # (each address once)
        return out or ([default] if default else [])

    def typed(self, node_name):
        """{'lan': ADDRESS, 'tailscale': ADDRESS, 'preference': ...}: what someone chose for this node ('' = automatic)."""
        with self.lock:
            s = dict(DEFAULT_SETTINGS, **((self._current(node_name) or {}).get("settings") or {}))
        out = {path: s[path + "_override"] if s[path + "_enabled"] else "" for path in PATHS}
        return dict(out, preference=s["preference"])

    def annotate(self, state):
        """Put the address in use on every node: node["address"] (the one its agent answered on, else the first that would
        be tried), its path, whether it was typed, and what the last check of both paths said (node["reach"])."""
        checking = self.active is None or self.active()
        for n in state.get("nodes") or []:
            name = n.get("name", "")
            address = n.get("agent_address") or (self.targets(name, n.get("internal_ip") or "") or [""])[0]
            typed = self.typed(name)
            path = next((p for p in PATHS if typed[p] and typed[p] == address), "")
            n.update(address=address, address_typed=bool(path), address_path=path or ("tailscale" if is_tailscale(address) else "lan"))
            with self.lock:
                rec = self._current(name)
                n["reach"] = (rec or {}).get("status", "unknown") if checking else "unknown"

    def view(self):
        nodes = {n.get("name") for n in ((self.store.snapshot().get("state") or {}).get("nodes") or [])}
        with self.lock:
            out = [dict(json.loads(json.dumps(r)), current=self.live.get(r.get("name"), r.get("id")) == r.get("id"))
                   for r in self.records.values() if r.get("name") in nodes]
        return sorted(out, key=lambda r: r.get("name", ""))

    def _editable(self, did):
        """The record DID, if it is a node's current one: an old record is never checked, so changing it would do nothing."""
        rec = self.records.get(str(did))
        if not rec:
            raise ConnectionError_("No such device.", 404)
        if self.live.get(rec.get("name"), rec.get("id")) != rec.get("id"):
            raise ConnectionError_("This is an old record of %s, which is no longer used. Change the other row, and remove this one." % rec.get("name"), 409)
        return rec

    def update(self, did, body):
        did = str(did)
        with self.lock:
            rec = self._editable(did)
            s = dict(rec["settings"])
            if body.get("reset") is True:
                s = dict(DEFAULT_SETTINGS)
                self._event(rec, "Reset to automatic discovery")
            for key in ("discovery", "auto_update", "failover", "monitor", "lan_enabled", "tailscale_enabled"):
                if key in body:
                    if not isinstance(body[key], bool):
                        raise ConnectionError_("%s must be on or off." % key.replace("_", " ").capitalize())
                    s[key] = body[key]
            if "preference" in body:
                if body["preference"] not in ("auto", "lan", "tailscale"):
                    raise ConnectionError_("Choose automatic, Wi-Fi/LAN or Tailscale.")
                s["preference"] = body["preference"]
            for key, low, high in (("interval", 15, 3600), ("timeout", 0.5, 10)):
                if key in body:
                    v = body[key]
                    if isinstance(v, bool) or not isinstance(v, (int, float)) or not low <= v <= high:
                        raise ConnectionError_("%s must be between %s and %s seconds." % (key.capitalize(), low, high))
                    s[key] = int(v) if key == "interval" else float(v)
            for path in PATHS:
                key = path + "_override"
                if key in body:
                    value = valid_address(body[key])
                    if value and path == "tailscale" and re.match(r"^[\d.]+$", value) and not is_tailscale(value):
                        raise ConnectionError_("%s isn't a Tailscale address (they are in 100.64.0.0/10)." % value)
                    if value != s[key]:
                        self._event(rec, "%s override %s" % (path_name(path), ("set to " + value) if value else "removed"))
                    s[key] = value
            rec["settings"] = s
            for path in PATHS:
                rec[path]["checked_at"] = None     # check with the new settings right away
            self._save()
        self.tick(force_ids={did})
        with self.lock:
            return json.loads(json.dumps(self.records[did]))

    def test(self, did):
        with self.lock:
            self._editable(did)
        self.tick(force_ids={str(did)})
        with self.lock:
            return json.loads(json.dumps(self.records[str(did)]))

    def forget(self, did):
        """Drop one saved device record by id. Used to clear a stale or duplicate
        connection row without touching the cluster. If the machine is still a node
        its record is simply rediscovered on the next tick, so this only sticks for
        records whose node is gone (or a duplicate id that no live node matches)."""
        with self.lock:
            rec = self.records.pop(str(did), None)
            if rec is None:
                raise ConnectionError_("No such device.", 404)
            if self.live.get(rec.get("name")) == str(did):
                del self.live[rec["name"]]
            self._save()
            return rec.get("name", "")

    def forget_name(self, name):
        """Drop every saved record for a machine name -- used when its node is removed
        from the cluster, so no phantom connection row is left behind."""
        with self.lock:
            ids = [k for k, r in self.records.items() if r.get("name") == name]
            for k in ids:
                self.records.pop(k, None)
            if ids:
                self._save()
            return len(ids)

    def recheck(self):
        """Re-probe every device now and return the fresh view (for the Devices panel's Recheck)."""
        with self.lock:
            ids = set(self.records.keys())
        if ids:
            self.tick(force_ids=ids)
        return self.view()

    def start(self):
        if self.thread is None:
            self.thread = threading.Thread(target=self._loop, name="nodeyard-connections", daemon=True)
            self.thread.start()

    def _loop(self):
        delay = 5
        while not self.stop.wait(delay):
            delay = TICK
            if self.active is not None and not self.active():
                continue          # turned off in Settings › Plugins
            try:
                self.tick()
            except Exception:  # noqa: BLE001 -- one bad round mustn't stop monitoring
                pass

    @staticmethod
    def _demo_probe(address, port, timeout):
        # The demo cluster isn't real: its fourth machine is only on Tailscale, everything else answers.
        if address.startswith("192.168.1.13"):
            return False, None, "timed out"
        return True, 3.0 if is_tailscale(address) else 0.8, ""


def path_name(path):
    return {"lan": "Wi-Fi/LAN", "tailscale": "Tailscale"}.get(path, path)


def register(ctx, args):
    store = getattr(ctx, "store", None)
    if store is None:
        return None
    demo = bool(getattr(args, "demo", False))
    state_dir = getattr(args, "state_dir", "") or "/var/lib/nodeyard/dashboard"
    if demo:
        state_dir = os.path.join(tempfile.gettempdir(), "nodeyard-demo-dashboard-%d" % os.getuid())
    c = Connections(store, state_dir, demo=demo)
    ctx.connections = c
    agents = getattr(store, "agents", None)
    if agents is not None and hasattr(agents, "targets"):
        agents.targets = c.targets
    if hasattr(store, "state_hooks"):
        store.state_hooks.append(c.annotate)

    def fail(h, e):
        h._json({"ok": False, "error": str(e)}, getattr(e, "code", 400))

    def view(h, q):
        h._json({"ok": True, "devices": c.view(), "defaults": DEFAULT_SETTINGS})

    def update(h, body):
        try:
            h._json({"ok": True, "device": c.update(str(body.get("id") or ""), body)})
        except ConnectionError_ as e:
            fail(h, e)

    def test(h, body):
        try:
            h._json({"ok": True, "device": c.test(str(body.get("id") or ""))})
        except ConnectionError_ as e:
            fail(h, e)

    def recheck(h, body):
        h._json({"ok": True, "devices": c.recheck()})

    def forget(h, body):
        try:
            did = str(body.get("id") or "")
            node = str(body.get("node") or "")
            if did:
                h._json({"ok": True, "name": c.forget(did)})
            elif node:
                h._json({"ok": True, "forgotten": c.forget_name(node)})
            else:
                fail(h, ConnectionError_("Which device? Pass an id or a node name."))
        except ConnectionError_ as e:
            fail(h, e)

    ctx.get_routes["/api/devices/connections"] = view
    ctx.post_routes.update({"/api/devices/connections": update, "/api/devices/test": test,
                            "/api/devices/recheck": recheck, "/api/devices/forget": forget})
    c.start()
    return c
