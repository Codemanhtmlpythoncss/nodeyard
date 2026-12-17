import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "share" / "nodeyard" / "dashboard"
sys.path.insert(0, str(DASHBOARD))

import kube  # noqa: E402


MiB = 1048576


class SingleNodeDashboardTests(unittest.TestCase):
    def test_annotation_drives_shares_progress_and_no_stale_warning(self):
        main = {
            "metadata": {"namespace": "ai-split", "name": "llama-main", "annotations": {
                "nodeyard/mode": "single",
                "nodeyard/shares": "debian-1=1024,debian-1 GPU=512",
            }},
            "spec": {
                "replicas": 1,
                "template": {
                    "metadata": {},
                    "spec": {
                        "nodeSelector": {"kubernetes.io/hostname": "debian-1"},
                        "runtimeClassName": "nvidia",
                        "containers": [{"args": ["-m", "/models/model.gguf", "--load-mode", "dio"]}],
                    },
                },
            },
            "status": {"replicas": 1},
        }
        pod = {
            "namespace": "ai-split", "name": "llama-main-abc", "status": "Running",
            "mem": 600 * MiB, "mem_rss": 600 * MiB, "node": "debian-1",
            "ready": "0/1", "restarts": 0, "last_reason": "", "last_finished": 0,
        }
        raw = {
            "deployments": {"items": [main]}, "services": {"items": []}, "jobs": {"items": []},
            "daemonsets": {"items": []}, "pods": {"items": []},
        }

        ai = kube.KubeSource._ai(raw, [pod])
        split = ai["split"]
        self.assertEqual(split["shares"], [
            {"node": "debian-1", "mib": 1024.0, "gpu": False},
            {"node": "debian-1 GPU", "mib": 512.0, "gpu": True},
        ])
        self.assertIsNone(split["stale"])
        self.assertEqual(split["load"]["nodes"], [
            {"node": "debian-1", "got_mib": 552, "share_mib": 1024},
            {"node": "debian-1 GPU", "got_mib": 0, "share_mib": 512},
        ])

        kube.gpu_progress({"ai": ai, "nodes": [{
            "name": "debian-1", "hw": {"gpu_live": [{"mem_used": 256 * MiB}]},
        }]})
        self.assertEqual(split["load"]["nodes"][1]["got_mib"], 192)


def _bash4():
    for candidate in (shutil.which("bash"), "/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/bin/bash"):
        if not candidate or not os.path.exists(candidate):
            continue
        try:
            result = subprocess.run([candidate, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            continue
        if result.stdout.strip().isdigit() and int(result.stdout.strip()) >= 4:
            return candidate
    return None


@unittest.skipUnless(_bash4(), "needs bash 4 or newer")
class SingleNodeManifestTests(unittest.TestCase):
    def test_single_node_manifest_uses_local_fit_and_threads(self):
        bash = _bash4()
        source = str(ROOT / "lib" / "modules" / "ai_split.sh")
        with tempfile.TemporaryDirectory() as tmp:
            manifest_path = str(Path(tmp) / "manifest.yaml")
            script = r'''
ny_cmd() { :; }
ny_cmd_alias() { :; }
ny_cfg_section_add() { :; }
ny_cfg_schema_add() { :; }
source "SOURCE_PATH"
ny_simulating() { return 0; }
ny_k8s_name() { printf '%s' "$1"; }
ny_in_list() { return 1; }
split_cache_key() { printf cache-key; }
split_threads() { printf 6; }
split_cram() { printf 512; }

PLAN_NAMES=(debian-1)
PLAN_SHARE=(1024)
PLAN_CPU=(8)
PLAN_CP=(false)
PLAN_GPU_SHARE=512
SPLIT_FILE=model.gguf
SPLIT_LOCAL=1
SPLIT_REPO=owner/repo
SPLIT_SIZE=1610612736
SPLIT_MODEL_DIR=/models
SPLIT_ALIAS=model
SPLIT_CTX=4096
SPLIT_UBATCH=512
SPLIT_KV=f16
SPLIT_FLASH_ATTN=auto
SPLIT_MOE_CPU=
SPLIT_THINK=on
SPLIT_API_KEY=
SPLIT_NODEPORT=31435
SPLIT_NO_CACHE=()
split_manifest "OUTPUT_PATH"
'''.replace("SOURCE_PATH", source).replace("OUTPUT_PATH", manifest_path)
            result = subprocess.run([bash, "-c", script], capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = Path(manifest_path).read_text()
        self.assertIn('nodeyard/mode: "single"', manifest)
        self.assertIn('nodeyard/shares: "debian-1=1024,debian-1 GPU=512"', manifest)
        self.assertNotIn("- --rpc\n", manifest)
        self.assertNotIn("- -ts\n", manifest)
        self.assertIn("- --fit\n        - \"on\"\n        - --fit-target\n        - \"1024\"", manifest)
        self.assertRegex(manifest, r"- -t\n\s+- \"(?!2\")\d+\"")
        self.assertNotIn("kind: NetworkPolicy", manifest)
        self.assertNotIn("name: rpc-debian-1", manifest)


if __name__ == "__main__":
    unittest.main()
