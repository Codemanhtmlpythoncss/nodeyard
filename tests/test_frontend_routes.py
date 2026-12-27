"""Everything a page sends must reach the server: the address exists, takes that method, reads those fields, and gets the
header the server asks for. Built from the real page scripts and the real (demo) server's route table."""
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
WEB = DASHBOARD / "web"
GALAXY = DASHBOARD / "galaxy3d"

# Handled inside server.py itself rather than through a route table.
BUILTIN_GET = {"/api/health", "/api/auth", "/api/state", "/api/stream", "/api/history", "/api/logs", "/api/export"}
BUILTIN_POST = {"/api/login", "/api/logout"}

# Starts the demo server up to the moment it would listen, then prints its routes and the source each handler can reach.
ROUTES = r"""
import inspect, json, os, sys
sys.path.insert(0, sys.argv[1])
import plugins, server
seen = {}
orig = plugins.register
def register(ctx, args):                 # it wraps every handler, so note the plain ones first
    seen.update(get=dict(ctx.get_routes), post=dict(ctx.post_routes))
    orig(ctx, args)
plugins.register = register
class Ready(Exception): pass
def listener(addr, port, ctx, v6=False):
    seen["ctx"] = ctx
    raise Ready
server.make_listener = listener
out = sys.stdout
sys.stdout = sys.stderr
state = sys.argv[2]
sys.argv = ["server.py", "--demo", "--port", "0", "--state-dir", state]
try:
    server.main()
except Ready:
    pass
def module(fn):
    return os.path.basename(inspect.getsourcefile(inspect.unwrap(fn)) or "")
ctx = seen["ctx"]
res = {k: {r: module(seen[k].get(r, live[r])) for r in live} for k, live in (("get", ctx.get_routes), ("post", ctx.post_routes))}
res["prefix"] = list(ctx.prefix_routes)
out.write(json.dumps(res))
out.flush()
os._exit(0)
"""


def routes():
    with tempfile.TemporaryDirectory() as state:
        p = subprocess.run([sys.executable, "-c", ROUTES, str(DASHBOARD), state], capture_output=True, text=True, timeout=120)
    if p.returncode or not p.stdout:
        raise AssertionError("the demo server didn't start: " + p.stderr[-2000:])
    return json.loads(p.stdout)


def closing(s, i):
    """The index just past the bracket that closes the one at s[i] (strings skipped)."""
    depth, quote, j = 0, "", i
    while j < len(s):
        ch = s[j]
        if quote:
            if ch == "\\":
                j += 1
            elif ch == quote:
                quote = ""
        elif ch in "\"'`":
            quote = ch
        elif ch in "{([":
            depth += 1
        elif ch in "})]":
            depth -= 1
            if not depth:
                return j + 1
        j += 1
    return len(s)


def split_top(s):
    """s split on its top-level commas."""
    parts, start, i = [], 0, 0
    while i < len(s):
        if s[i] in "{([\"'`":
            if s[i] in "\"'`":
                q, i = s[i], i + 1
                while i < len(s) and s[i] != q:
                    i += 2 if s[i] == "\\" else 1
                i += 1
            else:
                i = closing(s, i)
            continue
        if s[i] == ",":
            parts.append(s[start:i])
            start = i + 1
        i += 1
    return [p.strip() for p in parts + [s[start:]] if p.strip()]


def fields(obj):
    """The field names an object literal sends ("...spread" and computed names can't be read from the text)."""
    out = []
    for part in split_top(obj[1:-1]):
        m = re.match(r"""["']?([A-Za-z_][\w-]*)["']?\s*(?::|$)""", part)
        if m:
            out.append(m.group(1))
    return out


CALL = re.compile(r"""([\w$.]+)\(\s*(["'`])(/(?:api|g3)/[A-Za-z0-9_/.-]*)""")


def calls(path):
    """(line, function called, address, the call's own arguments) for each call that names an address."""
    s = path.read_text(encoding="utf-8")
    for m in CALL.finditer(s):
        start = s.index("(", m.start())
        yield s.count("\n", 0, m.start()) + 1, m.group(1), m.group(3), split_top(s[start + 1:closing(s, start) - 1])


def is_post(name, args):
    rest = " ".join(args[1:])
    if name.split(".")[-1] in ("fetch", "EventSource"):
        return bool(re.search(r"""method\s*:\s*["']POST""", rest))
    return bool(re.search(r"post", name, re.I)) or name in POST_HELPERS


