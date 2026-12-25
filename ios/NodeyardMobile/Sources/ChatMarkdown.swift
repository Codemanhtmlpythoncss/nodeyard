import SwiftUI

// Markdown for AI answers: headings, lists, quotes, rules, code blocks, tables and LaTeX math
// (\[..\], \(..\), $..$, $$..$$). Text(AttributedString(markdown:)) only does inline styles, so the
// blocks are split here and each is drawn with its own view.

enum MDBlock: Equatable {
    case heading(Int, String)
    case paragraph(String)
    case bullets([String])
    case numbers(Int, [String])
    case quote(String)
    case rule
    case code(String, String)
    case table([String], [[String]])
    case math(String)
}

enum ChatMarkdown {
    // MARK: blocks

    static func blocks(_ src: String) -> [MDBlock] {
        let lines = src.replacingOccurrences(of: "\r", with: "").components(separatedBy: "\n")
        var out: [MDBlock] = []
        var para: [String] = []
        var list: (ordered: Bool, start: Int, items: [String])?
        var i = 0

        func flushPara() {
            if !para.isEmpty { out.append(.paragraph(para.joined(separator: " "))); para = [] }
        }
        func flushList() {
            if let l = list { out.append(l.ordered ? .numbers(l.start, l.items) : .bullets(l.items)); list = nil }
        }
        func flush() { flushPara(); flushList() }

        while i < lines.count {
            let line = lines[i]
            let t = line.trimmingCharacters(in: .whitespaces)

            // ``` code
            if t.hasPrefix("```") {
                flush()
                let lang = String(t.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var code: [String] = []
                i += 1
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") { code.append(lines[i]); i += 1 }
                out.append(.code(lang, code.joined(separator: "\n")))
                i += 1
                continue
            }
            // \[ .. \] or $$ .. $$ (one line or several)
            if t.hasPrefix("\\[") || t.hasPrefix("$$") {
                let close = t.hasPrefix("$$") ? "$$" : "\\]"
                var body = String(t.dropFirst(2))
                var k = i
                while body.range(of: close) == nil, k + 1 < lines.count { k += 1; body += "\n" + lines[k] }
                flush()
                if let r = body.range(of: close) {
                    let rest = String(body[r.upperBound...]).trimmingCharacters(in: .whitespaces)
                    out.append(.math(String(body[..<r.lowerBound])))
                    if !rest.isEmpty { para.append(rest) }
                } else {
                    out.append(.math(body))   // still being written
                }
                i = k + 1
                continue
            }
            // | table | with | --- | under the first row
            if t.contains("|"), i + 1 < lines.count, isTableRule(lines[i + 1]) {
                flush()
                let head = cells(t)
                var rows: [[String]] = []
                var k = i + 2
                while k < lines.count, lines[k].contains("|"), !lines[k].trimmingCharacters(in: .whitespaces).isEmpty {
                    rows.append(cells(lines[k])); k += 1
                }
                out.append(.table(head, rows))
                i = k
                continue
            }
            // # heading
            if let m = t.regexMatch(#"^(#{1,6})\s+(.*?)\s*#*$"#) {
                flush(); out.append(.heading(m[1].count, m[2])); i += 1; continue
            }
            // --- rule
            if t.regexMatch(#"^(-{3,}|\*{3,}|_{3,})$"#) != nil { flush(); out.append(.rule); i += 1; continue }
            // - bullet
            if let m = line.regexMatch(#"^\s*[-*+]\s+(.*)$"#) {
                flushPara()
                if list == nil || list!.ordered { flushList(); list = (false, 1, []) }
                list!.items.append(m[1]); i += 1; continue
            }
            // 1. numbered
            if let m = line.regexMatch(#"^\s*(\d{1,6})[.)]\s+(.*)$"#) {
                flushPara()
                if list == nil || !list!.ordered { flushList(); list = (true, Int(m[1]) ?? 1, []) }
                list!.items.append(m[2]); i += 1; continue
            }
            // an indented line carries on the list item
            if var l = list, !l.items.isEmpty, line.hasPrefix("  "), !t.isEmpty {
                l.items[l.items.count - 1] += " " + t; list = l; i += 1; continue
            }
            // > quote
            if let m = line.regexMatch(#"^>\s?(.*)$"#) { flush(); out.append(.quote(m[1])); i += 1; continue }
            if t.isEmpty { flush(); i += 1; continue }
            flushList()
            para.append(t)
            i += 1
        }
        flush()
        return out
    }

    static func isTableRule(_ line: String) -> Bool {
        line.contains("-") && line.regexMatch(#"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$"#) != nil
    }

    static func cells(_ line: String) -> [String] {
        var t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") && !t.hasSuffix("\\|") { t.removeLast() }
        return t.replacingOccurrences(of: "\\|", with: "\u{1}").components(separatedBy: "|")
            .map { $0.replacingOccurrences(of: "\u{1}", with: "|").trimmingCharacters(in: .whitespaces) }
    }

    // MARK: inline

    /// Inline markdown, with \( .. \) and $..$ math turned into readable text first.
    static func inline(_ s: String) -> AttributedString {
        var text = s
        text = text.regexReplace(#"\\\((.+?)\\\)"#) { tex($0[1]) }
        text = text.regexReplace(#"\$(?=[^\s$\d])([^$\n]*?[^\s$\\])\$(?![\d\w])"#) { tex($0[1]) }
        return (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }

    // MARK: math

    static let symbols: [String: String] = [
        "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "varepsilon": "ε", "zeta": "ζ", "eta": "η", "theta": "θ",
        "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ", "nu": "ν", "xi": "ξ", "pi": "π", "rho": "ρ", "sigma": "σ", "tau": "τ",
        "upsilon": "υ", "phi": "φ", "varphi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω", "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ",
        "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π", "Sigma": "Σ", "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω", "sum": "∑", "prod": "∏", "int": "∫",
        "infty": "∞", "cdot": "·", "times": "×", "div": "÷", "pm": "±", "mp": "∓", "le": "≤", "leq": "≤", "ge": "≥", "geq": "≥",
        "ne": "≠", "neq": "≠", "approx": "≈", "sim": "∼", "equiv": "≡", "propto": "∝", "to": "→", "rightarrow": "→", "leftarrow": "←",
        "Rightarrow": "⇒", "Leftarrow": "⇐", "leftrightarrow": "↔", "iff": "⇔", "implies": "⇒", "in": "∈", "notin": "∉",
        "subset": "⊂", "subseteq": "⊆", "cup": "∪", "cap": "∩", "emptyset": "∅", "forall": "∀", "exists": "∃", "partial": "∂",
        "nabla": "∇", "ldots": "…", "dots": "…", "cdots": "⋯", "circ": "∘", "deg": "°", "mid": "|", "lvert": "|", "rvert": "|",
        "vert": "|", "langle": "⟨", "rangle": "⟩", "lfloor": "⌊", "rfloor": "⌋", "lceil": "⌈", "rceil": "⌉", "neg": "¬",
        "land": "∧", "lor": "∨", "oplus": "⊕", "otimes": "⊗", "prime": "′", "hbar": "ℏ", "ell": "ℓ",
        "quad": "\u{2003}", "qquad": "\u{2003}\u{2003}", ",": "\u{2009}", ";": " ", ":": " ", "!": "", " ": " ",
        "{": "{", "}": "}", "%": "%", "_": "_", "&": "&", "#": "#", "$": "$", "|": "‖",
    ]
    static let words: Set<String> = ["log", "ln", "exp", "sin", "cos", "tan", "max", "min", "lim", "sup", "inf", "det", "gcd", "arg", "mod",
                                     "sinh", "cosh", "tanh", "arcsin", "arccos", "arctan"]
    static let textCmds: Set<String> = ["text", "textrm", "textit", "textbf", "mathrm", "mathbf", "mathit", "mathsf", "mathtt",
                                        "operatorname", "mbox", "mathbb", "mathcal"]
    static let skipCmds: Set<String> = ["left", "right", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "displaystyle",
                                        "textstyle", "limits", "nolimits"]
    static let sup: [Character: Character] = ["0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
                                              "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ", "m": "ᵐ", "k": "ᵏ",
                                              "t": "ᵗ", "x": "ˣ", "j": "ʲ", "a": "ᵃ", "b": "ᵇ", "c": "ᶜ", "d": "ᵈ", "e": "ᵉ", "T": "ᵀ"]
    static let sub: [Character: Character] = ["0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
                                              "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎", "i": "ᵢ", "j": "ⱼ", "k": "ₖ", "m": "ₘ",
                                              "n": "ₙ", "t": "ₜ", "x": "ₓ", "a": "ₐ", "e": "ₑ", "o": "ₒ", "r": "ᵣ", "s": "ₛ", "p": "ₚ"]

    /// LaTeX as plain readable text: \frac{a}{b} -> a/b, x^{2} -> x², B_{i} -> Bᵢ, \sum -> ∑, \text{x} -> x.
    static func tex(_ src: String) -> String {
        let s = Array(src.trimmingCharacters(in: .whitespacesAndNewlines))
        var i = 0

        func letters() -> String {
            var w = ""
            while i < s.count, s[i].isLetter, s[i].isASCII { w.append(s[i]); i += 1 }
            return w
        }
        func rawGroup() -> String {
            while i < s.count, s[i] == " " { i += 1 }
            guard i < s.count else { return "" }
            if s[i] != "{" { i += 1; return String(s[i - 1]) }
            i += 1
            var depth = 0, out = ""
            while i < s.count {
                let c = s[i]; i += 1
                if c == "{" { depth += 1 } else if c == "}" { if depth == 0 { break }; depth -= 1 }
                out.append(c)
            }
            return out
        }
        func atom() -> String {
            while i < s.count, s[i] == " " { i += 1 }
            guard i < s.count else { return "" }
            if s[i] == "{" { i += 1; return seq(group: true) }
            return one()
        }
        func wrap(_ x: String) -> String {   // brackets unless it reads as one thing (m, 10, Bᵢ), so 2a stays (2a)
            let simple = x.allSatisfy({ $0.isLetter || $0.isNumber }) && !(x.first?.isNumber == true && x.contains(where: { $0.isLetter }))
            return x.count <= 1 || simple ? x : "(" + x + ")"
        }
        func script(_ x: String, _ table: [Character: Character], _ mark: String) -> String {
            let mapped = x.compactMap { table[$0] }
            return mapped.count == x.count && !x.isEmpty ? String(mapped) : mark + wrap(x)
        }
        func command() -> String {
            i += 1
            var name = letters()
            if name.isEmpty, i < s.count { name = String(s[i]); i += 1 }
            switch name {
            case "\\": return "\n"
            case "frac", "dfrac", "tfrac", "cfrac":
                let a = atom(), b = atom()
                return wrap(a) + "/" + wrap(b)
            case "binom":
                let a = atom(), b = atom()
                return "C(" + a + ", " + b + ")"
            case "sqrt":
                var n = ""
                if i < s.count, s[i] == "[" {
                    i += 1
                    while i < s.count, s[i] != "]" { n.append(s[i]); i += 1 }
                    i += 1
                }
                let a = atom()
                return (n.isEmpty ? "" : script(n, sup, "^")) + "√" + wrap(a)
            case "hat", "bar", "overline", "vec", "tilde", "dot":
                let marks = ["hat": "\u{302}", "bar": "\u{304}", "overline": "\u{305}", "vec": "\u{20D7}", "tilde": "\u{303}", "dot": "\u{307}"]
                return atom() + (marks[name] ?? "")
            case "begin", "end":
                _ = rawGroup(); return ""
            default:
                if textCmds.contains(name) { return rawGroup() }
                if skipCmds.contains(name) { return "" }
                if words.contains(name) { return name + " " }
                return symbols[name] ?? name
            }
        }
        func one() -> String {
            let c = s[i]
            if c == "\\" { return command() }
            i += 1
            switch c {
            case "^": return script(atom(), sup, "^")
            case "_": return script(atom(), sub, "_")
            case "&": return " "
            case "~": return "\u{00A0}"
            case "{": return seq(group: true)
            case "}": return ""
            default: return String(c)
            }
        }
        func seq(group: Bool) -> String {
            var out = ""
            while i < s.count {
                if group && s[i] == "}" { i += 1; return out }
                out += one()
            }
            return out
        }
        return seq(group: false)
    }
}

// MARK: - view

struct MarkdownText: View {
    let text: String
    var color: Color = .white

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(ChatMarkdown.blocks(text).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .foregroundStyle(color)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func view(for block: MDBlock) -> some View {
        switch block {
        case let .heading(level, s):
            Text(ChatMarkdown.inline(s))
                .font(.system(size: level <= 1 ? 22 : level == 2 ? 20 : level == 3 ? 18 : 16, weight: .bold, design: .rounded))
                .padding(.top, 4)
        case let .paragraph(s):
            Text(ChatMarkdown.inline(s)).font(.system(size: 16))
        case let .bullets(items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("•").foregroundStyle(Theme.mist)
                        Text(ChatMarkdown.inline(item)).font(.system(size: 16))
                    }
                }
            }
        case let .numbers(start, items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { n, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(start + n).").foregroundStyle(Theme.mist).monospacedDigit()
                        Text(ChatMarkdown.inline(item)).font(.system(size: 16))
                    }
                }
            }
        case let .quote(s):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(Theme.mist.opacity(0.5)).frame(width: 3)
                Text(ChatMarkdown.inline(s)).font(.system(size: 16)).foregroundStyle(Theme.mist)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .rule:
            Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4)
        case let .code(lang, code):
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text(lang.isEmpty ? "code" : lang).font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.mist)
                    Spacer()
                    CopyButton(text: code)
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(Color.white.opacity(0.05))
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(code).font(.system(size: 13, design: .monospaced)).padding(12)
                }
            }
            .background(Color.black.opacity(0.35), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line))
        case let .table(head, rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                    GridRow {
                        ForEach(Array(head.enumerated()), id: \.offset) { _, c in
                            cell(c, bold: true).background(Color.white.opacity(0.07))
                        }
                    }
                    ForEach(Array(rows.enumerated()), id: \.offset) { r, row in
                        Divider().overlay(Theme.line)
                        GridRow {
                            ForEach(0..<head.count, id: \.self) { j in
                                cell(j < row.count ? row[j] : "", bold: false)
                                    .background(r % 2 == 1 ? Color.white.opacity(0.03) : Color.clear)
                            }
                        }
                    }
                }
            }
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.line))
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        case let .math(tex):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(ChatMarkdown.tex(tex))
                    .font(.system(size: 18, design: .serif))
                    .padding(.vertical, 6).padding(.horizontal, 4)
            }
            .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    private func cell(_ s: String, bold: Bool) -> some View {
        Text(ChatMarkdown.inline(s))
            .font(.system(size: 14, weight: bold ? .semibold : .regular))
            .frame(minWidth: 70, maxWidth: 260, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10).padding(.vertical, 7)
    }
}

private struct CopyButton: View {
    let text: String
    @State private var copied = false
    var body: some View {
        Button {
            UIPasteboard.general.string = text; Haptics.success()
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 12)).foregroundStyle(Theme.mist)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Copy code")
    }
}

// MARK: - small regex helpers

extension String {
    /// The capture groups of the first match (0 = whole match), or nil.
    func regexMatch(_ pattern: String) -> [String]? {
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(in: self, range: NSRange(startIndex..., in: self)) else { return nil }
        return (0..<m.numberOfRanges).map { k in
            Range(m.range(at: k), in: self).map { String(self[$0]) } ?? ""
        }
    }

    /// Every match replaced by what `with` makes from its capture groups.
    func regexReplace(_ pattern: String, with: ([String]) -> String) -> String {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.dotMatchesLineSeparators]) else { return self }
        var out = "", last = startIndex
        for m in re.matches(in: self, range: NSRange(startIndex..., in: self)) {
            guard let r = Range(m.range, in: self) else { continue }
            out += self[last..<r.lowerBound]
            let groups = (0..<m.numberOfRanges).map { k in Range(m.range(at: k), in: self).map { String(self[$0]) } ?? "" }
            out += with(groups)
            last = r.upperBound
        }
        return out + self[last...]
    }
}
