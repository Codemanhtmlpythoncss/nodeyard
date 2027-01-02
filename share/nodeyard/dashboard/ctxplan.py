"""Size a split model's context (KV cache) to the memory really free across the
nodes, and spread that cache over them.

The context length a model can hold is bounded by its KV cache, which grows with
the number of tokens.  With llama.cpp RPC the cache for a layer lives on whatever
node holds that layer, so the cache is already *physically* spread across the
cluster in proportion to each node's share of the layers.  What was missing was
the arithmetic: nodeyard never worked out how big that per-node cache is, so it
reserved a fixed amount on the main node only and a large context could overflow
a worker.

This module supplies that arithmetic as pure, testable functions:

  * ``gguf_params`` reads the handful of architecture numbers from a GGUF file's
    header (block_count, head_count_kv, key/value length, context_length).
  * ``kv_bytes_per_token`` turns those into bytes of KV cache per token for the
    whole model, at a chosen cache precision (f16 / q8_0 / q4_0).
  * ``max_ctx`` solves for the largest context whose cache fits every node's free
    memory once the cache is spread by layer share -- "the max for the RAM".
  * ``per_node_kv_mib`` reports how much of a given context lands on each node.

It is also a small CLI so ``ai_split.sh`` (bash) can call it; see ``main``.
"""

import json
import struct
import sys

# Bytes per stored element for llama.cpp KV-cache types.  f16 is two bytes; the
# quantized caches store 32-element blocks (q8_0: 34 bytes -> 1.0625 B/elem,
# q4_0: 18 bytes -> 0.5625 B/elem), which is what ``--kv-cache`` selects.
KV_ELEM_BYTES = {"f16": 2.0, "q8_0": 34.0 / 32.0, "q4_0": 18.0 / 32.0}

MIB = 1024 * 1024
CTX_STEP = 256        # round contexts to a whole number of 256-token pages
CTX_MIN = 512
CTX_HARD_CAP = 1048576

# When a context is sized so its KV cache fills (almost) all of a node's free
# RAM, there is nothing left for the *compute buffer* -- the activation and graph
# memory llama.cpp allocates to actually run a token.  The server then OOMs the
# moment it warms up, the pod restarts, and you get the "loads to 100%, resets,
# loads again" loop.  So the recommended context leaves a per-node reserve for
# that buffer.  Its size is dominated by the micro-batch and the model width (a
# handful of n_ubatch x n_embd activation tensors are live at once); with flash
# attention on it does not grow with the context, so a fixed reserve is enough.
# We floor it generously to also cover the GPU runtime context and fragmentation.
COMPUTE_FLOOR_MIB = 512.0   # never reserve less than this per layer-holding node
ACT_TENSORS = 8             # ~live n_ubatch x n_embd fp32 activation tensors
ACT_ELEM_BYTES = 4          # fp32 activations
ACT_SAFETY = 1.5            # headroom over the rough estimate
DEFAULT_UBATCH = 512        # llama.cpp's default micro-batch (-ub)

# ---------------------------------------------------------------------------
# GGUF header reading (just enough of the format to get the attention shape)
# ---------------------------------------------------------------------------

# GGUF scalar value-type ids -> (struct format, byte size).  Type 9 is an array
# and 8 is a string; both are handled specially in ``_read_value``.
_GGUF_SCALAR = {
    0: ("<B", 1), 1: ("<b", 1), 2: ("<H", 2), 3: ("<h", 2),
    4: ("<I", 4), 5: ("<i", 4), 6: ("<f", 4), 7: ("<?", 1),
    10: ("<Q", 8), 11: ("<q", 8), 12: ("<d", 8),
}


class GGUFError(ValueError):
    """The bytes given are not a GGUF header we can read."""


def _read_value(buf, off, vtype):
    """Return (value, new_offset) for a GGUF metadata value of type ``vtype``."""
    if vtype == 8:  # string: u64 length then raw bytes
        (length,) = struct.unpack_from("<Q", buf, off)
        off += 8
        raw = buf[off:off + length]
        if len(raw) < length:
            raise GGUFError("string runs past the end of the header")
        return raw.decode("utf-8", "replace"), off + length
    if vtype == 9:  # array: elem type (u32), count (u64), then the elements
        (elem_type,) = struct.unpack_from("<I", buf, off)
        (count,) = struct.unpack_from("<Q", buf, off + 4)
        off += 12
        out = []
        for _ in range(count):
            value, off = _read_value(buf, off, elem_type)
            out.append(value)
        return out, off
    spec = _GGUF_SCALAR.get(vtype)
    if spec is None:
        raise GGUFError("unknown GGUF value type %r" % (vtype,))
    fmt, size = spec
    (value,) = struct.unpack_from(fmt, buf, off)
    return value, off + size


