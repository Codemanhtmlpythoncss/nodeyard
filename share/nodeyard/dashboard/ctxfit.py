"""Fit an OpenAI chat request into a small model context.

Agents such as Hermes refuse models with less than 64K of context, and send a long system prompt plus many tool
schemas. The control API tells them the window is AGENT_WINDOW and this module makes each request fit the model's
real window instead, in this order:

1. shorten tool descriptions (names and parameters stay, so tool calls still work);
2. cut old tool results down to their start and end;
3. leave out the oldest whole turns, keeping the system prompt, the first question and the latest turns. Turns go in
   big blocks (down to FILL of the room), so the start of the prompt changes rarely and llama.cpp's cache stays useful;
4. as a last resort cut the middle out of the longest messages.

Token counts are estimated (no tokenizer call): CHARS_PER_TOKEN is on the safe side for English and code.
"""
import copy
import json

AGENT_WINDOW = 65536       # what /api/v1/models reports to agents (Hermes needs at least 64,000)
CHARS_PER_TOKEN = 3.0
FILL = 0.7                 # when turns must go, drop down to this share of the room (room to grow before the next cut)
MIN_REPLY = 512
NOTE = "[Nodeyard: %d earlier messages were left out so the conversation fits the model's memory.]"
LOADING_PREFIXES = ("⏳ Loading model", "⏳ Reading the prompt", "✅ Model ready.")


def tokens(obj):
    if obj is None:
        return 0
    text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return int(len(text) / CHARS_PER_TOKEN) + 1


def msg_tokens(m):
    return tokens(m.get("content")) + tokens(m.get("tool_calls")) + 6


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    return ""


def _cut(text, keep):
    """The start and end of text, about keep characters in all."""
    if len(text) <= keep:
        return text
    head = keep * 2 // 3
    tail = keep - head
    return "%s\n[... %d characters left out ...]\n%s" % (text[:head], len(text) - keep, text[-tail:] if tail else "")


def strip_loading(messages):
    """Remove the progress lines the API streamed while a model loaded: clients store them as the reply's text."""
    out = []
    for m in messages:
        c = m.get("content")
        if m.get("role") == "assistant" and isinstance(c, str) and c.startswith(LOADING_PREFIXES):
            lines = c.split("\n")
            while lines and lines[0].startswith(LOADING_PREFIXES):
                lines.pop(0)
            m = dict(m, content="\n".join(lines))
        out.append(m)
    return out


def lean_tools(tools, desc=160, param=80):
    """Tool schemas with short descriptions. Deterministic, so the prompt prefix stays the same between requests."""
    out = []
    for t in tools or []:
        t = _ordered_json(copy.deepcopy(t))
        fn = t.get("function") or {}
        d = fn.get("description")
        if isinstance(d, str) and len(d) > desc:
            first = d.strip().split("\n", 1)[0]
            dot = first.find(". ")
            if 0 < dot < desc:
                first = first[:dot + 1]
            fn["description"] = first[:desc]
        _lean_schema(fn.get("parameters"), param)
        out.append(t)
    return out


