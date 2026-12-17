import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "share" / "nodeyard" / "dashboard"))

import aiapi  # noqa: E402
import ctxfit  # noqa: E402


def tool(name, desc_len=2000):
    return {"type": "function", "function": {"name": name, "description": "Does %s. " % name + "x " * desc_len,
            "parameters": {"type": "object", "properties": {"path": {"type": "string", "description": "y " * 300}},
                           "required": ["path"]}}}


def size(messages, tools):
    return sum(ctxfit.msg_tokens(m) for m in messages) + ctxfit.tokens(tools)


class FitTests(unittest.TestCase):
    def test_small_request_is_untouched(self):
        msgs = [{"role": "system", "content": "hi"}, {"role": "user", "content": "hello"}]
        out, tools, mx, report = ctxfit.fit(msgs, None, 8192, 1024)
        self.assertEqual(out, msgs)
        self.assertEqual(report, {})
        self.assertEqual(mx, 1024)

    def test_hermes_sized_request_fits_8k(self):
        system = {"role": "system", "content": "You are Hermes. " + "rule " * 3000}
        tools = [tool("t%d" % i) for i in range(40)]
        msgs = [system, {"role": "user", "content": "first question"}]
        for i in range(30):
            msgs += [{"role": "assistant", "content": "", "tool_calls": [{"id": "c%d" % i, "type": "function",
                      "function": {"name": "t1", "arguments": "{}"}}]},
                     {"role": "tool", "tool_call_id": "c%d" % i, "content": "output " * 800},
                     {"role": "user", "content": "next %d" % i}]
        out, lean, mx, report = ctxfit.fit(msgs, tools, 8192, 4096)
        self.assertLessEqual(size(out, lean) + mx, 8192)
        self.assertEqual(out[1]["role"], "user")
        self.assertEqual(out[1]["content"], "first question")   # first question kept
        self.assertEqual(out[-1]["content"], "next 29")          # latest kept
        self.assertIn("left out", out[0]["content"])
        self.assertEqual([t["function"]["name"] for t in lean], [t["function"]["name"] for t in tools])
        # no tool result without its call
        ids = {c["id"] for m in out for c in m.get("tool_calls") or []}
        self.assertTrue(all(m["tool_call_id"] in ids for m in out if m["role"] == "tool"))

    def test_drops_in_blocks_so_the_prefix_is_stable(self):
        msgs = [{"role": "system", "content": "s"}, {"role": "user", "content": "q0"}]
        for i in range(60):
            msgs += [{"role": "assistant", "content": "a" * 900}, {"role": "user", "content": "q%d" % (i + 1)}]
        out1 = ctxfit.fit(msgs, None, 8192, 512)[0]
        out2 = ctxfit.fit(msgs + [{"role": "assistant", "content": "b"}, {"role": "user", "content": "more"}], None, 8192, 512)[0]
        self.assertEqual(out1[:4], out2[:4])

    def test_growing_conversation_keeps_a_stable_cut_and_tools(self):
        tools = [{"type": "function", "function": {"name": "tool_%d" % i,
                 "description": "Does tool_%d. " % i + "d" * 70,
                 "parameters": {"type": "object", "properties": {"value": {"type": "string"}}}}}
                 for i in range(20)]
        prefixes, tool_json = [], []
        room = 8192 - max(ctxfit.MIN_REPLY, min(4096, 8192 // 4)) - 64

        for turn_count in range(30, 37):
            msgs = [{"role": "system", "content": "Stable system prompt."}]
            for i in range(turn_count):
                msgs.extend([
                    {"role": "user", "content": "Question %d: " % i + "u" * 425},
                    {"role": "assistant", "content": "Answer %d: " % i + "a" * 425},
                ])

            out, lean, _, report = ctxfit.fit(msgs, tools, 8192, 4096)
            self.assertGreater(report.get("dropped", 0), 0)
            self.assertLessEqual(sum(ctxfit.msg_tokens(m) for m in out) + ctxfit.tokens(lean) + 16, room)
            prefixes.append((out[0]["content"], out[3:5]))
            tool_json.append(json.dumps(lean, ensure_ascii=False, separators=(",", ":")))

        self.assertTrue(any(prefixes[i] == prefixes[i + 1] == prefixes[i + 2] == prefixes[i + 3]
                            for i in range(len(prefixes) - 3)))
        self.assertEqual(len(set(tool_json)), 1)

    def test_lean_tools_json_has_canonical_key_order(self):
        original = tool("ordered", desc_len=10)

        def reversed_keys(value):
            if isinstance(value, dict):
                return {key: reversed_keys(value[key]) for key in reversed(list(value))}
            if isinstance(value, list):
                return [reversed_keys(item) for item in value]
            return value

        reversed_tool = reversed_keys(original)
        self.assertEqual(json.dumps(ctxfit.lean_tools([original]), separators=(",", ":")),
                         json.dumps(ctxfit.lean_tools([reversed_tool]), separators=(",", ":")))

    def test_too_big_system_prompt_is_cut_or_refused_clearly(self):
        msgs = [{"role": "system", "content": "z" * 200000}, {"role": "user", "content": "hi"}]
        out, _, _, report = ctxfit.fit(msgs, None, 4096, 256)
        self.assertIn("cut", report)
        self.assertLess(size(out, None), 4096)

    def test_loading_lines_are_removed_from_history(self):
        msgs = [{"role": "assistant", "content": "⏳ Loading model (loading, 5%)…\n✅ Model ready.\nHello!"}]
        self.assertEqual(ctxfit.strip_loading(msgs)[0]["content"], "Hello!")


class HermesShapeTests(unittest.TestCase):
    def test_hermes_message_shapes_are_accepted(self):
        msgs = [
            {"role": "developer", "content": [{"type": "text", "text": "be brief"}]},
            {"role": "user", "content": "read it"},
            {"role": "assistant", "content": "Let me look.", "reasoning_content": "hmm",
             "tool_calls": [{"id": "functions.read:0", "type": "function", "function": {"name": "read", "arguments": ""}}]},
            {"role": "tool", "tool_call_id": "functions.read:0", "content": [{"type": "text", "text": "data"}]},
            {"role": "assistant", "content": None, "tool_calls": []},
        ]
        clean = aiapi.clean_chat_messages(msgs, allow_custom_tools=True)
        self.assertEqual(clean[0], {"role": "system", "content": "be brief"})
        self.assertEqual(clean[2]["content"], "Let me look.")
        self.assertEqual(clean[2]["tool_calls"][0]["function"]["arguments"], "{}")
        self.assertEqual(clean[3]["content"], "data")
        self.assertEqual(clean[4], {"role": "assistant", "content": ""})

    def test_dashboard_chat_stays_strict(self):
        with self.assertRaises(ValueError):
            aiapi.clean_chat_messages([{"role": "developer", "content": "x"}])


if __name__ == "__main__":
    unittest.main()