def _skip_value(buf, off, vtype):
    """Advance past a GGUF value without materializing it -- so a huge tokenizer
    array (megabytes) costs nothing and parsing still reaches the architecture keys."""
    if vtype == 8:  # string
        (length,) = struct.unpack_from("<Q", buf, off)
        return off + 8 + length
    if vtype == 9:  # array
        (elem_type,) = struct.unpack_from("<I", buf, off)
        (count,) = struct.unpack_from("<Q", buf, off + 4)
        off += 12
        if elem_type in (8, 9):            # arrays of strings or arrays: skip one at a time
            for _ in range(count):
                off = _skip_value(buf, off, elem_type)
            return off
        return off + _GGUF_SCALAR[elem_type][1] * count
    return off + _GGUF_SCALAR[vtype][1]


# The architecture keys we need for KV sizing (matched by suffix, after the arch prefix).
# expert_count tells a mixture-of-experts model apart: >0 means the experts can be
# kept on CPU (--cpu-moe) so attention/dense stay on the GPU.
_WANTED = ("block_count", "attention.head_count", "attention.head_count_kv",
           "attention.key_length", "attention.value_length", "embedding_length",
           "context_length", "expert_count", "full_attention_interval", "ssm.state_size")

# Hybrid models mix attention layers (which keep a KV cache that grows with the
# context) with recurrent/linear layers (a small fixed state, no per-token KV).
# llama.cpp only gives KV to the attention layers, so counting every layer makes
# the context look several times bigger than it is.  These archs put one full
# attention layer every N layers; N comes from <arch>.full_attention_interval when
# the file has it, else llama.cpp's default below.
_HYBRID_INTERVAL = {"qwen3next": 4, "qwen35": 4, "qwen35moe": 4}
# Purely recurrent archs: no KV cache at all.
_NO_KV_ARCHS = {"mamba", "mamba2", "rwkv6", "rwkv6qwen2", "rwkv7", "arwkv7"}


def gguf_metadata(header):
    """Parse a GGUF header's metadata, keeping only general.architecture and the
    attention-shape keys and skipping everything else (tokenizers, etc.).

    Only the leading metadata block is needed, so a prefix of the file is enough.
    Tolerant of a truncated prefix: it returns whatever it read before the cut, so
    a short read still works when the wanted keys came early.
    """
    if header[:4] != b"GGUF":
        raise GGUFError("not a GGUF file (bad magic)")
    version, = struct.unpack_from("<I", header, 4)
    if version not in (2, 3):
        raise GGUFError("unsupported GGUF version %d" % version)
    # v2/v3: u32 magic, u32 version, u64 tensor count, u64 metadata kv count
    _tensor_count, n_kv = struct.unpack_from("<QQ", header, 8)
    off = 24
    meta = {}
    try:
        for _ in range(n_kv):
            (klen,) = struct.unpack_from("<Q", header, off)
            off += 8
            key = header[off:off + klen].decode("utf-8", "replace")
            off += klen
            (vtype,) = struct.unpack_from("<I", header, off)
            off += 4
            if key == "general.architecture" or any(key.endswith("." + s) for s in _WANTED):
                value, off = _read_value(header, off, vtype)
                meta[key] = value
            else:
                off = _skip_value(header, off, vtype)
    except (struct.error, IndexError, UnicodeError, OverflowError, ValueError):
        pass  # the header was cut short or malformed; use whatever we collected before the cut
    return meta