def _ordered_json(value):
    """Return JSON data with object keys in a stable order."""
    if isinstance(value, dict):
        return {key: _ordered_json(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [_ordered_json(item) for item in value]
    return value


def _lean_schema(schema, limit):
    if isinstance(schema, dict):
        for key in ("examples", "example"):
            schema.pop(key, None)
        d = schema.get("description")
        if isinstance(d, str) and len(d) > limit:
            schema["description"] = (d[:limit].rsplit(" ", 1)[0] if limit else "")
        if limit == 0:
            schema.pop("description", None)
        for v in schema.values():
            if isinstance(v, (dict, list)):
                _lean_schema(v, limit)
    elif isinstance(schema, list):
        for v in schema:
            _lean_schema(v, limit)


def _turns(messages, start):
    """Split messages[start:] into turns: each starts at a user message (tool results stay with their call)."""
    groups, cur = [], []
    for m in messages[start:]:
        if m.get("role") == "user" and cur:
            groups.append(cur)
            cur = []
        cur.append(m)
    if cur:
        groups.append(cur)
    return groups


def fit(messages, tools, n_ctx, max_tokens):
    """(messages, tools, max_tokens, report) that fit n_ctx. report says what was changed (empty = nothing)."""
    report = {}
    reply = max(MIN_REPLY, min(int(max_tokens or 1024), n_ctx // 4))
    room = n_ctx - reply - 64

    def total(ms, ts):
        return sum(msg_tokens(m) for m in ms) + tokens(ts) + 16

    messages = list(messages)
    if total(messages, tools) <= room:
        return messages, tools, _reply(n_ctx, total(messages, tools), max_tokens), report

    # 1. shorter tool descriptions
    if tools:
        tools = lean_tools(tools)
        report["tools"] = "short"
        if tokens(tools) > room // 3:
            tools = lean_tools(tools, desc=80, param=0)
            report["tools"] = "minimal"

    # 2. old tool results cut down (the last turn's are kept whole if possible)
    last_user = max((i for i, m in enumerate(messages) if m.get("role") == "user"), default=0)
    for keep in (1500, 400):
        if total(messages, tools) <= room:
            break
        for i, m in enumerate(messages[:last_user]):
            if m.get("role") == "tool" and len(_text(m.get("content"))) > keep:
                messages[i] = dict(m, content=_cut(_text(m.get("content")), keep))
                report["tool_results"] = report.get("tool_results", 0) + 1

    # 3. leave out the oldest whole turns, in one big block
    if total(messages, tools) > room:
        head = 0
        while head < len(messages) and messages[head].get("role") in ("system", "developer"):
            head += 1
        groups = _turns(messages, head)
        first = groups[:1] if groups and groups[0][0].get("role") == "user" else []
        middle = groups[len(first):]
        need = total(messages, tools) - room
        chunk = max(1, int(room * (1 - FILL)))
        want = ((need + chunk - 1) // chunk) * chunk
        dropped = 0
        drop_turns = 0
        dropped_tokens = 0
        while drop_turns < len(middle) - 1 and dropped_tokens < want:
            turn = middle[drop_turns]
            dropped_tokens += sum(msg_tokens(m) for m in turn)
            dropped += len(turn)
            drop_turns += 1
        middle = middle[drop_turns:]
        if dropped:
            sys_msgs = [dict(m) for m in messages[:head]]
            note = NOTE % dropped
            if sys_msgs and isinstance(sys_msgs[-1].get("content"), str):
                sys_msgs[-1]["content"] = sys_msgs[-1]["content"] + "\n\n" + note
            else:
                sys_msgs.append({"role": "system", "content": note})
            messages = sys_msgs + sum(first + middle, [])
            report["dropped"] = dropped

    # 4. cut the middle out of the longest messages
    while total(messages, tools) > room:
        over = (total(messages, tools) - room) * CHARS_PER_TOKEN
        i = max(range(len(messages)), key=lambda k: len(_text(messages[k].get("content"))))
        text = _text(messages[i].get("content"))
        if len(text) < 800:
            break
        messages[i] = dict(messages[i], content=_cut(text, max(400, int(len(text) - over - 200))))
        report["cut"] = report.get("cut", 0) + 1

    used = total(messages, tools)
    if used > n_ctx - MIN_REPLY:
        raise ValueError("This request is too big for the model's %d-token memory even after shortening it "
                         "(about %d tokens). Load the model with a bigger context or send fewer tools." % (n_ctx, used))
    return messages, tools, _reply(n_ctx, used, max_tokens), report


def _reply(n_ctx, used, max_tokens):
    """max_tokens kept inside what is left of the window."""
    left = max(MIN_REPLY, n_ctx - used - 32)
    return min(int(max_tokens or 1024), left)
