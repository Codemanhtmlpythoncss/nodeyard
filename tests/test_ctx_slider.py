"""The context length slider: what each machine would have left at a context size (ctxplan.py, ctxmax.py, the plan
line ai_split.sh prints), and web/ctxslider.js doing the same sums while the slider moves."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from test_ctxplan import LLAMA
from test_local_copy import PRELUDE, SOURCE
from test_single_node_split import _bash4

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import aiapi  # noqa: E402
import ctxmax  # noqa: E402
import ctxplan  # noqa: E402

PER_TOK = 131072   # LLAMA's f16 cache: 32 layers x 8 heads x 256 x 2 bytes = 1/8 MiB a token


def place(name="a", total=32000, free=20000, model=8000, other=512, share=1.0, card=0, vram=0, gpu=False):
    return {"name": name, "gpu": gpu, "total": total, "free": free, "model": model, "other": other, "share": share, "card": card, "vram": vram}


TWO = [place("aisrvr", 31884, 24000, 14000, 1280, 0.8), place("debian-1", 23900, 9000, 5000, 256, 0.2)]
CARD = place("aisrvr", 31884, 12000, 0, 1280, 1.0, card=3400, vram=11900)


class PlacesPlanTests(unittest.TestCase):
    def test_left_free_takes_off_the_model_and_the_context(self):
        # 20000 free - 512 buffers - 8000 weights - 8192 tokens x 1/8 MiB
        self.assertEqual(ctxplan.left_free_mib(place(), 8192, PER_TOK), 20000 - 512 - 8000 - 1024)

    def test_left_free_is_negative_when_it_doesnt_fit(self):
        self.assertLess(ctxplan.left_free_mib(place(free=9000), 8192, PER_TOK), 0)

    def test_the_card_fills_before_the_ram(self):
        self.assertEqual(ctxplan.left_free_mib(CARD, 8192, PER_TOK), 12000 - 1280)            # 1024 MiB: still on the card
        self.assertEqual(ctxplan.left_free_mib(CARD, 65536, PER_TOK), 12000 - 1280 - (8192 - 3400))

    def test_recommended_context_leaves_every_place_its_least(self):
        for places in ([place()], TWO, [CARD]):
            with self.subTest(places=[p["name"] for p in places]):
                plan = ctxplan.places_plan(places, PER_TOK)
                spare = [ctxplan.left_free_mib(p, plan["recommended"], PER_TOK) - p["least"] for p in plan["places"]]
                step = ctxplan.CTX_STEP * PER_TOK / ctxplan.MIB
                self.assertGreaterEqual(min(spare), -1)
                self.assertLessEqual(min(spare), step + 1)       # and the tightest one has no more than a step to spare

    def test_the_top_still_fits(self):
        for places in ([place()], TWO, [CARD]):
            plan = ctxplan.places_plan(places, PER_TOK)
            self.assertGreater(plan["max"], plan["recommended"])
            for p in plan["places"]:
                self.assertGreater(ctxplan.left_free_mib(p, plan["max"], PER_TOK), 0)

    def test_a_place_without_layers_is_left_out(self):
        plan = ctxplan.places_plan([place(), place("idle", share=0.0, model=0)], PER_TOK)
        self.assertEqual([p["name"] for p in plan["places"]], ["a"])

    def test_model_on_the_card_stays_there_by_default(self):
        plan = ctxplan.places_plan([CARD], PER_TOK, fast_mib=4200)
        self.assertEqual(plan["recommended"], max(plan["fast"], ctxplan.GOOD_CTX))
        self.assertGreater(plan["max"], plan["recommended"] * 2)   # the RAM behind it is there when you ask for it

    def test_too_little_room_on_the_card_uses_ram(self):
        plan = ctxplan.places_plan([CARD], PER_TOK, fast_mib=1100)
        self.assertLess(plan["fast"], ctxplan.GOOD_CTX)
        self.assertEqual(plan["recommended"], ctxplan.GOOD_CTX)

    def test_places_spec(self):
        self.assertEqual(ctxplan._parse_places("aisrvr:0:31884:12000:0:1280:1:3400:11900,b:1:4096:4096:3000:256:0.25:0:0"),
                         [CARD, place("b", 4096, 4096, 3000, 256, 0.25, gpu=True)])


class PlanLineTests(unittest.TestCase):
    def line(self, places=None, **kw):
        plan = ctxplan.places_plan(places or TWO, PER_TOK, params={"n_ctx_train": 262144, "n_embd": 4096}, **kw)
        return plan, "Context: 1 tokens, f16\nContext plan: %d %s\nDeploy it with: x\n" % (plan["recommended"], json.dumps(plan, separators=(",", ":")))

    def test_answer_carries_the_memory_numbers(self):
        plan, text = self.line()
        got = ctxmax.parse(text)
        self.assertEqual((got["ctx"], got["max"], got["trained"]), (plan["recommended"], plan["max"], 262144))
        self.assertEqual(got["ram"]["kv_per_tok"], PER_TOK)
        self.assertEqual([p["name"] for p in got["ram"]["places"]], ["aisrvr", "debian-1"])
        self.assertEqual(got["ram"]["places"][0], dict(TWO[0], least=plan["places"][0]["least"]))
        self.assertNotIn("fast", got["ram"])

    def test_fast_is_passed_on(self):
        plan, text = self.line([CARD], fast_mib=4200)
        self.assertEqual(ctxmax.parse(text)["ram"]["fast"], plan["fast"])

    def test_broken_line_falls_back_to_the_words(self):
        words = "Context: 24576 tokens, f16 KV cache spread across the nodes:\n"
        for bad in ("Context plan: 24576 {nope}", "Context plan: 24576 {}", 'Context plan: 24576 {"max":1,"kv_per_tok":1,"places":[{}]}'):
            with self.subTest(bad=bad):
                got = ctxmax.parse(words + bad + "\n")
                self.assertEqual(got["ctx"], 24576)
                self.assertNotIn("ram", got)

    def test_smaller_cache_scales_the_numbers(self):
        got = ctxmax.parse(self.line([CARD], fast_mib=4200)[1])
        out = ctxmax.scale(got, "f16", "q8_0")
        ratio = ctxplan.KV_ELEM_BYTES["f16"] / ctxplan.KV_ELEM_BYTES["q8_0"]
        self.assertAlmostEqual(out["ram"]["kv_per_tok"], PER_TOK / ratio)
        self.assertGreater(out["ram"]["fast"], got["ram"]["fast"])
        self.assertEqual(out["ram"]["places"], got["ram"]["places"])
        self.assertEqual(got["ram"]["kv_per_tok"], PER_TOK)      # the kept answer isn't changed

    def test_context_limit(self):
        def ctx(n):
            return aiapi.build_command("switch", {"local": True, "file": "m.gguf", "ctx": n, "nodes": []}, {"a"}, "/k")[1]
        self.assertIn("1048576", ctx(1048576))
        self.assertIn("512", ctx(512))
        for bad in (0, 511, 1048577):
            with self.subTest(bad=bad), self.assertRaises(aiapi.AIError):
                ctx(bad)


PLAN = r'''
NY_SHARE="NY_SHARE_PATH"
split_cram() { printf 1024; }
split_threads() { printf 6; }
split_cache_key() { printf cache-key; }
ny_simulating() { return 0; }
split_fetch_header() { SPLIT_HDR_FILE="$PWD/model.hdr"; }
SPLIT_REPO=owner/repo; SPLIT_SIZE=1610612736; SPLIT_ALIAS=model; SPLIT_CTX=4096; SPLIT_UBATCH=512; SPLIT_KV=f16
SPLIT_FLASH_ATTN=auto; SPLIT_MOE_CPU=; SPLIT_THINK=on; SPLIT_API_KEY=; SPLIT_NODEPORT=31435; SPLIT_NO_CACHE=()
PLAN_GPU_SHARE=0; PLAN_GPU_TOTAL=0
one() { PLAN_NAMES=(aisrvr); PLAN_SHARE=("$1"); PLAN_CPU=(8); PLAN_CP=(false); PLAN_TOTAL=(31884); PLAN_FREE=(24000); }
two() { PLAN_NAMES=(aisrvr debian-1); PLAN_SHARE=(6000 2000); PLAN_CPU=(8 4); PLAN_CP=(false false); PLAN_TOTAL=(31884 23900); PLAN_FREE=(24000 9000); }
places() { split_ctx_places; echo "PLACES=$SPLIT_PLACES"; echo "SHARES=$SPLIT_SHARES"; echo "FAST=$SPLIT_FAST_MIB"; }
'''.replace("NY_SHARE_PATH", str(ROOT / "share" / "nodeyard"))


@unittest.skipUnless(_bash4(), "needs bash 4 or newer")
class ShellPlanTests(unittest.TestCase):
    def run_plan(self, body):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "model.hdr").write_bytes(LLAMA)
            r = subprocess.run([_bash4(), "-c", PRELUDE.replace("SOURCE_PATH", SOURCE) + PLAN + body], capture_output=True, text=True, timeout=30, cwd=tmp)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            made = Path(tmp, "out.yaml")
            return made.read_text() if made.exists() else r.stdout

    def places(self, setup):
        return dict(ln.split("=", 1) for ln in self.run_plan(setup + "\nplaces\n").splitlines())

    def test_one_machine(self):
        got = self.places("one 8000")
        self.assertEqual(ctxplan._parse_places(got["PLACES"]), [place("aisrvr", 31884, 24000, 8000, 1280)])
        self.assertEqual((float(got["SHARES"]), got["FAST"]), (1.0, ""))

    def test_two_machines_share_the_context(self):
        got = self.places("two")
        self.assertEqual(ctxplan._parse_places(got["PLACES"]),
                         [place("aisrvr", 31884, 24000, 6000, 1280, 0.75), place("debian-1", 23900, 9000, 2000, 256, 0.25)])
        self.assertEqual([float(x) for x in got["SHARES"].split(",")], [0.75, 0.25])

    def test_one_machine_and_its_card_are_one_pool(self):
        got = self.places("one 4000; PLAN_GPU_SHARE=14000; PLAN_GPU_TOTAL=16311")
        self.assertEqual(ctxplan._parse_places(got["PLACES"]), [place("aisrvr", 31884, 24000, 4000, 1280, card=16311 - 1024 - 14000, vram=14000)])
        self.assertEqual(got["FAST"], "")

    def test_model_all_on_the_card_says_how_much_context_fits_there(self):
        got = self.places("one 0; PLAN_GPU_SHARE=9000; PLAN_GPU_TOTAL=16311")
        self.assertEqual(got["FAST"], str(16311 - 9000 - 256))
        self.assertEqual(ctxplan._parse_places(got["PLACES"])[0]["card"], 16311 - 1024 - 9000)

    def test_card_with_a_second_machine_is_its_own_place(self):
        got = ctxplan._parse_places(self.places("two; PLAN_GPU_SHARE=8000; PLAN_GPU_TOTAL=16311")["PLACES"])
        self.assertEqual([(p["name"], p["gpu"], p["share"]) for p in got], [("aisrvr", False, 0.375), ("debian-1", False, 0.125), ("aisrvr", True, 0.5)])
        self.assertEqual((got[2]["total"], got[2]["model"], got[2]["other"]), (16311, 8000, 256))

    def test_max_plan_gives_numbers_the_dashboard_reads(self):
        out = self.run_plan('two; SPLIT_CTX_MODE=max; split_size_ctx >/dev/null\necho "Context plan: ${SPLIT_CTX} ${SPLIT_PLAN_JSON}"\n')
        line = out.strip().splitlines()[-1]
        got = ctxmax.parse(line + "\n")
        self.assertEqual(got["trained"], 32768)
        self.assertEqual([p["name"] for p in got["ram"]["places"]], ["aisrvr", "debian-1"])
        self.assertLessEqual(got["ctx"], got["max"])
        self.assertLess(len(line), 2000)          # a job's output lines are cut at 2000 characters

    def test_worker_may_use_what_its_machine_has_free(self):
        self.assertIn("8744Mi", self.run_plan('two; split_manifest "$PWD/out.yaml" >/dev/null\n'))   # 9000 free - 256, not 2812

    def test_worker_keeps_its_old_limit_on_a_full_machine(self):
        self.assertIn("2812Mi", self.run_plan('two; PLAN_FREE=(24000 2300); split_manifest "$PWD/out.yaml" >/dev/null\n'))

    def test_model_all_on_the_card_can_spill_into_ram(self):
        made = self.run_plan('one 0; PLAN_GPU_SHARE=9000; PLAN_GPU_TOTAL=16311; split_manifest "$PWD/out.yaml" >/dev/null\n')
        self.assertIn('- --fit\n        - "on"\n        - --fit-target\n        - "128"', made)
        self.assertNotIn('- "999"', made)


STUB = r'''
global.NY = { html: () => "", raw: (x) => x, setHTML: () => {}, fmt: { bytes: (b, d) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(d) + " GiB" : (b / 1024 ** 2).toFixed(d) + " MiB") } };
require(process.argv[2]);
const S = NY.ctxSlider, ask = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(JSON.stringify({
  left: ask.plans.map((p) => p.sizes.map((n) => p.ram.places.map((q) => S.leftFree(q, n, p.ram.kv_per_tok)))),
  safe: ask.plans.map((p) => S.safeCtx(p.ram, p.max)),
  words: ask.words.map((w) => S.verdict(S.outlook(w.ram, w.ctx))),
  sums: ask.words.map((w) => { const o = S.outlook(w.ram, w.ctx); return o.rows.map((r) => r.use + r.model + r.ctx + r.left - r.total); }),
  chosen: ask.vals.map(S.chosen),
}));
'''


@unittest.skipUnless(shutil.which("node"), "needs node")
class SliderSumsTests(unittest.TestCase):
    """The page does the sums itself while you drag: they must be the planner's."""

    @classmethod
    def setUpClass(cls):
        cls.plans = []
        for places, fast in (([place()], 0), (TWO, 0), ([CARD], 4200), ([place(free=9000)], 0)):
            plan = ctxplan.places_plan(places, PER_TOK, fast_mib=fast)
            cls.plans.append({"max": plan["max"], "recommended": plan["recommended"], "fast": fast, "ram": {"kv_per_tok": PER_TOK, "places": plan["places"]},
                              "sizes": [0, 512, 8192, plan["recommended"], plan["max"], 200000]})
        two = cls.plans[1]
        words = [{"ram": cls.plans[0]["ram"], "ctx": 8192}, {"ram": two["ram"], "ctx": 512}, {"ram": two["ram"], "ctx": two["max"]}, {"ram": two["ram"], "ctx": 200000},
                 {"ram": cls.plans[2]["ram"], "ctx": 65536}]
        vals = [{"ctx": "", "ctxmax": True}, {"ctx": "4096", "ctxmax": True}, {"ctx": "", "ctxmax": False}, {"ctx": "0", "ctxmax": False}, {"ctx": "20224", "ctxmax": False}, {"ctx": "-5", "ctxmax": False}]
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp, "run.js")
            stub.write_text(STUB)
            r = subprocess.run([shutil.which("node"), str(stub), str(DASHBOARD / "web" / "ctxslider.js")], input=json.dumps({"plans": cls.plans, "words": words, "vals": vals}),
                               capture_output=True, text=True, timeout=30)
        if r.returncode:
            raise AssertionError(r.stderr)
        cls.got = json.loads(r.stdout)

    def test_left_free_matches_the_planner(self):
        for plan, rows in zip(self.plans, self.got["left"]):
            for ctx, row in zip(plan["sizes"], rows):
                for p, left in zip(plan["ram"]["places"], row):
                    self.assertAlmostEqual(left, ctxplan.left_free_mib(p, ctx, PER_TOK), places=4)

    def test_safe_size_is_what_max_for_ram_loads(self):
        for plan, safe in zip(self.plans, self.got["safe"]):
            if not plan["fast"]:       # with a model all on the card, Max for RAM stops earlier: to stay fast, not safe
                self.assertLessEqual(abs(safe - plan["recommended"]), ctxplan.CTX_STEP)

    def test_every_part_of_the_bar_adds_up_to_the_machine(self):
        for row in self.got["sums"]:
            for rest in row:
                self.assertAlmostEqual(rest, 0, places=4)

    def test_words(self):
        one, fine, tight, bad, card = self.got["words"]
        self.assertEqual((one["state"], one["head"]), ("ok", "10.2 GiB of RAM would stay free on a"))
        self.assertRegex(one["text"], r"^Leave at least \d")
        self.assertEqual(fine["state"], "ok")
        self.assertIn("Tightest: ", fine["text"])
        self.assertEqual(tight["state"], "tight")
        self.assertRegex(tight["head"], r"^Too tight on (aisrvr|debian-1)$")
        self.assertEqual((bad["state"], bad["head"]), ("bad", "This doesn't fit in RAM"))
        self.assertEqual(card["state"], "ok")

    def test_what_the_dialog_sends(self):
        self.assertEqual(self.got["chosen"], ["max", "max", 8192, 512, 20224, 512])


if __name__ == "__main__":
    unittest.main()
