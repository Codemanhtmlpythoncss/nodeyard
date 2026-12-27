import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "jobs"))

import finetune_lora as ft  # noqa: E402
import trainapi  # noqa: E402
import trainpool  # noqa: E402
import trainworker  # noqa: E402

GB = 1024 ** 3


def machine(name, device="cpu", vram=0, ram_free=8 * GB, speed=1e9, usable=True, disk_free=200e9):
    return {"name": name, "device": device, "gpu": {"name": "RTX", "vram": vram} if device == "cuda" else None,
            "ram_free": ram_free, "speed": speed, "usable": usable, "reason": "" if usable else "offline",
            "_node": {"disk_total": 500e9, "disk_used": 500e9 - disk_free}}


class PickTests(unittest.TestCase):
    def test_gpu_beats_faster_cpu_and_picks_biggest_fitting_base(self):
        p = trainapi.Trainer.finetune_pick([machine("pi", speed=1e12), machine("gpu", "cuda", vram=12 * GB, speed=1e11)])
        self.assertEqual(p["machine"], "gpu")
        self.assertEqual(p["base"], "qwen2.5-7b")
        self.assertEqual(p["fits"], list(ft.BASES))

    def test_more_vram_wins_and_small_gpu_gets_small_model(self):
        p = trainapi.Trainer.finetune_pick([machine("a", "cuda", vram=6 * GB), machine("b", "cuda", vram=8 * GB)])
        self.assertEqual((p["machine"], p["base"]), ("b", "qwen2.5-3b"))
        p = trainapi.Trainer.finetune_pick([machine("a", "cuda", vram=5 * GB)])
        self.assertEqual(p["base"], "qwen2.5-1.5b")

    def test_cpu_only_gets_smallest_model(self):
        p = trainapi.Trainer.finetune_pick([machine("pi", ram_free=7 * GB)])
        self.assertEqual((p["machine"], p["base"]), ("pi", "qwen2.5-0.5b"))
        self.assertIn("slow", p["why"])

    def test_too_little_memory_names_the_reason(self):
        p = trainapi.Trainer.finetune_pick([machine("gpu", "cuda", vram=2 * GB)])
        self.assertIsNone(p["machine"])
        self.assertIn("VRAM", p["why"])
        p = trainapi.Trainer.finetune_pick([machine("pi", ram_free=1 * GB)])
        self.assertIsNone(p["machine"])
        self.assertIn("free memory", p["why"])

    def test_nothing_usable(self):
        p = trainapi.Trainer.finetune_pick([machine("x", usable=False)])
        self.assertIsNone(p["machine"])
        self.assertIn("offline", p["why"])

    def test_cpu_variant_never_picked(self):
        m = dict(machine("gpu · CPU", speed=1e15), variant="cpu")
        p = trainapi.Trainer.finetune_pick([m, machine("gpu", "cuda", vram=12 * GB)])
        self.assertEqual(p["machine"], "gpu")


class FormatTests(unittest.TestCase):
    def test_messages_need_assistant_last(self):
        ok = [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}]
        self.assertEqual(ft.to_messages({"messages": ok}, "messages"), ok)
        self.assertIsNone(ft.to_messages({"messages": ok[:1]}, "messages"))

    def test_sharegpt(self):
        row = {"conversations": [{"from": "human", "value": "q"}, {"from": "gpt", "value": "a"}]}
        self.assertEqual(ft.to_messages(row, "sharegpt"), [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}])

    def test_wildchat_filters(self):
        conv = [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}]
        self.assertTrue(ft.to_messages({"conversation": conv, "language": "English", "toxic": False}, "wildchat"))
        self.assertIsNone(ft.to_messages({"conversation": conv, "language": "French", "toxic": False}, "wildchat"))
        self.assertIsNone(ft.to_messages({"conversation": conv, "language": "English", "toxic": True}, "wildchat"))

    def test_pair(self):
        q = {"role": "user", "content": "q"}
        row = {"chosen": [q, {"role": "assistant", "content": "good"}], "rejected": [q, {"role": "assistant", "content": "bad"}]}
        self.assertEqual(ft.to_pair(row), {"prompt": [q], "chosen": [{"role": "assistant", "content": "good"}],
                                           "rejected": [{"role": "assistant", "content": "bad"}]})
        row["rejected"][0] = {"role": "user", "content": "other"}
        self.assertIsNone(ft.to_pair(row))

    def test_catalog_shape(self):
        self.assertTrue(all(s["stage"] in ("sft", "dpo") for s in ft.SETS.values()))
        self.assertTrue(any(s["default"] and s["stage"] == "dpo" for s in ft.SETS.values()))


