"""The planner's speed guess reads the share of weights each token touches from
the GGUF tensor table, so a mixture-of-experts model without "A3B" in its name
(Qwen3-Coder-Next) isn't estimated as if it were dense."""
import struct
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import ctxplan  # noqa: E402


def _s(text):
    raw = text.encode()
    return struct.pack("<Q", len(raw)) + raw


def _kv_str(key, text):
    return _s(key) + struct.pack("<I", 8) + _s(text)


def _kv_u32(key, value):
    return _s(key) + struct.pack("<I", 4) + struct.pack("<I", value)


def gguf(meta, tensors):
    """tensors: [(name, n_bytes)] as F32 vectors laid out back to back."""
    out = b"GGUF" + struct.pack("<IQQ", 3, len(tensors), len(meta)) + b"".join(meta)
    off = 0
    for name, nbytes in tensors:
        out += _s(name) + struct.pack("<I", 1) + struct.pack("<Q", nbytes // 4) + struct.pack("<IQ", 0, off)
        off += nbytes
    return out


class ActiveFractionTests(unittest.TestCase):
    def test_dense_model_reads_everything_but_the_embedding(self):
        h = gguf([_kv_str("general.architecture", "llama")],
                 [("token_embd.weight", 100), ("blk.0.attn_q.weight", 400), ("output.weight", 100)])
        self.assertAlmostEqual(ctxplan.active_fraction(h), 500 / 600)

    def test_tied_embedding_counts_as_the_output(self):
        h = gguf([_kv_str("general.architecture", "llama")],
                 [("token_embd.weight", 100), ("blk.0.attn_q.weight", 400)])
        self.assertAlmostEqual(ctxplan.active_fraction(h), 1.0)

    def test_moe_reads_only_the_experts_in_use(self):
        h = gguf([_kv_str("general.architecture", "qwen3next"),
                  _kv_u32("qwen3next.expert_count", 512), _kv_u32("qwen3next.expert_used_count", 10)],
                 [("blk.0.attn_q.weight", 100), ("blk.0.ffn_up_exps.weight", 5120),
                  ("blk.0.ffn_down_shexp.weight", 20), ("output.weight", 40)])
        self.assertAlmostEqual(ctxplan.active_fraction(h), (100 + 5120 * 10 / 512 + 20 + 40) / 5280)

    def test_cut_short_header_raises(self):
        h = gguf([_kv_str("general.architecture", "llama")], [("blk.0.attn_q.weight", 400)])
        with self.assertRaises(ctxplan.GGUFError):
            ctxplan.active_fraction(h[:-6])

    def test_cli_prints_the_share(self):
        import subprocess
        import tempfile
        h = gguf([_kv_str("general.architecture", "llama")], [("a", 40), ("output.weight", 40)])
        with tempfile.NamedTemporaryFile(suffix=".gguf") as f:
            f.write(h)
            f.flush()
            out = subprocess.run([sys.executable, str(ROOT / "share/nodeyard/dashboard/ctxplan.py"), "active", "--header", f.name],
                                 capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(out, "1.000")


if __name__ == "__main__":
    unittest.main()
