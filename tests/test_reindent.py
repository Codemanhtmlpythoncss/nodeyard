"""Pasted code that lost its indentation gets it back (reindent.py), only where that is safe to do."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "share" / "nodeyard" / "dashboard"))

import reindent  # noqa: E402

JS = """/* small panel helper
 * with a comment
 */
var Panel = (function () {
  "use strict";
  var state = { open: false, x: 20, y: 90 };
  var RX = /\\{[^}]*\\}/g;   // (a regex with braces in it)
  var css = `
.panel { top: 0; }
    .head { left: 0; }
`;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = `${text} (${cls || "none"})`;
    return e;
  }

  function move(panel, x, y) {
    state.x = Math.max(0, x);
    panel.style.left = state.x + "px";
    panel.addEventListener("click", function () {
      toggle(panel);
    });
  }

  function kind(n) {
    switch (n) {
      case 1:
        return "one";
      default:
        return "many";
    }
  }

  var list = [
    { a: 1, b: "}" },
    { a: 2, b: '{' },
  ];

  return { el: el, move: move, kind: kind, list: list };
})();"""


def flatten(code):
    return "\n".join(x.strip() for x in code.split("\n"))


class Reindent(unittest.TestCase):
    def test_flat_js_gets_its_indentation_back(self):
        got = reindent.reindent(flatten(JS), "js")
        want = JS.split("\n")
        for k, (a, b) in enumerate(zip(got.split("\n"), want)):
            if k in (8, 9, 10):   # (the template's text stays as it came: flat)
                continue
            self.assertEqual(a, b, "line %d" % (k + 1))
        self.assertIn("\n.panel { top: 0; }\n.head { left: 0; }\n`;", got)

    def test_c_and_css(self):
        c = "int main(void) {\nchar c = '{';\nif (c) {\nputs(\"}\");\n}\n" + "x();\n" * 16 + "return 0;\n}"
        got = reindent.reindent(c, "c").split("\n")
        self.assertEqual(got[1], "    char c = '{';")
        self.assertEqual(got[3], "        puts(\"}\");")
        self.assertEqual(got[-1], "}")
        css = "a {\nbackground: url(http://x.test/a.png);\n}\n" * 8
        self.assertTrue(reindent.reindent(css, "css").startswith("a {\n  background: url(http://x.test/a.png);\n}\n"))

    def test_left_alone(self):
        self.assertIsNone(reindent.reindent(JS, "js"))                                  # already indented
        self.assertIsNone(reindent.reindent(flatten(JS) + "\n}", "js"))                 # brackets don't add up
        self.assertIsNone(reindent.reindent(flatten(JS), "py"))                         # indentation is meaning there
        self.assertIsNone(reindent.reindent("function a() {\nreturn 1;\n}", "js"))      # too short to be sure
        self.assertIsNone(reindent.reindent("\n".join("x%d = 1;" % i for i in range(30)), "js"))   # no braces
        self.assertEqual(reindent.reindent(flatten(JS).replace("\n", "\r\n"), "js").count("\r\n"), JS.count("\n"))


if __name__ == "__main__":
    unittest.main()