class WorkerTests(unittest.TestCase):
    def test_finetune_paths_set_by_worker(self):
        with tempfile.TemporaryDirectory() as d:
            w = trainworker.Worker(d, str(ROOT / "share" / "nodeyard" / "jobs"))
            w.deps["state"] = "ready"
            with self.assertRaises(ValueError):
                w.finetune({"model": "m", "options": ["--cache", "/etc"]})

    def test_option_abbreviations_are_refused(self):
        import io
        from unittest import mock
        argv = ["finetune_lora.py", "--out", "/x", "--cach", "/etc", "--deps", "/d", "--base", "qwen2.5-0.5b"]
        err = io.StringIO()
        with mock.patch.object(sys, "argv", argv), mock.patch("sys.stderr", err), self.assertRaises(SystemExit):
            ft.main()
        self.assertIn("--cache", err.getvalue())   # still "required": --cach was not taken as --cache

    def test_script_shipped_to_workers(self):
        self.assertIn("finetune_lora.py", trainpool.CODE_FILES)


class StartTests(unittest.TestCase):
    def test_start_checks(self):
        with tempfile.TemporaryDirectory() as d:
            t = trainapi.Trainer(d, demo=True)
            with self.assertRaises(trainapi.TrainError):
                t.finetune_start({"sft": [], "dpo": []})
            with self.assertRaises(trainapi.TrainError):
                t.finetune_start({"sft": ["tulu3-sft"], "max_examples": 5})
            ov = t.finetune_overview()
            self.assertTrue(ov["sets"] and ov["bases"])
            self.assertIn("machine", ov["pick"])

    def test_refuses_base_too_big_for_the_gpu(self):
        with tempfile.TemporaryDirectory() as d:
            t = trainapi.Trainer(d, demo=True)
            t.machines = lambda: [machine("gpu", "cuda", vram=5 * GB)]
            with self.assertRaisesRegex(trainapi.TrainError, "too large"):
                t.finetune_start({"sft": ["ultrachat"], "base": "qwen2.5-7b", "name": "big"})
            self.assertFalse(os.path.exists(os.path.join(t.models_dir, "big")))

    def test_refuses_when_disk_is_short(self):
        with tempfile.TemporaryDirectory() as d:
            t = trainapi.Trainer(d, demo=True)
            t.machines = lambda: [machine("gpu", "cuda", vram=12 * GB, disk_free=10e9)]
            with self.assertRaisesRegex(trainapi.TrainError, "free disk"):
                t.finetune_start({"sft": ["tulu3-sft"], "name": "full"})

    def test_rejects_unknown_base(self):
        with tempfile.TemporaryDirectory() as d:
            t = trainapi.Trainer(d, demo=True)
            with self.assertRaisesRegex(trainapi.TrainError, "Unknown base"):
                t.finetune_start({"sft": ["tulu3-sft"], "base": "../../etc"})


    def test_failed_run_still_leaves_a_listed_summary(self):
        with tempfile.TemporaryDirectory() as d:
            t = trainapi.Trainer(d, demo=True)
            os.makedirs(os.path.join(t.models_dir, "fail"))
            job = {"model": "fail", "lead": "gpu", "base": "qwen2.5-0.5b", "sft": ["ultrachat"], "dpo": [],
                   "started": 1.0, "stop": False, "options": [], "wjob": None}

            def down(*a):
                raise trainpool.PoolError("worker down")
            t._remote = down
            with self.assertRaises(trainpool.PoolError):
                t._run_finetune(job, lambda *a: None, False)
            info = t._load_finetune_info("fail")
            self.assertEqual(info["machine"], "gpu")
            self.assertNotIn("finished", info)
            self.assertIn("fail", [r["name"] for r in t.finetune_overview()["runs"]])


class DiskTests(unittest.TestCase):
    def test_disk_needed_counts_base_and_each_set(self):
        one = ft.disk_needed("qwen2.5-0.5b", ["ultrachat"])
        two = ft.disk_needed("qwen2.5-0.5b", ["ultrachat", "ultrafeedback"])
        self.assertGreater(one, ft.BASES["qwen2.5-0.5b"]["disk_gb"] + ft.SETS["ultrachat"]["gb"])
        self.assertAlmostEqual(two - one, 2 * ft.SETS["ultrafeedback"]["gb"])
        self.assertEqual(ft.disk_needed("qwen2.5-0.5b", ["nope"]), ft.disk_needed("qwen2.5-0.5b", []))


if __name__ == "__main__":
    unittest.main()
