#!/usr/bin/env python3
"""LoRA fine-tune of an open base model into a chat model: SFT on chat examples, then DPO on preference pairs.

Runs on ONE machine (the one the dashboard picked) and downloads everything there: the base model and the datasets
go into <cache> on this machine only, never onto the dashboard. The adapter is written to <out>.

First run: makes a venv (<deps>/finetune-venv) that can see the worker's PyTorch through a .pth file, pip-installs
transformers / peft / trl / datasets / accelerate (+ bitsandbytes on an x86-64 NVIDIA GPU for 4-bit QLoRA) into it,
then re-runs itself with that venv's Python. Later runs reuse the venv.

Log lines use the same "Step N/M | train loss ..." and "Validation at step ..." formats as train_bpe_gpt_torch.py,
so the Train AI page's live chart works unchanged. SIGINT (the worker's Stop) finishes the step, saves and exits 0.
"""
import argparse
import json
import os
import platform
import shutil
import signal
import subprocess
import sys
import time

# Fixed lists: nothing the page sends is used as a model or dataset name, only these ids.
BASES = {
    "qwen2.5-0.5b": {"repo": "Qwen/Qwen2.5-0.5B", "name": "Qwen2.5 0.5B", "params": "0.5B", "disk_gb": 1.0, "vram_gb": 3.0},
    "qwen2.5-1.5b": {"repo": "Qwen/Qwen2.5-1.5B", "name": "Qwen2.5 1.5B", "params": "1.5B", "disk_gb": 3.1, "vram_gb": 4.5},
    "qwen2.5-3b": {"repo": "Qwen/Qwen2.5-3B", "name": "Qwen2.5 3B", "params": "3B", "disk_gb": 6.2, "vram_gb": 7.0},
    "qwen2.5-7b": {"repo": "Qwen/Qwen2.5-7B", "name": "Qwen2.5 7B", "params": "7B", "disk_gb": 15.3, "vram_gb": 11.0},
}
SETS = {
    # SFT: chat examples, turned into {"messages": [{"role", "content"}, ...]}
    "tulu3-sft": {"repo": "allenai/tulu-3-sft-mixture", "split": "train", "stage": "sft", "format": "messages",
                  "name": "Tulu 3 SFT mixture", "rows": 939_000, "gb": 3.0, "default": True, "licence": "ODC-BY",
                  "what": "AllenAI's general-purpose instruction mix: conversation, maths, coding, safety and precise instruction following."},
    "smoltalk": {"repo": "HuggingFaceTB/smoltalk", "config": "all", "split": "train", "stage": "sft", "format": "messages",
                 "name": "SmolTalk", "rows": 1_040_000, "gb": 4.2, "default": True, "licence": "Apache-2.0",
                 "what": "Synthetic conversations designed for small models: rewriting, summarisation and everyday tasks."},
    "ultrachat": {"repo": "HuggingFaceH4/ultrachat_200k", "split": "train_sft", "stage": "sft", "format": "messages",
                  "name": "UltraChat 200k", "rows": 208_000, "gb": 1.6, "default": False, "licence": "MIT",
                  "what": "Long multi-turn conversations across a broad range of topics."},
    "openhermes": {"repo": "teknium/OpenHermes-2.5", "split": "train", "stage": "sft", "format": "sharegpt",
                   "name": "OpenHermes 2.5", "rows": 1_000_000, "gb": 1.9, "default": False, "licence": "Unspecified",
                   "what": "Instructions and conversations generated with GPT-4, weighted towards reasoning and code."},
    "wildchat": {"repo": "allenai/WildChat-1M", "split": "train", "stage": "sft", "format": "wildchat",
                 "name": "WildChat 1M", "rows": 480_000, "gb": 3.5, "default": False, "licence": "ODC-BY",
                 "what": "Real user conversations with ChatGPT. Only English conversations not flagged as toxic are used."},
    # DPO: preference pairs, turned into {"prompt": [...], "chosen": [assistant], "rejected": [assistant]}
    "tulu3-pref": {"repo": "allenai/llama-3.1-tulu-3-8b-preference-mixture", "split": "train", "stage": "dpo", "format": "pairs",
                   "name": "Tulu 3 preference mix", "rows": 273_000, "gb": 1.9, "default": True, "licence": "ODC-BY",
                   "what": "AllenAI's preference pairs, used to steer answers towards the more helpful, accurate response."},
    "ultrafeedback": {"repo": "HuggingFaceH4/ultrafeedback_binarized", "split": "train_prefs", "stage": "dpo", "format": "pairs",
                      "name": "UltraFeedback binarized", "rows": 61_000, "gb": 0.4, "default": False, "licence": "MIT",
                      "what": "Answer pairs ranked by GPT-4 for helpfulness, honesty and instruction following."},
}

