"""Indent code that lost its indentation on the way in (copied from somewhere that trims every line), by how deep
each line sits in { } [ ] ( ). Only for languages where indentation is looks, not meaning; only when no line is
indented at all; and only when every bracket is closed by its partner, so code it can't follow comes back unchanged."""
import re

# file type -> one level of indentation
UNIT = {"js": "  ", "jsx": "  ", "ts": "  ", "tsx": "  ", "json": "  ", "css": "  ", "c": "    ", "h": "    ", "cpp": "    ",
        "cs": "    ", "java": "    ", "kt": "    ", "rs": "    ", "php": "    ", "swift": "    ", "go": "\t"}
JS = {"js", "jsx", "ts", "tsx"}
CHAR_LIT = {"c", "h", "cpp", "cs", "java", "kt", "rs", "swift", "go"}   # 'x' is one character there ('a in Rust is a lifetime)
PAIR = {")": "(", "]": "[", "}": "{"}
REGEX_AFTER = set("(,=:[!&|?{};+-*%<>~^")
REGEX_WORDS = {"return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await", "delete", "new", "throw"}
CASE = re.compile(r"(?:case\b|default\s*:)")
CHAR_RX = re.compile(r"'(?:\\.[^']{0,8}|[^\\'\n])'")


def flat(body, braces=True):
    """True for 20 or more lines of code (with braces, if BRACES) and not one indented line."""
    lines = [x for x in body.split("\n") if x.strip()]
    return len(lines) >= 20 and ("{" in body or not braces) and not any(x[0] in " \t" for x in lines)


class _Lost(Exception):
    """The brackets don't add up: the code is not what it looks like (or not a language this knows)."""


def reindent(body, ext):
    """BODY indented by its nesting, or None when it is not flat code in a brace language, or it can't be followed."""
    unit = UNIT.get(ext)
    if unit is None or not flat(body):
        return None
    crlf = "\r\n" in body
    text = body.replace("\r\n", "\n")
    try:
        out = _indent(text.split("\n"), unit, ext)
    except _Lost:
        return None
    res = "\n".join(out)
    return res.replace("\n", "\r\n") if crlf else res


def _indent(lines, unit, ext):
    js, slash = ext in JS, ext != "css"   # (in CSS // is no comment: url(http://...))
    stack = []   # open brackets: [char, level of the line it opened on, a switch's "case" seen] ; "`" and "${" for JS templates
    mode = None  # None, "block" (in /* */) or "tpl" (in a `template`)
    out = []
    for line in lines:
        s, level = line.strip(), _level(stack)
        if mode == "tpl":
            out.append(line)          # inside a `template string`: its text, as it is
        elif not s:
            out.append("")
        elif mode == "block":
            out.append(unit * level + (" " if s.startswith("*") else "") + s)
        else:
            n = 0
            while n < len(s) and s[n] in ")]}":
                n += 1
            if n:
                opens = [e for e in stack if e[0] in "([{"]
                if n > len(opens):
                    raise _Lost()
                level = opens[-n][1]  # a line that starts by closing brackets goes back to where the first one opened
            elif ext != "go" and stack and stack[-1][0] == "{":
                top = stack[-1]
                if CASE.match(s):
                    top[2] = True
                elif top[2]:
                    level += 1        # the lines under a case go one further in
            out.append(unit * level + s)
        mode = _scan(line if mode == "tpl" else s, stack, mode, level, js, slash, ext in CHAR_LIT)
    if stack or mode == "tpl":
        raise _Lost()
    return out


def _level(stack):
    opens = [e for e in stack if e[0] in "([{"]
    return opens[-1][1] + 1 if opens else 0


def _scan(line, stack, mode, level, js, slash, char_lit):
    """Follow LINE's brackets, strings and comments; returns the mode the next line starts in."""
    i, n, prev = 0, len(line), ""
    while i < n:
        ch = line[i]
        if mode == "block":
            end = line.find("*/", i)
            if end < 0:
                return "block"
            mode, i = None, end + 2
            continue
        if mode == "tpl":
            if ch == "\\":
                i += 2
                continue
            if ch == "`":
                stack.pop()
                mode, i, prev = _after_template(stack), i + 1, "`"
                continue
            if line.startswith("${", i):
                stack.append(["${", level, False])
                mode, i = None, i + 2
                continue
            i += 1
            continue
        if ch in " \t":
            i += 1
            continue
        if slash and line.startswith("//", i):
            return None
        if line.startswith("/*", i):
            mode, i = "block", i + 2
            continue
        if ch in "\"'" and not (ch == "'" and char_lit):
            i = _string_end(line, i, ch)
            prev = ch
            continue
        if ch == "'" and char_lit:
            m = CHAR_RX.match(line, i)
            i, prev = (m.end(), "'") if m else (i + 1, "'")
            continue
        if js and ch == "`":
            stack.append(["`", level, False])
            mode, i = "tpl", i + 1
            continue
        if js and ch == "/" and (not prev or prev in REGEX_AFTER or prev in REGEX_WORDS):
            i, prev = _regex_end(line, i), "/"
            continue
        if ch in "([{":
            stack.append([ch, level, False])
        elif ch in ")]}":
            if ch == "}" and stack and stack[-1][0] == "${":
                stack.pop()
                mode, i, prev = "tpl", i + 1, "}"
                continue
            if not stack or stack[-1][0] != PAIR[ch]:
                raise _Lost()
            stack.pop()
        if ch.isalnum() or ch in "_$":
            j = i
            while j < n and (line[j].isalnum() or line[j] in "_$"):
                j += 1
            prev, i = line[i:j], j
            continue
        prev, i = ch, i + 1
    return mode


def _after_template(stack):
    return "tpl" if stack and stack[-1][0] == "`" else None


def _string_end(line, i, q):
    j = i + 1
    while j < len(line):
        if line[j] == "\\":
            j += 2
            continue
        if line[j] == q:
            return j + 1
        j += 1
    return j   # (not closed on its line: it ends there)


def _regex_end(line, i):
    j, cls = i + 1, False
    while j < len(line):
        c = line[j]
        if c == "\\":
            j += 2
            continue
        if c == "[":
            cls = True
        elif c == "]":
            cls = False
        elif c == "/" and not cls:
            return j + 1
        j += 1
    return j
