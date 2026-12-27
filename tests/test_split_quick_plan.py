"""The "Max for RAM" dry run is quick: the dashboard says where the file is (no helper pod on every disk), and a
model's GGUF header is read off its node once, then kept."""
import base64
import subprocess
import tempfile
import unittest
from pathlib import Path

from test_ctxplan import LLAMA
from test_local_copy import PRELUDE, SOURCE
from test_single_node_split import _bash4

ROOT = Path(__file__).resolve().parents[1]


def run(body, tmp):
    script = PRELUDE.replace("SOURCE_PATH", SOURCE) + body
    return subprocess.run([_bash4(), "-c", script], capture_output=True, text=True, timeout=30, cwd=tmp)


@unittest.skipUnless(_bash4(), "needs bash 4 or newer")
class LocationHintTests(unittest.TestCase):
    def where(self, hint):
        with tempfile.TemporaryDirectory() as tmp:
            r = run('split_on_nodes() { echo scanned >> scans.txt; printf "== debian-1\\nMODEL 4096 model.gguf\\n"; }\n'
                    'SPLIT_MAIN=; SPLIT_NODES=(); NODEYARD_SPLIT_LOCAL_AT=%s\n'
                    'split_local_model_info\n'
                    'echo "MAIN=${SPLIT_MAIN} SIZE=${SPLIT_SIZE} SCANS=$(cat scans.txt 2>/dev/null | wc -l | tr -d " ")"\n' % hint, tmp)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout.strip().splitlines()[-1]

    def test_hint_skips_the_scan(self):
        self.assertEqual(self.where("'aisrvr 5555'"), "MAIN=aisrvr SIZE=5555 SCANS=0")

    def test_no_hint_scans(self):
        self.assertEqual(self.where("''"), "MAIN=debian-1 SIZE=4096 SCANS=1")

    def test_malformed_hint_is_ignored(self):
        for bad in ("'aisrvr'", "'Bad_Node 5'", "'aisrvr 0'", "'aisrvr 5; echo hi'", "'aisrvr 12 extra'"):
            with self.subTest(bad=bad):
                self.assertEqual(self.where(bad), "MAIN=debian-1 SIZE=4096 SCANS=1")


@unittest.skipUnless(_bash4(), "needs bash 4 or newer")
class HeaderCacheTests(unittest.TestCase):
    def fetch(self, header_bytes, times=2):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "model.hdr").write_bytes(header_bytes)
            Path(tmp, "model.b64").write_text(base64.b64encode(header_bytes).decode())
            body = ('NY_SHARE="%s"\n' % (ROOT / "share" / "nodeyard")
                    + 'NODEYARD_SPLIT_HEADER_DIR="$PWD/headers"\n'
                    + 'split_on_nodes() { echo "$3" >> reads.txt; echo "== $3"; cat model.b64; }\n'
                    + 'PLAN_NAMES=(node-1); SPLIT_SIZE=4096; SPLIT_COPY_FROM=\n'
                    + 'for i in $(seq %d); do split_fetch_header; cmp -s "$SPLIT_HDR_FILE" model.hdr && echo SAME || echo DIFF; done\n' % times
                    + 'echo "READS=$(cat reads.txt 2>/dev/null | wc -l | tr -d " ") KEPT=$(ls headers 2>/dev/null | wc -l | tr -d " ")"\n')
            r = run(body, tmp)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout.strip().splitlines()

    def test_second_plan_reads_no_header(self):
        out = self.fetch(LLAMA)
        self.assertEqual(out[-3:], ["SAME", "SAME", "READS=1 KEPT=1"])

    def test_header_that_doesnt_parse_isnt_kept(self):
        out = self.fetch(b"not a gguf file at all")
        self.assertEqual(out[-1], "READS=2 KEPT=0")

    def test_read_from_the_node_that_has_the_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "model.b64").write_text(base64.b64encode(LLAMA).decode())
            r = run('NY_SHARE="%s"\nNODEYARD_SPLIT_HEADER_DIR="$PWD/headers"\n' % (ROOT / "share" / "nodeyard")
                    + 'split_on_nodes() { echo "$3" >> reads.txt; echo "== $3"; cat model.b64; }\n'
                    + 'PLAN_NAMES=(aisrvr); SPLIT_SIZE=4096; SPLIT_COPY_FROM=debian-1\n'
                    + 'split_fetch_header; cat reads.txt\n', tmp)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(r.stdout.strip().splitlines()[-1], "debian-1")


if __name__ == "__main__":
    unittest.main()