PACKAGES = ["transformers>=4.51,<5", "peft>=0.15,<1", "trl>=0.29,<1", "datasets>=3.6,<5", "accelerate>=1.7,<2"]
def disk_needed(base, ids):
    """GB of free disk a run needs here: the base model, each dataset twice (the download and its prepared cache), and
    room for the packages, checkpoints and adapter."""
    return BASES[base]["disk_gb"] + sum(2 * SETS[i]["gb"] for i in ids if i in SETS) + 3


CHATML = ("{% for m in messages %}{{ '<|im_start|>' + m['role'] + '\n' + m['content'] + '<|im_end|>' + '\n' }}{% endfor %}"
          "{% if add_generation_prompt %}{{ '<|im_start|>assistant\n' }}{% endif %}")
STOP = {"asked": False}


def say(line):
    print(line, flush=True)


# -- setup: a venv next to the worker's PyTorch -------------------------------------------------------------

def setup(deps):
    """Return the Python of a venv that has PyTorch (the worker's) and the fine-tune packages."""
    venv = os.path.join(deps, "finetune-venv")
    py = os.path.join(venv, "bin", "python")
    done = os.path.join(venv, ".complete")
    if os.path.isfile(done) and os.path.isfile(py):
        return py
    say("Installing the fine-tuning packages into %s (first run only, about 1 GB) ..." % venv)
    shutil.rmtree(venv, ignore_errors=True)
    subprocess.check_call([sys.executable, "-m", "venv", "--system-site-packages", venv])
    site = subprocess.check_output([py, "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], text=True).strip()
    # The worker's PyTorch lives in a pip --target folder on PYTHONPATH; a .pth makes the venv (and pip) see it,
    # so pip doesn't download PyTorch a second time.
    paths = [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p and os.path.isdir(p)]
    with open(os.path.join(site, "nodeyard-torch.pth"), "w", encoding="utf-8") as f:
        f.write("\n".join(paths) + "\n")
    pkgs = list(PACKAGES)
    if platform.machine().lower() in ("x86_64", "amd64") and has_cuda(py):
        pkgs.append("bitsandbytes>=0.45,<1")
    cmd = [py, "-m", "pip", "install", "--no-cache-dir", "--disable-pip-version-check", "--progress-bar", "off"] + pkgs
    say("$ " + " ".join(cmd))
    env = dict(os.environ, PIP_ROOT_USER_ACTION="ignore")
    env.pop("PYTHONPATH", None)   # the .pth does it now; PYTHONPATH would hide the venv's own packages from pip
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    for line in p.stdout:
        if line.strip() and not line.startswith(("  Downloading", "  Using cached")):
            say(line.rstrip()[:300])
    if p.wait() != 0:
        raise SystemExit("Installing the fine-tuning packages failed; see the pip output above.")
    open(done, "w").close()
    return py


def has_cuda(py):
    try:
        out = subprocess.run([py, "-c", "import torch; print(torch.cuda.is_available())"], capture_output=True, text=True, timeout=120)
        return out.stdout.strip() == "True"
    except (OSError, subprocess.SubprocessError):
        return False


# -- data: download here, turn every set into one shape ------------------------------------------------------

def _clean(msgs):
    out = []
    for m in msgs or []:
        role, text = m.get("role"), m.get("content")
        if role in ("system", "user", "assistant") and isinstance(text, str) and text.strip():
            out.append({"role": role, "content": text})
    return out if any(m["role"] == "assistant" for m in out) and out[-1]["role"] == "assistant" else None


def to_messages(row, fmt):
    if fmt == "messages":
        return _clean(row.get("messages"))
    if fmt == "sharegpt":
        roles = {"system": "system", "human": "user", "gpt": "assistant"}
        return _clean([{"role": roles.get(t.get("from")), "content": t.get("value")} for t in row.get("conversations") or []])
    if fmt == "wildchat":
        if row.get("language") != "English" or row.get("toxic") or row.get("redacted"):
            return None
        return _clean([{"role": t.get("role"), "content": t.get("content")} for t in row.get("conversation") or []])
    return None


def to_pair(row):
    chosen, rejected = _clean(row.get("chosen")), _clean(row.get("rejected"))
    if not chosen or not rejected or chosen[:-1] != rejected[:-1] or len(chosen) < 2:
        return None
    return {"prompt": chosen[:-1], "chosen": chosen[-1:], "rejected": rejected[-1:]}


def load_sets(ids, stage, limit, cache, seed):
    """Download the chosen sets into this machine's cache and take an even share of `limit` rows from each."""
    from datasets import Dataset, concatenate_datasets, load_dataset
    ids = [i for i in ids if i in SETS and SETS[i]["stage"] == stage]
    if not ids:
        return None
    per = max(1, limit // len(ids))
    parts = []
    for sid in ids:
        s = SETS[sid]
        say("Loading dataset %s (%s, about %.1f GB, cached after the first download) ..." % (s["name"], s["repo"], s["gb"]))
        ds = load_dataset(s["repo"], s.get("config"), split=s["split"], cache_dir=os.path.join(cache, "datasets"))
        ds = ds.shuffle(seed=seed)
        rows = []
        for row in ds:
            item = to_pair(row) if stage == "dpo" else to_messages(row, s["format"])
            if item:
                rows.append(item if stage == "dpo" else {"messages": item})
                if len(rows) >= per:
                    break
        say("%s: %s examples selected." % (s["name"], format(len(rows), ",")))
        if rows:
            parts.append(Dataset.from_list(rows))
    if not parts:
        return None
    return concatenate_datasets(parts).shuffle(seed=seed)


# -- training ------------------------------------------------------------------------------------------------

def make_callback(stage_offset, tokens_per_step):
    from transformers import TrainerCallback

    class Log(TrainerCallback):
        def __init__(self):
            self.t0, self.s0 = time.time(), 0

        def on_log(self, args, state, control, logs=None, **kw):
            logs = logs or {}
            step = state.global_step
            if "loss" in logs:
                now = time.time()
                sps = (step - self.s0) / max(1e-6, now - self.t0)
                self.t0, self.s0 = now, step
                line = ("Step %d/%d | train loss %.4f | %.3f steps/sec | %s tokens/sec | total training step %s | learning rate %.3e"
                        % (step, state.max_steps, logs["loss"], sps, format(int(sps * tokens_per_step), ","),
                           format(stage_offset + step, ","), logs.get("learning_rate", 0.0)))
                if logs.get("grad_norm") is not None:
                    line += " | gradient norm %.4f" % logs["grad_norm"]
                say(line)
            if "eval_loss" in logs:
                say("Validation at step %d: loss %.4f | total training step %s" % (step, logs["eval_loss"], format(stage_offset + step, ",")))
            extra = {k: v for k, v in logs.items() if k.startswith(("rewards/", "eval_rewards/"))}
            if extra:
                say("DPO " + json.dumps({k: round(v, 4) for k, v in extra.items()}))

        def on_step_end(self, args, state, control, **kw):
            if STOP["asked"]:
                control.should_training_stop = True
                control.should_save = True
            return control

    return Log()


def load_base(repo, cache, device, quant):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    tok = AutoTokenizer.from_pretrained(repo, cache_dir=os.path.join(cache, "models"))
    if tok.chat_template is None:
        tok.chat_template = CHATML
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token
    kw = {"cache_dir": os.path.join(cache, "models")}
    if device == "cuda":
        bf16 = torch.cuda.is_bf16_supported()
        kw["dtype"] = torch.bfloat16 if bf16 else torch.float16
        if quant:
            from transformers import BitsAndBytesConfig
            kw["quantization_config"] = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True,
                                                           bnb_4bit_compute_dtype=kw["dtype"])
        kw["device_map"] = {"": 0}
    else:
        kw["dtype"] = torch.float32
    say("Loading base model %s (downloaded on first use, then cached) ..." % repo)
    model = AutoModelForCausalLM.from_pretrained(repo, **kw)
    if quant:
        from peft import prepare_model_for_kbit_training
        model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=True)
    model.config.use_cache = False
    return model, tok


def common_args(a, out, device, lr):
    import torch
    bf16 = device == "cuda" and torch.cuda.is_bf16_supported()
    return dict(output_dir=out, per_device_train_batch_size=a.batch_size, gradient_accumulation_steps=a.grad_accum,
                num_train_epochs=a.epochs, learning_rate=lr, lr_scheduler_type="cosine", warmup_ratio=0.03,
                logging_steps=5, save_steps=a.save_every, save_total_limit=2, report_to=[], seed=a.seed,
                bf16=bf16, fp16=device == "cuda" and not bf16, use_cpu=device != "cuda",
                gradient_checkpointing=True, gradient_checkpointing_kwargs={"use_reentrant": False},
                dataloader_num_workers=0, remove_unused_columns=False, disable_tqdm=True)


def quiet(trainer):
    """Our callback writes the log lines; drop the Trainer's own dict printing and progress bar."""
    from transformers.trainer_callback import PrinterCallback, ProgressCallback
    for cb in (PrinterCallback, ProgressCallback):
        trainer.remove_callback(cb)
    return trainer


def run(a):
    import torch
    from peft import LoraConfig, PeftModel
    from trl import DPOConfig, DPOTrainer, SFTConfig, SFTTrainer

    device = "cuda" if torch.cuda.is_available() and a.device != "cpu" else "cpu"
    quant = device == "cuda" and not a.no_4bit
    if quant:
        try:
            import bitsandbytes  # noqa: F401
        except Exception:   # noqa: BLE001 - no 4-bit on this machine: plain LoRA in 16-bit
            quant = False
    base = BASES[a.base]
    say("Device: %s%s" % (device, " (%s)" % torch.cuda.get_device_name(0) if device == "cuda" else ""))
    say("Base model %s, LoRA rank %d, %s." % (base["repo"], a.lora_r, "4-bit QLoRA" if quant else "16-bit LoRA" if device == "cuda" else "32-bit LoRA on CPU"))
    free = shutil.disk_usage(a.cache).free / 1e9
    need = disk_needed(a.base, a.sft + a.dpo)
    if free < need:
        raise SystemExit("Not enough free disk: %.0f GB free, about %.0f GB needed for the base model and datasets." % (free, need))

    sft = load_sets(a.sft, "sft", a.max_examples, a.cache, a.seed)
    dpo = load_sets(a.dpo, "dpo", max(1000, a.max_examples // 4), a.cache, a.seed)
    if sft is None and dpo is None:
        raise SystemExit("The selected datasets produced no usable examples.")
    lora = LoraConfig(r=a.lora_r, lora_alpha=2 * a.lora_r, lora_dropout=0.05, bias="none", task_type="CAUSAL_LM",
                      target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"])
    adapter = os.path.join(a.out, "adapter")
    sft_dir = os.path.join(a.out, "sft-adapter")
    offset = 0
    tok_step = a.batch_size * a.grad_accum * a.context

    if sft is not None:
        say("Stage 1 of %d: SFT on %s chat examples." % (2 if dpo is not None else 1, format(len(sft), ",")))
        split = sft.train_test_split(test_size=min(500, max(1, len(sft) // 100)), seed=a.seed)
        model, tok = load_base(base["repo"], a.cache, device, quant)
        cfg = SFTConfig(max_length=a.context, packing=False, eval_strategy="steps", eval_steps=a.save_every,
                        **common_args(a, os.path.join(a.out, "sft-checkpoints"), device, a.learning_rate))
        tr = SFTTrainer(model=model, args=cfg, train_dataset=split["train"], eval_dataset=split["test"], processing_class=tok,
                        peft_config=lora, callbacks=[make_callback(0, tok_step)])
        quiet(tr)
        tr.train()
        tr.model.save_pretrained(sft_dir)
        tok.save_pretrained(sft_dir)
        offset = tr.state.global_step
        say("Checkpoint saved: SFT adapter in %s" % sft_dir)
        del tr, model
        if device == "cuda":
            torch.cuda.empty_cache()
        if STOP["asked"]:
            shutil.copytree(sft_dir, adapter, dirs_exist_ok=True)
            return

    if dpo is not None:
        say("Stage %d: DPO on %s preference pairs." % (2 if sft is not None else 1, format(len(dpo), ",")))
        model, tok = load_base(base["repo"], a.cache, device, quant)
        if os.path.isdir(sft_dir):
            # Keep training the SFT adapter; trl copies it into a frozen "ref" adapter, so the reference is the SFT model.
            model = PeftModel.from_pretrained(model, sft_dir, is_trainable=True, adapter_name="default")
            peft_cfg = None
        else:
            peft_cfg = lora
        cfg = DPOConfig(beta=0.1, max_length=a.context,
                        **common_args(a, os.path.join(a.out, "dpo-checkpoints"), device, a.dpo_learning_rate))
        tr = DPOTrainer(model=model, args=cfg, train_dataset=dpo, processing_class=tok, peft_config=peft_cfg,
                        callbacks=[make_callback(offset, tok_step)])
        quiet(tr)
        tr.train()
        tr.model.save_pretrained(adapter, selected_adapters=["default"])
        tok.save_pretrained(adapter)
    else:
        shutil.copytree(sft_dir, adapter, dirs_exist_ok=True)
    say("Checkpoint saved: chat adapter in %s" % adapter)


def main():
    p = argparse.ArgumentParser(allow_abbrev=False)  # the worker blocks some options by exact name
    p.add_argument("--out", required=True)
    p.add_argument("--cache", required=True)
    p.add_argument("--deps", required=True)
    p.add_argument("--base", choices=sorted(BASES), required=True)
    p.add_argument("--sft", default="")
    p.add_argument("--dpo", default="")
    p.add_argument("--max-examples", type=int, default=50000)
    p.add_argument("--epochs", type=float, default=1.0)
    p.add_argument("--context", type=int, default=2048)
    p.add_argument("--batch-size", type=int, default=1)
    p.add_argument("--grad-accum", type=int, default=16)
    p.add_argument("--learning-rate", type=float, default=2e-4)
    p.add_argument("--dpo-learning-rate", type=float, default=5e-6)
    p.add_argument("--lora-r", type=int, default=16)
    p.add_argument("--save-every", type=int, default=200)
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--device", choices=["auto", "cpu", "cuda"], default="auto")
    p.add_argument("--no-4bit", action="store_true")
    p.add_argument("--in-venv", action="store_true", help=argparse.SUPPRESS)
    a = p.parse_args()
    for d in (a.out, a.cache, a.deps):
        os.makedirs(d, exist_ok=True)

    if not a.in_venv:
        py = setup(a.deps)
        env = dict(os.environ, HF_HOME=os.path.join(a.cache, "hf-home"), TOKENIZERS_PARALLELISM="false")
        env.pop("PYTHONPATH", None)
        os.execve(py, [py, "-u", os.path.abspath(__file__), "--in-venv"] + sys.argv[1:], env)

    a.sft = [x for x in a.sft.split(",") if x]
    a.dpo = [x for x in a.dpo.split(",") if x]
    signal.signal(signal.SIGINT, lambda *_: (STOP.update(asked=True), say("Stopping: finishing this step and saving ...")))
    with open(os.path.join(a.out, "finetune.json"), "w", encoding="utf-8") as f:
        json.dump({"kind": "lora-chat", "base": a.base, "base_repo": BASES[a.base]["repo"], "sft": a.sft, "dpo": a.dpo,
                   "max_examples": a.max_examples, "epochs": a.epochs, "lora_r": a.lora_r, "started": time.time()}, f)
    run(a)
    with open(os.path.join(a.out, "finetune.json"), "r+", encoding="utf-8") as f:
        info = json.load(f)
        info.update(finished=time.time(), stopped_early=STOP["asked"])
        f.seek(0), f.truncate(), json.dump(info, f)
    say("Finished. Adapter saved to %s." % os.path.join(a.out, "adapter"))


if __name__ == "__main__":
    main()