def gguf_params(header):
    """Pull the attention shape needed for KV sizing out of a GGUF header.

    Returns a dict with n_layer, n_head_kv, head_dim (K and V lengths), and
    n_ctx_train (the context the model was trained for, an upper bound).  Raises
    GGUFError if the architecture keys are missing.
    """
    meta = gguf_metadata(header)
    arch = meta.get("general.architecture")
    if not isinstance(arch, str) or not arch:
        raise GGUFError("no general.architecture in header")

    def pick(suffix, *, required=True, default=None):
        value = meta.get("%s.%s" % (arch, suffix))
        if isinstance(value, list):  # per-layer arrays: the largest is the safe bound
            value = max(value) if value else None
        if value is None:
            if required:
                raise GGUFError("missing %s.%s in GGUF header" % (arch, suffix))
            return default
        return int(value)

    n_layer = pick("block_count")
    n_head = pick("attention.head_count")
    n_head_kv = pick("attention.head_count_kv", required=False, default=n_head)
    embed = pick("embedding_length", required=False, default=0)
    default_dim = (embed // n_head) if (embed and n_head) else 0
    key_length = pick("attention.key_length", required=False, default=default_dim)
    value_length = pick("attention.value_length", required=False, default=key_length)
    if not key_length:
        raise GGUFError("cannot determine head dimension from GGUF header")
    n_ctx_train = pick("context_length", required=False, default=0)
    n_expert = pick("expert_count", required=False, default=0)
    return {
        "arch": arch,
        "n_layer": n_layer,
        "n_layer_kv": _kv_layers(meta, arch, n_layer),
        "n_head_kv": n_head_kv or n_head,
        "n_embd": embed or (n_head * key_length if n_head else 0),
        "key_length": key_length,
        "value_length": value_length or key_length,
        "n_ctx_train": n_ctx_train,
        "n_expert": n_expert or 0,
    }


def _kv_layers(meta, arch, n_layer):
    """How many layers keep a KV cache (the attention ones), for hybrid models.

    A per-layer head_count_kv array (jamba, lfm2, granite-hybrid, nemotron-h) has 0
    for the recurrent layers, so its non-zero entries are the attention layers.
    Interval hybrids (qwen3-next, qwen3.5) have one attention layer every N.
    Otherwise every layer has attention.
    """
    if arch in _NO_KV_ARCHS:
        return 0
    heads = meta.get("%s.attention.head_count_kv" % arch)
    if isinstance(heads, list) and heads:
        try:
            return sum(1 for h in heads if int(h) > 0)
        except (TypeError, ValueError):
            return n_layer
    interval = meta.get("%s.full_attention_interval" % arch)
    if interval is None and arch in _HYBRID_INTERVAL and ("%s.ssm.state_size" % arch) in meta:
        interval = _HYBRID_INTERVAL[arch]
    try:
        interval = int(interval or 0)
    except (TypeError, ValueError):
        interval = 0
    if interval > 1:
        return max(1, n_layer // interval)
    return n_layer


# ggml tensor types: (bytes per block, elements per block). Used only for the
# last tensor, whose size can't come from the gap to the next tensor's offset.
_GGML_BLOCK = {
    0: (4, 1), 1: (2, 1), 2: (18, 32), 3: (20, 32), 6: (22, 32), 7: (24, 32),
    8: (34, 32), 9: (36, 32), 10: (84, 256), 11: (110, 256), 12: (144, 256),
    13: (176, 256), 14: (210, 256), 15: (292, 256), 16: (66, 256), 17: (74, 256),
    18: (98, 256), 19: (50, 256), 20: (18, 32), 21: (110, 256), 22: (82, 256),
    23: (136, 256), 24: (1, 1), 25: (2, 1), 26: (4, 1), 27: (8, 1), 28: (8, 1),
    29: (56, 256), 30: (2, 1), 34: (54, 256), 35: (66, 256), 39: (17, 32),
}


def gguf_tensors(header):
    """Return (meta, [(name, n_bytes), ...]) from a GGUF header prefix.

    Reads every metadata key (keeping arch, expert counts and the shape keys) and
    then the tensor table. Raises GGUFError if the prefix ends before the table does.
    """
    if header[:4] != b"GGUF":
        raise GGUFError("not a GGUF file (bad magic)")
    version, = struct.unpack_from("<I", header, 4)
    if version not in (2, 3):
        raise GGUFError("unsupported GGUF version %d" % version)
    n_tensors, n_kv = struct.unpack_from("<QQ", header, 8)
    off = 24
    meta = {}
    try:
        for _ in range(n_kv):
            (klen,) = struct.unpack_from("<Q", header, off)
            off += 8
            key = header[off:off + klen].decode("utf-8", "replace")
            off += klen
            (vtype,) = struct.unpack_from("<I", header, off)
            off += 4
            if key.startswith("general.") or key.endswith((".expert_count", ".expert_used_count")):
                value, off = _read_value(header, off, vtype)
                meta[key] = value
            else:
                off = _skip_value(header, off, vtype)
        infos = []
        for _ in range(n_tensors):
            (nlen,) = struct.unpack_from("<Q", header, off)
            off += 8
            name = header[off:off + nlen].decode("utf-8", "replace")
            if len(name.encode("utf-8", "replace")) < nlen:
                raise GGUFError("tensor table cut short")
            off += nlen
            (n_dims,) = struct.unpack_from("<I", header, off)
            dims = struct.unpack_from("<%dQ" % n_dims, header, off + 4)
            off += 4 + 8 * n_dims
            ttype, toff = struct.unpack_from("<IQ", header, off)
            off += 12
            elems = 1
            for d in dims:
                elems *= d
            infos.append((name, ttype, toff, elems))
    except (struct.error, IndexError, OverflowError) as exc:
        raise GGUFError("header ends before the tensor table does") from exc
    order = sorted(range(len(infos)), key=lambda i: infos[i][2])
    sizes = [0] * len(infos)
    for k, i in enumerate(order):
        if k + 1 < len(order):
            sizes[i] = infos[order[k + 1]][2] - infos[i][2]
        else:
            blk = _GGML_BLOCK.get(infos[i][1])
            sizes[i] = (infos[i][3] // blk[1]) * blk[0] if blk else 0
    return meta, [(infos[i][0], sizes[i]) for i in range(len(infos))]


def active_fraction(header):
    """Share of the weights one token reads: every tensor, except that a
    mixture-of-experts layer reads only the experts in use (expert_used_count of
    expert_count) and the input embedding reads one row (when a separate output
    matrix exists). 1.0 for a dense model. Raises GGUFError if it can't tell.
    """
    meta, tensors = gguf_tensors(header)
    arch = meta.get("general.architecture")
    n_exp = meta.get("%s.expert_count" % arch) or 0
    n_used = meta.get("%s.expert_used_count" % arch) or 0
    total = sum(b for _n, b in tensors)
    if total <= 0:
        raise GGUFError("no tensor sizes in header")
    has_output = any(n == "output.weight" for n, _b in tensors)
    used = n_used / n_exp if n_exp and 0 < n_used <= n_exp else 1.0
    active = 0.0
    for name, nbytes in tensors:
        if "_exps" in name:          # routed experts (ffn_up_exps, ffn_gate_up_exps, ...)
            active += nbytes * used
        elif name == "token_embd.weight" and has_output:
            continue                 # a lookup: one row per token
        else:
            active += nbytes         # attention, shared experts, norms, output
    return min(1.0, active / total)


# ---------------------------------------------------------------------------
# KV-cache sizing and the "max context for the RAM" solver
# ---------------------------------------------------------------------------

def kv_bytes_per_token(params, kv_cache="f16"):
    """Bytes of KV cache the whole model adds for each token of context.

    = n_layer_kv * n_head_kv * (key_length + value_length) * bytes-per-element,
    where n_layer_kv is the layers that keep KV (all of them, except in hybrid
    attention/recurrent models).
    """
    elem = KV_ELEM_BYTES.get(kv_cache)
    if elem is None:
        raise ValueError("kv_cache must be one of %s" % ", ".join(sorted(KV_ELEM_BYTES)))
    layers = params.get("n_layer_kv", params["n_layer"])
    per_tok = layers * params["n_head_kv"] * (params["key_length"] + params["value_length"]) * elem
    return int(round(per_tok))


def _round_ctx(ctx, cap):
    """Clamp a context to [CTX_MIN, cap] and round down to a whole CTX_STEP."""
    cap = min(cap, CTX_HARD_CAP)
    ctx = min(ctx, cap)
    ctx = (int(ctx) // CTX_STEP) * CTX_STEP
    if ctx < CTX_MIN:
        ctx = CTX_MIN if cap >= CTX_MIN else (int(cap) // CTX_STEP) * CTX_STEP
    return max(ctx, 0)


def max_ctx(nodes, kv_per_tok, *, headroom=0.9, reserve_mib=0.0, cap_ctx=0):
    """Largest context whose spread-out KV cache fits every node.

    ``nodes`` is a list of ``(free_mib, share)`` where ``share`` is the node's
    fraction of the model's layers (its KV fraction); the shares need not sum to
    exactly 1.  Each node can spend ``free_mib * headroom - reserve_mib`` on KV,
    and holds ``share`` of the per-token cache, so its own ceiling is that budget
    divided by ``share * kv_per_tok``.  The model's context is uniform, so the
    answer is the smallest ceiling across the nodes, capped at ``cap_ctx`` (the
    trained context) when given.
    """
    if kv_per_tok <= 0:
        raise ValueError("kv_per_tok must be positive")
    cap = cap_ctx if cap_ctx and cap_ctx > 0 else CTX_HARD_CAP
    best = None
    for free_mib, share in nodes:
        if share <= 0:
            continue  # holds no layers -> no KV, never the binding node
        budget_bytes = (float(free_mib) * headroom - reserve_mib) * MIB
        if budget_bytes <= 0:
            return 0  # a layer-holding node has no room at all
        ceiling = budget_bytes / (share * kv_per_tok)
        if best is None or ceiling < best:
            best = ceiling
    if best is None:
        return 0
    return _round_ctx(best, cap)


def per_node_kv_mib(ctx, kv_per_tok, shares):
    """MiB of KV cache a context of ``ctx`` tokens puts on each node (by share)."""
    return [round(ctx * kv_per_tok * max(share, 0.0) / MIB, 1) for share in shares]


def compute_reserve_mib(params, n_ubatch=DEFAULT_UBATCH, floor_mib=COMPUTE_FLOOR_MIB):
    """MiB to keep free *per layer-holding node* for the compute buffer, so a
    context sized to the KV ceiling still has room to run and does not OOM-loop.

    Estimated from the micro-batch and model width -- the activation tensors live
    at once -- then floored to also cover the GPU runtime context and memory
    fragmentation.  A smaller ``--ubatch`` (the Betelgeuse lever) shrinks it.
    """
    n_embd = int(params.get("n_embd") or 0)
    n_ubatch = max(int(n_ubatch or DEFAULT_UBATCH), 1)
    est = ACT_SAFETY * ACT_TENSORS * n_ubatch * n_embd * ACT_ELEM_BYTES / MIB
    return round(max(float(floor_mib), est), 1)


def recommended_ctx(nodes, kv_per_tok, *, headroom=0.9, reserve_mib=0.0,
                    cap_ctx=0, compute_mib=COMPUTE_FLOOR_MIB):
    """Largest context that fits once the compute buffer is also kept free.

    It is just ``max_ctx`` with the per-node reserve raised by ``compute_mib``,
    so warm-up has the memory it needs and the pod doesn't restart in a loop.
    """
    return max_ctx(nodes, kv_per_tok, headroom=headroom,
                   reserve_mib=float(reserve_mib) + float(compute_mib), cap_ctx=cap_ctx)


def ctx_plan(nodes, kv_per_tok, *, params=None, n_ubatch=DEFAULT_UBATCH,
             headroom=0.9, reserve_mib=0.0, cap_ctx=0, max_headroom=0.95):
    """Both numbers the operator needs: the most a context *could* be and the
    size we actually recommend.

      * ``max`` -- the largest context whose KV cache physically fits the free
        RAM (leaving only a thin ``max_headroom`` margin, no compute buffer).
        Running at it is what triggers the load-reset loop; it is shown so the
        operator can see the ceiling.
      * ``recommended`` -- ``max`` re-solved leaving the compute buffer free on
        every node, so the model loads once and stays up.  This is what a
        ``--ctx max`` deploy uses.

    ``recommended`` is never above ``max`` (a smaller per-node budget can only
    lower the answer).  All inputs are the same ``(free_mib, share)`` list used
    by :func:`max_ctx`; ``params`` (a GGUF shape) sizes the compute reserve.
    """
    compute_mib = compute_reserve_mib(params or {}, n_ubatch) if params else COMPUTE_FLOOR_MIB
    if not cap_ctx and params:  # never advertise more than the model was trained for
        cap_ctx = int(params.get("n_ctx_train") or 0)
    hi = max(float(headroom), float(max_headroom))
    ceiling = max_ctx(nodes, kv_per_tok, headroom=hi, reserve_mib=reserve_mib, cap_ctx=cap_ctx)
    rec = recommended_ctx(nodes, kv_per_tok, headroom=headroom, reserve_mib=reserve_mib,
                          cap_ctx=cap_ctx, compute_mib=compute_mib)
    rec = min(rec, ceiling)
    return {"max": ceiling, "recommended": rec, "compute_mib": compute_mib,
            "n_ctx_train": int(params.get("n_ctx_train") or 0) if params else 0}


# ---------------------------------------------------------------------------
# What each machine has left at a given context (the dashboard's slider)
# ---------------------------------------------------------------------------
# A place is a machine's RAM, or its graphics card, in MiB:
#   free   what is free now, with the model that is being replaced already taken out
#   model  the weights it holds;  other  work buffers and the prompt cache
#   share  the fraction of the context's cache that lands there
#   card   what the machine's graphics card takes off its RAM first (one server
#          fills the card, then uses RAM, so the two are one pool)
#   vram   how much of the model is on that card
# web/ctxslider.js does the same sums while the slider moves (tests/test_ctx_slider.py keeps the two in step).

GOOD_CTX = 16384   # a model all on the graphics card spills into RAM rather than get less than this


def place_budget_mib(place):
    """MiB this place can spend on a context's cache."""
    return max(0.0, place["free"] - place["other"] - place["model"] + place.get("card", 0))


def left_free_mib(place, ctx, kv_per_tok):
    """MiB still free on this place with a context of ``ctx`` tokens loaded (negative: it doesn't fit)."""
    cache = ctx * kv_per_tok * place["share"] / MIB
    return place["free"] - place["other"] - max(0.0, place["model"] + cache - place.get("card", 0))


def places_plan(places, kv_per_tok, *, params=None, n_ubatch=DEFAULT_UBATCH, headroom=0.9, cap_ctx=0, fast_mib=0):
    """``ctx_plan`` for places, plus each one's numbers and ``least``: the MiB to leave free there. At the
    recommended context the tightest place has just its ``least`` left (more when the trained context is the limit).

    ``fast_mib``: the graphics card's room for a context when the whole model is on it. The recommended size then
    keeps it there (a model that spills into RAM answers far slower), unless that is a very short context.
    """
    held = [p for p in places if p["share"] > 0]
    plan = ctx_plan([(place_budget_mib(p), p["share"]) for p in held], kv_per_tok, params=params,
                    n_ubatch=n_ubatch, headroom=headroom, cap_ctx=cap_ctx)
    spare = plan["compute_mib"]
    if fast_mib > 0:
        cap = cap_ctx or plan["n_ctx_train"]
        fast = recommended_ctx([(fast_mib, 1.0)], kv_per_tok, headroom=headroom, cap_ctx=cap, compute_mib=spare)
        plan["fast"] = fast
        plan["recommended"] = min(plan["recommended"], max(fast, GOOD_CTX))
    plan["kv_per_tok"] = kv_per_tok
    plan["places"] = [dict(p, least=int(round(place_budget_mib(p) * (1 - headroom) + spare))) for p in held]
    return plan


# ---------------------------------------------------------------------------
# CLI used by ai_split.sh (bash): numbers in, one number or JSON out
# ---------------------------------------------------------------------------

def _parse_nodes(spec):
    """"free:share,free:share,..." -> [(free_mib, share), ...]."""
    nodes = []
    for item in spec.split(","):
        item = item.strip()
        if not item:
            continue
        free_s, share_s = item.split(":")
        nodes.append((float(free_s), float(share_s)))
    return nodes


def _parse_places(spec):
    """"name:gpu:total:free:model:other:share:card:vram,..." -> [place, ...] (see ``places_plan``)."""
    places = []
    for item in spec.split(","):
        item = item.strip()
        if not item:
            continue
        name, gpu, total, free, model, other, share, card, vram = item.split(":")
        places.append({"name": name, "gpu": gpu == "1", "total": int(total), "free": int(free), "model": int(model),
                       "other": int(other), "share": float(share), "card": int(card), "vram": int(vram)})
    return places


def main(argv):
    import argparse
    p = argparse.ArgumentParser(prog="ctxplan", description="Size a split model's context to free RAM.")
    sub = p.add_subparsers(dest="cmd", required=True)

    sa = sub.add_parser("active", help="share of the weights read per token, from a GGUF header")
    sa.add_argument("--header", required=True)

    sp = sub.add_parser("params", help="read attention shape from a GGUF header file")
    sp.add_argument("--header", required=True, help="path to a file holding the GGUF header bytes")

    sk = sub.add_parser("kvpertok", help="KV bytes per token from a GGUF header")
    sk.add_argument("--header", required=True)
    sk.add_argument("--kv", default="f16", choices=sorted(KV_ELEM_BYTES))

    sm = sub.add_parser("maxctx", help="largest context that fits the nodes")
    sm.add_argument("--header", required=True)
    sm.add_argument("--kv", default="f16", choices=sorted(KV_ELEM_BYTES))
    sm.add_argument("--nodes", required=True, help='"freeMiB:share,freeMiB:share,..."')
    sm.add_argument("--headroom", type=float, default=0.9)
    sm.add_argument("--reserve-mib", type=float, default=0.0)
    sm.add_argument("--cap-ctx", type=int, default=0, help="override the trained-context cap")

    pk = sub.add_parser("pernodekv", help="per-node KV MiB for a context")
    pk.add_argument("--header", required=True)
    pk.add_argument("--kv", default="f16", choices=sorted(KV_ELEM_BYTES))
    pk.add_argument("--ctx", type=int, required=True)
    pk.add_argument("--shares", required=True, help='"s1,s2,..."')

    spn = sub.add_parser("plan", help="max and recommended context as JSON")
    spn.add_argument("--header", required=True)
    spn.add_argument("--kv", default="f16", choices=sorted(KV_ELEM_BYTES))
    where = spn.add_mutually_exclusive_group(required=True)
    where.add_argument("--nodes", help='"freeMiB:share,freeMiB:share,..."')
    where.add_argument("--places", help='"name:gpu:total:free:model:other:share:card:vram,..." (MiB): also says what each has left')
    spn.add_argument("--fast-mib", type=float, default=0.0, help="room on the graphics card when the whole model is on it (with --places)")
    spn.add_argument("--headroom", type=float, default=0.9)
    spn.add_argument("--reserve-mib", type=float, default=0.0)
    spn.add_argument("--ubatch", type=int, default=DEFAULT_UBATCH, help="micro-batch (-ub); smaller leaves more room")
    spn.add_argument("--cap-ctx", type=int, default=0, help="override the trained-context cap")

    args = p.parse_args(argv)

    def header_bytes(path):
        with open(path, "rb") as fh:
            return fh.read()

    if args.cmd == "active":
        print("%.3f" % active_fraction(header_bytes(args.header)))
        return 0
    if args.cmd == "params":
        print(json.dumps(gguf_params(header_bytes(args.header))))
        return 0
    params = gguf_params(header_bytes(args.header))
    if args.cmd == "kvpertok":
        print(kv_bytes_per_token(params, args.kv))
        return 0
    if args.cmd == "maxctx":
        cap = args.cap_ctx or params.get("n_ctx_train") or 0
        ctx = max_ctx(_parse_nodes(args.nodes), kv_bytes_per_token(params, args.kv),
                      headroom=args.headroom, reserve_mib=args.reserve_mib, cap_ctx=cap)
        print(ctx)
        return 0
    if args.cmd == "pernodekv":
        shares = [float(x) for x in args.shares.split(",") if x.strip()]
        vals = per_node_kv_mib(args.ctx, kv_bytes_per_token(params, args.kv), shares)
        print(" ".join("%.1f" % v for v in vals))
        return 0
    if args.cmd == "plan":
        cap = args.cap_ctx or params.get("n_ctx_train") or 0
        if args.places:
            print(json.dumps(places_plan(_parse_places(args.places), kv_bytes_per_token(params, args.kv), params=params,
                                         n_ubatch=args.ubatch, headroom=args.headroom, cap_ctx=cap, fast_mib=args.fast_mib),
                             separators=(",", ":")))
            return 0
        plan = ctx_plan(_parse_nodes(args.nodes), kv_bytes_per_token(params, args.kv),
                        params=params, n_ubatch=args.ubatch, headroom=args.headroom,
                        reserve_mib=args.reserve_mib, cap_ctx=cap)
        print(json.dumps(plan))
        return 0
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001 -- a shape we can't read must exit 1, never crash the caller
        sys.stderr.write("ctxplan: %s\n" % exc)
        sys.exit(1)
