"""Free memory for a model counts the GPU machine's video memory too, not just RAM."""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import modelrecs  # noqa: E402

GiB = 1 << 30


def node(name, avail_gib, vram_mib=None):
    labels = {"nodeyard.io/gpu-vram-mib": str(vram_mib)} if vram_mib else {}
    return {"name": name, "ready": True, "mem_total": 64 * GiB, "mem_used": 0, "hw": {"mem_available": avail_gib * GiB}, "labels": labels}


class VramFit(unittest.TestCase):
    def test_gpu_node_counts_ram_plus_vram(self):
        nodes = modelrecs.machines({"nodes": [node("aisrvr", 30, 16311)]})
        self.assertEqual(nodes[0]["free"], 29 * GiB)
        self.assertEqual(nodes[0]["gpu_free"], 16311 * 1048576 - GiB)
        self.assertEqual(modelrecs.usable_memory(nodes), 29 * GiB + 16311 * 1048576 - GiB)

    def test_only_the_best_card_counts(self):
        nodes = modelrecs.machines({"nodes": [node("a", 9, 8192), node("b", 9, 4096), node("c", 9)]})
        self.assertEqual(modelrecs.usable_memory(nodes), 3 * 8 * GiB + 7 * GiB)

    def test_no_gpu_is_just_ram(self):
        nodes = modelrecs.machines({"nodes": [node("a", 5), node("b", 3)]})
        self.assertEqual(modelrecs.usable_memory(nodes), 6 * GiB)


if __name__ == "__main__":
    unittest.main()
