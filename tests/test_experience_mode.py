"""The experience level (Settings > Experience level): beginner, knowledgeable (the default) or advanced.
The server keeps it in prefs.json; the page reads it before paint (theme.js) and hides or shows controls with CSS.
Advanced adds a few knobs that reach the server: --ubatch / --moe-cpu for a model, and fine-tune training flags."""
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
WEB = DASHBOARD / "web"
sys.path.insert(0, str(DASHBOARD))

import aiapi  # noqa: E402
import settings  # noqa: E402
import trainapi  # noqa: E402


def make_settings(state_dir):
    args = types.SimpleNamespace(demo=False, state_dir=state_dir, nodeyard_bin="", password_file="")
    return settings.Settings(types.SimpleNamespace(), args)


class ExperiencePrefTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.s = make_settings(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_default_is_knowledgeable(self):
        self.assertEqual(self.s.experience(), "knowledgeable")
        self.assertEqual(settings.EXPERIENCE_LEVELS, ("beginner", "knowledgeable", "advanced"))

    def test_set_is_saved_and_read_back(self):
        for mode in settings.EXPERIENCE_LEVELS:
            self.assertEqual(self.s.set_experience({"mode": mode}), {"experience": mode})
            self.assertEqual(self.s.experience(), mode)
            # a fresh Settings (a restarted dashboard) reads the same level from prefs.json
            self.assertEqual(make_settings(self.tmp.name).experience(), mode)

    def test_other_prefs_are_kept(self):
        self.s._save_prefs({"chat_defaults": {"temperature": 0.3}})
        self.s.set_experience({"mode": "advanced"})
        self.assertEqual(self.s.prefs()["chat_defaults"], {"temperature": 0.3})

    def test_bad_values_are_refused_and_change_nothing(self):
        self.s.set_experience({"mode": "beginner"})
        for body in ({"mode": "expert"}, {"mode": ""}, {"mode": None}, {"mode": 1}, {}, None, "advanced", ["advanced"]):
            with self.assertRaises(settings.SettingsError):
                self.s.set_experience(body)
        self.assertEqual(self.s.experience(), "beginner")

    def test_a_broken_saved_value_reads_as_the_default(self):
        self.s._save_prefs({"experience": "wizard"})
        self.assertEqual(self.s.experience(), "knowledgeable")

    def test_settings_routes_exist(self):
        src = (DASHBOARD / "settings.py").read_text(encoding="utf-8")
        self.assertEqual(src.count('"/api/settings/experience"'), 2)   # GET (read) and POST (save)
        self.assertIn('"experience": self.experience(p)', src)          # part of GET /api/settings too


class SwitchCommandTests(unittest.TestCase):
    BASE = {"local": True, "file": "m.gguf", "ctx": 8192, "nodes": []}

    def argv(self, **extra):
        return aiapi.build_command("switch", dict(self.BASE, **extra), {"a"}, "/k")[1]

    def test_no_extra_flags_by_default(self):
        argv = self.argv()
        self.assertNotIn("--ubatch", argv)
        self.assertNotIn("--moe-cpu", argv)
        self.assertEqual(argv, self.argv(ubatch="", moe_cpu=""))
        self.assertEqual(argv, self.argv(ubatch=None, moe_cpu="off"))

    def test_ubatch_flag(self):
        argv = self.argv(ubatch=256)
        self.assertEqual(argv[argv.index("--ubatch") + 1], "256")
        argv = self.argv(ubatch="2048")
        self.assertEqual(argv[argv.index("--ubatch") + 1], "2048")

    def test_moe_flag(self):
        argv = self.argv(moe_cpu="ALL ")
        self.assertEqual(argv[argv.index("--moe-cpu") + 1], "all")
        argv = self.argv(moe_cpu="12")
        self.assertEqual(argv[argv.index("--moe-cpu") + 1], "12")

    def test_bad_ubatch(self):
        for bad in (8, 4096, "big", "1.5", True, [512]):
            with self.assertRaises(aiapi.AIError):
                self.argv(ubatch=bad)

    def test_bad_moe(self):
        for bad in ("some", "-1", "1000", "²", "1 2", "12;rm"):
            with self.assertRaises(aiapi.AIError):
                self.argv(moe_cpu=bad)


class FinetuneExtraTests(unittest.TestCase):
    def setUp(self):
        self.t = trainapi.Trainer.__new__(trainapi.Trainer)

    def test_blank_fields_add_nothing(self):
        self.assertEqual(self.t._finetune_extra({}), [])
        self.assertEqual(self.t._finetune_extra({"context": "", "learning_rate": None, "lora_r": ""}), [])

    def test_flags_in_a_fixed_order(self):
        out = self.t._finetune_extra({"grad_accum": "8", "lora_r": 32, "context": 4096,
                                      "learning_rate": "1e-4", "dpo_learning_rate": 5e-6})
        self.assertEqual(out, ["--context", "4096", "--learning-rate", "0.0001", "--dpo-learning-rate", "5e-06",
                               "--lora-r", "32", "--grad-accum", "8"])

    def test_whole_numbers_only_where_needed(self):
        self.assertEqual(self.t._finetune_extra({"lora_r": " 16 "}), ["--lora-r", "16"])
        for bad in ({"lora_r": "16.5"}, {"lora_r": 16.5}, {"context": "lots"}, {"grad_accum": True}, {"learning_rate": "fast"}):
            with self.assertRaises(trainapi.TrainError):
                self.t._finetune_extra(bad)

    def test_ranges(self):
        for bad in ({"context": 128}, {"context": 65536}, {"learning_rate": 0.5}, {"dpo_learning_rate": 1e-12},
                    {"lora_r": 0}, {"lora_r": 512}, {"grad_accum": 1000}, {"learning_rate": "nan"}):
            with self.assertRaises(trainapi.TrainError) as e:
                self.t._finetune_extra(bad)
            self.assertIn("between", str(e.exception))

    def test_message_names_the_field(self):
        with self.assertRaises(trainapi.TrainError) as e:
            self.t._finetune_extra({"lora_r": "x"})
        self.assertEqual(str(e.exception), "LoRA rank must be a whole number.")


class PageTests(unittest.TestCase):
    """The page side: one switch on <html>, CSS that hides and shows, and the controls that use it."""

    @classmethod
    def setUpClass(cls):
        cls.files = {n: (WEB / n).read_text(encoding="utf-8") for n in ("theme.js", "app.js", "style.css", "settings.js", "ai.js", "train.js")}

    def test_theme_sets_the_level_before_paint(self):
        js = self.files["theme.js"]
        self.assertIn("data-experience", js)
        self.assertIn("NodeyardExperience", js)
        self.assertIn('"nodeyard:experience"', js)
        for mode in ("beginner", "knowledgeable", "advanced"):
            self.assertIn('"%s"' % mode, js)

    def test_css_gates(self):
        css = self.files["style.css"]
        self.assertIn('html[data-experience="beginner"] .xp-expert { display: none !important; }', css)
        self.assertIn('html:not([data-experience="advanced"]) .xp-advanced { display: none !important; }', css)
        self.assertIn('html:not([data-experience="beginner"]) .xp-beginner { display: none !important; }', css)

    def test_app_redraws_and_follows_the_server(self):
        js = self.files["app.js"]
        self.assertIn('addEventListener("nodeyard:experience"', js)
        self.assertIn('getJSON("/api/settings/experience")', js)
        self.assertIn("EXPERT_VIEWS", js)

    def test_settings_card(self):
        js = self.files["settings.js"]
        self.assertIn('card("Experience level"', js)
        self.assertIn('name="xp-level"', js)
        self.assertIn('post("/api/settings/experience"', js)
        self.assertIn('"Experience level"', js.split("SETTINGS_MAIN")[1].split("\n")[0])

    def test_views_use_the_classes(self):
        self.assertIn('data-v="ubatch"', self.files["ai.js"])
        self.assertIn('data-v="moecpu"', self.files["ai.js"])
        self.assertIn("xp-expert", self.files["ai.js"])
        self.assertIn('data-ft="lora_r"', self.files["train.js"])
        self.assertIn("recSettings()", self.files["train.js"])


if __name__ == "__main__":
    unittest.main()
