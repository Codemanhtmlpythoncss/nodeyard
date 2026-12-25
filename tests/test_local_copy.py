"""A downloaded model run on machines that don't have its file: it is copied there first."""
import subprocess
import tempfile
import unittest
from pathlib import Path

from test_single_node_split import _bash4

ROOT = Path(__file__).resolve().parents[1]
SOURCE = str(ROOT / "lib" / "modules" / "ai_split.sh")

PRELUDE = r'''
ny_cmd() { :; }
ny_cmd_alias() { :; }
ny_cfg_section_add() { :; }
ny_cfg_schema_add() { :; }
source "SOURCE_PATH"
ny_ok() { echo "OK $*"; }
ny_info() { echo "INFO $*"; }
ny_step() { echo "STEP $*"; }
ny_warn() { echo "WARN $*"; }
ny_die() { echo "DIE $1"; exit 7; }
ny_k8s_name() { printf '%s' "$1"; }
ny_in_list() { local x="$1" y; shift; for y in "$@"; do [[ "$y" == "$x" ]] && return 0; done; return 1; }
sleep() { :; }
split_scan_nodes() { printf '%s\n' debian-1 aisrvr; }
split_on_nodes() { printf '== debian-1\nMODEL 4096 model.gguf\n== aisrvr\nDISK 1 1\n'; }
SPLIT_FILE=model.gguf
SPLIT_LOCAL=1
SPLIT_MODEL_DIR=/var/lib/nodeyard/models
'''


def run(body, tmp):
    script = PRELUDE.replace("SOURCE_PATH", SOURCE) + body
    return subprocess.run([_bash4(), "-c", script], capture_output=True, text=True, timeout=20, cwd=tmp)


@unittest.skipUnless(_bash4(), "needs bash 4 or newer")
class LocalModelMainTests(unittest.TestCase):
    def check(self, setup):
        with tempfile.TemporaryDirectory() as tmp:
            r = run(setup + '\nsplit_local_model_info\necho "MAIN=${SPLIT_MAIN} FROM=${SPLIT_COPY_FROM} SIZE=${SPLIT_SIZE}"\n', tmp)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout.strip().splitlines()[-1]

    def test_no_pick_runs_where_the_file_is(self):
        self.assertEqual(self.check("SPLIT_MAIN=; SPLIT_NODES=()"), "MAIN=debian-1 FROM= SIZE=4096")

    def test_picked_nodes_with_the_file_run_there(self):
        self.assertEqual(self.check("SPLIT_MAIN=; SPLIT_NODES=(aisrvr debian-1)"), "MAIN=debian-1 FROM= SIZE=4096")

    def test_picked_nodes_without_the_file_get_a_copy(self):
        # split_plan picks the main among the chosen nodes
        self.assertEqual(self.check("SPLIT_MAIN=; SPLIT_NODES=(aisrvr)"), "MAIN= FROM=debian-1 SIZE=4096")

    def test_main_without_the_file_gets_a_copy(self):
        self.assertEqual(self.check("SPLIT_MAIN=aisrvr; SPLIT_NODES=()"), "MAIN=aisrvr FROM=debian-1 SIZE=4096")


KCTL = r'''
kctl() {
    local args="$*"
    case "$args" in
        *"get namespace"*) return 0 ;;
        *"create namespace"*) return 0 ;;
        *"apply -f -"*) cat >> applied.yaml; echo "---" >> applied.yaml ;;
        *"get pod copy-src-"*"podIP"*) echo "10.42.0.5 true" ;;
        *"get pod copy-dst-"*"phase"*) echo "PHASE" ;;
        *"logs copy-dst-"*) printf 'progress 4096 4096\nLOGLINE\n' ;;
        *"delete pod"*) echo deleted >> deleted.txt ;;
    esac
    return 0
}
PLAN_NAMES=(aisrvr)
SPLIT_SIZE=4096
SPLIT_COPY_FROM=debian-1
split_copy_model
echo DONE
'''


@unittest.skipUnless(_bash4(), "needs bash 4 or newer")
class CopyModelTests(unittest.TestCase):
    def test_copy_runs_a_server_on_the_holder_and_a_fetch_on_the_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = run(KCTL.replace("PHASE", "Succeeded").replace("LOGLINE", "COPIED"), tmp)
            applied = (Path(tmp) / "applied.yaml").read_text()
            deleted = (Path(tmp) / "deleted.txt").exists()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("DONE", r.stdout)
        self.assertIn("model.gguf is now on aisrvr", r.stdout)
        src, dst = applied.split("---")[:2]
        self.assertIn("kubernetes.io/hostname: debian-1", src)
        self.assertIn('"httpd"', src)
        self.assertIn("readOnly: true", src)
        self.assertIn("kubernetes.io/hostname: aisrvr", dst)
        self.assertIn('value: "http://10.42.0.5:8099/model.gguf"', dst)
        self.assertIn("path: /var/lib/nodeyard/models", dst)
        self.assertIn('mv "$F.copying" "$F"', dst)
        self.assertTrue(deleted, "the helper pods are removed afterwards")

    def test_failed_copy_stops_the_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = run(KCTL.replace("PHASE", "Failed").replace("LOGLINE", "NOT ENOUGH DISK: 1 GiB free"), tmp)
        self.assertEqual(r.returncode, 7, r.stdout + r.stderr)
        self.assertIn("DIE Copying model.gguf from debian-1 to aisrvr failed.", r.stdout)
        self.assertIn("NOT ENOUGH DISK", r.stdout + r.stderr)
        self.assertNotIn("DONE", r.stdout)

    def test_same_node_copies_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = run(KCTL.replace("SPLIT_COPY_FROM=debian-1", "SPLIT_COPY_FROM=aisrvr"), tmp)
            applied = (Path(tmp) / "applied.yaml").exists()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(applied)


if __name__ == "__main__":
    unittest.main()