# Page helpers that send a POST to the address they are given.
POST_HELPERS = {"act", "review", "followTurn", "agentTurn", "api"}
SCRIPTS = sorted(WEB.glob("*.js"))
GALAXY_SCRIPTS = sorted(GALAXY.rglob("*.js")) + sorted(GALAXY.rglob("*.html"))


class FrontendReachesBackendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.routes = routes()
        cls.get = set(cls.routes["get"]) | BUILTIN_GET
        cls.post = set(cls.routes["post"]) | BUILTIN_POST
        cls.sources = {p.name: p.read_text(encoding="utf-8") for p in DASHBOARD.glob("*.py")}

    def test_every_address_a_page_calls_exists_for_that_method(self):
        wrong, count = [], 0
        for path in SCRIPTS + GALAXY_SCRIPTS:
            for line, name, address, args in calls(path):
                count += 1
                post = is_post(name, args)
                known = address in (self.post if post else self.get) or (not post and address.startswith(tuple(self.routes["prefix"])))
                if not known:
                    wrong.append("%s:%d %s %s" % (path.name, line, "POST" if post else "GET", address))
        self.assertGreater(count, 250)                   # the scan still finds the calls
        self.assertEqual(wrong, [])

    def test_every_field_a_page_sends_is_read_by_the_server(self):
        wrong, count = [], 0
        for path in SCRIPTS + GALAXY_SCRIPTS:
            for line, name, address, args in calls(path):
                if not is_post(name, args) or address not in self.routes["post"]:
                    continue
                if name.split(".")[-1] == "fetch":
                    m = re.search(r"JSON\.stringify\(\s*(?=\{)", args[1] if len(args) > 1 else "")
                    obj = args[1][m.end():closing(args[1], m.end())] if m else ""
                else:
                    obj = next((a for a in args[1:] if a.startswith("{")), "")
                module = self.routes["post"][address]
                for field in fields(obj) if obj else []:
                    count += 1
                    if not re.search(r"""["']%s["']""" % re.escape(field), self.sources.get(module, "")):
                        wrong.append("%s:%d %s sends %r, which %s never reads" % (path.name, line, address, field, module))
        self.assertGreater(count, 150)
        self.assertEqual(wrong, [])

    def test_every_job_a_page_starts_is_known(self):
        known = self.sources["aiapi.py"] + self.sources["demoai.py"]
        names = {(p.name, m) for p in SCRIPTS for m in re.findall(r"""startJob\(\s*["']([\w-]+)["']""", p.read_text(encoding="utf-8"))}
        self.assertGreater(len(names), 10)
        self.assertEqual([n for n in sorted(names) if not re.search(r"""["']%s["']""" % re.escape(n[1]), known)], [])

    def test_every_post_carries_the_header_the_server_asks_for(self):
        # Without X-Nodeyard the server answers 403, and a page that doesn't look at the answer loses the change silently.
        wrong = []
        for path in SCRIPTS + GALAXY_SCRIPTS:
            s = path.read_text(encoding="utf-8")
            for m in re.finditer(r"\bsendBeacon\s*\(", s):      # it can't set headers at all
                wrong.append("%s:%d sendBeacon" % (path.name, s.count("\n", 0, m.start()) + 1))
            for m in re.finditer(r"\bfetch\(", s):
                call = s[m.end() - 1:closing(s, m.end() - 1)]
                local = not re.match(r"""\(\s*["'`](?:https?:|\$\{)""", call)
                if local and re.search(r"""method\s*:\s*["']POST""", call) and "X-Nodeyard" not in call:
                    wrong.append("%s:%d fetch without X-Nodeyard" % (path.name, s.count("\n", 0, m.start()) + 1))
        self.assertEqual(wrong, [])

    def test_no_inline_handlers(self):
        # The page's security policy blocks them, so such a control would do nothing.
        found = [p.name for p in sorted(WEB.glob("*.js")) + sorted(WEB.glob("*.html"))
                 if re.search(r"""<[a-z][^>`]*\son[a-z]+=["']""", p.read_text(encoding="utf-8"))]
        self.assertEqual(found, [])


class SettingsReachTheTunerTests(unittest.TestCase):
    def test_tuning_every_machine_sends_keep_after_reboot_with_the_settings(self):
        # The server hands only `settings` to the tuner; a `persist` beside it is dropped, and "until the next restart" was kept for good.
        sent = [args[1] for _, _, address, args in calls(WEB / "tune.js") if address == "/api/tune/apply"]
        self.assertGreaterEqual(len(sent), 3)
        for obj in sent:
            if obj.startswith("{"):
                self.assertLessEqual(set(fields(obj)), {"node", "settings", "confirm"})


if __name__ == "__main__":
    unittest.main()
