// Train AI: train your own language model from scratch on this server, and learn every piece of maths it uses.
// trainapi.py does the work (hardware, data checks, the trainer process); every lesson widget below computes its
// numbers here in the page, with the same formulas the trainer uses. Loaded after app.js.
(function () {
  "use strict";
  const { esc, html, raw, setHTML } = NY;
  const U = NY.ui;
  const { S, V, $, toast, getJSON, postJSON, store } = U;
  const TABS = [["learn", "1 · Learn"], ["data", "2 · Your data"], ["train", "3 · Train"], ["inside", "4 · Inside the model"], ["chat", "5 · Chat"]];
  const TR = {
    tab: store.get("train.tab", "learn"), lesson: +store.get("train.lesson", 0) || 0, ov: null, hours: store.get("train.hours", 1) === "auto" ? "auto" : +store.get("train.hours", 1) || 1,
    sel: JSON.parse(store.get("train.sel", "[]") || "[]"), check: null, form: null, model: "", resume: false, keepBest: true, status: null, since: 0,
    lines: [], pollT: 0, ovT: 0, chat: { model: "", history: [], mode: "chat", temperature: 0.7, top_k: 40, top_p: 0.9, busy: false },
    explain: null, exModel: "", exPrompt: "User: Hello, who are you?", exBusy: false, upload: null, ovPollT: 0,
    mp: { file: "", speakers: null, speaker: "", context: 3, names: false },
    edited: null, formFrom: "", preset: store.get("train.preset", "") || "",   // formFrom: the settings file the form came from
    q: Object.assign({ on: false, preset: "starter", prompts: [], pass: 1, target_loss: "", give_up: 10, count: 20, held_out: false, match: "exact" },
      (() => { try { return JSON.parse(store.get("train.quality", "") || "null"); } catch (_) { return null; } })() || {}),
    machines: JSON.parse(store.get("train.machines", "[]") || "[]"), share: store.get("train.share", "1") !== "0", together: store.get("train.together", "share") || "share",
    both: store.get("train.both", "0") === "1", autosetupBusy: false,   // "new" | "resume" while Auto-setup runs
    autoResume: store.get("train.autoresume", "") || "",                 // the model "Auto-setup to continue" continues
    merge: { name: "everything", triggers: {} },                        // Merge the ticked files: the new file's name, a trigger per file
    spec: null, fileCheck: null, pasteText: "",                          // the settings-file specification; the last upload's check; the paste box
  };
  // Settings you typed or loaded from a file survive a reload: the dashboard reloads itself after every update, which
  // used to put the form back to the recommendation without a word, so a pasted file looked like it never applied.
  (() => {
    try {
      const s = JSON.parse(store.get("train.form", "") || "null");
      if (s && (s.edited || s.model)) { TR.edited = s.edited || null; TR.formFrom = s.from || ""; TR.model = s.model || ""; TR.resume = !!s.resume; }
    } catch (_) { /* start from the recommendation */ }
  })();

  // ---------- small maths helpers (the same formulas as the trainer) ----------
  const f = (x, p = 4) => (x == null || !isFinite(x) ? "–" : Math.abs(x) >= 1e5 || (Math.abs(x) < 1e-3 && x !== 0) ? (+x).toExponential(2) : (+(+x).toPrecision(p)).toString());
  const n0 = (x) => (x == null || !isFinite(x) ? "–" : Math.round(x).toLocaleString());
  const gb = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : (b / 1048576).toFixed(0) + " MB");
  const dur = (s) => (!isFinite(s) ? "–" : s < 60 ? Math.round(s) + " s" : s < 3600 ? Math.round(s / 60) + " min" : s < 86400 * 2 ? (s / 3600).toFixed(1) + " h" : s < 86400 * 365 * 2 ? Math.round(s / 86400) + " days" : n0(s / 86400 / 365) + " years");
  const erf = (x) => { const s = Math.sign(x), a = Math.abs(x), t = 1 / (1 + 0.3275911 * a);
    return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a)); };
  const gelu = (x) => 0.5 * x * (1 + erf(x / Math.SQRT2));
  const softmax = (v) => { const m = Math.max(...v.filter(isFinite)); const e = v.map((x) => (isFinite(x) ? Math.exp(x - m) : 0)); const s = e.reduce((a, b) => a + b, 0); return e.map((x) => x / s); };
  const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const randn = (r) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const mat = (rows, cols, r, scale = 0.5) => Array.from({ length: rows }, () => Array.from({ length: cols }, () => +(randn(r) * scale).toFixed(2)));
  const mul = (A, B) => A.map((row) => B[0].map((_, j) => row.reduce((s, a, k) => s + a * B[k][j], 0)));
  const T_ = (A) => A[0].map((_, j) => A.map((r) => r[j]));
  const params = (V, T, d, L) => V * d + T * d + L * (12 * d * d + 13 * d) + 2 * d + d * V + V;
  const actBytes = (B, T, d, L, h, V) => 4 * B * T * (L * (34 * d + 5 * h * T) + 3 * V);
  // "Auto" trains until the model is fully trained; the server works out how many hours that is (TR.ov.hours).
  const isAuto = () => TR.hours === "auto";
  const hoursNum = () => (isAuto() ? (TR.ov && TR.ov.hours) || 1 : +TR.hours);
  const hrs = (h) => (h < 1 ? Math.round(h * 60) + " min" : +(+h).toPrecision(3) + " h");
  const lrAt = (step, total, peak, warm) => (step <= warm ? peak * step / Math.max(1, warm) : peak * (0.1 + 0.9 * 0.5 * (1 + Math.cos(Math.PI * Math.min(1, (step - warm) / Math.max(1, total - warm))))));

  // ---------- drawing ----------
  function cssv(name, fb) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb; }
  function chart(cv, series, o = {}) {
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth || 300, h = cv.clientHeight || 160;
    cv.width = w * dpr; cv.height = h * dpr;
    const c = cv.getContext("2d"); c.scale(dpr, dpr); c.clearRect(0, 0, w, h);
    c.font = "11px system-ui, sans-serif";
    const xs = [], ys = [];
    series.forEach((s) => s.pts.forEach((p) => { if (isFinite(p[1]) && isFinite(p[0])) { xs.push(p[0]); ys.push(p[1]); } }));
    if (o.mark) { xs.push(o.mark[0]); ys.push(o.mark[1]); }
    if (!xs.length) { c.fillStyle = cssv("--faint", "#888"); c.fillText(o.empty || "No data yet", 12, h / 2); return; }
    let x0 = o.x0 ?? Math.min(...xs), x1 = o.x1 ?? Math.max(...xs), y0 = o.y0 ?? Math.min(...ys), y1 = o.y1 ?? Math.max(...ys);
    if (x1 === x0) x1 = x0 + 1; if (y1 === y0) { y1 += 1; y0 -= 1; }
    if (o.y0 == null) { const p = (y1 - y0) * 0.06; y0 -= p; y1 += p; }
    const L = 48, R = 10, Tp = 10, Bt = 22, X = (x) => L + (x - x0) / (x1 - x0) * (w - L - R), Y = (y) => Tp + (1 - (y - y0) / (y1 - y0)) * (h - Tp - Bt);
    c.strokeStyle = cssv("--line", "#333"); c.fillStyle = cssv("--faint", "#888"); c.lineWidth = 1;
    for (let i = 0; i <= 4; i++) { const y = y0 + (y1 - y0) * i / 4; c.beginPath(); c.moveTo(L, Y(y)); c.lineTo(w - R, Y(y)); c.stroke(); c.fillText(f(y, 3), 4, Y(y) + 4); }
    c.fillText(f(x0, 4), L, h - 6); const lx = f(x1, 4); c.fillText(lx, w - R - c.measureText(lx).width, h - 6);
    if (o.xlabel) c.fillText(o.xlabel, (w - c.measureText(o.xlabel).width) / 2, h - 6);
    series.forEach((s) => {
      c.strokeStyle = s.color; c.lineWidth = s.width || 1.6; c.setLineDash(s.dash || []); c.globalAlpha = s.alpha || 1; c.beginPath();
      let on = false; s.pts.forEach((p) => { if (!isFinite(p[1])) { on = false; return; } if (on) c.lineTo(X(p[0]), Y(p[1])); else { c.moveTo(X(p[0]), Y(p[1])); on = true; } });
      c.stroke(); c.setLineDash([]); c.globalAlpha = 1;
      if (s.dots) { c.fillStyle = s.color; s.pts.forEach((p) => { c.beginPath(); c.arc(X(p[0]), Y(p[1]), 2.6, 0, 7); c.fill(); }); }
    });
    if (o.mark) { c.fillStyle = cssv("--bad", "#f66"); c.beginPath(); c.arc(X(o.mark[0]), Y(o.mark[1]), 5, 0, 7); c.fill(); }
  }
  const heat = (M, o = {}) => {
    const flat = M.flat().filter((x) => isFinite(x) && x > -1e8); const mx = Math.max(1e-9, ...flat.map(Math.abs));
    return raw('<table class="tr-heat">' + (o.cols ? "<tr><th></th>" + o.cols.map((c) => "<th>" + esc(c) + "</th>").join("") + "</tr>" : "") +
      M.map((row, i) => "<tr>" + (o.rows ? "<th>" + esc(o.rows[i]) + "</th>" : "") + row.map((x) => {
        if (!isFinite(x) || x <= -1e8) return '<td class="masked" title="masked: a token can\'t look at later tokens">–∞</td>';
        const a = Math.min(1, Math.abs(x) / mx), col = x >= 0 ? "124,140,255" : "248,113,113";
        return '<td style="background:rgba(' + col + "," + (0.08 + a * 0.6).toFixed(2) + ')">' + esc(f(x, 3)) + "</td>";
      }).join("") + "</tr>").join("") + "</table>");
  };
  const vec = (v, n = 8) => raw('<span class="tr-vec">[' + v.slice(0, n).map((x) => esc(f(x, 3))).join(", ") + (v.length > n ? ", …" : "") + "]</span>");
  const eq = (s) => raw('<div class="tr-eq">' + s + "</div>");
  const keyTable = (rows) => raw('<table class="tr-key"><tbody>' + rows.map((r) => "<tr><td class=\"sym\">" + r[0] + "</td><td>" + r[1] + "</td>" + (r[2] != null ? '<td class="val">' + r[2] + "</td>" : "<td></td>") + "</tr>").join("") + "</tbody></table>");
  const slider = (path, label, min, max, step, value, note) => html`<label class="tr-sl"><span>${raw(label)} <b>${f(value, 4)}</b></span>
    <input type="range" min="${min}" max="${max}" step="${step}" value="${value}" data-tr-in="${path}">${note ? html`<span class="faint small">${note}</span>` : ""}</label>`;

  // ---------- lessons ----------
  const L = {
    neuron: { x1: 1, x2: -0.5, w1: 0.8, w2: 0.3, b: 0.1 },
    net: { sel: null, x: [0.6, -0.4, 0.9],      // "A whole network": selected neuron [layer, index] + the inputs you feed in
      src: store.get("train.netsrc", ""),       // "" = the demo network, else one of your models (its real weights)
      tok: null, busy: false, t: null, full: false },   // t: which token of the text the picture follows; full: the picture fills the screen
    bpe: { text: "the cat sat on the mat. the cat ate the rat.", merges: 6 },
    attn: { seed: 7, focus: 1 },
    norm: { v: [2, -1, 0.5, 3.5] },
    ce: { logits: [2.0, 1.0, 0.5, -1.0, 0.2], target: 0 },
    gd: { w: -1, lr: 0.05, x: 2, y: 3, hist: [] },
    adam: { lr: 0.01, b1: 0.9, b2: 0.95, wd: 0.1, eps: 1e-8, w0: 0.5, noise: 0.5, seed: 4 },
    sched: { peak: 0.001, warmup: 100, steps: 2000, at: 500 },
    size: { V: 2048, T: 128, d: 192, L: 4, h: 6, B: 32 },
    samp: { temp: 1, k: 0, p: 1 },
    multi: { a: 800, b: 300, c: 0, N: 20, link: 100, round: 120 },
    m1: { x: 3 }, msum: { v: [3, 1, 4, 1, 5] }, mdot: { a: [3, 2, 3], b: [2, 1, 3] }, mmat: { x: [1, 0.5, -1] }, msq: { v: 2 },
    mexp: { x: 1 }, mlog: { p: 0.5 }, mavg: { v: [2, 4, 4, 4, 6] }, msoft: { s: [2, 1, 0] }, mslope: { w: 0 }, mchain: { x: 1 },
    mdice: { counts: [0, 0, 0], total: 0, last: null, lastPick: 0 },
  };
  const WORDS = [" the", " cat", " sat", " on", " mat"];

  // ---------- maths basics: everything the AI lessons use, explained for a beginner ----------
  const uses = (t) => html`<div class="tr-adv ok small"><b>Where the AI uses this:</b> ${raw(t)}</div>`;
  const quiz = (q, a) => html`<details class="tr-quiz"><summary><b>Check yourself:</b> ${q}</summary><p>${raw(a)}</p></details>`;
  const big1 = (t) => html`<p class="tr-big1">${raw(t)}</p>`;
  const MATHS = [
    { id: "m-letters", title: "Letters are boxes for numbers", body: () => {
      const x = L.m1.x, y = 2 * x + 1;
      return html`${big1("A letter like <b>x</b> is just a box with a number in it. A formula is a recipe that says what to do with the boxes.")}
      <p>When you see <code>y = 2 × x + 1</code>, it means: “take whatever number is in x, double it, then add 1, and call the answer y”. Change x and y changes too. That's all a formula is.</p>
      <div class="tr-two"><div>${slider("m1.x", "x", -5, 5, 0.5, x)}</div><div class="tr-calc">y = 2 × x + 1<br>y = 2 × ${f(x)} + 1<br>y = ${f(2 * x)} + 1<br>y = <b>${f(y)}</b></div></div>
      <h4>Three number tricks you'll see everywhere</h4>
      <ul class="tr-steps"><li><b>Negative numbers</b> are below zero: −3 is three steps the other way. Two negatives multiplied make a positive: −2 × −3 = 6.</li>
        <li><b>Decimals</b> are bits of a whole: 0.5 is a half, 0.001 is a thousandth.</li>
        <li><b>Short way to write big and tiny numbers:</b> <code>1e3</code> means 1 with 3 zeros = 1,000. <code>1e-3</code> means 0.001 (the 1 moved 3 places right of the dot). So a learning rate of <code>3e-4</code> = 0.0003.</li></ul>
      ${uses("everything. A model is one giant formula with millions of boxes (the <b>weights</b>). Training changes the numbers in the boxes.")}
      ${quiz("If x = 4, what is 2 × x + 1?", "2 × 4 = 8, then 8 + 1 = <b>9</b>.")}`;
    } },
    { id: "m-sum", title: "Adding up lots of things: Σ", body: () => {
      const v = L.msum.v; let run = 0;
      return html`${big1("The big Greek letter <b>Σ</b> (sigma) just means “add them all up”.")}
      <p>Instead of writing a₀ + a₁ + a₂ + a₃ + a₄, mathematicians write <code>Σ aᵢ</code>: “add up every a”. The little <b>i</b> is a counter: 0, 1, 2, … It picks which one you mean (a₀ is the first, a₁ the second; computers count from 0).</p>
      <div class="tr-two"><div>${v.map((x, i) => slider("msum.v." + i, "a" + "₀₁₂₃₄"[i], -5, 5, 1, x))}</div>
        <div class="tr-calc">${v.map((x, i) => { run += x; return html`${i ? "+ " : raw("&nbsp;&nbsp;")}${f(x)} &nbsp;→ running total ${f(run)}<br>`; })}Σ aᵢ = <b>${f(run)}</b></div></div>
      ${uses("every layer adds up hundreds of multiplications with Σ. The <b>loss</b> is a Σ over every word of the text, divided by how many there are.")}
      ${quiz("What is Σ of 2, 3 and 5?", "2 + 3 + 5 = <b>10</b>.")}`;
    } },
    { id: "m-dot", title: "Lists of numbers and the dot product", body: () => {
      const a = L.mdot.a, b = L.mdot.b, pr = a.map((x, i) => x * b[i]), s = pr.reduce((p, q) => p + q, 0);
      return html`${big1("A <b>vector</b> is a list of numbers. The <b>dot product</b> of two lists: multiply them in pairs, then add up.")}
      <p>Think of a list as a description: [sweet, crunchy, healthy] for a snack. An apple might be [3, 2, 3]. Someone's taste might be [2, 1, 3]. The dot product 3×2 + 2×1 + 3×3 = 17 says how well they match. Big and positive = they agree. Near zero = unrelated. Negative = they disagree.</p>
      <div class="tr-two"><div><p class="faint small">list a</p>${a.map((x, i) => slider("mdot.a." + i, "a" + "₀₁₂"[i], -3, 3, 1, x))}<p class="faint small">list b</p>${b.map((x, i) => slider("mdot.b." + i, "b" + "₀₁₂"[i], -3, 3, 1, x))}</div>
        <div class="tr-calc">a · b = a₀×b₀ + a₁×b₁ + a₂×b₂<br>${pr.map((p, i) => html`${i ? "+ " : raw("&nbsp;&nbsp;")}${f(a[i])} × ${f(b[i])} = ${f(p)}<br>`)}= <b>${f(s)}</b><br><span class="faint">${s > 2 ? "they agree" : s < -2 ? "they disagree" : "not much in common"}</span></div></div>
      ${uses("each word (token) is described by a list of numbers (its <b>embedding</b>). <b>Attention</b> takes dot products between words to decide which earlier words matter to the current one.")}
      ${quiz("Dot product of [1, 2] and [3, 4]?", "1×3 + 2×4 = 3 + 8 = <b>11</b>.")}`;
    } },
    { id: "m-matrix", title: "Grids of numbers: matrices", body: () => {
      const x = L.mmat.x, W = [[1, 0, 2], [-1, 3, 1]], y = W.map((row) => row.reduce((s, w, k) => s + w * x[k], 0));
      return html`${big1("A <b>matrix</b> is a grid of numbers. “Matrix × list” means: do one dot product per row.")}
      <p>A row of the grid is a recipe: how much of each input to mix in. Each row gives one output number, so a grid with 2 rows turns 3 numbers into 2. This is a whole layer of “neurons” in one go: each row is one neuron.</p>
      <div class="tr-two"><div>${x.map((v, i) => slider("mmat.x." + i, "input x" + "₀₁₂"[i], -3, 3, 0.5, v))}<p class="faint small">The grid W (fixed here; in a model these are learned weights):<br>row 0: [1, 0, 2]<br>row 1: [−1, 3, 1]</p></div>
        <div class="tr-calc">${W.map((row, r) => html`output ${r} = ${row.map((w, k) => f(w) + "×" + f(x[k])).join(" + ")}<br>&nbsp;&nbsp;= ${row.map((w, k) => f(w * x[k])).join(" + ")} = <b>${f(y[r])}</b><br>`)}</div></div>
      ${uses("almost all the work. Q, K and V, the feed-forward layer and the final scores are each a matrix times a list. A model with millions of weights is mostly a few big grids.")}
      ${quiz("A grid has 4 rows and 3 columns. Multiply it by a list of 3 numbers. How many numbers come out?", "One per row: <b>4</b>.")}`;
    } },
    { id: "m-roots", title: "Squares and square roots", body: () => {
      const v = L.msq.v, sq = sqrtSteps(v);
      return html`${big1("<b>Squaring</b> is a number times itself. The <b>square root</b> √ goes backwards: which number times itself gives this?")}
      <p>3² = 3 × 3 = 9, so √9 = 3. Squares are never negative (−3 × −3 = 9 too), which makes them good for measuring “how far off” something is without + and − cancelling out.</p>
      <p>A computer finds √ by guessing and improving: start with a guess s, then take the average of s and v ÷ s. Repeat. Each step gets closer. This is called <b>Newton's method</b>:</p>
      <div class="tr-two"><div>${slider("msq.v", "v", 0.5, 50, 0.5, v)}<div class="tr-calc">v² = ${f(v)} × ${f(v)} = <b>${f(v * v)}</b></div></div><pre class="tr-pre small">${sq.lines.join("\n")}</pre></div>
      ${uses("the <b>layer norm</b> divides by a square root to make a token's numbers a standard size. Attention divides by √(head size) so dot products don't get too big.")}
      ${quiz("What is √16?", "4, because 4 × 4 = 16.")}`;
    } },
    { id: "m-exp", title: "e and growing numbers", body: () => {
      const x = L.mexp.x, ex = expSteps(x);
      return html`${big1("<b>e</b> is a special number, about 2.718. <b>eˣ</b> means e multiplied by itself x times. It's always above zero, and it grows fast.")}
      <p>e⁰ = 1. e¹ = 2.718. e² = 7.39. e³ = 20.1. Going negative it shrinks toward zero but never reaches it: e⁻¹ = 0.37, e⁻⁵ = 0.0067. A computer works it out with additions and multiplications: 1 + x + x²/2 + x³/6 + … (each piece is the last one × x ÷ the next counting number).</p>
      <div class="tr-two"><div>${slider("mexp.x", "x", -5, 5, 0.25, x)}<div class="tr-calc">e^${f(x)} = <b>${f(ex.value)}</b></div><canvas class="tr-cv" data-tr-chart="mexp"></canvas></div><pre class="tr-pre small">${ex.lines.join("\n")}</pre></div>
      ${uses("turning scores into chances (<b>softmax</b>): every score goes through eˣ, so every chance is positive and a bigger score gets a much bigger chance.")}
      ${quiz("Is e⁻¹⁰ negative?", "No. eˣ is never negative; e⁻¹⁰ is a tiny positive number, 0.0000454.")}`;
    }, draw: () => { const p = []; for (let x = -5; x <= 3; x += 0.1) p.push([x, Math.exp(x)]); chart($('[data-tr-chart="mexp"]'), [{ pts: p, color: cssv("--accent", "#7c8cff") }], { mark: [L.mexp.x, Math.exp(Math.min(3, L.mexp.x))], xlabel: "x → eˣ" }); } },
    { id: "m-log", title: "Logarithms: the undo button", body: () => {
      const p = L.mlog.p, ln = Math.log(p);
      return html`${big1("<b>ln</b> (the natural logarithm) undoes eˣ: if e to some power gives p, then ln p is that power.")}
      <p>e⁰ = 1, so ln 1 = 0. e⁻¹ ≈ 0.37, so ln 0.37 ≈ −1. For chances between 0 and 1, ln is negative, and the smaller the chance, the more negative. So <b>−ln p</b> works as a “surprise score”: a sure thing (p = 1) scores 0; a 1-in-100 shock scores 4.6.</p>
      <div class="tr-two"><div>${slider("mlog.p", "chance p", 0.01, 1, 0.01, p)}</div><div class="tr-calc">ln ${f(p)} = ${f(ln)}<br>surprise −ln p = <b>${f(-ln)}</b><br>check: e^${f(ln)} = ${f(Math.exp(ln))}</div></div>
      ${uses("the <b>loss</b>. For every word in your text, the model gave the real next word some chance p; the loss is the average of −ln p. Training tries to make the model less surprised by real text.")}
      ${quiz("The model gave the right next word a chance of 1 (100%). What's its surprise −ln p?", "−ln 1 = <b>0</b>: no surprise at all.")}`;
    } },
    { id: "m-avg", title: "Averages and spread", body: () => {
      const v = L.mavg.v, n = v.length, mu = v.reduce((a, b) => a + b, 0) / n, vr = v.reduce((a, b) => a + (b - mu) * (b - mu), 0) / n, sd = Math.sqrt(vr);
      return html`${big1("The <b>mean</b> (μ) is the average. The <b>variance</b> (σ²) says how spread out the numbers are. Its square root σ is the “typical distance from average”.")}
      <p>Mean: add them up and divide by how many. Variance: for each number, how far is it from the mean? Square that distance (so negatives don't cancel), then average those squares.</p>
      <div class="tr-two"><div>${v.map((x, i) => slider("mavg.v." + i, "number " + (i + 1), 0, 10, 1, x))}</div>
        <div class="tr-calc">mean μ = (${v.join(" + ")}) ÷ ${n} = ${f(v.reduce((a, b) => a + b, 0))} ÷ ${n} = <b>${f(mu)}</b><br>
        variance σ² = (${v.map((x) => "(" + f(x) + "−" + f(mu) + ")²").join(" + ")}) ÷ ${n}<br>&nbsp;&nbsp;= (${v.map((x) => f((x - mu) * (x - mu))).join(" + ")}) ÷ ${n} = <b>${f(vr)}</b><br>
        σ = √${f(vr)} = <b>${f(sd)}</b><br>“standardised” first number: (${f(v[0])} − ${f(mu)}) ÷ ${f(sd)} = ${f(sd ? (v[0] - mu) / sd : 0)}</div></div>
      ${uses("the <b>layer norm</b>: for each word it subtracts the mean and divides by σ, so every word's numbers have average 0 and spread 1 before the next layer. That keeps training stable.")}
      ${quiz("What's the mean of 2, 4 and 6?", "(2 + 4 + 6) ÷ 3 = 12 ÷ 3 = <b>4</b>.")}`;
    } },
    { id: "m-soft", title: "Turning scores into chances", body: () => {
      const s = L.msoft.s, e = s.map((x) => Math.exp(x)), tot = e.reduce((a, b) => a + b, 0), names = ["cat", "dog", "car"];
      return html`${big1("To turn any scores into chances that add up to 100%: make each one positive with eˣ, then divide each by the total.")}
      <p>Scores can be any number, even negative. Chances must be between 0 and 1 and add up to 1. eˣ makes everything positive (and makes the top score stand out); dividing by the total makes them add up to 1. This recipe is called <b>softmax</b>.</p>
      <div class="tr-two"><div>${s.map((x, i) => slider("msoft.s." + i, "score for “" + names[i] + "”", -3, 5, 0.5, x))}</div>
        <div class="tr-calc">${s.map((x, i) => html`e^${f(x)} = ${f(e[i])}<br>`)}total = ${e.map((x) => f(x)).join(" + ")} = ${f(tot)}<br>${s.map((x, i) => html`chance of “${names[i]}” = ${f(e[i])} ÷ ${f(tot)} = <b>${f(100 * e[i] / tot, 3)}%</b><br>`)}</div></div>
      ${uses("the very last step: the model gives every token in its vocabulary a score, and softmax turns them into the chances of each being the next word. Attention uses it too, to decide how much to look at each earlier word.")}
      ${quiz("Two scores are equal. What chance does each get?", "50% each: equal scores give equal chances.")}`;
    } },
    { id: "m-slope", title: "Slopes: which way is downhill?", body: () => {
      const w = L.mslope.w, F = (x) => (x - 3) * (x - 3) + 1, h = 0.01, slope = (F(w + h) - F(w)) / h;
      return html`${big1("The <b>slope</b> (or <b>gradient</b>) tells you how much the answer changes when you nudge the input a tiny bit. To make the answer smaller, step the other way.")}
      <p>Imagine you're blindfolded on a hill and want to reach the bottom. Feel the ground: if it slopes up to the right, step left. That's exactly how a model learns. The “hill” is the loss (how wrong it is) and the position is a weight.</p>
      <p>You can measure a slope with a <b>nudge test</b>: change w by a tiny amount (0.01), see how much the answer changed, divide.</p>
      <div class="tr-two"><div>${slider("mslope.w", "weight w", -1, 7, 0.1, w)}<canvas class="tr-cv" data-tr-chart="mslope"></canvas></div>
        <div class="tr-calc">loss(w) = (w − 3)² + 1<br>loss(${f(w)}) = (${f(w - 3)})² + 1 = ${f(F(w))}<br>loss(${f(w + h)}) = ${f(F(w + h))}<br>slope ≈ (${f(F(w + h))} − ${f(F(w))}) ÷ ${h} = <b>${f(slope)}</b><br>
        <span class="faint">${Math.abs(slope) < 0.05 ? "flat: you're at the bottom" : slope > 0 ? "uphill to the right → step left (make w smaller)" : "downhill to the right → step right (make w bigger)"}</span><br>one step: w − 0.1 × slope = ${f(w)} − 0.1 × ${f(slope)} = <b>${f(w - 0.1 * slope)}</b></div></div>
      ${uses("<b>training</b>. For every weight, the computer works out the slope of the loss (the gradient) and moves the weight a small step downhill. The size of the step is the <b>learning rate</b>.")}
      ${quiz("The slope at your weight is −2. Should the weight go up or down?", "Negative slope means the loss goes down as w goes up, so make w <b>bigger</b>.")}`;
    }, draw: () => { const F = (x) => (x - 3) * (x - 3) + 1, p = []; for (let x = -1; x <= 7; x += 0.1) p.push([x, F(x)]); chart($('[data-tr-chart="mslope"]'), [{ pts: p, color: cssv("--accent", "#7c8cff") }], { mark: [L.mslope.w, F(L.mslope.w)], xlabel: "w → loss" }); } },
    { id: "m-chain", title: "The chain rule: passing the blame back", body: () => {
      const x = L.mchain.x, u = 2 * x + 1, y = 3 * u, h = 0.01, measured = (3 * (2 * (x + h) + 1) - y) / h;
      return html`${big1("When one thing feeds into another, their slopes <b>multiply</b>. That's the chain rule.")}
      <p>Think of gears. Turn the first gear once and the second turns twice; the second turns the third three times as fast. So the first gear turns the third 2 × 3 = 6 times as fast. A model is a long chain of steps, so the chain rule tells each weight how much it was to blame for the final mistake: multiply the slopes along the chain, from the end backwards.</p>
      <div class="tr-two"><div>${slider("mchain.x", "x", -3, 3, 0.5, x)}</div>
        <div class="tr-calc">step 1: u = 2 × x + 1 = 2 × ${f(x)} + 1 = ${f(u)} &nbsp; (slope 2)<br>step 2: y = 3 × u = 3 × ${f(u)} = ${f(y)} &nbsp; (slope 3)<br>chain rule: slope of y from x = 2 × 3 = <b>6</b><br>
        nudge test: (y at x + 0.01 − y) ÷ 0.01 = <b>${f(measured)}</b> ✓</div></div>
      ${uses("<b>backpropagation</b>. The computer starts at the loss and goes backwards through every layer, multiplying slopes, to get each weight's gradient. It's the chain rule applied millions of times.")}
      ${quiz("Step one has slope 4, step two has slope 0.5. What's the slope of the whole chain?", "4 × 0.5 = <b>2</b>.")}`;
    } },
    { id: "m-chance", title: "Random choices with loaded dice", body: () => {
      const r = L.mdice, ps = [0.6, 0.3, 0.1], names = ["the", "a", "zebra"];
      return html`${big1("Choosing at random with <b>loaded dice</b> means each option has its own chance. Likelier options come up more often, but anything can happen.")}
      <p>If “the” has a 60% chance, roll a random number between 0 and 1: below 0.6 picks “the”, 0.6–0.9 picks “a”, above 0.9 picks “zebra”. Roll lots of times and the counts match the chances.</p>
      <div class="tr-two"><div><button class="btn small" data-tr-act="mdice-roll">Roll 10 times</button> <button class="btn small" data-tr-act="mdice-reset">Reset</button><p class="faint small">last roll: ${r.last == null ? "–" : f(r.last, 3) + " → “" + names[r.lastPick] + "”"}</p></div>
        <div class="tr-calc">${names.map((nm, i) => html`“${nm}” (chance ${ps[i] * 100}%): picked ${r.counts[i]} times = ${r.total ? f(100 * r.counts[i] / r.total, 3) : 0}%<br>`)}rolls: ${r.total}</div></div>
      ${uses("<b>writing</b>. After softmax gives each possible next word a chance, the model rolls loaded dice to pick one. That's why the same question can get different answers. “Temperature” makes the dice more or less loaded.")}
      ${quiz("Why don't we always pick the most likely word?", "Always picking the top word makes boring, repetitive text, and it gets stuck in loops. A little randomness keeps it natural.")}`;
    } },
  ];
  const PLAIN = {
    big: "A language model is a huge formula that guesses the next word. Training = show it real text, see how wrong its guesses were, nudge its numbers to be a bit less wrong, repeat.",
    neuron: "One neuron: multiply each input by its weight, add them up, add a bias, then bend the answer a little. Thousands of these, stacked, can learn almost any pattern.",
    bpe: "Text becomes numbers by splitting it into common chunks (tokens) and giving each chunk an ID number.",
    embed: "Each token ID gets a list of numbers that describes it; similar words end up with similar lists. Another list says where in the sentence it is.",
    attn: "Each word looks back at the earlier words and decides (with dot products and softmax) which ones matter for understanding it, then mixes in their information.",
    block: "Helpers that keep things stable: layer norm resets the numbers to a standard size, the feed-forward layer “thinks” about each word on its own, and residuals add the new information on top of the old.",
    ce: "The model's final scores become chances (softmax); the loss is the surprise −ln p it felt at the real next word, averaged over the text.",
    gd: "Training: work out which way is downhill for every weight (the gradient, using the chain rule), then take a small step that way.",
    adam: "AdamW is a smarter way to take each step: it remembers recent slopes to smooth the steps out, and gives each weight its own step size.",
    sched: "Start with tiny steps (warm-up), take the biggest steps early on, then gradually smaller ones to settle into a good spot.",
    size: "How many numbers (weights) the model has, how much memory that needs, and how much arithmetic each training step costs.",
    samp: "To write, the model rolls loaded dice for every next word; temperature, top-k and top-p change how loaded the dice are.",
    multi: "Several computers can each train a copy, then average the copies, so the work is shared.",
    scale: "Big models like Qwen use exactly this recipe, just with far more numbers and far more text, which takes far more computing.",
  };
  // ---- "A whole network": a small feed-forward net you can click through ----
  const NN_SIZES = [3, 4, 4, 1];                 // inputs → two hidden layers → one output
  const sub = (n) => String(n).replace(/[0-9]/g, (d) => "₀₁₂₃₄₅₆₇₈₉"[+d]);
  function nnWeights() {                          // deterministic, so the picture is stable between renders
    let s = 0x2f6e2b1 >>> 0;
    const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const r2 = () => Math.round((rnd() * 2 - 1) * 100) / 100;   // a clean 2-dp weight in [-1, 1]
    const W = [], B = [];
    for (let l = 1; l < NN_SIZES.length; l++) {
      const wl = [], bl = [];
      for (let j = 0; j < NN_SIZES[l]; j++) { const row = []; for (let i = 0; i < NN_SIZES[l - 1]; i++) row.push(r2()); wl.push(row); bl.push(r2()); }
      W.push(wl); B.push(bl);
    }
    return { W, B };
  }
  function nnForward(x) {                          // every neuron's pre-activation z and output a, left to right
    if (!L.net.W) Object.assign(L.net, nnWeights());
    const acts = [x.slice()], zs = [null];
    for (let l = 0; l < L.net.W.length; l++) {
      const prev = acts[l], z = [], a = [], out = l === L.net.W.length - 1;
      for (let j = 0; j < L.net.W[l].length; j++) {
        let s = L.net.B[l][j];
        for (let i = 0; i < prev.length; i++) s += L.net.W[l][j][i] * prev[i];
        z.push(s); a.push(out ? s : gelu(s));     // hidden neurons bend with GELU; the output reads out linearly
      }
      zs.push(z); acts.push(a);
    }
    return { acts, zs };
  }
  function nnSVG(fwd) {
    const VW = 660, VH = 300, padX = 94, r = 17, cols = NN_SIZES.length, sel = L.net.sel;
    const colX = (c) => padX + c * (VW - 2 * padX) / (cols - 1);
    const rowY = (n, j) => VH / 2 + (j - (n - 1) / 2) * 56;
    const kind = (l) => l === 0 ? "in" : l === cols - 1 ? "out" : "hid";
    let edges = "", nodes = "", caps = "";
    for (let l = 0; l < cols - 1; l++) {                           // edges first, so neurons sit on top
      for (let j = 0; j < NN_SIZES[l + 1]; j++) {
        for (let i = 0; i < NN_SIZES[l]; i++) {
          const w = L.net.W[l][j][i];
          const hot = sel && (sel[0] === 0 ? l === 0 && i === sel[1] : sel[0] === l + 1 && sel[1] === j), dim = sel && !hot;
          const x1 = colX(l) + r, y1 = rowY(NN_SIZES[l], i), x2 = colX(l + 1) - r, y2 = rowY(NN_SIZES[l + 1], j);
          edges += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="nn-edge ${w >= 0 ? "pos" : "neg"}" style="stroke-width:${(0.5 + 2.3 * Math.min(1, Math.abs(w))).toFixed(2)};opacity:${hot ? 0.95 : dim ? 0.1 : 0.4}"/>`;
        }
      }
    }
    for (let l = 0; l < cols; l++) {
      for (let j = 0; j < NN_SIZES[l]; j++) {
        const cx = colX(l), cy = rowY(NN_SIZES[l], j), a = fwd.acts[l][j], on = sel && sel[0] === l && sel[1] === j;
        const name = l === 0 ? "x" + sub(j + 1) : l === cols - 1 ? "ŷ" : "";
        nodes += `<g class="nn-neuron" data-tr-neuron="${l},${j}" tabindex="0" role="button" aria-label="${l === 0 ? "input " + name : l === cols - 1 ? "output" : "hidden neuron"}, value ${f(a, 3)}">`
          + `<circle cx="${cx}" cy="${cy.toFixed(1)}" r="${r}" class="nn-dot ${kind(l)}${on ? " sel" : ""}"/>`
          + `<text x="${cx}" y="${(cy + r + 13).toFixed(1)}" class="nn-val">${f(a, 2)}</text>`
          + (name ? `<text x="${cx}" y="${(cy - r - 7).toFixed(1)}" class="nn-tag">${name}</text>` : "")
          + `</g>`;
      }
    }
    caps += `<text x="${colX(0)}" y="24" class="nn-cap in">Input layer</text>`;
    caps += `<text x="${((colX(1) + colX(2)) / 2).toFixed(1)}" y="24" class="nn-cap hid">Hidden layers</text>`;
    caps += `<text x="${colX(cols - 1)}" y="24" class="nn-cap out">Output layer</text>`;
    return `<svg viewBox="0 0 ${VW} ${VH}" class="nn-svg" role="group" aria-label="A small neural network; click a neuron to see its calculation">${edges}${nodes}${caps}</svg>`;
  }
  function nnDetail(fwd) {
    const sel = L.net.sel, cols = NN_SIZES.length;
    if (!sel) return html`<div class="nn-detail empty small">Click any neuron to see the exact calculation its inputs go through. <b class="nn-k in">Orange</b> are the inputs you feed in, <b class="nn-k hid">blue</b> are hidden neurons, <b class="nn-k out">red</b> is the output.</div>`;
    const [l, j] = sel;
    if (l === 0) return html`<div class="nn-detail"><h4>Input x${sub(j + 1)} = ${f(fwd.acts[0][j])}</h4>
      <p class="small">One of the numbers you feed in — set it with the slider. In a language model these inputs are the numbers that describe the current token (its embedding). Every arrow leaving this neuron carries this value, times a weight, to the next layer.</p></div>`;
    const prev = fwd.acts[l - 1], row = L.net.W[l - 1][j], b = L.net.B[l - 1][j], z = fwd.zs[l][j], a = fwd.acts[l][j], out = l === cols - 1;
    const names = prev.map((_, i) => (l - 1 === 0 ? "x" + sub(i + 1) : "a" + sub(i + 1)));
    const terms = row.map((w, i) => `${f(w)}×${f(prev[i])}`).join(" + ");
    const prods = row.map((w, i) => f(w * prev[i])).join(" + ");
    return html`<div class="nn-detail"><h4>${out ? "Output neuron ŷ" : "Hidden neuron a" + sub(j + 1) + " · layer " + l}</h4>
      <p class="small">It takes every value from the layer on its left, multiplies each by its own weight, adds them up with a bias, then ${out ? "reads out the score" : "bends the result with GELU"}. The numbers below are the exact ones — rounded to 4 figures, so the parts add up to the total.</p>
      <div class="tr-calc">z = b + ${raw(names.map((nm, i) => "w" + sub(i + 1) + "·" + nm).join(" + "))}<br>
        z = ${f(b)} + ${terms}<br>
        z = ${f(b)} + ${prods} = <b>${f(z)}</b><br>
        ${out ? raw(`ŷ = z = <b>${f(a)}</b> <span class="faint">(a linear read-out)</span>`) : raw(`a = GELU(z) = ${f(z)} · Φ(${f(z)}) = <b>${f(a)}</b>`)}</div>
      ${keyTable(row.map((w, i) => ["w" + sub(i + 1), "weight on " + names[i], f(w) + " × " + f(prev[i]) + " = " + f(w * prev[i])]).concat([["b", "bias (learned shift)", f(b)], [out ? "ŷ" : "a" + sub(j + 1), out ? "the network's output" : "this neuron's output", f(a)]]))}
      ${out ? html`<p class="muted small">A real language model has one output neuron <b>per vocabulary word</b> — thousands of them — and softmax turns that whole row of scores into probabilities that add to 1. This demo shows a single output to match the classic picture.</p>` : ""}</div>`;
  }

  // ---- your model's whole network in one picture: every neuron of its feed-forward layers, its real weights and biases ----
  // The numbers come from one real forward pass (/api/train/trace, run with PyTorch on a training machine and checked
  // against it); the lines from the trace's "graph" (each neuron's strongest incoming weights, packed small); a clicked
  // neuron's exact weights from the model's model.pt (/api/train/weights); the tokenisation from its bpe.json.
  const fx9 = (x) => fx(x, 9);                        // 9 significant digits give a float32 value back exactly
  const BN = { tr: null, net: null, nets: null, flat: false, view: null, sel: null, calc: null, row: null, hover: null, cmax: {}, ptr: new Map(), moved: false, moving: 0, raf: 0, idleT: 0 };
  const BNM = { top: 44, bottom: 14, left: 34, right: 108 };   // room around the neurons: captions above, token names on the right
  const bnMode = () => { const m = store.get("train.netmode", "net"); return m === "values" || m === "weights" ? m : "net"; };   // the tab: "net" (placeholders), "values" or "weights"
  const subs = (n) => String(n).replace(/\d/g, (c) => "₀₁₂₃₄₅₆₇₈₉"[c]);
  const bnTok = (v) => vis(EV.trace.vocab && EV.trace.vocab[v] != null ? EV.trace.vocab[v] : "#" + v);
  function bnBytes(s, Arr) { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Arr(u.buffer); }
  function bnModel() {                                // the columns of neurons, the gaps (attention, layer norm) and the weights between
    const tr = EV.trace;
    if (!tr) return null;
    const flat = bnMode() === "net";
    if (BN.tr === tr) {                               // same run: switching to or from the placeholder tab swaps the picture
      if (BN.flat !== flat) { Object.assign(BN, { flat, sel: null, calc: null, row: null, hover: null, view: null, cmax: {} }); BN.net = flat ? BN.nets.flat : BN.nets.full; }
      return BN.net;
    }
    Object.assign(BN, { tr, flat, sel: null, calc: null, row: null, hover: null, view: null, cmax: {} });
    const ops = tr.ops, c = tr.config, d = c.width, cols = [], links = [], gaps = [];
    const grp = (g) => ops.filter((o) => o.group === g), kind = (g, k) => g.filter((o) => o.how.kind === k);
    const lin = (g, end) => g.find((o) => o.how.kind === "linear" && o.how.weight.endsWith(end));
    const add = (col) => cols.push(col), link = (name) => links.push({ from: cols.length - 2, to: cols.length - 1, name });
    const X = kind(grp("Embedding"), "add")[0];
    add({ role: "in", cap: "Input x", short: "x", sym: "x", kind: "in", n: d, op: X, calc: (t, k) => expand(X, t, k) });
    for (let b = 1; b <= c.layers; b++) {
      const g = grp("Block " + b), LN = kind(g, "layernorm")[1], F1 = lin(g, "linear1.weight"), GE = kind(g, "gelu")[0], F2 = lin(g, "linear2.weight");
      gaps.push({ at: cols.length, text: (b === 1 ? "" : "+ residual · ") + "attention · layer norm" });
      add({ role: "ln", cap: "Block " + b + " in", short: "in", sym: "a", kind: "hid", n: d, op: LN, b, ln: LN.how, bias: LN.how.beta, bsym: "β", calc: (t, k) => expand(LN, t, k) });
      add({ role: "hid", cap: "Block " + b + " hidden", short: "GELU", sym: "h", kind: "hid", n: F1.shape[1], op: GE, b, w: F1.how.weight, wsym: "W₁", bias: F1.how.bias, bsym: "b",
        calc: async (t, k) => "1. The weighted sum z (row " + k + " of " + F1.how.weight + "):\n" + (await expand(F1, t, k)) + "\n\n2. Bend it with GELU:\n" + (await expand(GE, t, k)) });
      link(F1.how.weight);
      add({ role: "out", cap: "Block " + b + " out", short: "out", sym: "o", kind: "hid", n: F2.shape[1], op: F2, b, w: F2.how.weight, wsym: "W₂", bias: F2.how.bias, bsym: "b", calc: (t, k) => expand(F2, t, k) });
      link(F2.how.weight);
    }
    const o = grp("Output"), FN = kind(o, "layernorm")[0], LG = kind(o, "linear")[0], PR = kind(o, "softmax")[0];
    gaps.push({ at: cols.length, text: "+ residual · final layer norm" });
    add({ role: "ln", cap: "Final norm", short: "norm", sym: "f", kind: "hid", n: d, op: FN, ln: FN.how, bias: FN.how.beta, bsym: "β", calc: (t, k) => expand(FN, t, k) });
    add({ role: "logit", cap: "Output", short: "out", sym: "p", kind: "out", n: LG.shape[1], op: PR, logits: LG, w: LG.how.weight, wsym: "W<sub>out</sub>", bias: LG.how.bias, bsym: "b", pct: true,
      calc: async (t, k) => "1. The score (logit) of token “" + bnTok(k) + "” (row " + k + " of " + LG.how.weight + "):\n" + (await expand(LG, t, k))
        + "\n\n2. Softmax turns all " + n0(LG.shape[1]) + " scores into probabilities:\n" + (await expand(PR, t, k)) });
    link(LG.how.weight);
    links.forEach((l) => {                            // decode the lines; draw the strongest first so a busy frame keeps the important ones
      const g = tr.graph && tr.graph[l.name]; l.nA = cols[l.from].n; l.nB = cols[l.to].n;
      if (!g) return;
      l.k = g.k; l.src = bnBytes(g.idx, g.ib === 4 ? Uint32Array : Uint16Array); l.q = bnBytes(g.w, Int8Array);
      l.ord = new Uint32Array(l.q.length).map((_, i) => i).sort((a, b) => Math.abs(l.q[b]) - Math.abs(l.q[a]));
    });
    const full = { cols, links, gaps, d, V: LG.shape[1] };
    BN.nets = { full, flat: bnFlat(full) };
    return (BN.net = flat ? BN.nets.flat : full);
  }
  function bnFlat(full) {                             // the placeholder tab: only the feed-forward layers, one straight into the next (input → hidden → out → … → output)
    const cols = full.cols.filter((c) => c.role !== "ln"), links = [];
    cols.forEach((c, i) => {
      if (!i || !c.w) return;
      const A = cols[i - 1], l = full.links.find((x) => x.name === c.w);
      links.push(l && l.q ? Object.assign({}, l, { from: i - 1, to: i, nA: A.n }) : bnSample(i - 1, i, A.n, c.n, c.w));
    });
    return { cols, links, gaps: [], d: full.d, V: full.V, flat: true };
  }
  function bnSample(from, to, nA, nB, name) {         // a run without lines: each neuron is joined to all of the layer before, so draw an even sample of them
    const k = Math.max(1, Math.min(nA, Math.floor(3000 / nB))), n = nB * k, src = new Uint32Array(n), ord = new Uint32Array(n), q = new Int8Array(n).fill(64);
    for (let j = 0; j < nB; j++) { const off = (j * 0.6180339887) % 1; for (let e = 0; e < k; e++) src[j * k + e] = Math.min(nA - 1, Math.floor((e + off) / k * nA)); }
    for (let i = 0; i < n; i++) ord[i] = (i % nB) * k + Math.floor(i / nB);   // round-robin over the neurons, so a quick frame still reaches every one
    return { from, to, name, nA, nB, k, src, q, ord, sample: true };
  }
  function bnT() { const tr = EV.trace, t = L.net.t; return t == null ? tr.tokens.length - 1 : Math.max(0, Math.min(tr.tokens.length - 1, t)); }
  function bnMax(ci, t) {                             // the biggest |number| in a column (t ≥ 0) or |bias| (t = −1): what full colour means
    const key = ci + ":" + t;
    if (BN.cmax[key] == null) {
      const c = BN.net.cols[ci], v = t < 0 ? (c.bias ? vecOf(c.bias) : null) : c.op.values[t]; let x = 0;
      if (v) for (let i = 0; i < v.length; i++) { const a = Math.abs(v[i] || 0); if (a > x) x = a; }
      BN.cmax[key] = x || 1;
    }
    return BN.cmax[key];
  }
  function bnGeom(cv) {
    const net = BN.net, W = cv.clientWidth, H = cv.clientHeight, n = net.cols.length;
    const right = W >= 640 ? BNM.right : Math.max(26, Math.round(W * 0.08));   // a phone keeps less room for the output's token names
    const aw = Math.max(40, W - BNM.left - right), ah = Math.max(40, H - BNM.top - BNM.bottom), sx0 = aw / Math.max(1, n - 1);
    return { W, H, aw, ah, n, sx0, sy0: ah, right, nOut: net.cols[n - 1].n, zMax: Math.max(1, 34 * Math.max(...net.cols.map((c) => c.n)) / ah), zx: Math.max(1, 240 / sx0) };
  }
  const bnScale = (G, z) => ({ sx: G.sx0 * Math.min(z, G.zx), sy: G.sy0 * z });   // columns stop spreading out once they're 240px apart
  function bnClamp(G, v) {
    v.z = Math.max(1, Math.min(G.zMax, v.z));
    const { sx, sy } = bnScale(G, v.z), cw = (G.n - 1) * sx + (sy / G.nOut >= 11 ? Math.max(0, 170 - G.right) : 0);   // + room for the token names (up to 16 letters and a %) once they show
    v.ox = cw <= G.aw ? BNM.left + (G.aw - cw) / 2 : Math.min(BNM.left, Math.max(BNM.left + G.aw - cw, v.ox));
    v.oy = sy <= G.ah ? BNM.top : Math.min(BNM.top, Math.max(BNM.top + G.ah - sy, v.oy));
  }
  function bnDraw(cv) {
    const net = bnModel(); if (!net) return;
    const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1, PW = Math.round(W * dpr), PH = Math.round(H * dpr);
    if (cv.width !== PW || cv.height !== PH) { cv.width = PW; cv.height = PH; }
    const G = bnGeom(cv), v = BN.view || (BN.view = { z: 1, ox: BNM.left, oy: BNM.top }); bnClamp(G, v);
    const { sx, sy } = bnScale(G, v.z), ctx = cv.getContext("2d"), cols = net.cols, mode = bnMode(), vals = mode === "values", ph = mode === "net", t = bnT();
    const fast = performance.now() - BN.moving < 140, sel = BN.sel, top = BNM.top - 6, TAU = Math.PI * 2;
    const C = { pos: cssv("--accent", "#7c8cff"), neg: cssv("--bad", "#f87171"), text: cssv("--text", "#e9edf7"), muted: cssv("--muted", "#9ba5bf"),
      line: cssv("--line2", "rgba(255,255,255,.16)"), bg: cssv("--bg2", "#0e1427"), warn: cssv("--warn", "#fbbf24") };
    const X = (ci) => v.ox + ci * sx, Y = (c, k) => v.oy + (k + 0.5) / c.n * sy, R = (c) => Math.max(1.2, Math.min(11, sy / c.n * 0.34));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    // the gaps: attention, residual adds and layer norm happen here (not a weight matrix between two columns)
    ctx.font = "italic 11px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    net.gaps.forEach((g) => {
      const a = X(g.at - 1) + 10, b = X(g.at) - 10; if (b < 0 || a > W || b - a < 4) return;
      ctx.globalAlpha = 0.45; ctx.fillStyle = C.line; ctx.fillRect(a, top, b - a, H - top);
      ctx.globalAlpha = 1; ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(a, top); ctx.lineTo(a, H); ctx.moveTo(b, top); ctx.lineTo(b, H); ctx.stroke(); ctx.setLineDash([]);
      if (b - a >= 14) { ctx.save(); ctx.translate((a + b) / 2, (top + H) / 2); ctx.rotate(-Math.PI / 2); ctx.fillStyle = C.muted; ctx.fillText(g.text, 0, 0); ctx.restore(); }
    });
    // the weights: one line each, blue adds and red subtracts, stronger is brighter
    const shown = net.links.filter((l) => l.q && X(l.to) >= 0 && X(l.from) <= W), budget = (fast ? 24000 : 160000) / Math.max(1, shown.length), lv = [0.1, 0.22, 0.42, 0.75];
    shown.forEach((l) => {
      const A = cols[l.from], B = cols[l.to], xa = X(l.from) + R(A), xb = X(l.to) - R(B), k = l.k, ord = l.ord, src = l.src, q = l.q, bk = [[], [], [], [], [], [], [], []];
      let n = 0;
      for (let i = 0; i < ord.length && n < budget; i++) {
        const e = ord[i], ya = v.oy + (src[e] + 0.5) / A.n * sy, yb = v.oy + (((e / k) | 0) + 0.5) / B.n * sy;
        if ((ya < top || ya > H) && (yb < top || yb > H)) continue;   // only lines with an end on screen: zoomed in, the rest are just streaks
        const w = q[e], m = w < 0 ? -w : w; if (!m) continue;
        bk[2 * (m > 95 ? 3 : m > 63 ? 2 : m > 31 ? 1 : 0) + (w < 0 ? 1 : 0)].push(ya, yb); n++;
      }
      const dens = Math.max(0.08, Math.min(1, Math.sqrt(500 / Math.max(1, n)))) * (sel ? 0.3 : 1);
      ctx.lineWidth = 1;
      bk.forEach((ys, j) => {                         // weakest first, blue and red taking turns so neither paints over the other
        if (!ys.length) return;
        ctx.strokeStyle = ph ? C.muted : j % 2 ? C.neg : C.pos; ctx.globalAlpha = ph ? 0.5 * dens * dens : lv[j >> 1] * dens; ctx.beginPath();   // placeholders: no weights, just which neuron feeds which
        for (let i = 0; i < ys.length; i += 2) {
          ctx.moveTo(xa, ys[i]); ctx.lineTo(xb, ys[i + 1]);
          if (ph && i % 1200 === 1198) { ctx.stroke(); ctx.beginPath(); }   // one grey bucket: stroke in batches so crossing lines still build up instead of one flat wash
        }
        ctx.stroke();
      });
    });
    if (sel && ph) {                                  // placeholders: the clicked neuron is joined to every neuron on its left and on its right
      const c = cols[sel.ci], ys = Y(c, sel.k); ctx.strokeStyle = C.text; ctx.lineWidth = 0.8;
      [-1, 1].forEach((dir) => {
        const ai = sel.ci + dir, A = cols[ai]; if (!A) return;
        const xa = X(ai) - dir * R(A), xc = X(sel.ci) + dir * R(c); ctx.globalAlpha = Math.max(0.12, Math.min(0.7, 40 / A.n)); ctx.beginPath();
        for (let i = 0; i < A.n; i++) { const y = Y(A, i); if ((y < top && ys < top) || (y > H && ys > H)) continue; ctx.moveTo(xc, ys); ctx.lineTo(xa, y); }
        ctx.stroke();
      });
    }
    if (sel && !ph) {                                 // the clicked neuron: all of its incoming weights (exact), and its lines out
      const c = cols[sel.ci], ys = Y(c, sel.k), line = (x1, y1, x2, y2, w, mx) => {
        if ((y1 < top && y2 < top) || (y1 > H && y2 > H)) return;
        const a = Math.min(1, Math.abs(w) / mx); ctx.strokeStyle = w < 0 ? C.neg : C.pos; ctx.globalAlpha = 0.3 + 0.65 * a; ctx.lineWidth = 0.6 + 2.4 * a;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      };
      if (c.w && BN.row && BN.row.ci === sel.ci && BN.row.k === sel.k) {
        const A = cols[sel.ci - 1], w = BN.row.vals; let mx = 1e-12; for (const x of w) mx = Math.max(mx, Math.abs(x));
        w.forEach((x, i) => line(X(sel.ci - 1) + R(A), Y(A, i), X(sel.ci) - R(c), ys, x, mx));
      }
      const lo = net.links.find((l) => l.from === sel.ci && l.q);
      if (lo) { const B = cols[lo.to]; for (let e = 0; e < lo.src.length; e++) if (lo.src[e] === sel.k) line(X(sel.ci) + R(c), ys, X(lo.to) - R(B), Y(B, (e / lo.k) | 0), lo.q[e], 127); }
    }
    // the neurons: in "values" each one's number for this token (colour = sign, brightness = size); in "weights" its bias
    const labels = [];
    cols.forEach((c, ci) => {
      const x = X(ci); if (x < -40 || x > W + 140) return;
      const p = sy / c.n, r = R(c), k0 = Math.max(0, Math.floor((top - v.oy) / sy * c.n) - 1), k1 = Math.min(c.n - 1, Math.ceil((H - v.oy) / sy * c.n));
      const bias = c.bias ? vecOf(c.bias) : null, row = vals ? c.op.values[t] : ph ? null : bias, mx = vals ? bnMax(ci, t) : bnMax(ci, -1);
      for (let k = k0; k <= k1; k++) {
        const y = v.oy + (k + 0.5) * p, val = row ? row[k] || 0 : 0, a = Math.min(1, c.pct && vals ? Math.sqrt(val / mx) : Math.abs(val) / mx);
        const fill = val < 0 ? C.neg : C.pos;
        if (p < 2.6) { ctx.globalAlpha = row ? 0.16 + 0.84 * a : 0.4; ctx.fillStyle = row ? fill : C.muted; ctx.fillRect(x - 4, y - p / 2, 8, Math.max(1, p)); continue; }
        ctx.beginPath(); ctx.arc(x, y, r, 0, TAU);
        ctx.globalAlpha = 1; ctx.fillStyle = C.bg; ctx.fill();
        ctx.globalAlpha = row ? 0.18 + 0.82 * a : 0.45; ctx.fillStyle = row ? fill : C.muted; ctx.fill();
        if (r >= 3) { ctx.globalAlpha = 1; ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.stroke(); }
        if (p >= 11) labels.push([c, ci, k, x, y, r, p, val, bias ? bias[k] : null]);
      }
    });
    const ring = (h, colr, wd) => {
      if (!h || !cols[h.ci]) return; const c = cols[h.ci];
      ctx.globalAlpha = 1; ctx.strokeStyle = colr; ctx.lineWidth = wd; ctx.beginPath(); ctx.arc(X(h.ci), Y(c, h.k), Math.max(5, R(c) + 2.5), 0, TAU); ctx.stroke();
    };
    ring(BN.hover, C.muted, 1.5); ring(sel, C.text, 2.5);
    // writing, once neurons are big enough: the index inside, the value beside it (values) or the bias above it (weights)
    ctx.globalAlpha = 1; ctx.lineJoin = "round";
    const text = (s, x, y, color, align, font) => { ctx.font = font; ctx.textAlign = align; ctx.lineWidth = 3; ctx.strokeStyle = C.bg; ctx.strokeText(s, x, y); ctx.fillStyle = color; ctx.fillText(s, x, y); };
    labels.forEach(([c, ci, k, x, y, r, p, val, b]) => {
      ctx.textBaseline = "middle";
      if (r >= 7.5) { ctx.font = "600 8px ui-monospace, Menlo, monospace"; const s = String(k); if (ctx.measureText(s).width <= 2 * r - 2) { ctx.textAlign = "center"; ctx.fillStyle = C.text; ctx.fillText(s, x, y + 0.5); } }
      if (c.role === "logit") {
        let s = "“" + bnTok(k) + "”"; if (s.length > 16) s = s.slice(0, 15) + "…”";
        text(vals ? s + " " + f(val * 100, 3) + "%" : ph ? c.sym + subs(k) + " " + s : s, x + r + 5, y, C.text, "left", "500 11px ui-monospace, Menlo, monospace");
      } else if (vals && p >= 18 && sx >= 64) text(f(val, 3), x + r + 4, y, C.muted, "left", "10px ui-monospace, Menlo, monospace");
      else if (ph && p >= 18 && sx >= 48) text(c.sym + subs(k), x + r + 4, y, C.text, "left", "italic 12px Georgia, 'Times New Roman', serif");
      if (!vals && b != null && p >= 26 && sx >= 56) {   // the bias above the neuron: its letter (placeholders) or its learned number
        ctx.textBaseline = "bottom"; text(ph ? c.bsym + subs(k) : c.bsym + " = " + f(b, 3), x, y - r - 2, C.warn, "center", ph ? "italic 600 11px Georgia, 'Times New Roman', serif" : "600 9.5px ui-monospace, Menlo, monospace");
      }
    });
    if ((vals || ph) && X(0) > 14) {                 // what goes in, written up the left edge
      ctx.save(); ctx.translate(X(0) - R(cols[0]) - 12, BNM.top + G.ah / 2); ctx.rotate(-Math.PI / 2);
      ctx.textBaseline = "middle"; text(vals ? "in: “" + evToken(t) + "” → x" : "input goes in → x", 0, 0, C.warn, "center", "600 11px system-ui, sans-serif"); ctx.restore();
    }
    // captions stay at the top while you move around
    ctx.globalAlpha = 1; ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, top);
    ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(0, top + 0.5); ctx.lineTo(W, top + 0.5); ctx.stroke();
    ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    let best = 0; if (vals) { const pr = cols[cols.length - 1].op.values[t]; for (let i = 1; i < pr.length; i++) if (pr[i] > pr[best]) best = i; }
    const edge = [-1e9, -1e9];                       // the longest caption that fits, never on top of the one before it
    const put = (opts, x, y, row, room) => {
      const s = opts.find((s) => { const w = s ? ctx.measureText(s).width : 0; return s && (room == null ? x + w / 2 <= W - 4 : w <= room) && x - w / 2 >= edge[row] + 5; });
      if (s) { ctx.fillText(s, x, y); edge[row] = x + ctx.measureText(s).width / 2; }
    };
    cols.forEach((c, ci) => {
      const x = X(ci), room = ci === cols.length - 1 ? null : sx - 8; if (x < -80 || x > W + 80) return;
      ctx.font = "600 11.5px system-ui, sans-serif"; ctx.fillStyle = c.kind === "in" ? C.warn : c.kind === "out" ? C.neg : C.pos;
      put([c.cap, c.short, c.sym], x, 17, 0, room);
      ctx.font = "10.5px system-ui, sans-serif"; ctx.fillStyle = C.muted;
      put([c.role === "logit" && vals ? "top “" + bnTok(best) + "” " + f(c.op.values[t][best] * 100, 3) + "%" : "", c.sym + "₀…" + c.sym + subs(c.n - 1), n0(c.n)], x, 32, 1, room == null ? null : room + 4);
    });
    const zl = document.querySelector("[data-bn-zoom]"); if (zl) zl.textContent = "×" + f(v.z, 2);
  }
  function bnFrame() { const cv = document.querySelector("[data-tr-bignet]"); if (cv) bnDraw(cv); }
  function bnKick(moving) {                          // redraw on the next frame; while moving, draw fewer lines, then all of them
    if (moving) { BN.moving = performance.now(); clearTimeout(BN.idleT); BN.idleT = setTimeout(bnFrame, 160); }
    if (!BN.raf) BN.raf = requestAnimationFrame(() => { BN.raf = 0; bnFrame(); });
  }
  function bnZoom(cv, by, px, py) {                  // zoom about a point (the pointer), or the middle
    const v = BN.view; if (!v || !BN.net) return;
    const G = bnGeom(cv); if (px == null) { px = BNM.left + G.aw / 2; py = BNM.top + G.ah / 2; }
    const a = bnScale(G, v.z), wx = (px - v.ox) / a.sx, wy = (py - v.oy) / a.sy;
    v.z = Math.max(1, Math.min(G.zMax, v.z * by)); const b = bnScale(G, v.z);
    v.ox = px - wx * b.sx; v.oy = py - wy * b.sy; bnClamp(G, v); bnKick(true);
  }
  function bnPan(cv, dx, dy) {
    const v = BN.view; if (!v || !BN.net) return false;
    const ox = v.ox, oy = v.oy; v.ox += dx; v.oy += dy; bnClamp(bnGeom(cv), v);
    const moved = Math.abs(v.ox - ox) > 0.01 || Math.abs(v.oy - oy) > 0.01; if (moved) bnKick(true); return moved;
  }
  function bnHit(cv, px, py) {                       // which neuron is under the pointer (or its token name, on the output)
    const net = BN.net, v = BN.view; if (!net || !v || py < BNM.top - 6) return null;
    const { sx, sy } = bnScale(bnGeom(cv), v.z); let best = null;
    net.cols.forEach((c, ci) => {
      const dx = px - (v.ox + ci * sx), p = sy / c.n, r = Math.max(6, Math.min(14, p * 0.45));
      if ((Math.abs(dx) <= r || (c.role === "logit" && p >= 11 && dx > 0 && dx < 120)) && (!best || Math.abs(dx) < best.d)) best = { ci, d: Math.abs(dx) };
    });
    if (!best) return null;
    const n = net.cols[best.ci].n, p = sy / n, k = Math.floor((py - v.oy) / p), r = Math.max(6, Math.min(14, p * 0.45));
    if (p > 4 * r && Math.abs(py - (v.oy + (k + 0.5) * p)) > r + 6) return null;   // zoomed far in: only on (or just around) the dot
    return k >= 0 && k < n ? { ci: best.ci, k } : null;
  }
  function bnTip(cv, h, px, py) {
    const tip = cv.parentNode && cv.parentNode.querySelector(".bn-tip"); if (!tip) return;
    if (!h) { tip.hidden = true; return; }
    const c = BN.net.cols[h.ci], b = c.bias ? vecOf(c.bias)[h.k] : null, x = c.op.values[bnT()][h.k], mode = bnMode();
    tip.textContent = c.cap + " · " + c.sym + subs(h.k) + (c.role === "logit" ? " “" + bnTok(h.k) + "”" : "")
      + (mode === "values" ? " = " + (c.pct ? f(x * 100, 4) + "%" : f(x, 5)) : "") + (b != null ? " · " + c.bsym + (mode === "net" ? subs(h.k) : " = " + f(b, 4)) : "");
    tip.hidden = false;
    tip.style.left = Math.max(4, Math.min(px + 14, cv.clientWidth - tip.offsetWidth - 4)) + "px"; tip.style.top = Math.min(py + 16, cv.clientHeight - 26) + "px";
  }
  async function bnLoad() {                          // what the clicked neuron's panel needs: its exact weights, and (values) its calculation
    const h = BN.sel; if (!h || !BN.net || bnMode() === "net") return;   // placeholders need no numbers
    const c = BN.net.cols[h.ci], t = bnT(), jobs = [];
    if (c.w && !(BN.row && BN.row.ci === h.ci && BN.row.k === h.k)) jobs.push(weightRow(c.w, h.k).then((vals) => { if (BN.sel === h) { BN.row = { ci: h.ci, k: h.k, vals }; bnKick(false); } }));
    if (bnMode() === "values" && !(BN.calc && BN.calc.h === h && BN.calc.t === t)) jobs.push(c.calc(t, h.k).then((text) => { if (BN.sel === h && bnT() === t) BN.calc = { h, t, text }; }));
    if (!jobs.length) return;
    try { await Promise.all(jobs); } catch (e) { if (BN.sel === h) BN.calc = { h, t, text: "Couldn't work it out: " + e.message }; }
    if (BN.sel === h) paint();
  }
  function bnSelect(h) {
    if (!h) { if (BN.sel) { BN.sel = null; BN.calc = null; paint(); } return; }
    if (BN.sel && BN.sel.ci === h.ci && BN.sel.k === h.k) return;
    BN.sel = h; BN.calc = null; paint(); bnLoad();
  }
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  function bnFull(on) {                               // full screen: the browser's own where it allows it (not on iPhone), else the picture fills the page
    const s = L.net; on = on == null ? !s.full : !!on; if (s.full === on) return;
    s.full = on; paint();
    const st = $("#bn-stage"), req = st && (st.requestFullscreen || st.webkitRequestFullscreen);
    if (on && req && !fsEl()) { try { const p = req.call(st); if (p && p.catch) p.catch(() => {}); } catch (e) { } }
    else if (!on && fsEl()) { const ex = document.exitFullscreen || document.webkitExitFullscreen; try { const p = ex.call(document); if (p && p.catch) p.catch(() => {}); } catch (e) { } }
    const cv = $("[data-tr-bignet]"); if (cv) cv.focus({ preventScroll: true });
  }
  ["fullscreenchange", "webkitfullscreenchange"].forEach((ev) => document.addEventListener(ev, () => {
    if (!fsEl() && L.net.full) bnFull(false);      // left the browser's full screen (Esc, or its own button): back to the page too
  }));
  function bnFit() { if (BN.view) { BN.view.z = 1; BN.view.ox = BNM.left; BN.view.oy = BNM.top; bnKick(true); } }
  // The calculation a neuron does, written as maths: Σ, fractions, and a placeholder for every input.
  const SIG = (lo, hi) => '<span class="bn-sig"><small>' + hi + "</small><b>Σ</b><small>" + lo + "</small></span>";
  const FRAC = (a, b) => '<span class="bn-fr"><span>' + a + "</span><span>" + b + "</span></span>";
  const vv = (s, i) => "<i>" + s + "</i><sub>" + i + "</sub>";
  function bnFormula(c, k) {
    const net = BN.net, d = net.d, prev = net.cols[net.cols.indexOf(c) - 1], b = c.bias ? vecOf(c.bias)[k] : null, num = (x) => "<span class=\"bn-n\">" + fx9(x) + "</span>", plus = (x) => x == null ? "" : (x < 0 ? " − " : " + ") + num(Math.abs(x));
    const blk = c.b ? "Block " + c.b : "the last block";
    if (c.role === "in") return { lines: [
      vv("x", "i") + " = <i>E</i>[token, <i>i</i>] + <i>P</i>[<i>t</i>, <i>i</i>]", "this one: " + vv("x", k) + " = <i>E</i>[token, " + k + "] + <i>P</i>[<i>t</i>, " + k + "]"],
      key: [["<i>E</i>", "token_embedding.weight: a learned row of " + d + " numbers for each of the " + n0(net.V) + " tokens", ""], ["<i>P</i>", "position_embedding.weight: a learned row for each position", ""],
        ["<i>t</i>", "where the token sits in the text (0, 1, 2, …)", ""], [vv("x", k), "no weights or bias come in: it is looked up, then added", ""]] };
    if (c.role === "ln") {
      const g = vecOf(c.ln.gamma)[k], eps = c.ln.eps;
      return { lines: [
        vv(c.sym, "i") + " = " + vv("γ", "i") + " · " + FRAC(vv("x", "i") + " − μ", "√(σ² + ε)") + " + " + vv("β", "i"),
        "μ = " + FRAC("1", d) + SIG("k=0", d - 1) + vv("x", "k") + ", &nbsp; σ² = " + FRAC("1", d) + SIG("k=0", d - 1) + "(" + vv("x", "k") + " − μ)²",
        "this one: " + vv(c.sym, k) + " = " + num(g) + " · " + FRAC(vv("x", k) + " − μ", "√(σ² + " + eps + ")") + plus(b)],
        key: [["<i>x</i>", "the residual stream: the input x plus every attention and feed-forward output so far (" + d + " numbers; " + (c.b ? "after " + blk + "'s attention" : "after the last block") + ")", ""],
          ["μ, σ²", "their average and spread", ""], ["ε", "a tiny number so it never divides by 0", String(eps)],
          [vv("γ", k), "learned scale (" + c.ln.gamma + ")", fx9(g)], [vv("β", k), "learned shift, its bias (" + c.bias + ")", fx9(b)]] };
    }
    const P = prev.sym, last = prev.n - 1, i = c.role === "out" ? "j" : "i";
    if (c.role === "hid") return { lines: [
      vv("h", "j") + " = GELU(" + vv("z", "j") + "), &nbsp; " + vv("z", "j") + " = " + SIG("i=0", last) + vv(P, "i") + " · " + c.wsym + "[<i>j</i>, <i>i</i>] + " + vv("b", "j"),
      "GELU(<i>z</i>) = ½ · <i>z</i> · (1 + erf(" + FRAC("<i>z</i>", "√2") + "))",
      "this one: " + vv("h", k) + " = GELU(" + SIG("i=0", last) + vv(P, "i") + " · " + c.wsym + "[" + k + ", <i>i</i>]" + plus(b) + ")"],
      key: [[vv(P, "i"), "the " + prev.n + " numbers of " + prev.cap + " (layer norm 2's output)", ""], [c.wsym, c.w + " (" + c.n + " × " + prev.n + "); row " + k + " is this neuron's " + prev.n + " incoming weights", ""],
        [vv("b", k), "its bias (" + c.bias + ")", fx9(b)], ["erf", "the error function: the S-shaped curve that makes GELU bend", ""]] };
    if (c.role === "out") return { lines: [
      vv("o", "i") + " = " + SIG("j=0", last) + vv(P, "j") + " · " + c.wsym + "[<i>i</i>, <i>j</i>] + " + vv("b", "i"),
      vv("x", "i") + " ← " + vv("x", "i") + " + " + vv("o", "i") + " &nbsp;<span class=\"bn-c\">(added back onto the residual stream)</span>",
      "this one: " + vv("o", k) + " = " + SIG("j=0", last) + vv(P, "j") + " · " + c.wsym + "[" + k + ", <i>j</i>]" + plus(b)],
      key: [[vv(P, "j"), "the " + prev.n + " GELU neurons of " + prev.cap, ""], [c.wsym, c.w + " (" + c.n + " × " + prev.n + "); row " + k + " is this number's " + prev.n + " incoming weights", ""],
        [vv("b", k), "its bias (" + c.bias + ")", fx9(b)]] };
    return { lines: [                                 // the output: a score per token, then softmax
      vv("z", "v") + " = " + SIG("j=0", last) + vv(P, "j") + " · " + c.wsym + "[<i>v</i>, <i>j</i>] + " + vv("b", "v"),
      vv("p", "v") + " = " + FRAC("<i>e</i><sup>" + vv("z", "v") + "</sup>", SIG("u=0", n0(net.V - 1)) + "<i>e</i><sup>" + vv("z", "u") + "</sup>"),
      "this one (“" + esc(bnTok(k)) + "”): " + vv("z", k) + " = " + SIG("j=0", last) + vv(P, "j") + " · " + c.wsym + "[" + k + ", <i>j</i>]" + plus(b)],
      key: [[vv(P, "j"), "the " + prev.n + " numbers of the final layer norm", ""], [c.wsym, c.w + " (" + n0(c.n) + " × " + prev.n + "); row " + k + " is token “" + esc(bnTok(k)) + "”'s weights", ""],
        [vv("b", k), "its bias (" + c.bias + ")", fx9(b)], [vv("p", "v"), "the probability that token <i>v</i> comes next: all " + n0(net.V) + " add up to 1", ""]] };
  }
  function bnFormulaPh(c, k, prev) {                  // the placeholder tab: the same sums with every number left as a letter
    const n = prev.n, P = prev.sym, W = c.wsym, B = c.bsym, tok = c.role === "logit" ? "“" + esc(bnTok(k)) + "”" : "";
    const term = (row, i) => vv(P, i) + " · " + W + "[" + row + ", " + i + "]";
    const long = (row) => (n <= 3 ? Array.from({ length: n }, (_, i) => term(row, i)).join(" + ") : term(row, 0) + " + " + term(row, 1) + " + … + " + term(row, n - 1)) + " + " + vv(B, row);
    const into = { hid: " (in your model, attention and layer norm adjust them on the way in: the other tabs show that)", logit: " (in your model, the final layer norm adjusts them first)", out: "" }[c.role];
    const key = [[vv(P, c.role === "out" || c.role === "logit" ? "j" : "i"), "the " + n0(n) + " numbers coming in from " + esc(prev.cap) + into, ""],
      [W, "the weights into this layer (" + c.w + ", " + n0(c.n) + " × " + n0(n) + "): one learned number for every line; row " + k + " is this neuron's " + n0(n), ""],
      [vv(B, k), "this neuron's bias: one learned number added at the end", ""]];
    if (c.role === "hid") return { lines: [
      vv("h", "j") + " = GELU(" + vv("z", "j") + "), &nbsp; " + vv("z", "j") + " = " + SIG("i=0", n - 1) + vv(P, "i") + " · " + W + "[<i>j</i>, <i>i</i>] + " + vv(B, "j"),
      "GELU(<i>z</i>) = ½ · <i>z</i> · (1 + erf(" + FRAC("<i>z</i>", "√2") + "))",
      "this one: " + vv("h", k) + " = GELU(" + long(k) + ")"],
      key: key.concat([["erf", "the error function: the S-shaped curve that makes GELU bend", ""]]) };
    if (c.role === "out") return { lines: [
      vv("o", "i") + " = " + SIG("j=0", n - 1) + vv(P, "j") + " · " + W + "[<i>i</i>, <i>j</i>] + " + vv(B, "i"),
      "this one: " + vv("o", k) + " = " + long(k)], key };
    return { lines: [                                 // the output: a score per token, then softmax
      vv("z", "v") + " = " + SIG("j=0", n - 1) + vv(P, "j") + " · " + W + "[<i>v</i>, <i>j</i>] + " + vv(B, "v") + ", &nbsp; " + vv("p", "v") + " = " + FRAC("<i>e</i><sup>" + vv("z", "v") + "</sup>", SIG("u=0", BN.net.V - 1) + "<i>e</i><sup>" + vv("z", "u") + "</sup>"),
      "this one (" + tok + "): " + vv("p", k) + " = " + FRAC("<i>e</i><sup>" + vv("z", k) + "</sup>", SIG("u=0", BN.net.V - 1) + "<i>e</i><sup>" + vv("z", "u") + "</sup>") + ", &nbsp; " + vv("z", k) + " = " + long(k)],
      key: key.concat([[vv("p", "v"), "the chance that token <i>v</i> comes next: all " + n0(BN.net.V) + " add up to 1", ""]]) };
  }
  function bnDetail() {
    const h = BN.sel, net = BN.net, mode = bnMode(), vals = mode === "values";
    if (!h || !net || !net.cols[h.ci]) return html`<div class="nn-detail empty small">${mode === "net" ? "Click any neuron to see the calculation it does, written with Σ and a letter for every value." : html`Click any neuron to see the calculation it does, written with Σ and a placeholder for every input, its bias and its real weights${vals ? ", then every step worked out with this text's numbers" : ""}.`}</div>`;
    if (mode === "net") {                             // placeholders: just the maths
      const c = net.cols[h.ci], F = c.role === "in" ? bnFormula(c, h.k) : bnFormulaPh(c, h.k, net.cols[h.ci - 1]);
      return html`<div class="nn-detail bn-detail"><h4>${c.cap} · ${c.sym + subs(h.k)}${c.role === "logit" ? " · token “" + bnTok(h.k) + "” (#" + h.k + ")" : ""}</h4>
        <div class="bn-f">${raw(F.lines.map((l) => "<div>" + l + "</div>").join(""))}</div>
        ${keyTable(F.key)}
        <p class="faint small">Every value here is a letter. <b>Live values</b> fills them in with the numbers for your text, and <b>Biases &amp; formulas</b> shows the learned ones.</p></div>`;
    }
    const c = net.cols[h.ci], k = h.k, t = bnT(), tr = EV.trace, x = c.op.values[t][k], F = bnFormula(c, k), prev = net.cols[h.ci - 1];
    const row = c.w && BN.row && BN.row.ci === h.ci && BN.row.k === k ? BN.row.vals : null, b = c.bias ? vecOf(c.bias)[k] : 0;
    const lhs = c.role === "hid" || c.role === "logit" ? vv("z", k) : vv(c.sym, k);
    const terms = row ? lhs + " = " + row.map((w, i) => vv(prev.sym, i) + "·(" + fx9(w) + ")").join(" + ") + " + (" + fx9(b) + ")" : "";
    const calc = vals && BN.calc && BN.calc.h === h && BN.calc.t === t ? BN.calc.text : null;
    return html`<div class="nn-detail bn-detail"><h4>${c.cap} · ${c.sym + subs(k)}${c.role === "logit" ? " · token “" + bnTok(k) + "” (#" + k + ")" : ""}</h4>
      ${vals ? html`<p class="small">With “${evToken(t)}” going in (token ${t + 1} of ${tr.tokens.length}): ${c.role === "hid" ? html`z = ${fx9(tr.ops[c.op.how.x].values[t][k])}, h = ` : c.role === "logit" ? html`score z = ${fx9(c.logits.values[t][k])}, p = ` : ""}<b class="nn-exact">${fx9(x)}</b>${c.pct ? " = " + f(x * 100, 4) + "%" : ""}</p>` : ""}
      <div class="bn-f">${raw(F.lines.map((l) => "<div>" + l + "</div>").join(""))}</div>
      ${keyTable(F.key)}
      ${c.w ? html`<details class="bn-terms" open><summary>With its real weights (all ${n0(prev.n)})</summary>${row ? html`<div>${raw(terms)}</div>` : html`<p class="small"><span class="spin"></span> Reading row ${k} of ${c.w}…</p>`}</details>` : ""}
      ${vals ? html`<details class="bn-terms" open><summary>Worked out with this text's numbers</summary><pre class="tr-pre tr-ev-calc">${calc == null ? "Working it out…" : calc}</pre></details>` : ""}</div>`;
  }
  function netTokens(k) {
    const V = (id) => k.vocab[id] || { text: "#" + id, hex: "" }, inNet = Math.min(k.ids.length, EV.tokens, k.context || Infinity);
    const chip = (id, hot) => html`<span class="tr-tok${hot ? " hot" : ""}" title="${"token #" + id + " = bytes " + V(id).hex}"><b>${vis(V(id).text)}</b><small>#${id}</small></span>`;
    const pair = (a, b) => "“" + vis(V(a).text) + "” + “" + vis(V(b).text) + "”";
    let at = 0;
    return html`<p class="small">Your model's tokenizer (its <code>bpe.json</code>) has ${n0(k.vocabulary)} tokens: the 256 single bytes, then ${n0(k.merges)} merges it learned from your training text, in order. The merge learned first is #0 and becomes token 256; merge #r becomes token 256 + r.</p>
      <p class="small"><b>A. Cut the text into pieces</b> (a word keeps the space before it; numbers, punctuation and spaces are their own pieces). Merges never cross a piece boundary. Pattern: <code>${k.pattern}</code></p>
      <div class="tr-toks">${k.pieces.map((p) => html`<span class="tr-tok"><b>${vis(p.text)}</b></span>`)}</div>
      <p class="small"><b>B. Each piece starts as its UTF-8 bytes</b> (token IDs 0–255). Then, again and again: list every neighbouring pair the tokenizer has a merge for, take the one it learned <b>earliest</b> (lowest merge number), and join it everywhere in the piece. Stop when no pair has a merge.</p>
      ${k.pieces.map((p, i) => html`<details class="nn-piece" ${i < 4 ? "open" : ""}><summary>Piece ${i + 1} “${vis(p.text)}”: ${p.start.length} byte${p.start.length === 1 ? "" : "s"} → ${p.ids.length} token${p.ids.length === 1 ? "" : "s"} after ${p.steps.length} merge${p.steps.length === 1 ? "" : "s"}</summary>
        <div class="tr-calc small"><div>bytes: <span class="tr-toks inline">${p.start.map((b) => chip(b))}</span></div>
        ${p.steps.map((s, j) => html`<hr><div>Merge ${j + 1}: pairs with a merge: ${s.candidates.map(([r, a, b]) => pair(a, b) + " (#" + r + ")").join(", ")}${s.candidate_count > s.candidates.length ? " … and " + (s.candidate_count - s.candidates.length) + " more" : ""}<br>
          earliest is #${s.rank}: ${pair(s.pair[0], s.pair[1])} → token <b>${s.id}</b> “${vis(V(s.id).text)}”${s.times > 1 ? " (" + s.times + " places)" : ""}<br>
          now: <span class="tr-toks inline">${s.tokens.map((id) => chip(id))}</span></div>`)}
        ${p.steps.length ? "" : html`<div class="faint">${p.start.length > 1 ? "No neighbouring pair here has a merge, so the bytes are the tokens." : "A single byte: nothing to merge, so the byte is the token."}</div>`}</div></details>`)}
      <p class="small"><b>C. The token IDs</b>, in order. The first ${inNet} (the “tokens” setting${k.context ? ", at most the context of " + k.context : ""}) go into the network below.</p>
      <div class="tr-toks">${k.pieces.map((p) => p.ids.map((id) => chip(id, at++ < inNet)))}</div>`;
  }
  function netPicker() {
    const ms = TR.ov ? TR.ov.models : [], s = L.net;
    if (TR.ov && s.src && !ms.some((m) => m.name === s.src)) s.src = "";
    return html`<div class="row wrap nn-pick"><label class="tr-field inline"><span>Network</span><select class="select" data-tr-act="net-src"><option value="">The small demo network (made-up weights)</option>${raw(ms.map((m) => '<option value="' + esc(m.name) + '"' + (s.src === m.name ? " selected" : "") + ">Your model: " + esc(m.name) + " (" + n0(m.parameters) + " weights)</option>").join(""))}</select></label>
      ${ms.length ? html`<span class="faint small">Pick one of your trained models to see its real tokenizer, weights and calculations (also in <a href="#" data-tr-tab="inside" data-tr-inside="network">4 · Inside the model</a>).</span>` : html`<span class="faint small">Train a model in <a href="#" data-tr-tab="train">step 3</a> and it appears here, with its real weights.</span>`}</div>`;
  }
  function netModelView(inside) {
    const s = L.net, tr = EV.trace, m = (TR.ov ? TR.ov.models : []).find((x) => x.name === s.src);
    const ready = tr && tr.trained && tr.model === s.src, k = s.tok && s.tok.model === s.src ? s.tok : null;
    const net = ready && bnModel(), mode = bnMode(), vals = mode === "values", ph = mode === "net";
    if (ready) s.t = bnT();
    const into = { hid: "hidden", out: "out", logit: "output" }, seen = new Map(), hidN = net ? (net.cols.find((c) => c.role === "hid") || { n: 4 * net.d }).n : 0;
    if (net) net.links.forEach((l) => { const r = net.cols[l.to].role; if (l.q && !l.sample && l.k < l.nA && !seen.has(r)) seen.set(r, l.k + " of " + n0(l.nA) + " into each " + into[r] + " neuron"); });
    const part = Array.from(seen.values()), sampled = net && net.links.some((l) => l.sample), lines = net && net.links.some((l) => l.q && !l.sample);
    const tab = (id, label, title) => html`<button class="${mode === id ? "on" : ""}" data-tr-act="bignet-${id}" role="tab" aria-selected="${mode === id ? "true" : "false"}" title="${title}">${label}</button>`;
    return html`${inside ? "" : workerNote("Running your model")}
      <p>This is <b>${s.src}</b>, the model you trained${m ? html`: ${n0(m.vocabulary)} tokens, ${m.layers} block${m.layers === 1 ? "" : "s"} of width ${m.width} with ${m.heads} attention heads, ${n0(m.parameters)} weights${m.trained_steps ? ", trained " + n0(m.trained_steps) + " steps" : ""}` : ""}. Type some text and run it: you'll see every neuron of its network at once, with its real weights and biases.</p>
      <div class="row wrap"><input class="input grow" data-tr-act="ex-prompt" value="${TR.exPrompt}" placeholder="Text to run through your model">
        <label class="tr-field inline"><span>tokens</span><input class="input" type="number" min="1" max="16" value="${EV.tokens}" data-tr-act="ev-tokens" style="width:64px"></label>
        <button class="btn primary" data-tr-act="net-run" ${s.busy ? "disabled" : ""}>${s.busy ? "Working…" : ready || k ? "Run again" : "Run it"}</button></div>
      ${ready ? html`<h3 class="tr-h3 nn-h">The whole network, every neuron</h3>
        <div class="bn-stage${s.full ? " full" : ""}" id="bn-stage">
        <div class="row wrap small nn-bar"><span class="seg bn-tabs" role="tablist">${tab("net", "Placeholders", "The feed-forward network on its own, every value a letter")}${tab("values", "Live values", "Each neuron's number for your text")}${tab("weights", "Biases & formulas", "Each neuron's learned bias, written above it")}</span>
          <span class="grow"></span><span class="seg bn-zoom"><button data-tr-act="bn-out" aria-label="Zoom out" title="Zoom out">−</button><button data-tr-act="bn-fit" title="Show the whole network">Fit</button><button data-tr-act="bn-in" aria-label="Zoom in" title="Zoom in">+</button></span><span class="faint bn-zl" data-bn-zoom>×1</span>
          <button class="btn small bn-fs" data-tr-act="bn-full" aria-pressed="${s.full ? "true" : "false"}" title="${s.full ? "Back to the page (Esc)" : "Fill the screen with the network"}">${s.full ? "Exit full screen" : "Full screen"}</button></div>
        <p class="small bn-desc">${ph ? html`Just the part your data goes into and comes out of, in one piece: the <b class="nn-k in">input</b> x (the ${net.d} numbers a token becomes), then block after block a <b>hidden</b> layer of ${n0(hidN)} GELU neurons and an <b>out</b> layer of ${net.d}, and finally the <b class="nn-k out">output</b>, one neuron for each of the ${n0(net.V)} tokens it knows. Each neuron is joined to every neuron of the next layer. Every value is a letter: click a neuron for the calculation it does. (Attention and layer norm, which your model runs between the blocks, are left out here; the other tabs show them.)`
          : html`Left to right: the <b class="nn-k in">input</b> (the ${net.d} numbers a token becomes), then each block's feed-forward layer (${net.d} numbers in → ${n0(hidN)} hidden GELU neurons → ${net.d} out), the final layer norm, and the <b class="nn-k out">output</b>: one neuron for each of the ${n0(net.V)} tokens it knows. Attention and layer norm happen in the shaded gaps.`}</p>
        ${vals ? html`<div class="row wrap small nn-bar"><span>Input token:</span><span class="tr-toks inline">${tr.tokens.map((x, i) => html`<button class="tr-tok${i === s.t ? " on" : ""}" data-tr-nett="${i}"><b>${vis(x.text)}</b><small>#${x.id}</small></button>`)}</span></div>` : ""}
        <div class="bn-main"><div class="bn-wrap" id="bn-wrap" data-keep><canvas class="bn-canvas" data-tr-bignet tabindex="0" role="img" aria-label="Every neuron of the network. Click one for its calculation. Zoom with the buttons, pinch, Ctrl or Command and scroll, or double-click."></canvas><div class="bn-tip" hidden></div></div>
        <p class="faint small tr-netnote">${ph ? html`Zoom in and each neuron shows its letter, with its bias's letter above it. The grey lines show which neuron feeds which; ${sampled || part.length ? html`there are too many to draw them all, so it shows ${sampled ? "an even sample" : "the strongest few into each neuron"}, and a clicked neuron shows every one of its own.` : "every one is drawn."}`
          : html`${vals ? html`Each neuron's number for “${evToken(s.t)}”: <b class="nn-k pos">blue</b> positive, <b class="nn-k neg">red</b> negative, brighter is bigger (each column on its own scale; the output is probability).` : html`Each neuron's colour is its bias; zoom in and the bias is written above it. Click one for its formula.`}
          Lines are weights: <b class="nn-k pos">blue</b> adds, <b class="nn-k neg">red</b> subtracts. ${lines ? (part.length ? "Where there are too many to draw, it shows the strongest: " + part.join(", ") + ". A clicked neuron shows all of its own." : "Every weight is drawn.") : "This run has no lines yet (the training machine needs the update, then Run again); a clicked neuron still shows all of its weights."}`}
          Zoom: pinch, ⌘/Ctrl + scroll, double-click, or − Fit +. Drag to move. <b>Full screen</b> (or F) gives it the whole screen.</p>
        ${bnDetail()}</div></div>
        <p class="muted small">The same run as tables of every number and every weight matrix, attention included: <a href="#" data-tr-tab="inside" data-tr-inside="every">4 · Inside the model → Every number</a>.</p>`
      : s.busy ? html`<p class="small"><span class="spin"></span> Running the text through ${s.src}…</p>` : ""}
      ${k ? html`<details class="nn-tokdetails"><summary>How ${k.model}'s tokenizer turned the text into tokens</summary>${netTokens(k)}</details>` : ""}`;
  }
  async function netRun() {
    const s = L.net; if (!s.src || s.busy) return;
    s.busy = true; TR.exModel = s.src; paint();
    const tk = post("/api/train/tokenize", { model: s.src, text: TR.exPrompt }), tp = post("/api/train/trace", { model: s.src, prompt: TR.exPrompt, tokens: EV.tokens });
    const a = await tk; if (a) { s.tok = a.tokenize; paint(); }
    const r = await tp; s.busy = false;
    if (r) {
      Object.assign(EV, { trace: r.trace, op: 0, cell: null, col0: 0, wname: "", wcache: {}, explain: null });
      s.t = null;
      if (!r.trace.trained) toast("That model's files weren't found, so this ran the untrained demo model.");
    }
    paint();
  }
  function netAuto() {                             // opening "Your model's network": pick a model and run it, once
    const s = L.net, ms = TR.ov ? TR.ov.models : [];
    if (!ms.length || s.busy) return;
    if (!s.src || !ms.some((m) => m.name === s.src)) {
      s.src = (ms.find((m) => m.name === TR.exModel) || ms[ms.length - 1]).name;
      store.set("train.netsrc", s.src); paint();
    }
    if (s.autoRan === s.src || (EV.trace && EV.trace.trained && EV.trace.model === s.src)) return;
    s.autoRan = s.src; netRun();
  }
  const AI_LESSONS = [
    { id: "big", title: "The big picture", body: () => html`
      <p>A language model is one function with millions of adjustable numbers (<b>weights</b>). Give it some text and it returns, for every possible next piece of text, a probability. <b>Training</b> nudges the weights so that the piece that really came next gets a higher probability. That's all — everything else is how to do that well.</p>
      <div class="tr-flow">${["Text", "Tokens (numbers)", "Embeddings (vectors)", "Transformer blocks ×L", "Logits (a score per token)", "Softmax (probabilities)", "Pick the next token"].map((s, i) => html`<span class="tr-flow-step">${s}</span>${i < 6 ? raw('<span class="tr-flow-arrow">→</span>') : ""}`)}</div>
      <h4>One training step</h4>
      <ol class="tr-steps"><li><b>Forward:</b> run a batch of text windows through the model; at every position it predicts the next token.</li>
        <li><b>Loss:</b> measure how wrong it was: the average of −ln(probability it gave the right token).</li>
        <li><b>Backward:</b> calculus (the chain rule) gives, for every weight, how much the loss would change if that weight moved a little: the <b>gradient</b>.</li>
        <li><b>Update:</b> move every weight a small step against its gradient (AdamW decides the step size per weight).</li></ol>
      <p>Repeat thousands of times. The lessons after this one open each box with its exact maths and live numbers; tab 4 shows the real values inside <i>your</i> model. New to the maths? The “Maths you need” lessons at the top of the list come first.</p>
      ${eq("w ← w − η · ∂ℒ/∂w")}
      ${keyTable([["w", "any one weight"], ["η (eta)", "learning rate: the step size"], ["ℒ", "the loss: how wrong the model was"], ["∂ℒ/∂w", "the gradient: how the loss changes when w changes"]])}` },
    { id: "neuron", title: "A neuron", body: () => {
      const s = L.neuron, z = s.w1 * s.x1 + s.w2 * s.x2 + s.b, a = gelu(z), relu = Math.max(0, z);
      const pts = []; for (let x = -4; x <= 4; x += 0.1) pts.push([x, gelu(x)]);
      return html`<p>The basic unit: multiply each input by a weight, add them up, add a bias, then bend the result with an <b>activation function</b>. Without the bend, stacking layers would still be one straight-line function.</p>
      ${eq("z = w₁x₁ + w₂x₂ + b &nbsp;&nbsp; a = GELU(z) = z · Φ(z)")}
      <div class="tr-two"><div>${slider("neuron.x1", "input x₁", -3, 3, 0.1, s.x1)}${slider("neuron.x2", "input x₂", -3, 3, 0.1, s.x2)}${slider("neuron.w1", "weight w₁", -2, 2, 0.05, s.w1)}${slider("neuron.w2", "weight w₂", -2, 2, 0.05, s.w2)}${slider("neuron.b", "bias b", -2, 2, 0.05, s.b)}</div>
      <div><div class="tr-calc">z = ${f(s.w1)}×${f(s.x1)} + ${f(s.w2)}×${f(s.x2)} + ${f(s.b)}<br>&nbsp;&nbsp;= ${f(s.w1 * s.x1)} + ${f(s.w2 * s.x2)} + ${f(s.b)} = <b>${f(z)}</b><br>
        GELU(z) = ${f(z)} × Φ(${f(z)}) = ${f(z)} × ${f(0.5 * (1 + erf(z / Math.SQRT2)))} = <b>${f(a)}</b><br><span class="faint">(ReLU would give max(0, z) = ${f(relu)})</span></div>
        <canvas class="tr-cv" data-tr-chart="gelu"></canvas></div></div>
      ${keyTable([["xᵢ", "inputs: in a transformer, the numbers describing a token", f(s.x1) + ", " + f(s.x2)], ["wᵢ", "weights: learned", f(s.w1) + ", " + f(s.w2)], ["b", "bias: learned shift", f(s.b)], ["z", "pre-activation", f(z)], ["Φ(z)", "chance a standard normal is below z (0 to 1)", f(0.5 * (1 + erf(z / Math.SQRT2)))], ["a", "the neuron's output", f(a)]])}
      <p class="muted small">A layer is many neurons at once, written as a matrix: <code>a = GELU(xW + b)</code>. Your model's feed-forward layers have 4·d neurons each.</p>`;
    }, draw: () => { const p = []; for (let x = -4; x <= 4; x += 0.1) p.push([x, gelu(x)]); const z = L.neuron.w1 * L.neuron.x1 + L.neuron.w2 * L.neuron.x2 + L.neuron.b;
      chart($('[data-tr-chart="gelu"]'), [{ pts: p, color: cssv("--accent", "#7c8cff") }], { mark: [z, gelu(z)], xlabel: "z → GELU(z)" }); } },
    { id: "network", title: "A whole network", body: () => {
      if (L.net.src && TR.ov && TR.ov.models.some((m) => m.name === L.net.src)) return html`${netPicker()}${netModelView()}`;
      const fwd = nnForward(L.net.x), out = fwd.acts[fwd.acts.length - 1][0];
      return html`${netPicker()}<p>A neuron on its own isn't much. Stack neurons into <b>layers</b> and connect every neuron to every neuron in the next layer, and you have a network. Numbers flow left to right: the <b class="nn-k in">inputs</b> you feed in, through the <b class="nn-k hid">hidden</b> layers that mix and bend them, to the <b class="nn-k out">output</b>.</p>
      ${raw(nnSVG(fwd))}
      <p class="faint small tr-netnote">Click any neuron to see the exact calculation its inputs go through. Arrow thickness shows the size of each weight; <b class="nn-k pos">blue</b> arrows add, <b class="nn-k neg">red</b> arrows subtract.</p>
      <div class="tr-two"><div class="nn-inputs"><div class="small" style="margin-bottom:4px"><b>Inputs</b> — feed the network different numbers and watch every value update:</div>
        ${slider("net.x.0", "x₁", -3, 3, 0.1, L.net.x[0])}${slider("net.x.1", "x₂", -3, 3, 0.1, L.net.x[1])}${slider("net.x.2", "x₃", -3, 3, 0.1, L.net.x[2])}
        <div class="nn-out-read">Output ŷ = <b>${f(out)}</b></div></div>
        <div>${nnDetail(fwd)}</div></div>
      <p class="muted small">This is exactly what your model does, only far larger: its feed-forward layers have 4·d neurons and there are many of them, with attention layers in between. The arithmetic inside each neuron is the same multiply, add, then bend you see here. To watch the real numbers of one real step on your own model, open <a href="#" data-tr-tab="inside">4 · Inside the model</a>.</p>`;
    } },
    { id: "bpe", title: "Tokens: byte-pair encoding", body: () => {
      const s = L.bpe; const steps = bpeDemo(s.text, s.merges);
      return html`<p>The model works on numbers, so text is cut into <b>tokens</b>. The text is first split into word pieces (a word keeps the space in front of it). BPE starts with every single byte as a token (256 of them) and, inside those pieces, repeatedly <b>merges the most frequent neighbouring pair</b> into a new token, until the vocabulary has V entries. Common words become one token; rare words are spelled from pieces, so nothing is ever unknown.</p>
      <label class="tr-sl"><span>Text to tokenise</span><input class="input" data-tr-in="bpe.text" value="${s.text}"></label>
      ${slider("bpe.merges", "number of merges", 0, 20, 1, s.merges)}
      <table class="tr-key"><tr><th>Merge</th><th>Most frequent pair</th><th>Count</th><th>New token</th><th>Tokens left</th></tr>
      ${steps.log.map((m, i) => html`<tr><td>${i + 1}</td><td><code>${vis(m.a)}</code> + <code>${vis(m.b)}</code></td><td>${m.count}</td><td>#${256 + i} = <code>${vis(m.a + m.b)}</code></td><td>${m.left}</td></tr>`)}</table>
      <div class="tr-toks">${steps.tokens.map((t) => html`<span class="tr-tok">${vis(t)}</span>`)}</div>
      <p class="muted small">${s.text.length} characters → ${steps.tokens.length} tokens (${f(s.text.length / Math.max(1, steps.tokens.length), 3)} characters per token). Your real tokenizer learns thousands of merges from your whole dataset; tab 4 shows how it splits any text.</p>`;
    } },
    { id: "embed", title: "Embeddings and positions", body: () => {
      const r = rng(11), d = 6, E = mat(5, d, r, 0.6), P = mat(5, d, r, 0.3);
      return html`<p>Each token ID picks one row of the <b>token embedding matrix</b> E (V rows × d columns): a list of d numbers that describes that token. Attention alone can't tell order, so a second learned matrix P adds a row for each <b>position</b>. Both start random and are learned like every other weight.</p>
      ${eq("x<sub>t</sub> = E[token<sub>t</sub>] + P[t]")}
      <table class="tr-key"><tr><th>t</th><th>token</th><th>E[token] (d=${d})</th><th>+ P[t]</th><th>= x<sub>t</sub></th></tr>
      ${WORDS.map((w, t) => html`<tr><td>${t}</td><td><code>${vis(w)}</code></td><td>${vec(E[t])}</td><td>${vec(P[t])}</td><td>${vec(E[t].map((x, i) => x + P[t][i]))}</td></tr>`)}</table>
      ${keyTable([["V", "vocabulary size: rows of E", "your setting: " + n0(curSet().vocab_size)], ["d", "width: numbers per token", "your setting: " + curSet().dim], ["T", "context: rows of P, the longest text it can see", "your setting: " + curSet().context], ["E", "token embedding matrix, V×d weights", n0(curSet().vocab_size * curSet().dim) + " weights"], ["P", "position embedding matrix, T×d weights", n0(curSet().context * curSet().dim) + " weights"]])}
      <p class="muted small">After training, tokens used in similar ways end up with similar rows: that's how “meaning” is stored. (Numbers here are random for illustration; tab 4 shows your model's real rows.)</p>`;
    } },
    { id: "attn", title: "Attention", body: () => {
      const A = attnDemo();
      return html`<p>Attention lets each token gather information from earlier tokens. Every token makes three vectors with learned matrices: a <b>query</b> (what am I looking for?), a <b>key</b> (what do I contain?) and a <b>value</b> (what do I pass on?). The score between two tokens is their query·key dot product; softmax turns the scores in a row into weights that add to 1; the output is the weighted sum of values. A token may only look backwards (the <b>causal mask</b>), or training would be cheating.</p>
      ${eq("Q = XW<sub>Q</sub>, K = XW<sub>K</sub>, V = XW<sub>V</sub> &nbsp;&nbsp; A = softmax( QKᵀ ⁄ √d<sub>h</sub> + M ) &nbsp;&nbsp; out = A·V")}
      ${slider("attn.focus", "how sharply it focuses (scales W<sub>Q</sub>)", 0, 4, 0.1, L.attn.focus)}
      <div class="tr-two"><div><h4>Scores QKᵀ/√d<sub>h</sub> + mask</h4>${heat(A.scores, { rows: WORDS.slice(0, 4), cols: WORDS.slice(0, 4) })}</div>
        <div><h4>Weights A = softmax per row</h4>${heat(A.weights, { rows: WORDS.slice(0, 4), cols: WORDS.slice(0, 4) })}</div></div>
      <div class="tr-calc">Row “${vis(WORDS[3])}”: scores ${A.scores[3].map((x) => f(x, 3)).join(", ")} → e<sup>s</sup> ${A.scores[3].map((x) => f(Math.exp(x), 3)).join(", ")} → ÷ ${f(A.scores[3].reduce((a, x) => a + Math.exp(x), 0), 4)} → ${A.weights[3].map((x) => f(x, 3)).join(", ")} (sum 1)<br>
        out = ${A.weights[3].map((wt, j) => f(wt, 2) + "·v" + j).join(" + ")} = ${vec(A.out[3])}</div>
      ${keyTable([["X", "token vectors (after layer norm), T×d"], ["W<sub>Q</sub>, W<sub>K</sub>, W<sub>V</sub>", "learned d×d matrices (3d² weights + 3d biases)"], ["h", "number of heads: attention done h times in parallel on slices of size d<sub>h</sub> = d/h", "yours: " + curSet().heads + " heads × " + Math.floor(curSet().dim / curSet().heads)], ["√d<sub>h</sub>", "keeps scores from growing with the slice size, so softmax doesn't saturate"], ["M", "mask: 0 for allowed, −∞ for future tokens (e<sup>−∞</sup> = 0)"], ["W<sub>O</sub>", "output matrix that mixes the heads back together (d² + d weights)"]])}`;
    } },
    { id: "block", title: "Layer norm, feed-forward, residuals", body: () => {
      const v = L.norm.v, mu = v.reduce((a, b) => a + b, 0) / v.length, va = v.reduce((a, b) => a + (b - mu) ** 2, 0) / v.length, nv = v.map((x) => (x - mu) / Math.sqrt(va + 1e-5));
      return html`<p>A transformer block is attention followed by a small two-layer network applied to each token separately. Two tricks make deep stacks trainable: <b>layer norm</b> rescales each token's vector to mean 0 and variance 1 before each part, and a <b>residual connection</b> adds each part's output to its input instead of replacing it, so information (and gradients) can flow straight through.</p>
      ${eq("h = x + Attention(LN₁(x)) &nbsp;&nbsp; y = h + W₂ · GELU(W₁ · LN₂(h) + b₁) + b₂")}
      ${eq("LN(x) = γ ⊙ (x − μ) ⁄ √(σ² + ε) + β")}
      <div class="tr-two"><div>${v.map((x, i) => slider("norm.v." + i, "x" + "₀₁₂₃"[i], -5, 5, 0.1, x))}</div>
      <div class="tr-calc">μ = (${v.map((x) => f(x)).join(" + ")}) ÷ 4 = <b>${f(mu)}</b><br>σ² = mean of (x − μ)² = <b>${f(va)}</b><br>√(σ² + 0.00001) = ${f(Math.sqrt(va + 1e-5))}<br>normalised = ${vec(nv)}<br><span class="faint">then × γ, + β (learned, start at 1 and 0)</span></div></div>
      ${keyTable([["μ, σ²", "mean and variance of one token's d numbers"], ["ε", "0.00001: avoids dividing by zero"], ["γ, β", "learned scale and shift, d each (2d weights per norm)"], ["W₁, b₁", "d → 4d: “expands” each token (4d² + 4d weights)", "yours: " + n0(4 * curSet().dim ** 2 + 4 * curSet().dim)], ["W₂, b₂", "4d → d: back down (4d² + d weights)"], ["L", "how many blocks are stacked", "yours: " + curSet().layers]])}
      <p class="muted small">Per block: attention 4d² + 4d, feed-forward 8d² + 5d, two norms 4d — total 12d² + 13d weights. “Counting weights, memory and time” adds them up for your model.</p>`;
    } },
    { id: "ce", title: "Logits, softmax and the loss", body: () => {
      const s = L.ce, p = softmax(s.logits), loss = -Math.log(p[s.target]);
      return html`<p>The last layer turns each token's vector into one score per vocabulary entry: the <b>logits</b>. Softmax makes them probabilities. The <b>cross-entropy loss</b> is −ln of the probability the model gave to the token that actually came next: 0 if it was certain and right, large if it was confident and wrong.</p>
      ${eq("p<sub>i</sub> = e<sup>z<sub>i</sub></sup> ⁄ Σ<sub>j</sub> e<sup>z<sub>j</sub></sup> &nbsp;&nbsp; ℒ = −ln p<sub>target</sub> &nbsp;&nbsp; ∂ℒ/∂z<sub>i</sub> = p<sub>i</sub> − [i = target]")}
      <div class="tr-two"><div>${s.logits.map((z, i) => slider("ce.logits." + i, "logit z for “" + esc(WORDS[i].trim()) + "”", -4, 6, 0.1, z))}
        <label class="tr-sl"><span>The real next token</span><select class="select" data-tr-in="ce.target">${raw(WORDS.map((w, i) => '<option value="' + i + '"' + (i === s.target ? " selected" : "") + ">" + esc(w.trim()) + "</option>").join(""))}</select></label></div>
      <div><table class="tr-key"><tr><th>token</th><th>z</th><th>e<sup>z</sup></th><th>p</th><th>gradient p − y</th></tr>
        ${s.logits.map((z, i) => html`<tr class="${i === s.target ? "hl" : ""}"><td>${WORDS[i].trim()}</td><td>${f(z)}</td><td>${f(Math.exp(z))}</td><td><span class="tr-pbar" style="width:${Math.round(p[i] * 80)}px"></span>${f(p[i], 3)}</td><td>${f(p[i] - (i === s.target ? 1 : 0), 3)}</td></tr>`)}</table>
        <div class="tr-calc">ℒ = −ln(${f(p[s.target], 4)}) = <b>${f(loss, 4)}</b><br>Perplexity e<sup>ℒ</sup> = ${f(Math.exp(loss), 3)}: as unsure as picking among ${f(Math.exp(loss), 3)} equally likely tokens.<br>Guessing at random among V tokens gives ℒ = ln V (ln ${n0(curSet().vocab_size)} = ${f(Math.log(curSet().vocab_size), 4)} for your vocabulary): that's where training starts.</div></div></div>
      <p class="muted small">The gradient p − y is beautifully simple: raise the right token's logit, lower the others in proportion to how much probability they stole. Backpropagation carries this back through every layer.</p>`;
    } },
    { id: "gd", title: "Backpropagation and gradient descent", body: () => {
      const s = L.gd, pred = s.w * s.x, loss = (pred - s.y) ** 2, g = 2 * s.x * (pred - s.y);
      return html`<p>Fit one weight so that w·x matches y. The loss is the squared error. The <b>chain rule</b> gives the gradient: how the loss changes with w. Gradient descent steps against it. In the real model, backpropagation does exactly this for millions of weights at once, layer by layer from the output back to the input.</p>
      ${eq("ℒ(w) = (w·x − y)² &nbsp;&nbsp; ∂ℒ/∂w = ∂ℒ/∂ŷ · ∂ŷ/∂w = 2(w·x − y) · x &nbsp;&nbsp; w ← w − η·∂ℒ/∂w")}
      <div class="tr-two"><div>${slider("gd.lr", "learning rate η", 0.005, 0.3, 0.005, s.lr, "Try 0.26 and above: the steps overshoot and the loss explodes. That is what a NaN loss in training is.")}
        <div class="tr-calc">x = ${s.x}, y = ${s.y}, w = <b>${f(s.w)}</b><br>prediction ŷ = ${f(s.w)}×${s.x} = ${f(pred)}<br>ℒ = (${f(pred)} − ${s.y})² = <b>${f(loss)}</b><br>∂ℒ/∂w = 2×(${f(pred - s.y)})×${s.x} = <b>${f(g)}</b><br>next w = ${f(s.w)} − ${s.lr}×${f(g)} = <b>${f(s.w - s.lr * g)}</b></div>
        <div class="row wrap"><button class="btn primary small" data-tr-act="gd-step">Take one step</button><button class="btn small" data-tr-act="gd-10">10 steps</button><button class="btn small" data-tr-act="gd-reset">Reset</button></div></div>
      <div><canvas class="tr-cv" data-tr-chart="gd"></canvas><p class="faint small">The curve is the loss for every w; the red dot is where you are; the dots are your steps.</p></div></div>`;
    }, draw: () => { const s = L.gd, pts = []; for (let w = -3; w <= 5; w += 0.05) pts.push([w, (w * s.x - s.y) ** 2]);
      chart($('[data-tr-chart="gd"]'), [{ pts, color: cssv("--accent", "#7c8cff") }, { pts: s.hist.map((w) => [w, (w * s.x - s.y) ** 2]), color: cssv("--warn", "#fb2"), dots: true, width: 1 }],
        { mark: [s.w, (s.w * s.x - s.y) ** 2], y0: 0, y1: 60, x0: -3, x1: 5, xlabel: "w" }); } },
    { id: "adam", title: "AdamW: the optimiser", body: () => {
      const s = L.adam, rows = adamDemo();
      return html`<p>Plain gradient descent uses one step size for every weight. <b>Adam</b> keeps two running averages per weight — of the gradient (m, its direction) and of the squared gradient (v, its typical size) — and divides one by the square root of the other, so every weight moves about η per step whatever the scale of its gradient. The <b>W</b> adds weight decay: every weight shrinks slightly each step, which keeps them small and helps the model generalise. Your trainer uses exactly this, with β₂ = 0.95.</p>
      ${eq("m ← β₁m + (1−β₁)g &nbsp;&nbsp; v ← β₂v + (1−β₂)g² &nbsp;&nbsp; m̂ = m⁄(1−β₁<sup>t</sup>) &nbsp; v̂ = v⁄(1−β₂<sup>t</sup>)")}
      ${eq("w ← w − η·( m̂ ⁄ (√v̂ + ε) + λ·w )")}
      <div class="tr-two"><div>${slider("adam.lr", "learning rate η", 0.001, 0.1, 0.001, s.lr)}${slider("adam.b1", "β₁", 0, 0.99, 0.01, s.b1)}${slider("adam.b2", "β₂", 0.5, 0.999, 0.001, s.b2)}${slider("adam.wd", "weight decay λ", 0, 0.5, 0.01, s.wd)}${slider("adam.noise", "how noisy the gradients are", 0, 2, 0.05, s.noise)}</div>
      <div><p class="faint small">Minimising (w − 2)² with noisy gradients, starting at w = ${s.w0}:</p>
      <div class="tr-scroll"><table class="tr-key"><tr><th>t</th><th>g</th><th>m</th><th>v</th><th>m̂</th><th>v̂</th><th>step</th><th>w</th></tr>
      ${rows.map((r) => html`<tr><td>${r.t}</td><td>${f(r.g, 3)}</td><td>${f(r.m, 3)}</td><td>${f(r.v, 3)}</td><td>${f(r.mh, 3)}</td><td>${f(r.vh, 3)}</td><td>${f(r.step, 3)}</td><td><b>${f(r.w, 4)}</b></td></tr>`)}</table></div></div></div>
      ${keyTable([["g", "this step's gradient for the weight (after clipping)"], ["m", "first moment: running average of g (momentum)", "β₁ = " + s.b1], ["v", "second moment: running average of g²", "β₂ = " + s.b2], ["m̂, v̂", "bias-corrected: m and v start at 0, so early on they're divided by (1 − β<sup>t</sup>) to undo that"], ["ε", "10⁻⁸: avoids dividing by zero"], ["λ", "weight decay", "yours: " + curSet().weight_decay], ["clip", "before all this the whole gradient is scaled down if its length (norm) is over 1.0, so one bad batch can't throw the model off"]])}
      <p class="muted small">AdamW stores m and v for every weight: that's why training needs 16 bytes per weight (weight, gradient, m, v at 4 bytes each) while just running the model needs 4.</p>`;
    } },
    { id: "sched", title: "The learning-rate schedule", body: () => {
      const s = L.sched;
      return html`<p>The learning rate isn't fixed. <b>Warm-up</b> raises it from 0 over the first steps, because AdamW's averages are still unreliable then and big early steps can wreck the random start. Then <b>cosine decay</b> lowers it smoothly to 10% of the peak, so late updates fine-tune instead of jumping about. If validation stops improving, your trainer also multiplies the peak by 0.7.</p>
      ${eq("η(t) = η<sub>peak</sub>·t ⁄ t<sub>warm</sub> &nbsp;(t ≤ t<sub>warm</sub>) &nbsp;&nbsp; η(t) = η<sub>peak</sub>·(0.1 + 0.9·½(1 + cos(π·progress)))")}
      <div class="tr-two"><div>${slider("sched.peak", "peak η", 0.0001, 0.003, 0.0001, s.peak)}${slider("sched.warmup", "warm-up steps", 0, 1000, 10, s.warmup)}${slider("sched.steps", "total steps", 200, 20000, 100, s.steps)}${slider("sched.at", "look at step t", 0, s.steps, 1, Math.min(s.at, s.steps))}
        <div class="tr-calc">${s.at <= s.warmup ? html`t ≤ warm-up: η = ${f(s.peak)} × ${s.at} ÷ ${s.warmup} = <b>${f(lrAt(s.at, s.steps, s.peak, s.warmup))}</b>`
          : html`progress = (${s.at} − ${s.warmup}) ÷ (${s.steps} − ${s.warmup}) = ${f((s.at - s.warmup) / Math.max(1, s.steps - s.warmup), 3)}<br>η = ${f(s.peak)} × (0.1 + 0.9 × ½ × (1 + cos(π × ${f((s.at - s.warmup) / Math.max(1, s.steps - s.warmup), 3)}))) = <b>${f(lrAt(s.at, s.steps, s.peak, s.warmup))}</b>`}</div>
        <button class="btn small" data-tr-act="sched-mine">Use my training settings</button></div>
      <div><canvas class="tr-cv" data-tr-chart="sched"></canvas></div></div>`;
    }, draw: () => { const s = L.sched, pts = []; for (let t = 0; t <= s.steps; t += Math.max(1, Math.round(s.steps / 300))) pts.push([t, lrAt(t, s.steps, s.peak, s.warmup)]);
      chart($('[data-tr-chart="sched"]'), [{ pts, color: cssv("--accent2", "#2de") }], { mark: [s.at, lrAt(s.at, s.steps, s.peak, s.warmup)], y0: 0, xlabel: "step" }); } },
    { id: "size", title: "Counting weights, memory and time", body: () => {
      const s = L.size, d = s.d, N = params(s.V, s.T, d, s.L), act = actBytes(s.B, s.T, d, s.L, s.h, s.V), fl = 6 * N * s.B * s.T, sp = (TR.ov && TR.ov.recommend.speed) || 1e10;
      return html`<p>Every number on this page comes from these formulas. Change the shape and watch what it costs.</p>
      <div class="tr-two"><div>${slider("size.V", "vocabulary V", 256, 32768, 256, s.V)}${slider("size.T", "context T", 16, 1024, 16, s.T)}${slider("size.d", "width d", 32, 1024, 32, s.d)}${slider("size.L", "layers L", 1, 24, 1, s.L)}${slider("size.h", "heads h", 1, 16, 1, s.h)}${slider("size.B", "batch B", 1, 128, 1, s.B)}
        <button class="btn small" data-tr-act="size-mine">Use my training settings</button></div>
      <div class="tr-calc">token embedding V·d = ${n0(s.V * d)}<br>position embedding T·d = ${n0(s.T * d)}<br>blocks L·(12d² + 13d) = ${s.L}×${n0(12 * d * d + 13 * d)} = ${n0(s.L * (12 * d * d + 13 * d))}<br>final norm 2d = ${n0(2 * d)}<br>output layer d·V + V = ${n0(d * s.V + s.V)}<br>
        <b>N = ${n0(N)} weights</b> (${f(100 * 2 * s.V * d / N, 3)}% are the two vocabulary tables)<hr>
        weights + gradients + AdamW m, v: 16 × N = ${gb(16 * N)}<br>activations kept for backward: 4·B·T·(L·(34d + 5hT) + 3V) = ${gb(act)}<br><b>training memory ≈ ${gb(16 * N + act)}</b> · just running it: ${gb(4 * N)}<hr>
        work per step: 6·N·B·T = ${f(fl, 3)} FLOPs<br>at this machine's ~${f(sp, 2)} FLOP/s: <b>${dur(fl / sp)} per step</b>, ${dur(fl / sp * 1000)} per 1,000 steps<br>${d % s.h ? html`<span class="bad-t">d must divide by h: ${d} ÷ ${s.h} isn't whole</span>` : html`head size d/h = ${d / s.h}`}</div></div>
      ${eq("N = V·d + T·d + L·(12d² + 13d) + 2d + d·V + V &nbsp;&nbsp; FLOPs/step ≈ 6·N·B·T")}
      <p class="muted small">Why 6? Each weight does one multiply and one add per token going forward (2), and the backward pass needs the gradient for both the weight and its input (4).</p>`;
    } },
    { id: "samp", title: "Generating text: sampling", body: () => {
      const s = L.samp, base = [3.0, 2.4, 1.9, 1.2, 0.6, 0.1, -0.5, -1.2], names = [" the", " a", " my", " this", " one", " cheese", " purple", " zebra"];
      let z = base.map((x) => x / Math.max(0.01, s.temp)); const order = z.map((x, i) => [x, i]).sort((a, b) => b[0] - a[0]);
      if (s.k > 0) { const cut = order[Math.min(s.k, order.length) - 1][0]; z = z.map((x) => (x >= cut ? x : -Infinity)); }
      let p = softmax(z);
      if (s.p < 1) { const so = p.map((x, i) => [x, i]).sort((a, b) => b[0] - a[0]); let c = 0; const keep = new Set(); so.forEach(([x, i]) => { if (c < s.p) keep.add(i); c += x; }); p = p.map((x, i) => (keep.has(i) ? x : 0)); const t = p.reduce((a, b) => a + b, 0); p = p.map((x) => x / t); }
      return html`<p>To write, the model predicts the next token's probabilities, one token is <b>drawn at random</b> from them, added to the text, and the whole thing repeats. Three knobs reshape the probabilities first:</p>
      ${eq("p<sub>i</sub> = softmax(z<sub>i</sub> ⁄ temperature) &nbsp; then keep the top-k, then the smallest set holding top-p of the probability")}
      <div class="tr-two"><div>${slider("samp.temp", "temperature", 0.05, 2.5, 0.05, s.temp, "Low: safe and repetitive. High: creative, then nonsense.")}${slider("samp.k", "top-k (0 = off)", 0, 8, 1, s.k)}${slider("samp.p", "top-p", 0.05, 1, 0.05, s.p)}</div>
      <div><p class="faint small">“I'd like to eat …” — the next word:</p>${names.map((nm, i) => html`<div class="tr-prow"><span>${nm.trim()}</span><span class="tr-pbar" style="width:${Math.round(p[i] * 220)}px"></span><b>${f(p[i] * 100, 3)}%</b></div>`)}</div></div>
      <p class="muted small">Your chat uses temperature 0.7, top-k 40, top-p 0.9 and a repetition penalty of 1.15 (logits of tokens used recently are divided by 1.15) by default.</p>`;
    } },
    { id: "multi", title: "Training on several machines", body: () => {
      const s = L.multi, sp = [s.a, s.b, s.c].filter((x) => x > 0).sort((x, y) => y - x), lead = sp[0] || 1, others = sp.slice(1);
      const N = s.N * 1e6, bytes = 4 * N * 2 * others.length, sync = bytes * 8 / (s.link * 1e6), eff = s.round / (s.round + sync);
      const share = sp.map((x) => x / sp.reduce((a, b) => a + b, 0)), combined = (lead + others.reduce((a, b) => a + b, 0)) * 1e9 * eff;
      const perStep = 4 * N * 2 * others.length * 8 / (s.link * 1e6);
      return html`<p>One model can't be split across your machines like a pizza: every training step needs every weight. What <i>can</i> be shared is the <b>reading</b>. Each machine trains its own copy on different random windows of your text for a round (about 2 minutes), then the copies are <b>averaged</b> and every machine carries on from the average. This is called <b>local SGD</b> (or federated averaging): the same idea as big labs' data-parallel training, but swapping weights every few hundred steps instead of every step, because a home network is far slower than the links between datacentre GPUs.</p>
      ${eq("w = Σ<sub>i</sub> a<sub>i</sub>·w<sub>i</sub> ⁄ Σ<sub>i</sub> a<sub>i</sub> &nbsp;&nbsp; a<sub>i</sub> = tokens machine i read this round = steps<sub>i</sub> · B · T")}
      ${keyTable([["w<sub>i</sub>", "machine i's copy of one weight after its round"], ["a<sub>i</sub>", "how much text it read: a faster machine does more steps in the same 2 minutes, so it counts for more"], ["w", "the averaged weight every machine starts the next round from"]])}
      <div class="tr-two"><div>${slider("multi.a", "machine A, GFLOP/s", 10, 3000, 10, s.a)}${slider("multi.b", "machine B, GFLOP/s", 0, 3000, 10, s.b)}${slider("multi.c", "machine C, GFLOP/s (0 = none)", 0, 3000, 10, s.c)}
        ${slider("multi.N", "model, millions of weights", 1, 200, 1, s.N)}${slider("multi.link", "network, Mbit/s", 10, 1000, 10, s.link)}${slider("multi.round", "round length, seconds", 10, 600, 10, s.round)}</div>
      <div class="tr-calc">steps each machine does per round ∝ its speed: ${sp.map((x, i) => "ABC"[i] + " " + f(share[i] * 100, 3) + "%").join(" · ")}<br>
        weights swapped per round: the lead fetches ${others.length} cop${others.length === 1 ? "y" : "ies"} and sends the average back: 2 × ${others.length} × 4 bytes × ${n0(N)} = ${gb(bytes)}<br>
        at ${s.link} Mbit/s: ${dur(sync)} of swapping per ${dur(s.round)} round → ${f(eff * 100, 3)}% of the time is training<br>
        <b>combined ≈ ${f(combined / 1e9, 4)} GFLOP/s</b> vs ${f(lead, 4)} for the fastest alone (${f(combined / 1e9 / lead, 3)}×)<br>
        swapping every step instead (classic data-parallel) would cost ${dur(perStep)} per step${perStep > 1 ? html` — <span class="bad-t">slower than the step itself</span>` : ""}</div></div>
      <p class="muted small">Two rules fall out of the numbers. A machine much slower than the fastest adds little (a Pi next to a GPU adds about 1%) but every round still waits to swap with it, so the Train tab leaves out machines under a quarter of the fastest's speed. And a bigger model means more bytes per swap, so the network matters more as the model grows. Before round 1 one machine trains alone for the warm-up, so every copy starts from the same weights (copies started from different random weights can't be averaged: their neurons wouldn't line up).</p>`;
    } },
    { id: "scale", title: "Why it isn't Qwen (yet)", body: () => {
      const ov = TR.ov, sp = ov ? ov.recommend.speed : 1e10, q = { N: 494e6, D: 18e12 }, qc = 6 * q.N * q.D;
      const r = ov ? ov.recommend : null;
      return html`<p>Small open models like Qwen use the same recipe you're running: tokens, embeddings, attention blocks, cross-entropy, AdamW, warm-up and cosine decay. The difference is <b>scale</b>, and training cost is simple arithmetic:</p>
      ${eq("compute C ≈ 6 · N · D &nbsp;&nbsp; (N weights, D training tokens)")}
      <div class="tr-calc">Qwen2.5-0.5B: N = 494 million weights, D ≈ 18 trillion tokens<br>C = 6 × 4.94·10⁸ × 1.8·10¹³ = <b>${f(qc, 3)} FLOPs</b><br>
        This machine trains at about ${f(sp, 2)} FLOP/s → <b>${dur(qc / sp)}</b> of non-stop training.<br>
        ${r ? html`Your recommended model: N = ${n0(r.parameters)}, ${n0(r.tokens)} tokens of data → C ≈ ${f(6 * r.parameters * r.settings.steps * r.settings.batch_size * r.settings.context * (r.settings.grad_accum || 1), 3)} FLOPs, about ${dur(r.seconds)}.` : ""}</div>
      ${r ? html`<p><b>What to expect from your model:</b> ${r.expect.level}</p>` : ""}
      <h4>What makes a small model less stupid</h4>
      <ol class="tr-steps"><li><b>More and better text.</b> The single biggest lever. Clean, varied, well-written data beats clever settings. Remove junk (menus, code you don't want, repeated boilerplate).</li>
        <li><b>Conversation data for a chatbot.</b> A model only learns to answer if it sees thousands of User/Assistant examples. Tick “learn only the replies”.</li>
        <li><b>Train for the right length.</b> Watch validation loss: when it stops falling, stop (more steps only memorise).</li>
        <li><b>The fastest machine.</b> The Train tab picks it for you (a GPU is 10–100× faster than a Pi's CPU) and lets similar machines share the work.</li>
        <li><b>Size the model to the data.</b> About 20 tokens of text per weight is compute-optimal; with less, a smaller model generalises better.</li></ol>
      <p class="muted small">Honest scale: 10–30 million weights trained on a few hundred MB of good text gives readable paragraphs and simple, style-matched replies — a big step up, but not an assistant that knows the world. Everything that model knows came from your data.</p>`;
    } },
  ];
  const LESSONS = MATHS.map((l) => Object.assign({ track: "maths" }, l)).concat(AI_LESSONS.map((l) => Object.assign({ track: "ai" }, l)));

  function vis(t) { return String(t).replace(/ /g, "␣").replace(/\n/g, "⏎"); }
  function bpeDemo(text, merges) {
    // Same as bpe_tokenizer.py: split into word pieces first (a word keeps its leading space), merge only inside a piece.
    let words = (text.slice(0, 300).match(/ ?[A-Za-z]+| ?[0-9]+| ?[^\sA-Za-z0-9]+|\s+/g) || []).map((w) => Array.from(w)); const log = [];
    const count = () => words.reduce((s, w) => s + w.length, 0);
    for (let m = 0; m < merges; m++) {
      const c = new Map(); words.forEach((w) => { for (let i = 0; i + 1 < w.length; i++) { const k = w[i] + "\u0000" + w[i + 1]; c.set(k, (c.get(k) || 0) + 1); } });
      let best = null, bc = 1; c.forEach((v, k) => { if (v > bc || (v === bc && best !== null && k < best)) { best = k; bc = v; } });
      if (!best || bc < 2) break;
      const [a, b] = best.split("\u0000");
      words = words.map((w) => { const out = []; for (let i = 0; i < w.length; i++) { if (i + 1 < w.length && w[i] === a && w[i + 1] === b) { out.push(a + b); i++; } else out.push(w[i]); } return out; });
      log.push({ a, b, count: bc, left: count() });
    }
    return { tokens: words.flat(), log };
  }
  function attnDemo() {
    const r = rng(L.attn.seed), d = 4, X = mat(4, d, r, 1), Wq = mat(d, d, r, 0.7).map((row) => row.map((x) => x * L.attn.focus)), Wk = mat(d, d, r, 0.7), Wv = mat(d, d, r, 0.7);
    const Q = mul(X, Wq), K = mul(X, Wk), Vv = mul(X, Wv), scale = 1 / Math.sqrt(d);
    const scores = mul(Q, T_(K)).map((row, i) => row.map((x, j) => (j > i ? -Infinity : x * scale)));
    const weights = scores.map(softmax);
    return { scores, weights, out: mul(weights, Vv) };
  }
  function adamDemo() {
    const s = L.adam, r = rng(s.seed); let w = s.w0, m = 0, v = 0; const rows = [];
    for (let t = 1; t <= 12; t++) {
      const g = 2 * (w - 2) + randn(r) * s.noise;
      m = s.b1 * m + (1 - s.b1) * g; v = s.b2 * v + (1 - s.b2) * g * g;
      const mh = m / (1 - s.b1 ** t), vh = v / (1 - s.b2 ** t), step = s.lr * (mh / (Math.sqrt(vh) + s.eps) + s.wd * w);
      w -= step; rows.push({ t, g, m, v, mh, vh, step, w });
    }
    return rows;
  }

  // ---------- data ----------
  const DATA_SOURCES = [
    ["Your own writing", "Notes, documents, emails you wrote, your chat exports. The model will sound like you. Export as .txt."],
    ["Project Gutenberg (gutenberg.org)", "70,000+ public-domain books as plain text. Download “Plain Text UTF-8”, delete the licence header and footer. Great for fluent English."],
    ["Wikipedia", "dumps.wikimedia.org has every article. Use a tool such as wikiextractor to turn the XML dump into plain text; Simple English Wikipedia is a good small start (~200 MB)."],
    ["Open conversation datasets", "For a chatbot: search Hugging Face for chat datasets with a licence that allows your use (e.g. OpenAssistant oasst1, Apache-2.0). Download the JSON/JSONL file: the formats below are read directly."],
    ["Write Q&A yourself", "Even a few hundred hand-written User/Assistant pairs about your homelab teach the model your topic and the reply format."],
    ["Your cluster's own docs", "README files, man pages, nodeyard's docs: technical text about the things you care about."],
  ];
  const FORMATS = [
    ["Plain text (.txt, .md)", "Any text. The model learns to continue writing in its style.", "It was a bright cold day in April, and the clocks were striking thirteen.\nWinston Smith, his chin nuzzled into his breast…"],
    ["Conversations in text (.txt)", "Lines starting User: and Assistant:, a blank line between conversations.", "User: What is a k3s node?\nAssistant: A machine that has joined the cluster and runs pods.\n\nUser: How do I see my nodes?\nAssistant: Run kubectl get nodes."],
    ["Chat messages (.jsonl)", "One JSON object per line. The usual format for chat datasets.", '{"messages": [{"role": "user", "content": "Hi!"}, {"role": "assistant", "content": "Hello! How can I help?"}]}\n{"messages": [{"role": "user", "content": "What is 2+2?"}, {"role": "assistant", "content": "4."}]}'],
    ["Instructions (.jsonl)", "instruction (+ optional input) and output. Alpaca-style datasets.", '{"instruction": "Summarise this.", "input": "The cat sat on the mat all day.", "output": "A cat stayed on a mat."}'],
    ["Prompt/completion or Q&A (.jsonl)", "prompt + completion, or question + answer.", '{"prompt": "Capital of France?", "completion": "Paris."}\n{"question": "Boiling point of water?", "answer": "100 °C at sea level."}'],
    ["Other datasets (.jsonl / .json)", "ShareGPT-style conversations ({from, value}) and {\"text\": …} records also work; a .json file holding a list of these is fine too.", '{"conversations": [{"from": "human", "value": "Hello"}, {"from": "gpt", "value": "Hi there!"}]}\n{"text": "Any plain text record."}'],
  ];

  const Q_PRESETS = {
    starter: { label: "Chat basics (starter chat set)", prompts: [["Hello!", "hello, hi"], ["What is 12 plus 7?", "19"], ["Spell cat.", "C-A-T"], ["What day comes after Friday?", "Saturday"], ["What is the opposite of hot?", "cold"]] },
    shakespeare: { label: "Sounds like Shakespeare", prompts: [["What news, my lord?", "lord, thou, thee, thy, sir"], ["Wilt thou come with me?", "thee, thou, ay, nay, will"], ["Good morrow, sweet lady.", "morrow, sir, lord, good"], ["Why dost thou weep?", "thou, my, I"]] },
    stories: { label: "Writes a story (TinyStories)", prompts: [["Once upon a time, there was a little", "she, he, they, was"], ["The dog wanted to", "the, and"]] },
    data: { label: "From my training data (real exchanges)", prompts: [] },
    own: { label: "My own", prompts: [["", ""]] },
  };
  if (!(+TR.q.give_up >= 3)) TR.q.give_up = 10;     // an old saved value could be empty, which showed a blank box
  if (!(+TR.q.count >= 20)) TR.q.count = 20;
  function qPrompts() { if (!TR.q.prompts.length && TR.q.preset !== "data") TR.q.prompts = Q_PRESETS[TR.q.preset || "starter"].prompts.map(([p, e]) => ({ prompt: p, expect: e })); return TR.q.prompts; }
  async function sampleFromData() {
    if (!TR.sel.length) { toast("Tick your training data first (step 2)."); return; }
    const count = Math.max(20, Math.min(100, +TR.q.count || 20));
    try {
      const r = await getJSON("/api/train/samples?data=" + encodeURIComponent(TR.sel.join("|")) + "&count=" + count + "&held_out=" + (TR.q.held_out ? 1 : 0));
      if (!r.ok) { toast(r.error); return; }
      TR.q.prompts = r.samples.map((x) => ({ prompt: x.prompt, answer: x.answer, expect: "" })); TR.q.pass = 1; saveQ(); paint();
      toast(r.samples.length + " exchanges picked from " + n0(r.from) + (TR.q.held_out ? " held-out ones" : " in your training text"));
    } catch (_) { toast("Couldn't read the data."); }
  }
  function saveQ() { store.set("train.quality", JSON.stringify(TR.q)); }
  function recSettings(ov) { return Object.assign({ save_every: 500, device: "auto", assistant_only: false, dropout: 0 }, (ov || TR.ov).recommend.settings); }
  // from: the settings file the values came from; a later hand edit keeps the file's name but says it changed.
  function markEdited(from) {
    TR.edited = Object.assign({}, TR.form);
    TR.formFrom = from != null ? from : TR.formFrom ? TR.formFrom.replace(/, changed since$/, "") + ", changed since" : "";
    saveForm();
  }
  function saveForm() { store.set("train.form", TR.edited || TR.model ? JSON.stringify({ edited: TR.edited, from: TR.formFrom, model: TR.model, resume: TR.resume }) : ""); }
  // What the form is now set to, in words, so "Applied" can be checked against the page at a glance.
  function formSummary() {
    const s = TR.form || {}, N = params(+s.vocab_size, +s.context, +s.dim, +s.layers), r = TR.ov && TR.ov.recommend;
    const plan = TR.ov && TR.ov.plan, where = TR.machines.length ? TR.machines.join(", ") : (plan && plan.lead) || "the fastest machine";
    const time = !TR.resume && r && r.speed ? ", about " + dur(6 * N * s.batch_size * s.context * (+s.grad_accum || 1) * s.steps / r.speed) : "";
    return (TR.resume ? "continue " + TR.model + " for " : "a new model" + (TR.model ? " called " + TR.model : "") + " with " + n0(N) + " weights (V " + n0(s.vocab_size)
      + ", T " + s.context + ", d " + s.dim + ", L " + s.layers + ", h " + s.heads + "), ") + n0(s.steps) + " steps" + time + ", batch " + s.batch_size + " × " + (+s.grad_accum || 1)
      + ", learning rate " + s.learning_rate + "; data: " + (TR.sel.length ? TR.sel.join(", ") : "none ticked") + "; on " + where;
  }
  // A box you typed in keeps its text through repaints; when whole settings are loaded, the boxes show the new values.
  function freshForm() { document.querySelectorAll("#tr-root [data-tr-set]").forEach((el) => { delete el.dataset.touched; }); }
  function resetSettings() { TR.edited = null; saveForm(); TR.preset = ""; store.set("train.preset", ""); TR.form = recSettings(); freshForm(); paint(); toast("Settings configured for this hardware and the training data you ticked."); }
  function loadPreset(name) {
    const p = (TR.ov.presets || []).find((x) => x.name === name); if (!p) return resetSettings();
    TR.preset = name; store.set("train.preset", name); TR.edited = Object.assign({}, p.settings); TR.formFrom = ""; saveForm(); TR.form = Object.assign(recSettings(), p.settings); freshForm(); paint(); toast("Loaded “" + name + "”.");
  }

  // ---------- settings as a JSON file: download, upload, and the specification (trainsettings.py) ----------
  async function loadSpec() {
    if (TR.spec) return TR.spec;
    try { const r = await getJSON("/api/train/settings/spec"); if (r.ok) { TR.spec = r.spec; paint(); } else toast(r.error); } catch (_) { toast("Couldn't read the specification."); }
    return TR.spec;
  }
  function saveFile(name, text, type) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: type || "application/json" })); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  // Everything on this page that a settings file can hold, in the file's format.
  function settingsDoc(sp) {
    const pick = (src, keys) => Object.fromEntries(keys.map((k) => k.key).filter((k) => src[k] !== undefined && src[k] !== "").map((k) => [k, src[k]]));
    const run = { continue: !!TR.resume, together: TR.together, both: !!TR.both };
    if (TR.sel.length) run.data = TR.sel.slice();
    if (TR.model) run.model = TR.model;
    if (TR.resume) run.keep_best = !!TR.keepBest;
    if (TR.machines.length) run.machines = TR.machines.slice();
    const q = TR.q, tl = String(q.target_loss == null ? "" : q.target_loss).trim();
    const stop = { on: !!q.on, preset: q.preset || "starter", pass: +q.pass || 1, target_loss: tl === "" || isNaN(+tl) ? null : +tl, give_up: +q.give_up || 10, match: q.match || "exact", count: +q.count || 20, held_out: !!q.held_out };
    if (stop.preset === "own" || stop.preset === "data") {
      const ps = qPrompts().filter((p) => String(p.prompt || "").trim());
      if (ps.length) stop.prompts = ps.map((p) => Object.assign({ prompt: p.prompt }, p.answer ? { answer: p.answer } : { expect: String(p.expect || "").split(",").map((x) => x.trim()).filter(Boolean) }));
    }
    return { format: sp.format, version: sp.version, note: (TR.resume ? "Continue " + TR.model : "New model") + (TR.sel.length ? " on " + TR.sel.join(", ") : "") + " — saved " + new Date().toISOString().slice(0, 16).replace("T", " "),
      settings: pick(TR.form || {}, sp.settings), run, stop_when: stop };
  }
  async function downloadSettings() {
    const sp = await loadSpec(); if (!sp) return;
    const name = "train-settings-" + ((TR.resume ? TR.model : TR.model.trim()) || "new-model").replace(/[^A-Za-z0-9._-]/g, "_") + ".json";
    saveFile(name, JSON.stringify(settingsDoc(sp), null, 2) + "\n");
    toast("Downloaded " + name);
  }
  // Settings JSON as a file or pasted: tolerant of what an AI chat hands back (```json fences, a sentence before or after,
  // curly quotes from rich text), strict about the settings themselves (the server's check).
  function parseSettings(text) {
    let s = String(text || "").trim();
    const fence = s.match(/```[a-z]*\s*([\s\S]*?)```/i); if (fence) s = fence[1].trim();
    const tries = [s], a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a > 0 || (b >= 0 && b < s.length - 1)) tries.push(s.slice(a, b + 1));
    tries.push(tries[tries.length - 1].replace(/[“”]/g, '"'));
    let err = null;
    for (const x of tries) { try { return JSON.parse(x); } catch (e) { err = err || e; } }
    throw err;
  }
  async function uploadSettings(file) { if (file) return applySettings(await file.text(), file.name); }
  async function pasteSettings() {
    const ta = $("#tr-paste-settings"), text = ta ? ta.value : TR.pasteText;
    if (!String(text || "").trim()) { toast("Paste some settings JSON into the box first."); if (ta) ta.focus(); return; }
    if (await applySettings(text, "the pasted settings") && ta) { ta.value = ""; delete ta.dataset.touched; TR.pasteText = ""; }
  }
  async function applySettings(text, name) {
    if (!String(text || "").trim()) { TR.fileCheck = { name, errors: ["It's empty."], warnings: [] }; paint(); return false; }
    let doc;
    try { doc = parseSettings(text); }
    catch (e) { TR.fileCheck = { name, errors: ["That isn't valid JSON: " + e.message + ". It must be one JSON object {...}, with no comments or trailing commas."], warnings: [] }; paint(); return false; }
    const r = await post("/api/train/settings/check", { file: doc, current: TR.form });
    if (!r) return false;
    TR.fileCheck = { name, errors: r.errors, warnings: r.warnings };
    if (r.errors.length) { paint(); toast("Nothing applied: " + r.errors.length + " problem" + (r.errors.length === 1 ? "" : "s") + " in " + name + " (listed under Settings file)."); return false; }
    const run = r.run, sw = r.stop_when;
    if (run.data) { TR.sel = run.data; saveSel(); }
    if (run.continue) {
      TR.resume = true; TR.model = run.model;
      const m = (TR.ov.models || []).find((x) => x.name === run.model);
      if (m && r.settings.learning_rate == null) TR.form.learning_rate = m.resume_lr || +((m.learning_rate || 1e-3) * 0.3).toPrecision(2);
    } else if (run.continue === false || run.model != null) { TR.resume = false; TR.model = run.model || ""; }
    if (run.keep_best != null) TR.keepBest = run.keep_best;
    if (run.machines) { TR.machines = run.machines.filter((n) => !n.endsWith(" · CPU")); store.set("train.machines", JSON.stringify(TR.machines)); }
    if (run.together) { TR.together = run.together; store.set("train.together", TR.together); }
    if (run.both != null) { TR.both = run.both; store.set("train.both", TR.both ? "1" : "0"); }
    if (Object.keys(sw).length) {
      const prev = TR.q.preset;
      ["on", "preset", "pass", "give_up", "match", "count", "held_out"].forEach((k) => { if (sw[k] != null) TR.q[k] = sw[k]; });
      if ("target_loss" in sw) TR.q.target_loss = sw.target_loss == null ? "" : String(sw.target_loss);
      if (sw.prompts) TR.q.prompts = sw.prompts.map((p) => (TR.q.preset === "data" ? { prompt: p.prompt, answer: p.answer, expect: "" } : { prompt: p.prompt, expect: p.expect.join(", ") }));
      else if (TR.q.preset !== prev) TR.q.prompts = [];
      saveQ();
      if (!sw.prompts && TR.q.preset === "data" && TR.q.preset !== prev) sampleFromData();
    }
    TR.form = Object.assign({}, TR.form, r.settings); TR.preset = ""; store.set("train.preset", "");
    markEdited(name); freshForm(); await loadOverview();
    TR.fileCheck.summary = formSummary(); paint();
    toast("Applied " + name + (r.warnings.length ? " (with notes under Settings file)" : "") + ": they're in the Settings card now. Review, then press " + (TR.resume ? "Continue training." : "Start."));
    return true;
  }
  // The specification plus what's on this cluster, for pasting into an AI chat with what you want it to do.
  function aiText(sp) {
    const ov = TR.ov || {}, out = [sp.text, "## This cluster right now", ""];
    const ms = (ov.models || []).map((m) => "- " + m.name + ": " + n0(m.parameters) + " weights (vocab_size " + m.vocabulary + ", context " + m.context + ", dim " + m.width + ", layers " + m.layers + ", heads " + m.heads + "), " + n0(m.trained_steps) + " steps trained, validation loss " + f(m.validation_loss, 4)
      + (m.best && m.best.validation_loss != null ? " (best " + f(m.best.validation_loss, 4) + ")" : "") + ", last learning_rate " + f(m.learning_rate, 3) + ", batch_size " + (m.batch_size || "?") + ", grad_accum " + (m.grad_accum || 1) + ", suggested learning_rate to continue " + f(m.resume_lr, 3)
      + (m.data_files && m.data_files.length ? ", trained on " + m.data_files.join(", ") : ""));
    out.push("Saved models:", ...(ms.length ? ms : ["- none"]), "");
    out.push("Data files (about 4 characters per token):", ...((ov.datasets || []).map((d) => "- " + d.name + ": " + gb(d.size) + (TR.sel.includes(d.name) ? " (ticked)" : ""))), "");
    out.push("Machines:", ...((ov.machines || []).map((m) => "- " + m.name + ": " + (m.gpu ? "GPU " + (m.gpu.name || "") + (m.gpu.vram ? " " + gb(m.gpu.vram) : "") : m.device || "cpu") + ", " + (m.cores || "?") + " cores, " + gb(m.ram_free || 0) + " RAM free, ~" + f((m.speed || 0) / 1e9, 3) + " GFLOP/s" + (m.usable === false ? " (can't train: " + (m.reason || "unavailable") + ")" : ""))), "");
    out.push("The settings on the page now:", JSON.stringify(settingsDoc(sp), null, 2), "", "## What I want", "", "(Describe it here, then ask for the settings file as one JSON object.)", "");
    return out.join("\n");
  }
  function specRange(s) {
    if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" · ");
    if (s.min != null) return (s.type === "integer" ? n0(s.min) : s.min) + " – " + (s.type === "integer" ? n0(s.max) : s.max);
    return s.pattern ? "letters, numbers, . - _ (up to 60)" : "";
  }
  function specPanel() {
    const sp = TR.spec;
    if (!sp) return html`<div class="empty"><div class="spin"></div>Reading the specification…</div>`;
    const table = (title, keys) => html`<h4>${title}</h4><div class="tr-scroll"><table class="tr-key"><tr><th>Key</th><th>Type</th><th>Allowed</th><th>Default</th><th>Meaning</th></tr>
      ${keys.map((s) => html`<tr><td><code>${s.key}</code></td><td class="small">${s.type}</td><td class="small" style="white-space:nowrap">${specRange(s)}</td><td class="small">${s.default == null ? (s.type === "number or null" ? "null" : "keeps the page's") : JSON.stringify(s.default)}</td>
        <td class="small">${s.meaning}${s.advice ? html`<br><span class="faint">Rule of thumb: ${s.advice}</span>` : ""}</td></tr>`)}</table></div>`;
    return html`<p class="small">A settings file is one JSON object with up to three sections: <code>settings</code> (the Settings card), <code>run</code> (what to train and where) and <code>stop_when</code>. <b>Every key is optional</b>: one you leave out keeps the value already on the page. Unknown keys, wrong types and out-of-range values are listed and <b>nothing is applied</b> until it's fixed. <b>Download settings</b> or <b>Copy current settings</b> gives you a complete one of what's on the page now to start from.</p>
      <div class="row wrap" style="gap:8px"><button class="btn small" data-tr-act="spec-save">Download specification (.md)</button><button class="btn small" data-tr-act="spec-example">Download the example (.json)</button></div>
      ${table("settings — the Settings card", sp.settings)}${table("run — what to train and where", sp.run)}${table("stop_when — the Stop when card", sp.stop_when)}
      <h4>Rules</h4><ul class="small"><li>Numbers without quotes (<code>0.0003</code> or <code>3e-4</code>); <code>true</code>/<code>false</code> without quotes; no comments or trailing commas.</li>
        <li><code>dim</code> must divide evenly by <code>heads</code> (with the page's value for whichever one the file leaves out).</li>
        <li>With <code>run.continue</code> true the saved model's shape and tokenizer are kept: <code>vocab_size</code>, <code>context</code>, <code>dim</code>, <code>layers</code> and <code>heads</code> are ignored. <code>steps</code> are extra steps on top of the ones it has.</li>
        <li><code>run.data</code> and <code>run.machines</code> use the exact names on this page; ones that aren't here are left out with a note.</li>
        <li>A file of just the settings (<code>{"learning_rate": 0.0003}</code>) works too.</li></ul>
      <h4>Example <span class="faint small">a sample file to copy from, not your settings</span></h4><pre class="tr-pre">${JSON.stringify(sp.example, null, 2)}</pre>`;
  }
  function settingsFileCard() {
    const c = TR.fileCheck;
    return html`<section class="card tr-span2 xp-expert" id="tr-json"><h2 class="tr-h">Settings file (JSON)</h2>
      <p class="faint small">Every setting on this page as JSON: save it, or load one by pasting it below or choosing a <code>.json</code> file. To have an AI write one: <b>Copy for an AI</b>, paste that into any AI chat, say what you want (“continue best-yet on the GPU only”), then paste its whole reply here.</p>
      <div class="row wrap" style="gap:8px">
        <button class="btn small" data-tr-act="settings-download">Download settings</button>
        <button class="btn small" data-tr-act="settings-copy">Copy current settings</button>
        <label class="btn small">Upload a .json file<input type="file" accept=".json,.txt,application/json" data-tr-act="settings-file" hidden></label>
        <button class="btn small" data-tr-act="spec-copy">Copy for an AI</button></div>
      <textarea class="input mt" id="tr-paste-settings" rows="4" spellcheck="false" style="width:100%;font-family:ui-monospace,Menlo,monospace;font-size:12px" placeholder='Paste settings JSON here, e.g. {"run": {"model": "best-yet", "continue": true}, "settings": {"learning_rate": 0.0003}} or a whole reply from an AI'>${TR.pasteText}</textarea>
      <div class="row wrap" style="gap:8px;align-items:center"><button class="btn small primary" data-tr-act="settings-paste">Apply pasted settings</button><span class="faint small">or ⌘/Ctrl + Enter in the box</span></div>
      ${c ? html`<div class="tr-adv ${c.errors.length ? "bad" : c.warnings.length ? "warn" : "good"}"><button class="btn small" style="float:right;margin:-2px -4px 0 8px" data-tr-act="filecheck-close" aria-label="dismiss">×</button>
        <b>${c.errors.length ? "Nothing applied from " + c.name + ": fix these and try again" : "Applied " + c.name}</b>
        ${!c.errors.length && c.summary ? html`<p class="small" style="margin:.3em 0">Now set to ${c.summary}. <button class="btn small" data-tr-act="goto-settings">Show the Settings card ↓</button></p>` : ""}
        ${c.errors.length || c.warnings.length ? html`<ul class="small">${c.errors.map((x) => html`<li class="bad-t">${x}</li>`)}${c.warnings.map((x) => html`<li>${x}</li>`)}</ul>` : ""}</div>` : ""}
      <details class="mt tr-spec"><summary data-tr-act="spec">Settings JSON specification — every key, what it does, what's allowed</summary>${specPanel()}</details></section>`;
  }
  function presetChanged() {
    const p = TR.preset && (TR.ov.presets || []).find((x) => x.name === TR.preset); if (!p) return false;
    return Object.keys(p.settings).some((k) => String(p.settings[k]) !== String(TR.form[k]));
  }
  function curSet() { return TR.form || (TR.ov && TR.ov.recommend.settings) || { vocab_size: 2048, context: 128, dim: 192, layers: 4, heads: 6, batch_size: 32, grad_accum: 1, steps: 2000, learning_rate: 0.001, warmup: 100, weight_decay: 0.1, eval_every: 100 }; }

  // ---------- loading ----------
  async function loadOverview() {
    try {
      const q = "?hours=" + TR.hours + "&data=" + encodeURIComponent(TR.sel.join("|")) + "&machines=" + encodeURIComponent(TR.machines.join("|")) + "&both=" + (TR.both ? "1" : "0")
        + (TR.resume && TR.model ? "&resume=" + encodeURIComponent(TR.model) : "");   // time the saved model, not a fresh one
      const r = await getJSON("/api/train" + q);
      if (!r.ok) { toast(r.error || "Couldn't read the trainer."); return; }
      TR.ov = r;
      if (TR.resume && !r.models.some((m) => m.name === TR.model)) { TR.resume = false; TR.model = ""; saveForm(); }   // a restored model was deleted since
      const names = new Set(r.datasets.map((d) => d.name)); TR.sel = TR.sel.filter((n) => names.has(n));
      // Settings follow the recommendation for this hardware and data until you edit one or load saved settings.
      const saved = TR.preset && (r.presets || []).find((p) => p.name === TR.preset);
      if (TR.preset && !saved) { TR.preset = ""; store.set("train.preset", ""); }
      if (!TR.edited && saved) TR.edited = Object.assign({}, saved.settings);
      if (!TR.form || !TR.edited) TR.form = Object.assign(recSettings(r), TR.edited || {});
      if (!TR.chat.model && r.models.length) TR.chat.model = r.models[r.models.length - 1].name;
      if (!TR.exModel && r.models.length) TR.exModel = r.models[r.models.length - 1].name;
      const mnames = new Set(r.machines.map((m) => m.name)); TR.machines = TR.machines.filter((n) => mnames.has(n));
      // While a machine is starting or installing PyTorch, keep reading its progress.
      clearTimeout(TR.ovPollT);
      const fetching = (r.catalog || []).some((d) => d.job && d.job.state === "downloading");
      if ((fetching || r.machines.some((m) => /starting|installing|checking/.test(m.worker.state))) && S.view === "train") TR.ovPollT = setTimeout(loadOverview, fetching ? 1500 : 3000);
    } catch (e) { /* signed out */ }
    paint();
    if (TR.tab === "inside" && store.get("train.inside", "network") === "network") netAuto();
  }
  async function poll() {
    clearTimeout(TR.pollT);
    if (S.view !== "train") return;
    try {
      const r = await getJSON("/api/train/status?since=" + TR.since);
      if (r.ok) {
        const was = TR.status && TR.status.running;
        TR.status = r; TR.lines = TR.lines.concat(r.lines).slice(-1500); TR.since = r.next;
        if (was && !r.running) { toast("Training finished."); loadOverview(); }
        paintLive();
      }
    } catch (e) { /* offline */ }
    TR.pollT = setTimeout(poll, TR.status && TR.status.running ? 700 : 6000);
  }
  async function post(url, body) {
    try { const r = await postJSON(url, body); if (!r.ok) { toast(r.error || "That didn't work."); return null; } return r; }
    catch (e) { toast(e.message || "That didn't work."); return null; }
  }

  // ---------- painting ----------
  function paint() {
    const root = $("#tr-root"); if (!root || S.view !== "train") return;
    const body = TR.tab === "learn" ? learnTab() : TR.tab === "data" ? dataTab() : TR.tab === "train" ? trainTab() : TR.tab === "inside" ? insideTab() : chatTab();
    setHTML(root, html`<div class="tr-tabs" role="tablist">${TABS.map(([id, label]) => html`<button role="tab" class="tr-tab ${TR.tab === id ? "on" : ""}" aria-selected="${TR.tab === id}" data-tr-tab="${id}">${label}</button>`)}</div>
      <div class="tr-body">${body}</div>`);
    drawAll();
  }
  function drawAll() {
    if (TR.tab === "learn") { const ls = LESSONS[TR.lesson]; if (ls && ls.draw) ls.draw(); }
    if (TR.tab === "train") paintLive();
    bnFrame();
  }

  function learnTab() {
    const ls = LESSONS[TR.lesson] || LESSONS[0], nM = MATHS.length;
    const num = (i) => (i < nM ? "M" + (i + 1) : String(i - nM + 1));
    const item = (l, i) => html`<button class="${i === TR.lesson ? "on" : ""}" data-tr-lesson="${i}"><span>${num(i)}</span>${l.title}</button>`;
    return html`<div class="tr-learn"><nav class="tr-lessons" aria-label="Lessons">
        <div class="tr-lessons-h">Maths you need <small>start here if it's new</small></div>${LESSONS.slice(0, nM).map((l, i) => item(l, i))}
        <div class="tr-lessons-h">How AI works</div>${LESSONS.slice(nM).map((l, i) => item(l, i + nM))}
        <button class="${TR.lesson === -1 ? "on" : ""}" data-tr-act="glossary"><span>∑</span>Every variable</button></nav>
      <section class="card tr-lesson" id="tr-lesson"><h2 class="tr-h">${num(TR.lesson)}. ${ls.title}</h2>
        ${ls.track === "ai" && PLAIN[ls.id] ? html`<div class="tr-plain"><b>In plain words:</b> ${PLAIN[ls.id]}</div>` : ""}${ls.body()}
        <div class="row tr-nav">${TR.lesson > 0 ? html`<button class="btn" data-tr-lesson="${TR.lesson - 1}">← ${LESSONS[TR.lesson - 1].title}</button>` : ""}<span class="spacer"></span>
          ${TR.lesson < LESSONS.length - 1 ? html`<button class="btn primary" data-tr-lesson="${TR.lesson + 1}">${LESSONS[TR.lesson + 1].title} →</button>` : html`<button class="btn primary" data-tr-tab="data">Next: your data →</button>`}</div></section></div>
      ${glossary()}`;
  }
  function glossary() {
    const s = curSet(), N = params(s.vocab_size, s.context, s.dim, s.layers), r = TR.ov && TR.ov.recommend, a = +s.grad_accum || 1;
    const last = TR.status && TR.status.last, val = TR.status && TR.status.val.length ? TR.status.val[TR.status.val.length - 1].loss : null;
    return html`<section class="card" id="tr-glossary"><h2 class="tr-h">Every variable, with your values</h2>
      <p class="muted small">The settings column follows the Train tab; the live column fills in while a model trains.</p>
      ${keyTable([
        ["V", "vocabulary size: how many different tokens", n0(s.vocab_size)], ["T", "context length: tokens the model sees at once", s.context], ["d", "width: numbers describing each token", s.dim],
        ["L", "layers (transformer blocks)", s.layers], ["h", "attention heads", s.heads], ["d<sub>h</sub> = d/h", "size of each head", f(s.dim / s.heads)], ["4d", "feed-forward hidden size", 4 * s.dim],
        ["N", "total weights: V·d + T·d + L·(12d² + 13d) + 2d + d·V + V", n0(N)], ["B", "batch size: text windows in one batch", s.batch_size], ["B·T", "tokens in one batch", n0(s.batch_size * s.context)],
        ...(a > 1 ? [["a", "gradient accumulation: batches averaged per update", a], ["a·B", "effective batch: windows averaged per update", n0(s.batch_size * a)], ["a·B·T", "tokens per step (one update)", n0(s.batch_size * s.context * a)]] : []),
        ["η", "peak learning rate", s.learning_rate], ["t<sub>warm</sub>", "warm-up steps", s.warmup], ["steps", "updates to make", n0(s.steps)], ["β₁, β₂", "AdamW moment decay rates", "0.9, 0.95"], ["ε", "AdamW's divide-by-zero guard", "10⁻⁸"],
        ["λ", "weight decay", s.weight_decay], ["p<sub>drop</sub>", "dropout: share of values zeroed at random while training", s.dropout || 0], ["clip", "maximum gradient norm", "1.0"], ["ε<sub>LN</sub>", "layer norm's guard", "10⁻⁵"], ["16·N", "training memory for weights, gradients, m and v", gb(16 * N)],
        ["6·N·B·T", a > 1 ? "FLOPs per batch" : "FLOPs per step", f(6 * N * s.batch_size * s.context, 3)], ["ln V", "loss of a random guess (where training starts)", f(Math.log(s.vocab_size), 4)],
        ["tokens", "your data, in tokens (estimate)", r ? n0(r.tokens) : "–"],
        ["ℒ<sub>train</sub>", "latest training loss", last ? f(last.loss, 4) : "–"], ["ℒ<sub>val</sub>", "latest validation loss (on held-out 5% of your text)", f(val, 4)],
        ["e<sup>ℒ</sup>", "perplexity: how many tokens it's choosing between", val != null ? f(Math.exp(val), 4) : "–"], ["η(t)", "the learning rate right now", last ? f(last.lr, 3) : "–"],
        ["tokens/s", "training speed right now", last ? n0(last.tps) : "–"],
      ])}</section>`;
  }

  // ---------- LoRA chat fine-tune: one machine downloads its own base model and datasets ----------
  const FT = { ov: null, loading: false, starting: false, base: "auto", max: 50000, epochs: 1, name: "", sel: null,
    context: "", learning_rate: "", dpo_learning_rate: "", lora_r: "", grad_accum: "" };   // the last five: Advanced level only
  const xpIs = (m) => !!(NY.xp && NY.xp.is(m));
  async function loadFt() {
    if (FT.loading) return; FT.loading = true;
    try {
      const r = await getJSON("/api/train/finetune");
      if (r.ok) { FT.ov = r; if (!FT.sel) FT.sel = r.sets.filter((x) => x.default).map((x) => x.id); }
    } catch (e) { /* signed out */ }
    FT.loading = false; paint();
  }
  const gbs = (x) => (x >= 10 ? Math.round(x) : Math.round(x * 10) / 10) + " GB";
  function fineTune() {
    const o = FT.ov;
    if (!o) return html`<section class="card tr-span2"><h2 class="tr-h">Fine-tune a chat model</h2><div class="empty small"><div class="spin"></div></div></section>`;
    const p = o.pick, busy = TR.status && TR.status.running, fits = p.fits || [];
    if (FT.base !== "auto" && !fits.includes(FT.base)) FT.base = "auto";
    const baseOf = (id) => o.bases.find((b) => b.id === id);
    const chosen = baseOf(FT.base === "auto" ? p.base : FT.base);
    const picked = o.sets.filter((x) => FT.sel.includes(x.id));
    const download = (chosen ? chosen.need_gb : 0) + picked.reduce((t, x) => t + x.gb, 0);
    const hasSft = picked.some((x) => x.stage === "sft");
    const stage = (id, title, note) => html`<h3 class="tr-h3 tr-fth">${title}</h3><p class="muted small tr-ftnote">${note}</p>
      <div class="tr-cat">${o.sets.filter((x) => x.stage === id).map((x) => html`<label class="tr-catitem tr-ftset">
        <span class="row"><input type="checkbox" data-ft-set="${x.id}" ${FT.sel.includes(x.id) ? "checked" : ""}><b>${x.name}</b></span>
        <span class="small">${x.what}</span><span class="faint small">${n0(x.rows)} rows, ${gbs(x.gb)}, ${x.licence} licence</span></label>`)}</div>`;
    const accel = p.device === "cuda" ? (p.gpu || "GPU") + ", " + gbs(p.vram_gb) : p.machine ? "CPU only" : "–";
    const status = (r) => !r.finished ? html`<span class="small bad-t">Did not finish</span>`
      : html`<span class="small ${r.stopped_early ? "warn-t" : "good-t"}">${r.stopped_early ? "Stopped early" : "Finished"} ${new Date(r.finished * 1000).toLocaleString()}</span>`;
    return html`<section class="card tr-span2" id="tr-ft"><h2 class="tr-h">Fine-tune a chat model</h2>
      <p class="muted small tr-ftlead">Turns an open base model into a chat assistant in two stages: supervised fine-tuning on example conversations, then preference tuning on pairs of better and worse answers. It trains a LoRA adapter on a single machine, which downloads the base model and datasets itself and keeps the finished adapter.</p>
      <div class="tr-stats">${[["Machine", p.machine || "None available"], ["Accelerator", accel], ["Free disk", p.disk_free_gb == null ? "Unknown" : gbs(p.disk_free_gb)], ["Largest base model", p.base ? baseOf(p.base).name : "None fits"]].map(([a, b]) => html`<div><span>${a}</span><b>${b}</b></div>`)}</div>
      <div class="tr-adv ${p.machine ? "" : "bad"}">${p.why}</div>
      <div class="tr-ftform">
        <label class="small">Base model<select class="input" data-ft="base">
          <option value="auto" ${FT.base === "auto" ? "selected" : ""}>${p.base ? "Recommended: " + baseOf(p.base).name : "Recommended"}</option>
          ${o.bases.map((b) => html`<option value="${b.id}" ${FT.base === b.id ? "selected" : ""} ${fits.includes(b.id) ? "" : "disabled"}>${b.name}: ${gbs(b.need_gb)} download, ${b.vram_gb} GB VRAM${fits.includes(b.id) ? "" : " (too large)"}</option>`)}</select></label>
        <label class="small xp-expert">Training examples<input class="input" type="number" min="1000" max="2000000" step="1000" data-ft="max" value="${FT.max}"></label>
        <label class="small xp-expert">Epochs<input class="input" type="number" min="0.1" max="3" step="0.1" data-ft="epochs" value="${FT.epochs}"></label>
        <label class="small">Model name<input class="input" data-ft="name" placeholder="chat-date-time" value="${FT.name}" maxlength="60" spellcheck="false"></label>
        <label class="small xp-advanced">Context length<input class="input" type="number" min="256" max="32768" step="256" data-ft="context" placeholder="2048" value="${FT.context}"></label>
        <label class="small xp-advanced">Learning rate<input class="input" data-ft="learning_rate" placeholder="2e-4" value="${FT.learning_rate}" inputmode="decimal" spellcheck="false"></label>
        <label class="small xp-advanced">Preference learning rate<input class="input" data-ft="dpo_learning_rate" placeholder="5e-6" value="${FT.dpo_learning_rate}" inputmode="decimal" spellcheck="false"></label>
        <label class="small xp-advanced">LoRA rank<input class="input" type="number" min="1" max="256" data-ft="lora_r" placeholder="16" value="${FT.lora_r}"></label>
        <label class="small xp-advanced">Accumulated batches<input class="input" type="number" min="1" max="256" data-ft="grad_accum" placeholder="16" value="${FT.grad_accum}"></label></div>
      <p class="xp-sum xp-beginner small">It trains on 50,000 examples for one pass, a few hours on one consumer GPU. Pick the conversation sets below, then press Start fine-tune.</p>
      <p class="faint small tr-ftnote xp-advanced">Blank fields use the defaults shown. A higher LoRA rank learns more but needs more memory; a longer context fits longer conversations.</p>
      <p class="faint small tr-ftnote xp-expert">Examples are split evenly across the selected conversation sets. Preference tuning uses a quarter as many pairs. 50,000 examples take a few hours on one consumer GPU.</p>
      ${stage("sft", "Stage 1: Supervised fine-tuning", "Example conversations that teach the model to follow instructions and hold a conversation.")}
      ${stage("dpo", "Stage 2: Preference tuning (DPO)", "Optional. Pairs of better and worse answers to the same prompt, used to refine response quality.")}
      <div class="tr-ftgo">
        <button class="btn primary" data-tr-act="ft-start" ${!p.machine || busy || FT.starting || !picked.length ? "disabled" : ""}>${FT.starting ? "Starting…" : "Start fine-tune"}</button>
        <span class="small ${p.disk_free_gb != null && download > p.disk_free_gb ? "bad-t" : "faint"}">${busy ? "Another training run is in progress. Start this once it finishes."
          : !picked.length ? "Select at least one dataset."
          : p.machine ? (hasSft ? "" : "No conversation set selected: only preference tuning will run. ") + "Downloads about " + gbs(download) + " to " + p.machine + "; cached files are reused on later runs." : ""}</span></div>
      ${o.runs.length ? html`<h3 class="tr-h3">Previous fine-tunes</h3><div class="tr-files">${o.runs.map((r) => html`<div class="tr-file"><b>${r.name}</b><span class="faint small">${(baseOf(r.base) || {}).name || r.base || ""}${r.machine ? " on " + r.machine : ""}</span><span class="spacer"></span>${status(r)}</div>`)}</div>` : ""}</section>`;
  }

  function dataTab() {
    const ov = TR.ov, c = TR.check;
    if (!FT.ov) loadFt();
    return html`<div class="grid tr-grid2">
      ${readyMade()}
      ${fineTune()}
      <section class="card"><h2 class="tr-h">Where to get training data</h2>
        <ul class="tr-list">${DATA_SOURCES.map(([a, b]) => html`<li><b>${a}</b><span>${b}</span></li>`)}</ul>
        <p class="muted small">Only train on text you have the right to use. More is better: under 1 MB the model mostly memorises; 10–500 MB is a good range for this hardware. Clean it: remove headers, navigation text and duplicates.</p></section>
      <section class="card"><h2 class="tr-h">Add your data</h2>
        <label class="tr-drop"><input type="file" multiple accept=".txt,.md,.jsonl,.json" data-tr-act="files"><b>Choose files</b> or drop them here<span class="faint small">.txt, .md, .jsonl or .json — any size, uploaded in pieces</span></label>
        ${TR.upload ? html`<div class="tr-up"><span>${TR.upload.name}</span><span class="tr-progress"><i style="width:${Math.round(TR.upload.frac * 100)}%"></i></span><span>${Math.round(TR.upload.frac * 100)}%</span></div>` : ""}
        <details class="tr-paste"><summary>…or paste text</summary>
          <input class="input" id="tr-paste-name" placeholder="name, e.g. my-notes.txt" value="pasted.txt">
          <textarea class="input" id="tr-paste-text" rows="6" placeholder="Paste text, User:/Assistant: conversations, or JSONL lines"></textarea>
          <button class="btn" data-tr-act="paste">Save as training data</button></details>
        <h3 class="tr-h3">Your files <span class="faint small">tick the ones to train on</span></h3>
        ${!ov ? html`<div class="empty small"><div class="spin"></div></div>` : !ov.datasets.length ? html`<div class="empty small">No training data yet.</div>`
          : html`<div class="tr-files">${ov.datasets.map((d) => html`<div class="tr-file ${c && c.name === d.name ? "on" : ""}"><label class="row"><input type="checkbox" data-tr-sel="${d.name}" ${TR.sel.includes(d.name) ? "checked" : ""}> <b>${d.name}</b></label>
            <span class="faint small">${gb(d.size)}</span><span class="spacer"></span><button class="btn small" data-tr-check="${d.name}">Check</button><button class="btn small danger" data-tr-del="${d.name}">Delete</button></div>`)}</div>`}
        ${TR.sel.length ? html`<button class="btn primary mt" data-tr-tab="train">Train on ${TR.sel.length} file${TR.sel.length > 1 ? "s" : ""} →</button>` : ""}
        ${mergePanel()}</section>
      ${c ? html`<section class="card tr-span2"><h2 class="tr-h">Check: ${c.name}</h2>
        <div class="tr-stats">${[["Format", { text: "plain text", chat: "conversations in text", jsonl: "JSONL", json: "JSON list" }[c.format] || c.format], ["Records", n0(c.records)], ["Skipped", n0(c.skipped)], ["Characters", n0(c.chars)], ["Words", n0(c.words)], ["Tokens (est.)", n0(c.tokens_est)]].map(([a, b]) => html`<div><span>${a}</span><b>${b}</b></div>`)}</div>
        ${c.advice.map(([lvl, t]) => html`<div class="tr-adv ${lvl}">${t}</div>`)}
        ${c.problems.length ? html`<details><summary>${c.problems.length} problem${c.problems.length > 1 ? "s" : ""}</summary><ul class="small">${c.problems.map((p) => html`<li>${p}</li>`)}</ul></details>` : ""}
        ${c.examples && c.examples.length ? html`<h3 class="tr-h3">How each record is converted</h3>${c.examples.map((x) => html`<div class="tr-conv"><pre class="tr-pre">${x.raw}</pre><span class="tr-arrow">→</span>${x.text == null ? html`<div class="tr-adv warn">Skipped: no field it knows (see “How to format it”).</div>` : html`<pre class="tr-pre">${x.text}</pre>`}</div>`)}` : ""}
        <h3 class="tr-h3">What the model will read <span class="faint small">first 2,500 characters, each part labelled</span></h3>
        ${legend(c.chat)}<pre class="tr-pre tr-anno">${annotate(c.preview, c.chat && TR.form && TR.form.assistant_only)}</pre>
        <div class="row wrap mt">${/\.train\.txt$/.test(c.name) ? "" : html`<button class="btn small" data-tr-act="convert">Save it as ${c.name.replace(/\.(txt|md|jsonl|json)$/i, "")}.train.txt</button><span class="faint small">a copy in exactly the format above: open it, edit it, train on it</span>`}</div></section>` : ""}
      ${guide()}
      ${multiparty()}
      ${anatomy()}
      <section class="card tr-span2"><h2 class="tr-h">How to format it</h2>
        <p class="muted small">The format is detected from what's inside the file. Everything chat-shaped becomes <code>User: …</code> / <code>Assistant: …</code> turns, which is what the Chat tab sends the model.</p>
        <div class="tr-formats">${FORMATS.map(([a, b, ex]) => html`<div class="tr-format"><b>${a}</b><span class="muted small">${b}</span><pre class="tr-pre">${ex}</pre></div>`)}</div></section></div>`;
  }

  function readyMade() {
    const cat = (TR.ov && TR.ov.catalog) || [];
    return html`<section class="card tr-span2"><h2 class="tr-h">Ready-made datasets <span class="right faint small">one click: added to your files below</span></h2>
      <div class="tr-cat">${cat.map((d) => { const j = d.job, busy = j && j.state === "downloading";
        return html`<div class="tr-catitem"><div class="row"><b>${d.name}</b><span class="spacer"></span><span class="faint small">${gb(d.size)} · ${d.format}</span></div>
          <p class="small">${d.what}</p><p class="small"><b>Good for:</b> ${d.good_for}</p>
          <p class="faint small">Source: ${d.source} · Licence: ${d.licence}</p>
          ${busy ? html`<div class="tr-up"><span>${d.id === "starter-chat" ? "Writing…" : "Downloading…"}</span><span class="tr-progress"><i style="width:${Math.round(100 * Math.min(1, j.got / Math.max(1, j.total)))}%"></i></span><span>${gb(j.got)}</span></div>`
            : j && j.state === "failed" ? html`<div class="tr-adv bad">${j.error}</div>` : ""}
          <div class="row">${d.have ? html`<span class="good-t small">✓ ${d.file} is in your files</span><button class="btn small" data-tr-check="${d.file}">Check</button>${TR.sel.includes(d.file) ? "" : html`<button class="btn small" data-tr-use="${d.file}">Train on it</button>`}`
            : html`<button class="btn small primary" data-tr-get="${d.id}" ${busy ? "disabled" : ""}>${d.id === "starter-chat" ? "Add it" : "Download"}</button>`}</div></div>`; })}</div>
      <p class="faint small">Mixing is fine: tick several files and they're joined with a blank line between them. A good first run: the starter chat set alone (minutes). A better model: TinyStories + the starter chat set.</p></section>`;
  }
  function guide() {
    const steps = [
      ["Decide what the model should do", "Continue text in a style (stories, your notes, a book) → plain text. Answer like a chatbot → conversations. A model learns only the shape of what it sees: no conversations, no answering."],
      ["Collect text you're allowed to use", "Your own writing, public-domain books, datasets whose licence allows training (the ready-made ones above say theirs). Keep the source and licence next to it."],
      ["Clean it", "Remove what you don't want repeated: menus, cookie notices, page numbers, headers and footers, broken characters, duplicate lines or records. Every character is something the model will try to imitate."],
      ["Put it in one of the formats below", "Plain text needs nothing. For conversations write “User:” and “Assistant:” lines with a blank line between conversations, or one JSON object per line (.jsonl). Most downloaded datasets are already in a format this page reads."],
      ["Keep each example short", "The model sees T tokens at a time (the context, often 128–256 tokens ≈ 450–900 characters) from random places in the text. A conversation longer than that is only ever seen in pieces, so keep each one to a few exchanges."],
      ["Make it big enough", "Rule of thumb: about 20 tokens of text per weight (≈ 70 characters per weight). 1 MB ≈ 280,000 tokens trains a ~15,000-weight model properly; 100 MB ≈ 28 million tokens suits ~1.4 million weights. Less text than that, and a smaller model does better."],
      ["Check it here", "Upload it and press Check: you see the format found, records skipped and why, and exactly what the model will read, labelled."],
      ["Train, then read the validation loss", "If validation stops falling while training loss keeps falling, the model is memorising: add more (or more varied) text rather than more steps."],
    ];
    return html`<section class="card tr-span2"><h2 class="tr-h">Make your own dataset, step by step</h2><ol class="tr-steps">${steps.map(([a, b]) => html`<li><b>${a}.</b> ${b}</li>`)}</ol></section>`;
  }
  // Merge the ticked files into one shuffled .jsonl; a trigger makes a file's style come out only when asked for.
  function mergeFiles() { const ov = TR.ov; return ov ? TR.sel.filter((n) => ov.datasets.some((d) => d.name === n)) : []; }
  function mergeTrigger(n) {
    const v = TR.merge.triggers[n];
    return v != null ? v : /shakespeare/i.test(n) ? "Speak like Shakespeare." : /stor(y|ies)/i.test(n) ? "Tell me a story."
      : /gutenberg|novel|classic/i.test(n) ? "Write like a classic novel." : "";
  }
  function mergePanel() {
    const files = mergeFiles();
    if (files.length < 2) return "";
    return html`<details class="mt"><summary>Merge the ${files.length} ticked files into one</summary>
      <p class="faint small">One <code>.jsonl</code> with every record of those files in a random order, so the 5% held back for validation has some of each. Speaker names come off scripts and plain text is cut at paragraph breaks, exactly as training reads them. Your files aren't changed.</p>
      <p class="faint small"><b>Only in a style when asked:</b> give a file a trigger and every conversation from it starts with those words. The model learns that style only for messages that start with them: type them at the start of your chat message (e.g. “Speak like Shakespeare. How are you?”). Leave it empty for files it should always learn from.</p>
      <p class="faint small">Plain text with a trigger becomes conversations too: a play (like the Complete Works of Shakespeare) becomes each speech answering the one before it, with the names and stage directions taken off, and each sonnet answers “Write me a sonnet.”; anything else, like stories or a novel, becomes one reply per blank-line block (one story, or a paragraph or two) to the trigger itself.</p>
      <div class="tr-scroll"><table class="tr-key"><tr><th>File</th><th>Only in this file's style when a message starts with</th></tr>
        ${files.map((n) => html`<tr><td>${n}</td><td><input class="input" data-tr-merge="${n}" value="${mergeTrigger(n)}" placeholder="(always, no trigger)"></td></tr>`)}</table></div>
      <div class="row wrap mt" style="gap:8px;align-items:center"><label class="tr-field inline"><span>New file</span><input class="input" data-tr-act="merge-name" value="${TR.merge.name}" style="width:180px"></label><span class="faint small">.jsonl</span>
        <button class="btn small primary" data-tr-act="merge">Merge</button></div></details>`;
  }
  async function mergeNow() {
    const files = mergeFiles(), triggers = {};
    files.forEach((n) => { const v = mergeTrigger(n).trim(); if (v) triggers[n] = v; });
    toast("Merging " + files.length + " files…");
    const r = await post("/api/train/merge", { files, name: TR.merge.name, triggers });
    if (!r) return;
    const asked = r.files.filter((f) => f.trigger).map((f) => n0(f.triggered) + " from " + f.file + " start with “" + f.trigger + "”");
    TR.sel = [r.name]; saveSel();
    toast("Made " + r.name + ": " + n0(r.records) + " records from " + files.length + " files" + (asked.length ? "; " + asked.join(", ") : "") + ". Only it is ticked now.");
    await loadOverview(); checkData(r.name);
  }
  function multiparty() {
    const ov = TR.ov, mp = TR.mp, files = ov ? ov.datasets.filter((d) => /\.(txt|md)$/i.test(d.name)) : [];
    return html`<section class="card tr-span2"><h2 class="tr-h">Conversations with more than two people</h2>
      <p class="small">Group chats, plays, Discord or forum threads have many speakers, but the model plays one role: <b>Assistant</b>. So pick <b>one voice for it to learn</b>, and turn everyone else's lines into what it replies to:</p>
      <div class="tr-conv"><pre class="tr-pre">Sam: anyone up?
Alex: yep
Jo: me too, what's up
Sam: game tonight?</pre><span class="tr-arrow">→</span><pre class="tr-pre">${mp.names ? "User: Sam: anyone up?\nAlex: yep\nJo: me too, what's up" : "User: anyone up?\nyep\nme too, what's up"}
Assistant: game tonight?</pre></div>
      <p class="faint small">${mp.names ? "Names kept — only do this for a group chat where who said what matters." : "Names are dropped, so the model learns to reply without ever writing a “Name:” label in front of its own lines."}</p>
      <ol class="tr-steps small">
        <li><b>Choose the speaker</b> whose voice you want: one example per thing they said. (A play: one character; your chats: you.) Several speakers make several datasets; train on one, or on all of them for a model that can be anyone.</li>
        <li><b>Context = the few lines before it.</b> By default the other speakers' names are <b>stripped out</b>, because a model trained on “<i>Name:</i> …” lines learns to blurt a name prefix (“Bene:”, “Pedro:”) in front of its own replies. Dropping them keeps it a clean chatbot. 2–4 lines is plenty: more is cut off by the context window anyway. Tick <b>keep speaker names</b> below only for a group chat where who said what really matters.</li>
        <li><b>Merge one person's consecutive lines</b> into one turn: chats split a thought over several messages.</li>
        <li><b>Clean it:</b> drop system lines (“joined the group”, “&lt;Media omitted&gt;”), stage directions, timestamps; remove or replace phone numbers, addresses and anything private. Only use chats where the people involved would be fine with it.</li>
        <li><b>Don't pair every line with the next one blindly.</b> The next line in a play or group chat is often not an answer to the line before it, and each line then appears twice (once as a question, once as a reply), which doubles the text without adding anything.${ov && ov.datasets.some((d) => /pairs/i.test(d.name)) ? " Your “pairs” file is built that way." : ""} If you want a model that writes whole scenes in a style (not a chatbot), skip this tool and train on the <b>plain text</b> with the names left in (“ROMEO: …”) — then those “<i>Name:</i>” prefixes are the point, and the model learns to write each character.</li></ol>
      <h3 class="tr-h3">Do it for you</h3>
      ${!files.length ? html`<p class="faint small">Add a .txt file with lines like “NAME: what they said” (a script, or a WhatsApp/Signal export) and it appears here.</p>` : html`
      <div class="row wrap"><select class="select" data-tr-act="mp-file"><option value="">Choose a script or chat file…</option>${raw(files.map((d) => '<option' + (mp.file === d.name ? " selected" : "") + ' value="' + esc(d.name) + '">' + esc(d.name) + "</option>").join(""))}</select>
        ${mp.speakers ? (mp.speakers.length ? html`<select class="select" data-tr-act="mp-speaker">${raw(mp.speakers.map((x) => '<option' + (mp.speaker === x.name ? " selected" : "") + ' value="' + esc(x.name) + '">' + esc(x.name) + " (" + x.turns + " turns)</option>").join(""))}</select>
          <label class="tr-field inline"><span>context lines</span><input class="input" type="number" min="1" max="8" value="${mp.context}" data-tr-act="mp-context" style="width:70px"></label>
          <label class="tr-field inline" title="Only for a group chat where who said what matters. Leave off for a clean chatbot."><input type="checkbox" data-tr-act="mp-names" ${mp.names ? "checked" : ""}><span>keep speaker names</span></label>
          <button class="btn primary small" data-tr-act="mp-make">Make chat pairs</button>` : html`<span class="warn-t small">No “NAME: text” lines found in it.</span>`) : ""}</div>`}</section>`;
  }
  function anatomy() {
    const parts = [
      ["ra-mark", "User:", "Role marker", "Starts a person's turn. The trainer finds turns by it: with “learn only the replies” on, every token from here to the next “Assistant:” gets weight 0 in the loss (read, but never graded). The Chat tab writes it in front of your message."],
      ["ra-user", " What is a node?", "The person's message", "Context: the model reads it to predict the reply. Without “learn only the replies” the model also learns to write questions like it."],
      ["ra-sep", "⏎", "New line", "Ends the line. It's a token too: the model learns where lines end."],
      ["ra-mark", "Assistant:", "Role marker", "Starts the reply. The Chat tab ends its prompt with “Assistant:”, so after training, the most likely continuation is a reply. From here the loss weight is 1."],
      ["ra-asst", " A machine in the cluster that runs pods.", "The reply", "What the model learns to write. Every token is a prediction graded by cross-entropy: −ln(probability it gave the real next token)."],
      ["ra-sep", "⏎⏎", "Blank line", "Ends the conversation. Replies stop when the model writes a blank line or a new “User:”, so ending every reply this way teaches it when to stop."],
    ];
    return html`<section class="card tr-span2"><h2 class="tr-h">Anatomy of one training example</h2>
      <pre class="tr-pre tr-anno big">${parts.map(([cls, t]) => raw('<span class="' + cls + '">' + esc(t) + "</span>" + (t === "⏎" ? "\n" : "")))}</pre>
      <div class="tr-scroll">${keyTable(parts.map(([cls, t, name, what]) => ['<span class="' + cls + '">' + esc(t.trim() || t) + "</span>", "<b>" + esc(name) + "</b> — " + esc(what)]))}</div>
      <p class="muted small">Everything above becomes tokens: the tokenizer learns “User”, “:”, “Assistant” and the newlines as pieces like any word, and the model learns what tends to follow each. Plain text has no markers: every token is graded, and the model learns to continue it. JSON files are converted to this layout before training (see “How each record is converted” when you check one).</p></section>`;
  }
  function legend(chat) {
    return chat ? html`<p class="small tr-legend"><span class="ra-mark">role marker</span> <span class="ra-user">person's turn${TR.form && TR.form.assistant_only ? " (read, not graded)" : ""}</span> <span class="ra-asst">reply (learned)</span> <span class="ra-sep">⏎⏎ end of conversation</span></p>`
      : html`<p class="small tr-legend"><span class="ra-asst">text (every token learned)</span> <span class="ra-sep">⏎⏎ blank line</span></p>`;
  }
  function annotate(text, userMuted) {
    let role = "asst", out = "";
    const span = (cls, t) => '<span class="' + cls + '">' + esc(t) + "</span>";
    for (const line of String(text).split("\n")) {
      const m = /^(\s*)(User|Assistant|System):/.exec(line);
      if (m) { role = m[2] === "Assistant" ? "asst" : "user"; out += span("ra-mark", m[1] + m[2] + ":") + span(role === "user" ? "ra-user" : "ra-asst", line.slice(m[0].length)); }
      else if (!line.trim()) { out += span("ra-sep", "⏎"); role = "asst"; }
      else out += span(role === "user" ? "ra-user" : "ra-asst", line);
      out += "\n";
    }
    return raw(out);
  }
  // "Auto-setup to continue": the saved model it would continue, and the data it would train on.
  function autoPick(ov) {
    const ms = ov.models || [], newest = ms.slice().sort((a, b) => (b.saved_at || 0) - (a.saved_at || 0))[0];
    const m = ms.find((x) => x.name === TR.autoResume) || (TR.resume && ms.find((x) => x.name === TR.model)) || newest;
    if (!m) return null;
    const have = new Set((ov.datasets || []).map((d) => d.name)), own = (m.data_files || []).filter((n) => have.has(n));
    return { m, own, files: TR.sel.length ? TR.sel : own };
  }
  function autoContinue(ov) {
    const p = autoPick(ov); if (!p) return "";
    const { m, own, files } = p, gone = (m.data_files || []).filter((n) => !own.includes(n));
    const opt = (x) => '<option value="' + esc(x.name) + '"' + (x.name === m.name ? " selected" : "") + ">" + esc(x.name) + " · " + n0(x.parameters) + " weights, " + n0(x.trained_steps || 0) + " steps"
      + (x.validation_loss != null ? ", loss " + f(x.validation_loss, 3) : "") + "</option>";
    return html`<div class="row wrap tr-autoresume"><label class="tr-field inline"><span>Continue</span><select class="select" data-tr-act="autoresume-pick">${raw((ov.models || []).map(opt).join(""))}</select></label>
        <span class="spacer"></span>
        <button class="btn primary" data-tr-act="autosetup-resume" ${TR.autosetupBusy || !files.length ? "disabled" : ""}>${TR.autosetupBusy === "resume" ? "Setting up…" : "Auto-setup to continue"}</button></div>
      <p class="faint small" style="margin:.4em 0 0">Keeps <b>${m.name}</b>'s shape and tokenizer, then picks the machines, how many more steps fit the time (<i>Auto</i>: until it has read the text fully) and a learning rate from how trained it already is. Keep the best stays on, so it only replaces the saved model if it gets better.
        ${files.length ? html`It trains on ${TR.sel.length ? "the data ticked in step 2" : "the data it was trained on"}: <b>${files.join(", ")}</b>.`
          : html`<span class="warn-t">The files it was trained on${gone.length ? " (" + gone.join(", ") + ")" : ""} aren't in your data any more:</span> <a href="#" data-tr-tab="data">choose some in step 2</a>.`}</p>`;
  }
  function trainTab() {
    const ov = TR.ov; if (!ov) return html`<div class="empty"><div class="spin"></div>Reading this machine's hardware…</div>`;
    const hw = ov.hardware, r = ov.recommend, s = TR.form, run = TR.status ? TR.status.running : ov.running;
    const N = params(+s.vocab_size, +s.context, +s.dim, +s.layers), act = actBytes(+s.batch_size, +s.context, +s.dim, +s.layers, +s.heads, +s.vocab_size), a = +s.grad_accum || 1, fl = 6 * N * s.batch_size * s.context * a;
    const field = (k, label, help, attrs = "") => html`<label class="tr-field"><span>${raw(label)}</span><input class="input" data-tr-set="${k}" value="${s[k]}" ${raw(attrs)}><span class="faint small">${raw(help)}</span></label>`;
    return html`<div class="grid tr-grid2">
      <section class="card tr-span2 tr-autosetup"><div class="row wrap" style="align-items:center;gap:12px">
        <div><h2 class="tr-h" style="margin:0">Auto-setup</h2>
          <p class="faint small" style="margin:.2em 0 0">One click: pick the best machines (each one's GPU and CPU together), get them ready, measure the links between them, and fill in the recommended settings. Then just press Start.</p></div>
        <span class="spacer"></span>
        <button class="btn primary" data-tr-act="autosetup" ${TR.autosetupBusy || !TR.sel.length ? "disabled" : ""}>${TR.autosetupBusy === "new" ? "Setting up…" : "Auto-setup a new model"}</button></div>
        ${!TR.sel.length ? html`<p class="faint small" style="margin:.5em 0 0">Choose some data in <a href="#" data-tr-tab="data">step 2</a> to set up a new model.</p>` : ""}
        ${autoContinue(ov)}</section>
      ${settingsFileCard()}
      ${machinesCard()}
      <section class="card"><h2 class="tr-h">Recommended for ${ov.plan.share.length > 1 ? "these machines" : ov.plan.lead || "this hardware"}</h2>
        ${TR.edited ? html`<p class="tr-adv small xp-expert" style="margin-top:0">Start uses <b>your settings</b> in the Settings card${TR.resume ? "" : html`: a <b>${n0(N)}</b>-weight model`}, about <b>${dur(fl * s.steps / r.speed)}</b>. This card is only a suggestion; <i>Use these settings</i> at its foot switches to it.</p>` : ""}
        <label class="tr-field"><span>How long can it train?</span>
          <div class="row" style="gap:6px;align-items:center">
            <select class="select" data-tr-act="hours">${raw('<option value="auto"' + (isAuto() ? " selected" : "") + ">Auto — until fully trained</option>" + [[0.25, "15 minutes"], [1, "1 hour"], [3, "3 hours"], [8, "overnight (8 h)"], [24, "a day"], [72, "3 days"]].map(([v, l]) => '<option value="' + v + '"' + (!isAuto() && +v === +TR.hours ? " selected" : "") + ">" + l + "</option>").join("") + '<option value="custom"' + (!isAuto() && [0.25, 1, 3, 8, 24, 72].indexOf(+TR.hours) < 0 ? " selected" : "") + ">Custom…</option>")}</select>
            ${isAuto() ? html`<span class="small">≈ <b>${dur(r.seconds)}</b> on ${ov.plan.share.length > 1 ? "these machines" : "this machine"}</span>` : html`
            <input class="input" type="number" min="0.05" max="720" step="0.25" data-tr-act="hours-custom" value="${+TR.hours}" style="width:84px" title="exact hours — for precise time optimisation">
            <span class="faint small">hours exactly</span>`}
          </div></label>
        <p class="small">${TR.sel.length ? html`For <b>${TR.sel.join(", ")}</b>:` : html`<span class="warn-t">No data chosen yet</span> — <a href="#" data-tr-tab="data">choose it in step 2</a>.`} ${r.resume
          ? html`continuing this <b>${n0(r.parameters)}</b>-weight model for <b>${n0(r.steps)}</b> more steps, about <b>${dur(r.seconds)}</b>${r.measured ? "" : " (speed is a guess until it runs)"}. Limited by <b>${r.limit}</b>.`
          : html`a <b>${n0(r.parameters)}</b>-weight model, about <b>${dur(r.seconds)}</b>, using ~${gb(r.memory)}. Limited by <b>${r.limit}</b>.`}</p>
        ${timeNote(ov, r)}
        ${bigger(r)}
        <div class="tr-why xp-expert">${r.why.map((w) => html`<details ${xpIs("advanced") ? "open" : ""}><summary><b>${w.name}</b><span>${w.value}</span></summary><div class="tr-eq small">${w.formula}</div><div class="tr-calc small">${w.numbers}</div><p class="muted small">${w.explain}</p></details>`)}</div>
        <p class="small"><b>Expect:</b> ${r.expect.level}</p>
        <div class="xp-expert">${TR.edited ? html`<button class="btn" data-tr-act="use-rec">Use these settings</button>` : html`<p class="faint small">These are in the settings below.</p>`}</div></section>
      <section class="card tr-span2" id="tr-settings"><h2 class="tr-h">Settings</h2>
        <div class="xp-help xp-beginner"><svg class="icon" aria-hidden="true"><use href="#i-help"/></svg><p>Start uses the recommended settings, worked out from this hardware and the data you chose. Pick a new model or one to continue, then press Start.</p></div>
        <div class="row wrap tr-presets xp-expert">
          <button class="btn small primary" data-tr-act="reset-settings">Config for hardware and training dataset</button>
          <button class="btn small" data-tr-act="save-settings">Save settings preset</button>
          <button class="btn small" data-tr-act="goto-json" title="download, upload or paste these settings as JSON">JSON file ↑</button>
          <label class="tr-field inline"><span>Saved presets</span><select class="select" data-tr-act="preset">
            <option value="">${(ov.presets || []).length ? "— choose a preset —" : "none saved yet"}</option>${raw((ov.presets || []).map((p) => '<option value="' + esc(p.name) + '"' + (TR.preset === p.name ? " selected" : "") + ">" + esc(p.name) + "</option>").join(""))}</select></label>
          ${TR.preset ? html`<button class="btn small danger" data-tr-act="delete-preset">Delete preset</button>` : ""}
          <span class="spacer"></span>
          <span class="small ${!TR.preset && TR.edited && TR.formFrom && !TR.formFrom.endsWith("changed since") ? "good-t" : TR.edited && (!TR.preset || presetChanged()) ? "warn-t" : "faint"}">${TR.preset ? (presetChanged() ? "“" + TR.preset + "”, changed since saved" : "using “" + TR.preset + "”") : TR.edited && TR.formFrom ? "set from " + TR.formFrom : TR.edited ? "your own settings (not saved as a preset)" : "configured for this hardware and data"}</span></div>
        <p class="faint small xp-expert">${TR.edited ? "Recommended would be: " + n0(params(r.settings.vocab_size, r.settings.context, r.settings.dim, r.settings.layers)) + " weights (V " + n0(r.settings.vocab_size) + ", T " + r.settings.context + ", d " + r.settings.dim + ", L " + r.settings.layers + "), " + n0(r.settings.steps) + " steps." : "Worked out from this machine's hardware and the data you ticked (see “Recommended” above for every reason). Change anything; Save keeps it for next time."}</p>
        <div class="tr-form xp-expert">
          ${field("vocab_size", "Vocabulary V", "tokens the BPE tokenizer learns (≥ 256)")}${field("context", "Context T", "tokens it sees at once")}${field("dim", "Width d", "numbers per token; must divide by heads")}
          ${field("layers", "Layers L", "transformer blocks")}${field("heads", "Heads h", "parallel attention lookups")}${field("batch_size", "Batch B", "windows in one batch")}${field("grad_accum", "Accumulate ×", "batches averaged per update (steadier; 1 = off)")}
          ${field("steps", TR.q.on ? "Steps (maximum)" : "Steps", TR.q.on ? "the most it may take; it stops sooner when good enough" : "updates to make")}${field("learning_rate", "Learning rate η", "peak step size (1e-3 is a good start)")}${field("warmup", "Warm-up", "steps to ramp η up from 0")}
          ${field("weight_decay", "Weight decay λ", "AdamW's shrink per step")}${field("eval_every", "Check every", "steps between validation checks")}${field("dropout", "Dropout", "share of values zeroed while training (0–0.5); stops memorising small data")}${field("save_every", "Save every", "steps between checkpoints (0 = only at the end)")}
          <label class="tr-field"><span>Device</span><select class="select" data-tr-set="device">${raw(["auto", "cpu", "cuda", "mps"].map((d) => '<option' + (s.device === d ? " selected" : "") + ">" + d + "</option>").join(""))}</select><span class="faint small">auto: each machine uses its GPU when it has one</span></label>
          <label class="tr-field"><span>Learn only the replies</span><label class="row"><input type="checkbox" data-tr-set="assistant_only" ${s.assistant_only ? "checked" : ""}> on conversations, no loss on User: turns</label><span class="faint small">for chatbots: it learns to answer, not to ask</span></label></div>
        <div class="tr-calc small xp-expert">N = ${n0(N)} weights · training memory ≈ 16·N + activations = ${gb(16 * N)} + ${gb(act)} = <b>${gb(16 * N + act)}</b> · ${f(fl, 3)} FLOPs per step · ≈ <b>${dur(fl * s.steps / r.speed)}</b> at the estimated speed${+s.dim % +s.heads ? html` · <span class="bad-t">width must divide by heads</span>` : ""}${16 * N + act > (hw.gpu && s.device !== "cpu" ? hw.gpu.vram : hw.ram_free) ? html` · <span class="bad-t">more than the free memory!</span>` : ""}</div>
        <div class="row wrap mt">
          <label class="tr-field inline"><span>Model</span><select class="select" data-tr-act="model-pick"><option value="">New model…</option>${raw(ov.models.map((m) => '<option value="' + esc(m.name) + '"' + (TR.resume && TR.model === m.name ? " selected" : "") + ">Continue " + esc(m.name) + "</option>").join(""))}</select></label>
          ${TR.resume ? "" : html`<input class="input" data-tr-act="model-name" placeholder="name (optional)" value="${TR.model}" style="width:180px">`}
          <span class="spacer"></span>
          ${run ? html`${pauseBtn()}<button class="btn danger" data-tr-act="stop" ${TR.status && TR.status.job && TR.status.job.stop ? "disabled" : ""}>${TR.status && TR.status.job && TR.status.job.stop ? "Stopping…" : "Stop and save"}</button>` : html`${pausedOf(TR.resume && TR.model) ? html`<button class="btn primary" data-tr-resume="${TR.model}">Resume from step ${n0(pausedOf(TR.model).step)}</button>` : ""}<button class="btn${pausedOf(TR.resume && TR.model) ? "" : " primary"}" data-tr-act="start" ${ov.plan.lead && TR.sel.length ? "" : "disabled"}>${TR.resume ? "Continue training" : "Start training"}${ov.plan.lead ? " on " + (TR.together !== "fastest" && ov.plan.share.length > 1 ? ov.plan.share.length + " machines" + (TR.together === "race" ? " (parallel)" : "") : ov.plan.lead) : ""}</button>`}</div>
        ${TR.resume ? (() => {
          const cm = (ov.models || []).find((x) => x.name === TR.model) || {}, b = cm.best;
          return html`
          <label class="row small" style="margin:.5em 0 0;gap:.4em;align-items:flex-start"><input type="checkbox" data-tr-act="keep-best" ${TR.keepBest ? "checked" : ""}> <span><b>Keep the best</b> — only replace the saved model if this run beats its validation loss${b && b.validation_loss != null ? " of " + f(b.validation_loss, 4) : cm.validation_loss != null ? " of " + f(cm.validation_loss, 4) : ""}. If continuing doesn't help, the earlier (better) model is kept. Untick to keep the latest weights even if they're worse.</span></label>
          ${cm.paused ? pausedNote(cm.paused) : ""}
          ${b ? html`<p class="faint small">Best parameters saved so far: validation <b>${f(b.validation_loss, 4)}</b>${b.perplexity != null ? " (perplexity " + f(b.perplexity, 3) + ")" : ""}${b.train_loss != null ? " · train " + f(b.train_loss, 4) : ""}${b.total_steps != null ? " · at " + n0(b.total_steps) + " total steps" : ""}.</p>` : ""}
          <p class="faint small">Continuing keeps the saved model's shape and tokenizer (V, T, d, L, h) and AdamW's running averages; the other settings apply. The learning rate is set from this model's own stats — its size and how far it's already trained (near the full peak when it's barely trained, down to about 30% once it's well-trained) — not from the last run's rate, so continuing many times keeps it learning instead of creeping toward zero. You can still edit it.</p>`;
        })() : ""}</section>
      ${stopWhen()}
      <section class="card tr-span2"><h2 class="tr-h">Live <span class="right" id="tr-live-chip"></span></h2><div id="tr-live"></div>
        <div class="tr-charts"><div><h4>Loss (lower is better)</h4><canvas class="tr-cv tall" id="tr-loss"></canvas><p class="faint small"><span class="tr-sw a"></span>training (smoothed) <span class="tr-sw b"></span>validation <span class="tr-sw c"></span>random guess ln V</p></div>
          <div><h4>Learning rate η(t)</h4><canvas class="tr-cv" id="tr-lr"></canvas><p class="faint small" id="tr-lr-note"></p><h4>Gradient norm (before clipping)</h4><canvas class="tr-cv short" id="tr-grad"></canvas></div></div>
        <div id="tr-qlive"></div>
        <details class="mt xp-expert" ${xpIs("advanced") ? "open" : ""}><summary>Training log</summary><pre class="tr-pre tr-log" id="tr-logbox"></pre></details></section>
      ${savedModels()}</div>`;
  }
  // What the chosen time means: Auto's plan, a run cut short by the clock (offer Auto), or one that finishes early on purpose.
  function timeNote(ov, r) {
    const a = ov.auto || {}, H = hoursNum(), where = ov.plan.share.length > 1 ? "these machines" : "this machine";
    const steps = r.resume ? r.steps : r.settings.steps;
    if (isAuto()) {
      if (a.capped) return html`<p class="small tr-timecap warn">Training ${r.resume ? "this model" : "a model"} fully would take more than <b>30 days</b> on ${where}, so Auto plans the longest run allowed (30 days, about <b>${dur(r.seconds)}</b>) and it's still limited by compute. To train fully sooner, add a faster machine (see “How to get a bigger model” below).</p>`;
      return html`<p class="small tr-timecap">Auto: ${r.resume ? "keeps training this model" : html`trains the biggest model ${r.limit === "memory" ? "that fits in memory" : "your text supports"}`} until it has seen your text about 50 times (<b>${n0(steps)}</b> steps) — about <b>${dur(r.seconds)}</b> on ${where}. That's fully trained: past it, more training only memorises the text and scores worse.</p>`;
    }
    if (r.limit === "compute" || r.limit === "your time") {
      if (!a.seconds || a.seconds < 1.2 * r.seconds) return "";
      return html`<p class="small tr-timecap warn">Limited by compute: <b>${dur(H * 3600)}</b> isn't long enough to train ${r.resume ? "this model" : "the model your text deserves"} fully. ${a.capped
        ? html`Even 30 days wouldn't be on ${where}; Auto plans those 30 days${r.resume ? "" : html` (a <b>${n0(a.parameters)}</b>-weight model)`}, or add a faster machine.`
        : html`Training fully takes about <b>${dur(a.seconds)}</b> on ${where}${r.resume ? "" : html` and gives a <b>${n0(a.parameters)}</b>-weight model`}.`}
        <button class="btn small" data-tr-act="hours-auto">Use Auto</button></p>`;
    }
    if (r.resume || !r.seconds || r.seconds >= 0.6 * H * 3600) return "";
    return html`<p class="small tr-timecap">You allowed <b>${dur(H * 3600)}</b>, but this model is fully trained in about <b>${dur(r.seconds)}</b> — ${r.limit === "memory"
      ? "it's the biggest model that fits in memory, and"
      : "it's limited by how much text you have, not by the clock."} After about 50 passes over your text (<b>${n0(steps)}</b> steps) more training only memorises it and scores <i>worse</i>, so the rest of the budget is left unused on purpose. ${r.limit === "memory"
      ? "For a bigger model, add a machine with more memory."
      : html`To make a longer run pay off, <a href="#" data-tr-tab="data">add more text</a>.`}</p>`;
  }
  function bigger(r) {
    const b = r.bigger; if (!b) return "";
    const hl = (t) => (t.auto || (!isAuto() && +t.hours === +TR.hours) ? "hl" : "");
    const when = (t) => hrs(t.hours) + (t.auto ? " (Auto)" : "");
    if (r.resume) return html`<details class="tr-bigger"><summary class="small"><b>How much time buys how many steps</b> <span class="faint">— the model's size is fixed; only the number of extra steps changes</span></summary>
      <p class="faint small">Continuing can't resize the model, so more time just means more steps on the model you have. Each row is timed for this exact model, so the finish time is the real one.</p>
      <div class="tr-scroll"><table class="tr-key"><tr><th>Train for</th><th>Extra steps</th><th>Limited by</th></tr>${b.times.map((t) => html`<tr class="${hl(t)}"><td>${when(t)}</td><td>${n0(t.steps)} steps</td><td class="small faint">${t.limit}</td></tr>`)}</table></div></details>`;
    return html`<details class="tr-bigger" ${r.limit === "compute" ? "open" : ""}><summary class="small"><b>How to get a bigger model</b> ${r.limit === "compute" ? html`<span class="warn-t">— limited by compute: time × speed</span>` : r.limit === "data" ? html`<span class="faint">— limited by your text: add more</span>` : html`<span class="faint">— limited by memory</span>`}</summary>
      <p class="faint small">A model can only learn as much as the arithmetic it gets: weights ≈ √(speed × time ÷ 120). Once a model that size would read your text more than 50 times, the extra time goes into a bigger model instead (weights ≈ speed × time ÷ (300 × tokens)), until it reaches 10 weights per token of text — then it's limited by your text and Auto stops there. Past the compute line, a bigger model would stay half-trained and do worse.</p>
      <div class="tr-scroll"><table class="tr-key"><tr><th>Train for</th><th>Model</th><th>Limited by</th></tr>${b.times.map((t) => html`<tr class="${hl(t)}"><td>${when(t)}</td><td>${n0(t.parameters)} weights</td><td class="small faint">${t.limit}</td></tr>`)}</table></div>
      ${b.faster.map((m) => html`<div class="tr-adv ${m.usable ? "ok" : "warn"} small"><b>${m.name}</b>${m.gpu ? " (" + m.gpu + ")" : ""} is ~${f(m.speed / (r.speed || 1), 2)}× faster: in ${hrs(hoursNum())} it could train <b>${n0(m.parameters)} weights</b>${m.usable ? " — tick it under “Where it trains”." : html` — but it's ${m.reason}. Get it back online (check its kubelet, cable and power: <code>sudo k3s kubectl describe node ${m.name}</code>) and it's picked automatically.`}</div>`)}</details>`;
  }
  function stopWhen() {
    const q = TR.q, ps = qPrompts();
    return html`<section class="card tr-span2 xp-expert"><h2 class="tr-h">Stop when</h2>
      <div class="seg"><button class="${q.on ? "" : "on"}" data-tr-act="q-off">after the steps above</button><button class="${q.on ? "on" : ""}" data-tr-act="q-on">it's good enough</button></div>
      ${!q.on ? html`<p class="faint small">Trains for exactly the steps set above.</p>` : html`
      <p class="small">At every validation check it asks the model these prompts (temperature 0.3) and grades each reply: <b>it passes if the reply contains any of the expected words</b>. Training stops as soon as ${q.target_loss !== "" ? "the pass rate and the target loss are both reached" : "enough pass"}, or when validation hasn't improved for ${q.give_up} checks in a row (then it tells you what's missing). The steps above become the <b>maximum</b>, so set them high.</p>
      <div class="row wrap"><label class="tr-field inline"><span>Prompts</span><select class="select" data-tr-act="q-preset">${raw(Object.entries(Q_PRESETS).map(([k, v]) => '<option value="' + k + '"' + (q.preset === k ? " selected" : "") + ">" + esc(v.label) + "</option>").join(""))}</select></label>
        ${q.preset === "data" ? html`<label class="tr-field inline"><span>how many</span><input class="input" type="number" min="20" max="100" data-tr-act="q-count" value="${q.count}" style="width:70px"></label>
          <label class="tr-field inline"><span>from</span><select class="select" data-tr-act="q-heldout"><option value="0" ${q.held_out ? "" : "selected"}>the training text</option><option value="1" ${q.held_out ? "selected" : ""}>the held-out 5% (never trained on)</option></select></label>
          <label class="tr-field inline"><span>a reply is correct when it has</span><select class="select" data-tr-act="q-match"><option value="exact" ${q.match === "exact" ? "selected" : ""}>the same words</option><option value="close" ${q.match === "close" ? "selected" : ""}>80%+ of the same words</option></select></label>
          <button class="btn small primary" data-tr-act="q-sample">${ps.length ? "Pick new samples" : "Pick samples"}</button>` : ""}</div>
      ${q.preset === "data" ? html`<p class="faint small">Each check asks the model what the person said and compares its reply (its most likely words, no randomness) with the reply in your data. ${q.held_out ? "Held-out exchanges were never trained on, so passing them means it learned the patterns, not the lines: much harder." : "These are lines it trains on: getting them all right means it has learned (memorised) them. To test real understanding, pick from the held-out 5% instead."}</p>` : ""}
      <div class="tr-scroll"><table class="tr-key tr-qtable"><tr><th>Test prompt (what you'd type in Chat)</th><th>${q.preset === "data" ? "Correct reply (from your data)" : "Pass if the reply contains any of"}</th><th></th></tr>
        ${ps.map((p, i) => html`<tr><td><input class="input" data-tr-q="${i}" data-k="prompt" value="${p.prompt}" placeholder="e.g. What is a node?"></td><td>${p.answer != null ? html`<input class="input" data-tr-q="${i}" data-k="answer" value="${p.answer}" placeholder="the reply it must give">` : html`<input class="input" data-tr-q="${i}" data-k="expect" value="${p.expect}" placeholder="words, comma separated (empty: just show it)">`}</td><td><button class="btn small" data-tr-qdel="${i}" aria-label="remove">✕</button></td></tr>`)}</table></div>
      <div class="row wrap mt"><button class="btn small" data-tr-act="q-add">Add a prompt</button><span class="spacer"></span>
        <label class="tr-field inline"><span>pass when</span><select class="select" data-tr-act="q-pass">${raw([[1, "all pass"], [0.8, "80% pass"], [0.6, "60% pass"], [0.5, "half pass"]].map(([v, l]) => '<option value="' + v + '"' + (+q.pass === v ? " selected" : "") + ">" + l + "</option>").join(""))}</select></label>
        <label class="tr-field inline"><span>and validation loss ≤</span><input class="input" data-tr-act="q-target" value="${q.target_loss}" placeholder="optional" style="width:90px"></label>
        <label class="tr-field inline"><span>give up after</span><input class="input" type="number" min="3" max="100" data-tr-act="q-giveup" value="${q.give_up}" style="width:70px"><span class="faint small">checks with no progress</span></label></div>
      <p class="faint small">Expected words test <i>what</i> it says, not how well: pick words a good reply must contain (“19”, “Saturday”) or that mark the style you want (“thou”). The check runs every “Check every” steps, so set that to a few hundred.</p>`}</section>`;
  }
  function raceLive(st) {
    const j = st.job || {}; if (j.mode !== "race") return "";
    if (!j.results) return html`<p class="small">Parallel runs: ${(j.machines || []).join(", ")} each train their own copy at the same time. The chart shows ${j.lead}; the others' lines are in the log, marked [name].</p>`;
    return html`<h4>Parallel runs result</h4><div class="tr-scroll"><table class="tr-key"><tr><th>Machine</th><th>Best validation loss</th><th>Steps</th><th></th></tr>
      ${j.results.map((r) => html`<tr class="${r.winner ? "hl" : ""}"><td><b>${r.machine}</b></td><td>${f(r.validation_loss, 4)}</td><td>${n0(r.steps)}</td><td>${r.winner ? html`<span class="good-t">kept</span>` : ""}</td></tr>`)}</table></div>`;
  }
  function qualityLive(st) {
    const ql = st.quality_last; if (!st.job.until_good && !ql) return "";
    const sc = (st.quality || []).filter((x) => x.score != null);
    return html`<div class="tr-quality"><h4>Test replies${ql ? " at step " + n0(ql.step) : ""}${ql && ql.score != null ? html` · <b>${f(ql.score * 100, 3)}% pass</b>` : ""}</h4>
      ${st.verdict ? html`<div class="tr-adv ${/^Good/.test(st.verdict) ? "good" : "warn"}">${st.verdict}</div>` : ""}
      ${ql ? html`<div class="tr-scroll"><table class="tr-key"><tr><th></th><th>Prompt</th><th>Reply</th><th>Wanted</th></tr>${ql.results.map((r) => html`<tr><td>${r.ok == null ? "·" : r.ok ? html`<span class="good-t">✓</span>` : html`<span class="bad-t">✗</span>`}</td><td class="small">${r.prompt}</td><td class="small"><i>${r.reply || "(nothing)"}</i></td><td class="small faint">${r.answer != null ? html`${r.answer}${r.similarity != null ? html` <b>(${f(r.similarity * 100, 3)}% same words)</b>` : ""}` : (r.expect || []).join(", ")}</td></tr>`)}</table></div>` : html`<p class="faint small">The first check runs at the first validation.</p>`}
      ${sc.length > 1 ? html`<canvas class="tr-cv short" id="tr-qchart"></canvas>` : ""}</div>`;
  }
  function machinesCard() {
    const ov = TR.ov, p = ov.plan, inPlan = new Set(TR.together !== "fastest" ? p.share : p.share.slice(0, 1));
    const stateText = (w) => ({ off: "off", starting: "starting", "checking PyTorch": "checking PyTorch", "installing PyTorch": "installing PyTorch", ready: "ready", failed: "can't train" })[w.state] || w.state;
    const lead = ov.machines.find((m) => m.name === p.lead);
    return html`<section class="card"><h2 class="tr-h">Where it trains <span class="right faint small">${ov.mode === "cluster" ? "your cluster, fastest first" : "no cluster here: this machine"}</span></h2>
      ${!p.lead ? html`<div class="tr-adv bad">${p.notes[0]}</div>` : ""}
      <div class="tr-scroll"><table class="tr-key tr-machines"><tr><th></th><th>Machine</th><th>Hardware</th><th>Speed</th><th title="round-trip time and bandwidth from the dashboard to this machine">Link</th><th>Trainer</th></tr>
      ${ov.machines.map((m) => html`<tr class="${inPlan.has(m.name) ? "hl" : ""} ${m.usable ? "" : "off"} ${m.variant ? "tr-variant" : ""}">
        <td>${m.variant ? html`<span class="faint" title="trains alongside ${m.parent}" aria-hidden="true">↳</span>` : ov.mode === "cluster" ? html`<input type="checkbox" data-tr-machine="${m.name}" ${TR.machines.length ? (TR.machines.includes(m.name) ? "checked" : "") : (p.share.includes(m.name) ? "checked" : "")} ${m.usable ? "" : "disabled"} aria-label="use ${m.name}">` : ""}</td>
        <td><b>${m.name}</b>${m.name === p.lead ? html` <span class="chip small">fastest</span>` : ""}${m.variant ? html` <span class="chip small">same machine</span>` : ""}</td>
        <td class="small">${m.gpu ? m.gpu.name + " · " + gb(m.gpu.vram) : n0(m.cores) + " CPU cores"} · ${gb(m.ram_total)} RAM</td>
        <td class="small">${m.usable ? "~" + f(m.speed / 1e9, 3) + " GFLOP/s" + (m.measured ? " (measured)" : " (estimate)") : "–"}</td>
        <td class="small">${m.variant ? "same machine" : m.link && m.link.rtt_ms != null ? f(m.link.rtt_ms, 3) + " ms" + (m.link.mbit ? " · " + f(m.link.mbit, 3) + " Mb/s" : "") : "–"}</td>
        <td class="small">${m.usable ? html`<span class="${m.worker.state === "ready" ? "good-t" : m.worker.state === "failed" ? "bad-t" : ""}">${stateText(m.worker)}</span>${m.worker.state !== "ready" && m.worker.detail ? html`<div class="faint">${m.worker.detail}</div>` : ""}` : html`<span class="faint">${m.reason}</span>`}</td></tr>`)}</table></div>
      ${ov.mode === "cluster" && ov.machines.some((m) => m.gpu && !m.variant) ? html`<label class="tr-both small"><input type="checkbox" data-tr-both ${TR.both ? "checked" : ""}> Also use each GPU machine's CPU at the same time — a second trainer on the same machine, so its idle cores help too (no network cost between the two).</label>` : ""}
      ${lead && /starting|installing|checking/.test(lead.worker.state) ? html`<div class="tr-adv ok">Getting <b>${lead.name}</b> ready: PyTorch installs itself there the first time (${lead.gpu ? "about 3 GB for the GPU version" : "about 200 MB"}), then stays. You can start training now: it begins as soon as it's ready.</div>
        ${lead.worker.log.length ? html`<details><summary class="small">Install progress</summary><pre class="tr-pre tr-log">${lead.worker.log.join("\n")}</pre></details>` : ""}` : ""}
      ${p.share.length > 1 ? html`<h3 class="tr-h3">How ${p.share.join(" + ")} work together</h3>
        <div class="seg tr-together">${[["share", "Share one model"], ["race", "Parallel runs"], ["fastest", "Fastest only"]].map(([k, l]) => html`<button class="${TR.together === k ? "on" : ""}" data-tr-together="${k}">${l}</button>`)}</div>
        <p class="faint small">${TR.together === "share" ? "One model, trained faster: each machine trains a copy for ~2 minutes, the copies' weights are averaged, repeat (~" + f(p.speed / 1e9, 3) + " GFLOP/s together)."
          : TR.together === "race" ? "Parallel runs: each machine trains the whole model on its own in parallel, with a different random seed (and so different random windows of text). When " + p.lead + " finishes, the others stop where they are; the copy with the lowest validation loss is saved. Different seeds really do end at different losses — running several in parallel picks the luckiest."
          : "Only " + p.lead + " trains; the others stay idle."}</p>` : ov.mode === "cluster" ? html`<p class="faint small">Tick more machines to share one model between them or run copies in parallel.</p>` : ""}
      ${p.notes.filter((n) => p.lead).map((n) => html`<p class="faint small">${n}</p>`)}
      <p class="faint small">Training runs on ${ov.mode === "cluster" ? "the chosen nodes, each in a pod (namespace nodeyard-train)" : "this machine, in a separate worker process"}; models are copied back here. The lesson “Training on several machines” explains how sharing works.</p></section>`;
  }
  // Pause: a one-machine run saves its exact state (weights, AdamW, step, learning-rate schedule) on that machine and
  // stops; Resume starts the same job there and carries on from that step. Runs across machines can only Stop and save.
  function pausedOf(name) {
    const m = name && TR.ov ? (TR.ov.models || []).find((x) => x.name === name) : null;
    return m && m.paused ? m.paused : null;
  }
  function pauseBtn() {
    const j = (TR.status && TR.status.job) || {};
    if (j.mode && j.mode !== "single")
      return html`<span class="faint small">Pause needs a one-machine run</span><button class="btn" disabled title="Pause works when one machine trains. This run uses ${(j.machines || []).length} machines: use Stop and save.">Pause</button>`;
    const pausing = j.pause && !j.stop;
    return html`<button class="btn" data-tr-act="pause" title="Save the exact state on ${j.lead || "the machine"} and stop. Resume carries on from this step with the same settings." ${pausing || j.stop || !j.wjob ? "disabled" : ""}>${pausing ? "Pausing…" : "Pause"}</button>`;
  }
  function pausedNote(p) {
    return html`<p class="small tr-paused"><b>Paused</b> at step ${n0(p.step)} of ${n0(p.steps)} (total training step ${n0(p.total_step)}) on <b>${p.machine}</b>${p.at ? ", " + new Date(p.at * 1000).toLocaleString() : ""}.
      <b>Resume</b> carries on from exactly there with the same settings (the saved state stays on ${p.machine}). <b>Continue training</b> uses the settings above instead and drops the paused run.</p>`;
  }
  function savedModels() {
    const ms = TR.ov ? TR.ov.models : [];
    return html`<section class="card tr-span2"><h2 class="tr-h">Saved models</h2>${!ms.length ? html`<div class="empty small">None yet: train one above.</div>` :
      html`<div class="tr-scroll"><table class="tr-key"><tr><th>Name</th><th>Weights</th><th>Shape</th><th>Steps</th><th>Validation loss</th><th>Trained on</th><th></th></tr>
      ${ms.map((m) => html`<tr><td><b>${m.name}</b></td><td>${n0(m.parameters)}</td><td>V ${n0(m.vocabulary)} · T ${m.context} · d ${m.width} · L ${m.layers} · h ${m.heads}</td><td>${n0(m.trained_steps)}${m.paused ? html` <span class="chip small" title="paused on ${m.paused.machine}">paused at ${n0(m.paused.step)}/${n0(m.paused.steps)}</span>` : ""}</td>
        <td>${f(m.validation_loss, 4)}${m.validation_loss ? html` <span class="faint">(perplexity ${f(Math.exp(m.validation_loss), 3)})</span>` : ""}</td><td class="small">${(m.data_files || []).join(", ")}</td>
        <td class="row">${m.paused ? html`<button class="btn small primary" data-tr-resume="${m.name}" ${(TR.status ? TR.status.running : TR.ov.running) ? "disabled" : ""}>Resume</button>` : ""}<button class="btn small" data-tr-chatwith="${m.name}">Chat</button><button class="btn small" data-tr-inspect="${m.name}">Inspect</button><button class="btn small danger" data-tr-delmodel="${m.name}">Delete</button></td></tr>`)}</table></div>`}</section>`;
  }

  // The failed run's output shows the Kubernetes control plane (API server on :6443) was
  // unreachable — the usual "restart the cluster" case, not a training/data problem.
  function controlPlaneDown() {
    const t = (TR.lines || []).join("\n");
    return /\b6443\b/.test(t) && /refus|unexpected eof|i\/o timeout|no route to host|could not reach|none of the machines could start/i.test(t);
  }
  // Shown under a failed run only when the control plane was down: a one-click restart that
  // reuses the header Fix modal's proven "restart-cluster" recovery (runs here on the server,
  // so it works even while the API server is unreachable).
  function fixPanel(st) {
    if (!st || st.running || !st.job || !st.job.code) return "";   // only a real failure (non-zero exit)
    if (!controlPlaneDown()) return "";
    return html`<div class="tr-fix"><p><b>The cluster's control plane was down</b>, so none of the machines could start — the Kubernetes API server (<code>127.0.0.1:6443</code>) refused the connection. This is usually <b>debian-1</b> (it runs the control plane and the split model) dropping out after it's been under load.</p>
      <p class="small">The fix restarts k3s and the nodeyard services on every reachable node — workers first, then this server — to re-register the cluster. It runs here on the server, so it works even while the API server is unreachable. Containers keep running; the cluster is briefly offline, then you can press <b>Start</b> again.</p>
      <div class="row"><button class="btn primary" data-tr-act="fix-cluster">Restart the cluster &amp; fix this</button></div></div>`;
  }
  function paintLive() {
    if (TR.tab !== "train") return;
    const st = TR.status, live = $("#tr-live"); if (!live) return;
    const chip = $("#tr-live-chip");
    if (!st || !st.job || !st.job.model) { setHTML(live, html`<div class="empty small">Nothing has trained yet. Choose data, check the settings, press Start.</div>`); drawLive(); return; }
    const last = st.last || {}, j = st.job, val = st.val.length ? st.val[st.val.length - 1].loss : null, V0 = +(j.settings || {}).vocab_size || 2048;
    const total = +j.steps || 0, frac = total && last.step ? Math.min(1, (last.step - (+(j.base_steps || 0))) / total) : last.of ? last.local / last.of : 0;
    const eta = last.sps && total ? Math.max(0, total * (1 - frac)) / last.sps : last.sps ? (last.of - last.local) / last.sps : null;
    const where = (j.machines || []).join(" + "), rounds = j.mode === "shared" && j.rounds ? " · round " + j.round + " of " + j.rounds : j.mode === "race" ? " · parallel" : "";
    if (chip) setHTML(chip, st.running ? html`<span class="chip good"><i class="dot good"></i>${j.phase && j.phase !== "training" ? j.phase : "training"} ${j.model}${where ? " on " + where : ""}${rounds}</span>` : html`<span class="chip">${j.paused && j.code === 0 ? "paused" : j.code === 0 ? "finished" : j.code == null ? "stopped" : "failed (exit " + j.code + ")"} · ${j.model}</span>`);
    const mt = st.metrics || {}, lph = mt.loss_per_hour;
    setHTML(live, html`<div class="tr-progress big"><i style="width:${(frac * 100).toFixed(1)}%"></i></div>
      <div class="tr-stats">${[["Step", last.local ? (total ? n0(Math.round(frac * total)) + " / " + n0(total) : n0(last.local) + " / " + n0(last.of)) : j.phase || "starting…"], ["Time left", st.running && eta != null ? dur(eta) : "–"], ["Training loss", f(last.loss, 4)], ["Avg loss (recent)", mt.avg_loss != null ? f(mt.avg_loss, 4) : "–"], ["Validation loss", f(val, 4)],
        ["Perplexity e^ℒ", val != null ? f(Math.exp(val), 4) : "–"], ["Loss ↓ in last hour", lph == null ? "–" : (lph >= 0 ? "−" : "+") + f(Math.abs(lph), 3) + (mt.extrapolated ? " (est)" : "")], ["Learning rate", f(last.lr, 3)], ["Speed", last.tps ? n0(last.tps) + " tokens/s" : "–"], ["Total steps", n0(last.step)]].map(([a, b]) => html`<div><span>${a}</span><b>${b}</b></div>`)}</div>
      ${val != null ? html`<p class="small">Right now the model is about as unsure as picking among <b>${f(Math.exp(val), 3)}</b> equally likely tokens for each next token (a random guess would be ${n0(V0)}: ln ${n0(V0)} = ${f(Math.log(V0), 4)}). ${st.val.length > 2 && st.val[st.val.length - 1].loss > Math.min(...st.val.map((v) => v.loss)) * 1.02 ? "Validation is rising above its best: the model is starting to memorise; more steps won't help much." : ""}</p>` : ""}${fixPanel(st)}`);
    const lp = lrPlan(st), lrn = $("#tr-lr-note");
    if (lrn) setHTML(lrn, lp ? html`Now <b>${f(lp.now, 3)}</b>, ${f(100 * lp.now / lp.peak, 3)}% of the peak (${f(lp.peak, 3)}). The dashed line is the whole plan: a cosine over all ${n0(lp.total)} steps, and this run is ${f(100 * lp.through, 2)}% of the way along${lp.through < 0.1 ? html`, so it has <b>barely started to fall</b>` : ""}. It is 55% of the peak halfway (step ${n0(lp.mid)}) and ${f(lp.peak * 0.1, 3)} at the end. Validation not improving for 4 checks in a row also cuts the peak${j.lr_cuts ? html` (cut <b>${j.lr_cuts}</b> time${j.lr_cuts === 1 ? "" : "s"} so far)` : j.mode === "shared" ? " (no cuts so far)" : ""}.` : "");
    const qbox = $("#tr-qlive"); if (qbox) setHTML(qbox, html`${raceLive(st)}${qualityLive(st)}`);
    const box = $("#tr-logbox"); if (box) { const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 8; box.textContent = TR.lines.slice(-400).join("\n"); if (atEnd) box.scrollTop = box.scrollHeight; }
    drawLive();
  }
  // The learning-rate plan of the whole job (the trainer's warm-up + cosine to 10% of the peak), at the current
  // peak: in a long job the rate falls so slowly at first that the live line looks flat. Shared training warms up
  // in round 0 only (none when continuing) and spreads one cosine over every round.
  function lrPlan(st) {
    const j = st && st.job, last = (st && st.last) || {}; if (!j || !(+j.steps > 0) || !(last.lr > 0)) return null;
    const total = +j.steps, base = +(j.base_steps || 0);
    const w = j.mode === "shared" ? (j.resume ? 0 : Math.max(10, Math.min(+j.warmup || 10, Math.floor(total / 3)))) : Math.min(+j.warmup || 0, total);
    const shape = (s) => s <= w && w > 0 ? s / w : 0.1 + 0.45 * (1 + Math.cos(Math.PI * Math.min(1, (s - w) / Math.max(1, total - w))));
    const at = Math.max(0, Math.min(total, (+last.step || base) - base)), k = shape(at);
    const peak = at > w && k > 0 ? last.lr / k : +j.lr_peak || +(j.settings || {}).learning_rate || last.lr;
    const pts = []; for (let i = 0; i <= 160; i++) { const s = total * i / 160; pts.push([base + s, peak * shape(s)]); }
    return { pts, peak, now: last.lr, total, through: at / total, mid: Math.round(base + w + (total - w) / 2) };
  }
  function drawLive() {
    const st = TR.status; const tr = st ? st.train : [], vl = st ? st.val : [];
    let e = null; const sm = tr.map((p) => { e = e == null ? p.loss : e * 0.6 + p.loss * 0.4; return [p.step, e]; });
    const V0 = st && st.job && st.job.settings ? +st.job.settings.vocab_size || 2048 : +curSet().vocab_size;
    const xs = tr.map((p) => p.step);
    chart($("#tr-loss"), [{ pts: tr.map((p) => [p.step, p.loss]), color: cssv("--accent", "#7c8cff"), alpha: 0.35, width: 1 }, { pts: sm, color: cssv("--accent", "#7c8cff"), width: 2 },
      { pts: vl.map((p) => [p.step, p.loss]), color: cssv("--good", "#3d9"), width: 2, dots: true }, { pts: xs.length ? [[xs[0], Math.log(V0)], [xs[xs.length - 1], Math.log(V0)]] : [], color: cssv("--faint", "#888"), dash: [4, 4], width: 1 }],
      { empty: "The loss appears here once training starts.", xlabel: "step" });
    const lp = tr.length ? lrPlan(st) : null;
    chart($("#tr-lr"), [{ pts: lp ? lp.pts : [], color: cssv("--faint", "#888"), dash: [4, 4], width: 1 }, { pts: tr.map((p) => [p.step, p.lr]), color: cssv("--accent2", "#2de") }], { y0: 0, empty: "–" });
    const qs = st ? (st.quality || []).filter((x) => x.score != null) : [];
    if ($("#tr-qchart")) chart($("#tr-qchart"), [{ pts: qs.map((x) => [x.step, x.score * 100]), color: cssv("--good", "#3d9"), dots: true }], { y0: 0, xlabel: "step · % of test prompts passing" });
    chart($("#tr-grad"), [{ pts: (st ? st.grad : []).map((p) => [p.step != null ? p.step : p.local, p.norm]), color: cssv("--warn", "#fb2"), dots: st ? st.grad.length < 150 : false }], { y0: 0, empty: "–" });
  }

  function workerNote(what) {
    const ov = TR.ov; if (!ov || !ov.machines.length) return "";
    if (ov.machines.some((m) => m.usable && m.worker.state === "ready")) return "";
    const lead = ov.machines.find((m) => m.name === ov.plan.lead);
    if (!lead) return html`<div class="tr-adv bad">${ov.plan.notes[0]}</div>`;
    return html`<div class="tr-adv ok">${what} runs on <b>${lead.name}</b>, which is ${lead.worker.state === "failed" ? "unable to: " + lead.worker.detail : "getting ready (PyTorch installs itself the first time; " + (lead.worker.detail || "starting") + ")"}.</div>`;
  }
  function insideTab() {
    const mode = store.get("train.inside", "network");
    const seg = [["network", "Your model's network"], ["every", "Every number"], ["summary", "Summary + one training step"]];
    return html`${workerNote("This")}<div class="seg tr-inside-mode">${seg.map(([id, label]) => html`<button class="${mode === id ? "on" : ""}" data-tr-act="inside-${id}">${label}</button>`)}</div>
      ${mode === "network" ? insideNetwork() : mode === "every" ? everyNumber() : insideSummary()}`;
  }
  function insideNetwork() {                       // the neuron-by-neuron view of one of your trained models
    const ov = TR.ov, ms = ov ? ov.models : [], s = L.net;
    if (!ov) return html`<section class="card"><p class="small"><span class="spin"></span> Loading your models…</p></section>`;
    if (!ms.length) return html`<section class="card"><div class="empty"><b>No trained model yet</b>Train one in step 3 and its network appears here: its real tokenizer, every neuron and every weight.<div class="mt"><button class="btn primary" data-tr-tab="train">Go to training</button></div></div></section>`;
    if (s.src && !ms.some((m) => m.name === s.src)) s.src = "";
    const opt = (m) => '<option value="' + esc(m.name) + '"' + (s.src === m.name ? " selected" : "") + ">" + esc(m.name) + " · " + n0(m.parameters) + " weights" + (m.trained_steps ? ", " + n0(m.trained_steps) + " steps" : "") + "</option>";
    return html`<section class="card"><h2 class="tr-h">Your model's network, neuron by neuron</h2>
      <div class="row wrap nn-pick"><label class="tr-field inline"><span>Model</span><select class="select" data-tr-act="net-src"><option value="">Choose one of your models…</option>${raw(ms.map(opt).join(""))}</select></label>
        <span class="faint small">Its real tokenizer, every neuron of every layer, its exact weights and the exact calculation each neuron does.</span></div>
      ${s.src ? netModelView(true) : html`<p class="small">Choose a model above. It runs your text through it, then draws its whole network, every neuron with its bias and its weights, and you can click any one for the calculation it does.</p>`}</section>`;
  }
  function insideSummary() {
    const ov = TR.ov, ms = ov ? ov.models : [], x = TR.explain;
    return html`<section class="card"><h2 class="tr-h">Inside the model: every value of one real step</h2>
      <p class="small">This runs your text through a saved model <b>by hand</b> — each matrix multiply written out — and checks the result against PyTorch. Then it runs the backward pass and one AdamW update. These are the actual numbers training uses. (Vectors show the first ${x ? x.show_dims : 8} of d numbers; statistics cover all of them.)</p>
      <div class="row wrap"><select class="select" data-tr-act="ex-model"><option value="">A tiny untrained model (no training needed)</option>${raw(ms.map((m) => '<option value="' + esc(m.name) + '"' + (TR.exModel === m.name ? " selected" : "") + ">" + esc(m.name) + "</option>").join(""))}</select>
        <input class="input grow" data-tr-act="ex-prompt" value="${TR.exPrompt}" placeholder="Text to run through the model">
        <button class="btn primary" data-tr-act="explain" ${TR.exBusy ? "disabled" : ""}>${TR.exBusy ? "Working…" : "Run it"}</button></div></section>
      ${x ? explainView(x) : ""}`;
  }
  function explainView(x) {
    const toks = x.tokens.map((t) => vis(t.text)), c = x.config, hd = x.head_dim;
    return html`<section class="card"><h2 class="tr-h">1 · Tokens</h2><div class="tr-toks">${x.tokens.map((t) => html`<span class="tr-tok"><b>${vis(t.text)}</b><small>#${t.id}</small></span>`)}</div>
        <p class="faint small">${x.trained ? "Your model" : "Untrained demo model"}: V ${n0(c.vocabulary)} · T ${c.context} · d ${c.width} · L ${c.layers} · h ${c.heads} (head size ${hd})${c.trained_steps ? " · trained " + n0(c.trained_steps) + " steps" : ""}.</p></section>
      <section class="card"><h2 class="tr-h">2 · Embeddings: x<sub>t</sub> = E[token] + P[t]</h2><div class="tr-scroll"><table class="tr-key"><tr><th>t</th><th>token</th><th>E[token]</th><th>P[t]</th><th>x<sub>t</sub></th></tr>
        ${x.tokens.map((t, i) => html`<tr><td>${i}</td><td><code>${toks[i]}</code></td><td>${vec(x.embedding.token_rows[i])}</td><td>${vec(x.embedding.position_rows[i])}</td><td>${vec(x.embedding.sum_rows[i])}</td></tr>`)}</table></div>
        <p class="faint small">E is ${x.embedding.token_matrix_shape.join(" × ")}, P is ${x.embedding.position_matrix_shape.join(" × ")}.</p></section>
      ${x.layers.map((ly) => html`<section class="card"><h2 class="tr-h">3 · Block ${ly.index + 1} of ${c.layers}</h2>
        <h4>Layer norm 1 (last token “${toks[toks.length - 1]}”)</h4>
        <div class="tr-calc small">μ per token: ${ly.norm1.mean.map((v) => f(v, 3)).join(", ")}<br>σ² per token: ${ly.norm1.variance.map((v) => f(v, 3)).join(", ")}<br>(x − μ)/√(σ² + ${ly.norm1.eps}) = ${vec(ly.norm1.normalized_last)}<br>γ = ${vec(ly.norm1.gamma)} β = ${vec(ly.norm1.beta)}<br>output = ${vec(ly.norm1.out_last)}</div>
        ${ly.attention.heads.map((hh, hi) => html`<h4>Attention head ${hi + 1}: scores (QKᵀ × ${ly.attention.scale}) and weights (softmax)</h4>
          <div class="tr-two"><div class="tr-scroll">${heat(hh.scores, { rows: toks, cols: toks })}</div><div class="tr-scroll">${heat(hh.weights, { rows: toks, cols: toks })}</div></div>
          <details><summary class="small">Q, K, V vectors for every token (head ${hi + 1})</summary><div class="tr-scroll"><table class="tr-key"><tr><th>token</th><th>q</th><th>k</th><th>v</th></tr>${toks.map((tk, i) => html`<tr><td><code>${tk}</code></td><td>${vec(hh.q[i])}</td><td>${vec(hh.k[i])}</td><td>${vec(hh.v[i])}</td></tr>`)}</table></div></details>`)}
        ${c.heads > ly.attention.heads.length ? html`<p class="faint small">(${c.heads - ly.attention.heads.length} more heads not shown.)</p>` : ""}
        <div class="tr-calc small">attention output (last token, after W<sub>O</sub>) = ${vec(ly.attention.out_last)}<br>+ residual → ${vec(ly.attention.residual_last)}</div>
        <h4>Feed-forward (${ly.feed_forward.hidden_size} neurons)</h4>
        <div class="tr-calc small">xW₁ + b₁ = ${vec(ly.feed_forward.pre_last)}<br>GELU(…) = ${vec(ly.feed_forward.gelu_last)} · ${f(ly.feed_forward.active_fraction * 100, 3)}% of neurons positive<br>·W₂ + b₂ = ${vec(ly.feed_forward.out_last)}<br>+ residual → ${vec(ly.feed_forward.residual_last)}</div></section>`)}
      <section class="card"><h2 class="tr-h">4 · Output: what comes after “${toks[toks.length - 1]}”?</h2>
        <table class="tr-key"><tr><th>token</th><th>logit z</th><th>p = e<sup>z − ${f(x.output.logsumexp_last, 4)}</sup></th></tr>${x.output.top_next.map((t) => html`<tr><td><code>${vis(t.text)}</code> #${t.id}</td><td>${f(t.logit, 4)}</td><td><span class="tr-pbar" style="width:${Math.round(t.probability * 160)}px"></span>${f(t.probability * 100, 3)}%</td></tr>`)}</table>
        <p class="faint small">Logits: ${x.output.logits_shape.join(" × ")} (a score for every vocabulary entry at every position). ln Σe<sup>z</sup> = ${f(x.output.logsumexp_last, 5)}. Hand-written maths vs PyTorch: largest difference ${f(x.check_max_difference, 2)} (rounding only).</p></section>
      <section class="card"><h2 class="tr-h">5 · Loss at every position</h2><table class="tr-key"><tr><th>after</th><th>real next token</th><th>p it gave</th><th>−ln p</th></tr>
        ${x.loss.per_position.map((p) => html`<tr><td><code>${toks[p.position]}</code></td><td><code>${vis(p.target_text)}</code></td><td>${f(p.probability, 4)}</td><td>${f(p.loss, 4)}</td></tr>`)}</table>
        <div class="tr-calc">ℒ = mean = <b>${f(x.loss.mean, 5)}</b> · random guess ln V = ${f(x.loss.random_guess, 5)} · perplexity e<sup>ℒ</sup> = ${f(Math.exp(x.loss.mean), 4)}</div></section>
      <section class="card"><h2 class="tr-h">6 · Backward: the gradient of every weight</h2><p class="small">Total ${n0(x.total_parameters)} weights. “sample” is the single weight with the largest gradient in that tensor.</p>
        <div class="tr-scroll"><table class="tr-key"><tr><th>tensor</th><th>shape</th><th>count</th><th>mean ± std</th><th>‖∂ℒ/∂w‖</th><th>sample w</th><th>its ∂ℒ/∂w</th></tr>
        ${x.parameters.map((p) => html`<tr><td><code>${p.name}</code></td><td>${p.shape.join("×")}</td><td>${n0(p.count)}</td><td>${f(p.value.mean, 3)} ± ${f(p.value.std, 3)}</td><td>${f(p.grad_norm, 3)}</td><td>${f(p.sample.value, 4)}</td><td>${f(p.sample.grad, 4)}</td></tr>`)}</table></div></section>
      ${adamView(x.adamw)}`;
  }
  function adamView(a) {
    return html`<section class="card"><h2 class="tr-h">7 · One AdamW update, with every number</h2><p class="small">Weight <code>${a.name}[${a.index}]</code>, first step (t = 1, m and v start at 0):</p>
      <div class="tr-calc">gradient norm ‖g‖ = ${f(a.grad_norm, 5)} → clip scale = min(1, 1/‖g‖) = ${f(a.clip_scale, 5)}<br>g = ${f(a.raw_grad, 5)} × ${f(a.clip_scale, 5)} = <b>${f(a.g, 5)}</b><br>
        m = β₁·0 + (1 − ${a.beta1})·g = <b>${f(a.m, 5)}</b><br>v = β₂·0 + (1 − ${a.beta2})·g² = <b>${f(a.v, 5)}</b><br>
        m̂ = m ÷ (1 − ${a.beta1}¹) = ${f(a.m_hat, 5)} &nbsp; v̂ = v ÷ (1 − ${a.beta2}¹) = ${f(a.v_hat, 5)}<br>
        step = η·m̂/(√v̂ + ε) = ${a.lr} × ${f(a.m_hat, 5)} ÷ (${f(Math.sqrt(a.v_hat), 5)} + ${a.eps}) = <b>${f(a.step, 5)}</b><br>
        decay = η·λ·w = ${a.lr} × ${a.weight_decay} × ${f(a.w, 5)} = ${f(a.decay, 5)}<br>
        w = ${f(a.w, 6)} − ${f(a.step, 5)} − ${f(a.decay, 5)} = <b>${f(a.w_new, 6)}</b></div>
      <p class="muted small">On the first step m̂/√v̂ = g/|g| = ±1, so every weight moves by exactly η: that's why warm-up starts η near 0. Later, m̂/√v̂ shrinks where gradients disagree from step to step.</p></section>`;
  }

  function chatTab() {
    const ov = TR.ov, ms = ov ? ov.models : [], c = TR.chat;
    if (!ms.length) return html`<section class="card"><div class="empty"><b>No trained model yet</b>Train one in step 3, then talk to it here.<div class="mt"><button class="btn primary" data-tr-tab="train">Go to training</button></div></div></section>`;
    return html`${workerNote("Chat")}<section class="card tr-chat"><div class="row wrap"><select class="select" data-tr-act="chat-model">${raw(ms.map((m) => '<option value="' + esc(m.name) + '"' + (c.model === m.name ? " selected" : "") + ">" + esc(m.name) + " (" + n0(m.parameters) + " weights, loss " + f(m.validation_loss, 3) + ")</option>").join(""))}</select>
        <div class="seg"><button class="${c.mode === "chat" ? "on" : ""}" data-tr-act="mode-chat">Chat</button><button class="${c.mode === "continue" ? "on" : ""}" data-tr-act="mode-continue">Continue text</button></div>
        <span class="spacer"></span><button class="btn small" data-tr-act="chat-clear">Clear</button></div>
      <div class="tr-sliders">${slider("chat.temperature", "temperature", 0.1, 1.5, 0.05, c.temperature)}${slider("chat.top_k", "top-k", 0, 200, 1, c.top_k)}${slider("chat.top_p", "top-p", 0.1, 1, 0.05, c.top_p)}</div>
      <div class="tr-msgs" id="tr-msgs">${c.history.length ? c.history.map((m) => html`<div class="tr-msg ${m.role}"><b>${m.role === "user" ? "You" : "Model"}</b><div>${m.content}</div></div>`) : html`<div class="empty small">${c.mode === "chat" ? "Say something. The model sees “User: …\\nAssistant:” and writes the reply." : "Type the start of some text; the model continues it."}</div>`}
        ${c.busy ? html`<div class="tr-msg assistant"><b>Model</b><div><span class="spin"></span></div></div>` : ""}</div>
      <div class="row"><textarea class="input grow" id="tr-ask" rows="2" placeholder="${c.mode === "chat" ? "Message your model…" : "Start of the text…"}"></textarea><button class="btn primary" data-tr-act="send" ${c.busy ? "disabled" : ""}>Send</button></div>
      <p class="faint small">Replies come only from what this model learned from your data. Short, odd or repetitive answers mean it needs more data or training (see the lesson “Why it isn't Qwen (yet)”).</p></section>`;
  }

  // ---------- every number: the whole network, every weight, every calculation in + − × ÷ ----------
  const EV = { trace: null, op: 0, cell: null, col0: 0, busy: false, tokens: 8, wcache: {}, wname: "", wrow: 0, wcol: 0, explain: null };
  const fx = (x, p = 9) => (x == null ? "−∞" : !isFinite(x) ? String(x) : (+(+x).toPrecision(p)).toString());
  const PAGE_COLS = 128, PAGE_ROWS = 64;
  function evToken(i) { const t = EV.trace.tokens[i]; return t ? vis(t.text) : "#" + i; }
  async function weightRow(name, row) {
    const tr = EV.trace;
    if (tr.weights && tr.weights[name]) return tr.weights[name][row];
    if (tr.vectors && tr.vectors[name] && row === 0) return tr.vectors[name];
    const key = name + "@" + Math.floor(row / PAGE_ROWS);
    if (!EV.wcache[key]) {
      const r = await getJSON("/api/train/weights?model=" + encodeURIComponent(tr.model) + "&name=" + encodeURIComponent(name) + "&start=" + Math.floor(row / PAGE_ROWS) * PAGE_ROWS + "&count=" + PAGE_ROWS);
      if (!r.ok) throw new Error(r.error);
      EV.wcache[key] = r.rows;
      const keys = Object.keys(EV.wcache); if (keys.length > 60) delete EV.wcache[keys[0]];
    }
    return EV.wcache[key][row % PAGE_ROWS];
  }
  function vecOf(name) { const tr = EV.trace; return (tr.vectors && tr.vectors[name]) || (tr.weights && tr.weights[name] && tr.weights[name][0]); }
  // √v by Newton's method: start at v (or 1), then s = (s + v ÷ s) ÷ 2 until it stops changing.
  function sqrtSteps(v) {
    let s = v > 1 ? v : 1; const lines = ["√" + fx(v) + " by repeated averaging (Newton): start s = " + fx(s)];
    for (let i = 0; i < 60; i++) { const n = (s + v / s) / 2; lines.push("s = (" + fx(s) + " + " + fx(v) + " ÷ " + fx(s) + ") ÷ 2 = (" + fx(s) + " + " + fx(v / s) + ") ÷ 2 = " + fx(n)); if (Math.abs(n - s) <= 1e-12 * n) { s = n; break; } s = n; }
    lines.push("check: " + fx(s) + " × " + fx(s) + " = " + fx(s * s)); return { value: s, lines };
  }
  // e^z: halve z until it's small, add up 1 + y + y²/2 + y³/6 + …, then square back up.
  function expSteps(z) {
    if (z == null || z === -Infinity) return { value: 0, lines: ["e^(−∞) = 0 (a masked position gets no weight)"] };
    let k = 0, y = z; while (Math.abs(y) > 0.5) { y /= 2; k++; }
    const lines = ["e^" + fx(z) + ": halve " + k + " time" + (k === 1 ? "" : "s") + " → y = " + fx(z) + " ÷ " + (2 ** k) + " = " + fx(y)];
    let term = 1, sum = 1; lines.push("term 0 = 1, sum = 1");
    for (let n = 1; n < 40; n++) { const t2 = term * y / n; lines.push("term " + n + " = " + fx(term) + " × " + fx(y) + " ÷ " + n + " = " + fx(t2) + ", sum = " + fx(sum) + " + " + fx(t2) + " = " + fx(sum + t2)); term = t2; sum += t2; if (Math.abs(term) < 1e-13 * Math.abs(sum)) break; }
    for (let i = 0; i < k; i++) { lines.push("square: " + fx(sum) + " × " + fx(sum) + " = " + fx(sum * sum)); sum *= sum; }
    return { value: sum, lines };
  }
  // erf(z) = (2 ÷ √π) × (z − z³/3 + z⁵/(5·2!) − z⁷/(7·3!) + …)
  function erfSteps(z) {
    if (Math.abs(z) > 5) return { value: Math.sign(z), lines: ["erf(" + fx(z) + ") = " + Math.sign(z) + " (to 10 decimal places: the series is 1 − a number below 10⁻¹⁰)"] };
    const lines = ["erf(" + fx(z) + ") = 1.1283792 × (z − z³/3 + z⁵/10 − z⁷/42 + …)   (1.1283792 = 2 ÷ √π)"];
    let pow = z, fact = 1, sum = 0;
    for (let n = 0; n < 120; n++) {
      if (n > 0) { pow *= -z * z; fact *= n; }
      const t = pow / (fact * (2 * n + 1)); sum += t;
      lines.push("term " + n + " = " + fx(pow) + " ÷ (" + fact + " × " + (2 * n + 1) + ") = " + fx(t) + ", total " + fx(sum));
      if (Math.abs(t) < 1e-12) break;
    }
    lines.push("× 1.1283792 = " + fx(sum * 1.1283791670955126)); return { value: sum * 1.1283791670955126, lines };
  }
  async function expand(op, r, c) {
    const tr = EV.trace, h = op.how, O = (id) => tr.ops[id].values, out = op.values[r][c], L = [];
    const sumLines = (terms, label) => { let s = 0; terms.forEach(([a, b, note]) => { const p = a * b; s += p; L.push((note ? note + ": " : "") + fx(a) + " × " + fx(b) + " = " + fx(p) + "   running total " + fx(s)); }); return s; };
    if (h.kind === "lookup") {
      L.push("Look up row " + h.rows[r] + " of " + h.weight + (h.weight.startsWith("token") ? " (token “" + evToken(r) + "”)" : " (position " + r + ")") + ", column " + c + ":");
      L.push(h.weight + "[" + h.rows[r] + "][" + c + "] = " + fx(out) + "   (a weight: learned during training, nothing computed here)");
    } else if (h.kind === "add") {
      const a = O(h.a)[r][c], b = O(h.b)[r][c];
      L.push(fx(a) + " (" + tr.ops[h.a].title + ") + " + fx(b) + " (" + tr.ops[h.b].title + ") = " + fx(a + b));
    } else if (h.kind === "layernorm") {
      const x = O(h.x)[r], d = x.length, g = vecOf(h.gamma), be = vecOf(h.beta);
      let s = 0; L.push("1. Mean μ of the " + d + " numbers of token “" + evToken(r) + "”:");
      x.forEach((v, i) => { s += v; L.push("   + " + fx(v) + " (x" + i + ")  = " + fx(s)); });
      const mu = s / d; L.push("   μ = " + fx(s) + " ÷ " + d + " = " + fx(mu));
      let q = 0; L.push("2. Variance σ² = average of (x − μ)²:");
      x.forEach((v, i) => { const dd = v - mu; q += dd * dd; L.push("   (" + fx(v) + " − " + fx(mu) + ") × (" + fx(v) + " − " + fx(mu) + ") = " + fx(dd) + " × " + fx(dd) + " = " + fx(dd * dd) + "   total " + fx(q)); });
      const vr = q / d; L.push("   σ² = " + fx(q) + " ÷ " + d + " = " + fx(vr));
      const sq = sqrtSteps(vr + h.eps); L.push("3. √(σ² + " + h.eps + ") = √" + fx(vr + h.eps) + ":"); sq.lines.forEach((l) => L.push("   " + l));
      const nrm = (x[c] - mu) / sq.value;
      L.push("4. Normalise number " + c + ": (" + fx(x[c]) + " − " + fx(mu) + ") ÷ " + fx(sq.value) + " = " + fx(x[c] - mu) + " ÷ " + fx(sq.value) + " = " + fx(nrm));
      L.push("5. Scale and shift (learned γ, β): " + fx(nrm) + " × " + fx(g[c]) + " + " + fx(be[c]) + " = " + fx(nrm * g[c]) + " + " + fx(be[c]) + " = " + fx(nrm * g[c] + be[c]));
    } else if (h.kind === "linear") {
      const x = O(h.x)[r], w = await weightRow(h.weight, h.offset + c), b = vecOf(h.bias);
      L.push("Number " + c + " = Σ input × weight, over the " + x.length + " inputs (row " + (h.offset + c) + " of " + h.weight + "), then + bias:");
      const s = sumLines(x.map((v, k) => [v, w[k], "input " + k + " × W[" + (h.offset + c) + "][" + k + "]"]));
      L.push("+ bias " + h.bias + "[" + (h.offset + c) + "] = " + fx(s) + " + " + fx(b[h.offset + c]) + " = " + fx(s + b[h.offset + c]));
    } else if (h.kind === "dot") {
      if (c > r) { L.push("Token " + c + " (“" + evToken(c) + "”) comes after token " + r + " (“" + evToken(r) + "”): the model may not look ahead, so this score is −∞ and its weight becomes e^(−∞) = 0."); }
      else {
        const q = O(h.a)[r], k = O(h.b)[c]; L.push("Query of “" + evToken(r) + "” · key of “" + evToken(c) + "” (head numbers " + h.offset + "–" + (h.offset + h.n - 1) + "):");
        const s = sumLines(Array.from({ length: h.n }, (_, i) => [q[h.offset + i], k[h.offset + i], "q" + i + " × k" + i]));
        L.push("× scale " + fx(h.scale) + " (1 ÷ √" + h.n + "): " + fx(s) + " × " + fx(h.scale) + " = " + fx(s * h.scale));
      }
    } else if (h.kind === "softmax") {
      const row = O(h.x)[r], fin = row.filter((v) => v != null), m = Math.max(...fin);
      L.push("Softmax of row " + r + ": e^(score − largest) for each, then divide by their total. Largest = " + fx(m) + ".");
      const ex = expSteps(row[c] == null ? null : row[c] - m); L.push("This one: e^(" + fx(row[c]) + " − " + fx(m) + ") = e^" + fx(row[c] == null ? null : row[c] - m) + ":"); ex.lines.forEach((l) => L.push("   " + l));
      let tot = 0; L.push("Total of all " + row.length + ":");
      row.forEach((v, j) => { const e = v == null ? 0 : Math.exp(v - m); tot += e; L.push("   + e^(" + fx(v) + " − " + fx(m) + ") = " + fx(e) + "   total " + fx(tot) + (j === c ? "   ← this one" : "")); });
      L.push("Answer: " + fx(ex.value) + " ÷ " + fx(tot) + " = " + fx(ex.value / tot));
    } else if (h.kind === "mix") {
      const w = O(h.w)[r], v = O(h.v); L.push("Σ over tokens: attention weight × value number " + (h.offset + c) + ":");
      const s = sumLines(w.map((wt, u) => [wt, v[u][h.offset + c], "“" + evToken(u) + "”"])); L.push("= " + fx(s));
    } else if (h.kind === "concat") {
      const part = Math.floor(c / h.width); L.push("Column " + c + " is head " + (part + 1) + "'s number " + (c % h.width) + ": " + fx(O(h.parts[part])[r][c % h.width]) + " (copied, nothing computed)");
    } else if (h.kind === "gelu") {
      const x = O(h.x)[r][c], z = x * 0.7071067811865476, e = erfSteps(z);
      L.push("GELU(x) = 0.5 × x × (1 + erf(x × 0.7071068))   (0.7071068 = 1 ÷ √2) with x = " + fx(x));
      L.push("x × 0.7071068 = " + fx(z)); e.lines.forEach((l) => L.push("   " + l));
      L.push("0.5 × " + fx(x) + " × (1 + " + fx(e.value) + ") = " + fx(0.5 * x) + " × " + fx(1 + e.value) + " = " + fx(0.5 * x * (1 + e.value)));
    }
    L.push("PyTorch's value: " + fx(out));
    return L.join("\n");
  }
  function evGrid(op) {
    const v = op.values, rows = v.length, cols = v[0] ? v[0].length : 0, c0 = Math.min(EV.col0, Math.max(0, cols - 1)), c1 = Math.min(cols, c0 + PAGE_COLS);
    const label = (i) => (op.how.kind === "lookup" && op.how.weight.startsWith("position") ? "t" + i : "“" + evToken(i) + "”");
    const head = (op.how.kind === "dot" || op.how.kind === "softmax") && cols === rows ? (j) => evToken(j) : (op.title.startsWith("Probabilities") || op.title.startsWith("Logits")) && EV.trace.vocab ? (j) => vis(EV.trace.vocab[j] || "#" + j) : (j) => String(j);
    let s = '<table class="tr-ev-grid"><tr><th></th>';
    for (let j = c0; j < c1; j++) s += "<th>" + esc(head(j)) + "</th>";
    s += "</tr>";
    for (let i = 0; i < rows; i++) {
      s += "<tr><th>" + esc(label(i)) + "</th>";
      for (let j = c0; j < c1; j++) { const x = v[i][j], on = EV.cell && EV.cell[0] === i && EV.cell[1] === j; s += '<td data-ev-cell="' + i + "," + j + '" class="' + (on ? "on" : "") + (x == null ? " masked" : "") + '">' + (x == null ? "−∞" : esc(f(x, 4))) + "</td>"; }
      s += "</tr>";
    }
    return raw(s + "</table>");
  }
  const FORMULAS = {
    lookup: "copy one row of a weight matrix: no arithmetic", add: "a + b, number by number",
    layernorm: "μ = (x₀ + … + x_{d−1}) ÷ d;  σ² = ((x₀ − μ)² + …) ÷ d;  out = (x − μ) ÷ √(σ² + ε) × γ + β",
    linear: "out_j = x₀ × W[j][0] + x₁ × W[j][1] + … + b_j", dot: "score = (q₀ × k₀ + q₁ × k₁ + …) × 1/√(head size); a later token's score is −∞",
    softmax: "p_j = e^(s_j − max) ÷ (e^(s₀ − max) + e^(s₁ − max) + …)", mix: "out = w₀ × v₀ + w₁ × v₁ + … (one per earlier token)",
    concat: "the heads' outputs placed side by side", gelu: "0.5 × x × (1 + erf(x × 0.7071068))",
  };
  function everyNumber() {
    const tr = EV.trace, ov = TR.ov, ms = ov ? ov.models : [];
    const controls = html`<section class="card"><h2 class="tr-h">Every number in the network</h2>
      <p class="small">Runs your text through the model once and keeps <b>every</b> number it computes: all ${tr ? n0(tr.ops.length) : ""} steps, for every token, every layer and every head. Click a step, then click any number: you get the full calculation in × ÷ + −, with every term written out. Weights are listed in full under “All weights”.</p>
      <div class="row wrap"><select class="select" data-tr-act="ex-model"><option value="">A tiny untrained model (no training needed)</option>${raw(ms.map((m) => '<option value="' + esc(m.name) + '"' + (TR.exModel === m.name ? " selected" : "") + ">" + esc(m.name) + "</option>").join(""))}</select>
        <input class="input grow" data-tr-act="ex-prompt" value="${TR.exPrompt}" placeholder="Text to run through the model">
        <label class="tr-field inline"><span>tokens</span><input class="input" type="number" min="1" max="16" value="${EV.tokens}" data-tr-act="ev-tokens" style="width:64px"></label>
        <button class="btn primary" data-tr-act="ev-trace" ${EV.busy ? "disabled" : ""}>${EV.busy ? "Working…" : tr ? "Run again" : "Run it"}</button></div>
      ${tr ? html`<p class="faint small">${tr.trained ? "Model " + tr.model : "Untrained demo model"}: V ${n0(tr.config.vocabulary)} · d ${tr.config.width} · L ${tr.config.layers} · h ${tr.config.heads} · ${n0(tr.parameters.reduce((a, p) => a + p.shape.reduce((x, y) => x * y, 1), 0))} weights. Hand-written maths vs PyTorch: largest difference ${fx(tr.check_max_difference, 2)}.</p>` : ""}</section>`;
    if (!tr) return controls;
    const op = tr.ops[EV.op] || tr.ops[0], groups = [];
    tr.ops.forEach((o) => { const g = groups.find((x) => x.name === o.group); if (g) g.ops.push(o); else groups.push({ name: o.group, ops: [o] }); });
    const cols = op.values[0] ? op.values[0].length : 0;
    return html`${controls}<div class="tr-ev">
      <nav class="card tr-ev-net" aria-label="The network, step by step"><h3 class="tr-h3">The network</h3>
        ${groups.map((g) => html`<div class="tr-ev-group"><b>${g.name}</b>${g.ops.map((o) => html`<button class="${o.id === op.id && !EV.wname ? "on" : ""}" data-ev-op="${o.id}"><span>${o.title}</span><small>${o.shape.join(" × ")}</small></button>`)}</div>`)}
        <div class="tr-ev-group"><b>All weights (${tr.parameters.length} matrices)</b>${tr.parameters.map((p) => html`<button class="${EV.wname === p.name ? "on" : ""}" data-ev-w="${p.name}"><span>${p.name}</span><small>${p.shape.join(" × ")}</small></button>`)}</div></nav>
      <section class="card tr-ev-main">${EV.wname ? weightView() : html`<h3 class="tr-h3">${op.group} · ${op.title}</h3>
        <div class="tr-eq small">${FORMULAS[op.how.kind] || ""}</div>
        <p class="faint small">${op.shape.join(" × ")} numbers (rows: tokens). Click any one to see how it was made.</p>
        ${cols > PAGE_COLS ? html`<div class="row small"><button class="btn small" data-tr-act="ev-left" ${EV.col0 ? "" : "disabled"}>←</button><span>columns ${n0(EV.col0)}–${n0(Math.min(cols, EV.col0 + PAGE_COLS) - 1)} of ${n0(cols)}</span><button class="btn small" data-tr-act="ev-right" ${EV.col0 + PAGE_COLS < cols ? "" : "disabled"}>→</button></div>` : ""}
        <div class="tr-scroll">${evGrid(op)}</div>
        ${EV.cell ? html`<h4>How [“${evToken(EV.cell[0])}”, ${EV.cell[1]}] = ${fx(op.values[EV.cell[0]][EV.cell[1]])} was computed</h4><pre class="tr-pre tr-ev-calc">${EV.explain == null ? "Working it out…" : EV.explain}</pre>` : ""}`}</section></div>`;
  }
  function weightView() {
    const p = EV.trace.parameters.find((x) => x.name === EV.wname), rows = p.shape.length > 1 ? p.shape[0] : 1, cols = p.shape.length > 1 ? p.shape[1] : p.shape[0];
    const block = EV.wblock; const c0 = EV.wcol, c1 = Math.min(cols, c0 + PAGE_COLS);
    let grid = "Loading…";
    if (block) {
      let s = '<table class="tr-ev-grid"><tr><th></th>'; for (let j = c0; j < c1; j++) s += "<th>" + j + "</th>"; s += "</tr>";
      block.forEach((row, i) => { s += "<tr><th>" + (EV.wrow + i) + "</th>"; for (let j = c0; j < c1; j++) s += "<td>" + esc(f(row[j], 4)) + "</td>"; s += "</tr>"; });
      grid = raw(s + "</table>");
    }
    return html`<h3 class="tr-h3">${p.name}</h3><p class="faint small">${p.shape.join(" × ")} = ${n0(p.shape.reduce((a, b) => a * b, 1))} learned numbers. Rows ${n0(EV.wrow)}–${n0(Math.min(rows, EV.wrow + PAGE_ROWS) - 1)} of ${n0(rows)}, columns ${n0(c0)}–${n0(c1 - 1)} of ${n0(cols)}.</p>
      <div class="row wrap small"><button class="btn small" data-tr-act="ev-wup" ${EV.wrow ? "" : "disabled"}>↑ rows</button><button class="btn small" data-tr-act="ev-wdown" ${EV.wrow + PAGE_ROWS < rows ? "" : "disabled"}>↓ rows</button>
        <button class="btn small" data-tr-act="ev-wleft" ${EV.wcol ? "" : "disabled"}>← columns</button><button class="btn small" data-tr-act="ev-wright" ${EV.wcol + PAGE_COLS < cols ? "" : "disabled"}>→ columns</button></div>
      <div class="tr-scroll">${grid}</div>`;
  }
  async function loadWeights() {
    const tr = EV.trace, name = EV.wname; EV.wblock = null; paint();
    try {
      if (tr.weights && tr.weights[name]) EV.wblock = tr.weights[name].slice(EV.wrow, EV.wrow + PAGE_ROWS);
      else { const r = await getJSON("/api/train/weights?model=" + encodeURIComponent(tr.model) + "&name=" + encodeURIComponent(name) + "&start=" + EV.wrow + "&count=" + PAGE_ROWS); if (!r.ok) { toast(r.error); return; } EV.wblock = r.rows; }
    } catch (e) { toast("Couldn't read the weights."); }
    paint();
  }
  async function evTrace() {
    EV.busy = true; paint();
    const r = await post("/api/train/trace", { model: TR.exModel, prompt: TR.exPrompt, tokens: EV.tokens });
    EV.busy = false;
    if (r) { EV.trace = r.trace; EV.op = 0; EV.cell = null; EV.col0 = 0; EV.wname = ""; EV.wcache = {}; EV.explain = null; }
    paint();
  }
  async function evClick(t) {
    const d = t.dataset;
    if (d.evOp != null) { EV.op = +d.evOp; EV.wname = ""; EV.cell = null; EV.col0 = 0; paint(); return true; }
    if (d.evW) { EV.wname = d.evW; EV.wrow = 0; EV.wcol = 0; loadWeights(); return true; }
    if (d.evCell) {
      const [i, j] = d.evCell.split(",").map(Number); EV.cell = [i, j]; EV.explain = null; paint();
      try { EV.explain = await expand(EV.trace.ops[EV.op], i, j); } catch (e) { EV.explain = "Couldn't work it out: " + e.message; }
      paint(); return true;
    }
    return false;
  }

  // ---------- actions ----------
  function setPath(path, value) {
    const parts = path.split("."); let o = parts[0] === "chat" ? TR.chat : L[parts[0]];
    for (let i = 1; i < parts.length - 1; i++) o = o[parts[i]];
    const k = parts[parts.length - 1]; o[k] = typeof o[k] === "number" ? +value : value;
  }
  async function uploadFiles(files) {
    for (const file of files) {
      let name = file.name.replace(/[^A-Za-z0-9 ._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(-80);
      if (!/\.(txt|md|jsonl|json)$/i.test(name)) { toast(file.name + ": use .txt, .md, .jsonl or .json"); continue; }
      const id = Math.random().toString(36).slice(2, 12) + Date.now().toString(36), CH = 3 * 1024 * 1024, pieces = Math.max(1, Math.ceil(file.size / CH));
      TR.upload = { name, frac: 0 }; paint();
      for (let i = 0; i < pieces; i++) {
        const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1] || ""); r.onerror = rej; r.readAsDataURL(file.slice(i * CH, (i + 1) * CH)); });
        const r = await post("/api/train/upload", { id, name, index: i, data: b64, done: i === pieces - 1 });
        if (!r) { TR.upload = null; paint(); return; }
        TR.upload.frac = (i + 1) / pieces; paint();
      }
      TR.upload = null; if (!TR.sel.includes(name)) TR.sel.push(name); saveSel(); toast("Uploaded " + name);
      await loadOverview(); await checkData(name);
    }
  }
  function saveSel() { store.set("train.sel", JSON.stringify(TR.sel)); }
  async function checkData(name) {
    try { const r = await getJSON("/api/train/check?name=" + encodeURIComponent(name)); if (r.ok) TR.check = r.check; else toast(r.error); } catch (e) { toast("Couldn't check it."); }
    paint();
  }

  document.addEventListener("click", async (e) => {
    if (S.view !== "train" || !e.target.closest("#tr-root")) return;
    const ev = e.target.closest("[data-ev-op],[data-ev-w],[data-ev-cell]");
    if (ev) { evClick(ev); return; }
    const t = e.target.closest("[data-tr-tab],[data-tr-lesson],[data-tr-neuron],[data-tr-nett],[data-tr-act],[data-tr-check],[data-tr-del],[data-tr-delmodel],[data-tr-chatwith],[data-tr-resume],[data-tr-inspect],[data-tr-get],[data-tr-use],[data-tr-qdel],[data-tr-together]");
    if (!t || t.tagName === "SELECT" || t.tagName === "INPUT" && t.type !== "button") return;
    const d = t.dataset;
    if (d.trTab) { e.preventDefault(); TR.tab = d.trTab; store.set("train.tab", TR.tab); if (d.trInside) store.set("train.inside", d.trInside); paint(); window.scrollTo(0, 0); if (TR.tab === "inside" && store.get("train.inside", "network") === "network") netAuto(); return; }
    if (d.trLesson != null) { TR.lesson = +d.trLesson; store.set("train.lesson", TR.lesson); paint(); const el = $("#tr-lesson"); if (el) el.scrollIntoView({ block: "start" }); return; }
    if (d.trNeuron) { const [l, j] = d.trNeuron.split(",").map(Number), s = L.net; s.sel = s.sel && s.sel[0] === l && s.sel[1] === j ? null : [l, j]; paint(); return; }
    if (d.trNett != null) { L.net.t = +d.trNett; paint(); bnLoad(); return; }
    if (d.trCheck) return checkData(d.trCheck);
    if (d.trTogether) { TR.together = d.trTogether; store.set("train.together", TR.together); paint(); return; }
    if (d.trQdel != null) { qPrompts().splice(+d.trQdel, 1); saveQ(); paint(); return; }
    if (d.trGet) { if (await post("/api/train/datasets/get", { id: d.trGet })) loadOverview(); return; }
    if (d.trUse) { if (!TR.sel.includes(d.trUse)) TR.sel.push(d.trUse); saveSel(); toast(d.trUse + " ticked for training."); loadOverview(); return; }
    if (d.trDel) { if (confirm("Delete " + d.trDel + "?")) { if (await post("/api/train/data/delete", { name: d.trDel })) { if (TR.check && TR.check.name === d.trDel) TR.check = null; TR.sel = TR.sel.filter((x) => x !== d.trDel); saveSel(); loadOverview(); } } return; }
    if (d.trDelmodel) { if (confirm("Delete the model " + d.trDelmodel + "? This can't be undone.")) { if (await post("/api/train/model/delete", { name: d.trDelmodel })) loadOverview(); } return; }
    if (d.trChatwith) { TR.chat.model = d.trChatwith; TR.chat.history = []; TR.tab = "chat"; store.set("train.tab", "chat"); paint(); return; }
    if (d.trResume) {
      const r = await post("/api/train/start", { model: d.trResume, resume_paused: true });
      if (r) { toast("Resuming " + r.model + " at step " + n0(r.step) + " on " + r.machines[0]); TR.lines = []; TR.since = 0; TR.status = null; await loadOverview(); poll(); }
      return;
    }
    if (d.trInspect) { TR.exModel = d.trInspect; TR.tab = "inside"; store.set("train.tab", "inside"); paint(); return; }
    const a = d.trAct;
    if (a === "glossary") { const el = $("#tr-glossary"); if (el) el.scrollIntoView({ block: "start", behavior: "smooth" }); }
    else if (a === "gd-step" || a === "gd-10") { for (let i = 0; i < (a === "gd-10" ? 10 : 1); i++) { const s = L.gd; s.hist.push(s.w); s.w = s.w - s.lr * 2 * s.x * (s.w * s.x - s.y); if (!isFinite(s.w) || Math.abs(s.w) > 1e6) { s.w = NaN; break; } } paint(); }
    else if (a === "gd-reset") { L.gd.w = -1; L.gd.hist = []; paint(); }
    else if (a === "sched-mine") { const s = curSet(); Object.assign(L.sched, { peak: +s.learning_rate, warmup: +s.warmup, steps: +s.steps, at: Math.round(s.steps / 3) }); paint(); }
    else if (a === "size-mine") { const s = curSet(); Object.assign(L.size, { V: +s.vocab_size, T: +s.context, d: +s.dim, L: +s.layers, h: +s.heads, B: +s.batch_size }); paint(); }
    else if (a === "paste") { const name = $("#tr-paste-name").value.trim(), text = $("#tr-paste-text").value; const r = await post("/api/train/paste", { name, text }); if (r) { if (!TR.sel.includes(r.name)) TR.sel.push(r.name); saveSel(); toast("Saved " + r.name); await loadOverview(); checkData(r.name); } }
    else if (a === "q-on" || a === "q-off") { TR.q.on = a === "q-on"; saveQ(); paint(); }
    else if (a === "q-sample") { sampleFromData(); }
    else if (a === "q-add") { qPrompts().push(TR.q.preset === "data" ? { prompt: "", answer: "", expect: "" } : { prompt: "", expect: "" }); saveQ(); paint(); }
    else if (a === "mp-make") {
      const r = await post("/api/train/multiparty", { name: TR.mp.file, speaker: TR.mp.speaker, context: TR.mp.context, names: TR.mp.names });
      if (r) { toast("Made " + r.name + ": " + n0(r.examples) + " examples from " + n0(r.turns) + " turns"); if (!TR.sel.includes(r.name)) TR.sel.push(r.name); saveSel(); await loadOverview(); checkData(r.name); }
    }
    else if (a === "merge") mergeNow();
    else if (a === "convert") { const r = await post("/api/train/convert", { name: TR.check.name }); if (r) { toast("Saved " + r.name + " (" + n0(r.records) + " records)"); await loadOverview(); checkData(r.name); } }
    else if (a === "use-rec" || a === "reset-settings") resetSettings();
    else if (a === "hours-auto") { TR.hours = "auto"; store.set("train.hours", "auto"); TR.form = null; loadOverview(); }
    else if (a === "save-settings") {
      let name = prompt("Save these settings as a preset. Name (an existing name is replaced):", TR.preset || (TR.sel[0] ? TR.sel[0].replace(/\.[a-z]+$/i, "") + " settings" : ""));
      if (!name || !(name = name.trim())) return;
      const r = await post("/api/train/presets/save", { name, settings: TR.form, note: TR.sel.join(", ") });
      if (r) { TR.ov.presets = r.presets; TR.preset = name; store.set("train.preset", name); TR.edited = Object.assign({}, TR.form); TR.formFrom = ""; saveForm(); paint(); toast("Saved “" + name + "”."); }
    }
    else if (a === "settings-download") downloadSettings();
    else if (a === "settings-paste") pasteSettings();
    else if (a === "settings-copy") { const sp = await loadSpec(); if (sp) U.copyText(JSON.stringify(settingsDoc(sp), null, 2)); }
    else if (a === "goto-json") { const el = $("#tr-json"); if (el) el.scrollIntoView({ block: "start", behavior: "smooth" }); }
    else if (a === "goto-settings") { const el = $("#tr-settings"); if (el) el.scrollIntoView({ block: "start", behavior: "smooth" }); }
    else if (a === "spec") loadSpec();
    else if (a === "spec-copy") { const sp = await loadSpec(); if (sp) U.copyText(aiText(sp)); }
    else if (a === "spec-save") { const sp = await loadSpec(); if (sp) saveFile("nodeyard-train-settings-spec.md", aiText(sp), "text/markdown"); }
    else if (a === "spec-example") { const sp = await loadSpec(); if (sp) saveFile("train-settings-example.json", JSON.stringify(sp.example, null, 2) + "\n"); }
    else if (a === "filecheck-close") { TR.fileCheck = null; paint(); }
    else if (a === "delete-preset") {
      if (confirm("Delete the saved settings “" + TR.preset + "”?")) { const r = await post("/api/train/presets/delete", { name: TR.preset }); if (r) { TR.ov.presets = r.presets; resetSettings(); } }
    }
    else if (a === "autosetup" || a === "autosetup-resume") {
      const cont = a === "autosetup-resume", pick = cont && TR.ov && autoPick(TR.ov);
      if (cont && !pick) return;
      if (!cont && !TR.sel.length) { toast("Choose some data in step 2 first."); return; }
      TR.autosetupBusy = cont ? "resume" : "new"; paint();
      const r = await post("/api/train/autosetup", { data: TR.sel, hours: TR.hours, resume: cont ? pick.m.name : undefined });
      TR.autosetupBusy = false;
      if (!r) { paint(); return; }
      if (cont) {   // continue that model: "Continue X" in the Model box, Keep the best on, and its data ticked if none was
        TR.resume = true; TR.model = r.resume; TR.keepBest = true;
        if (!TR.sel.length && (r.data || []).length) { TR.sel = r.data.slice(); saveSel(); }
      } else if (TR.resume) { TR.resume = false; TR.model = ""; }
      TR.both = !!r.both; store.set("train.both", TR.both ? "1" : "0");
      TR.together = r.together || "share"; store.set("train.together", TR.together);
      TR.machines = (r.machines || []).filter((n) => !n.endsWith(" · CPU"));   // tick the real machines; each one's CPU half rides along
      store.set("train.machines", JSON.stringify(TR.machines));
      TR.edited = null; saveForm(); TR.preset = ""; store.set("train.preset", ""); TR.form = null;   // take the recommended settings
      await loadOverview();
      toast((cont ? "Set up to continue " + r.resume + " on " : "Set up on ") + (TR.machines.length || 1) + " machine" + (TR.machines.length === 1 ? "" : "s") + (TR.both ? " (GPU + CPU)" : "") + ". Review and press " + (cont ? "Continue training." : "Start."));
    }
    else if (a === "start") {
      if (pausedOf(TR.resume && TR.model) && !confirm("Continue " + TR.model + " with the settings above?\n\nThis drops its paused run. To carry on the paused run as it was, press Resume instead.")) return;
      // Beginner: the form is folded away, so always send the recommended settings for this hardware and data
      const body = { data: TR.sel, settings: xpIs("beginner") ? recSettings() : TR.form, resume: TR.resume, keep_best: TR.resume ? TR.keepBest : undefined, model: TR.resume ? TR.model : (TR.model || "").trim() || undefined, machines: TR.machines.length ? TR.machines : undefined, share: TR.together !== "fastest", together: TR.together, both: TR.both,
        quality: TR.q.on && !xpIs("beginner") ? { on: true, prompts: qPrompts().filter((p) => p.prompt.trim()).map((p) => ({ prompt: p.prompt, answer: p.answer || "", expect: String(p.expect || "").split(",").map((x) => x.trim()).filter(Boolean) })), pass: TR.q.pass, target_loss: TR.q.target_loss, give_up: TR.q.give_up || 10, match: TR.q.match } : undefined };
      const r = await post("/api/train/start", body);
      if (r) { toast("Training " + r.model); TR.lines = []; TR.since = 0; TR.status = null; TR.model = TR.resume ? TR.model : ""; saveForm(); await loadOverview(); poll(); }
    }
    else if (a === "ft-start") {
      if (FT.starting) return;
      const of = (stage) => FT.sel.filter((id) => FT.ov.sets.some((x) => x.id === id && x.stage === stage));
      const beginner = xpIs("beginner");   // folded away at Beginner: the recommended 50,000 examples, one pass
      const body = { base: FT.base, sft: of("sft"), dpo: of("dpo"), max_examples: beginner ? 50000 : +FT.max || 50000, epochs: beginner ? 1 : +FT.epochs || 1, name: FT.name.trim() || undefined };
      if (xpIs("advanced")) ["context", "learning_rate", "dpo_learning_rate", "lora_r", "grad_accum"].forEach((k) => { const v = String(FT[k] || "").trim(); if (v) body[k] = v; });
      FT.starting = true; paint();
      let r;
      try { r = await post("/api/train/finetune/start", body); } finally { FT.starting = false; }
      if (r) { toast("Started fine-tune " + r.model + " on " + r.machine + "."); FT.name = ""; TR.lines = []; TR.since = 0; TR.status = null; TR.tab = "train"; store.set("train.tab", "train"); await loadOverview(); loadFt(); poll(); }
      else paint();
    }
    else if (a === "stop") { if (await post("/api/train/stop", {})) toast("Stopping: it saves after the current step."); }
    else if (a === "pause") { if (await post("/api/train/pause", {})) { toast("Pausing: it saves the exact state after the current step."); poll(); } }
    else if (a === "fix-cluster") {
      if (!confirm("Restart Kubernetes on every node to bring the control plane back?\n\n• Restarts k3s and the nodeyard services on each reachable node — workers first, then this server.\n• It runs here on the server, so it works even while the API server is unreachable.\n• Offline nodes are skipped. Containers keep running; the cluster is briefly offline.\n\nAfter it finishes, press Start to train again.")) return;
      U.startJob("restart-cluster", {}, () => { toast("Cluster restarted — press Start to train again."); loadOverview(); });
    }
    else if (a === "mdice-roll") { const d = L.mdice; for (let n = 0; n < 10; n++) { const r = Math.random(), pick = r < 0.6 ? 0 : r < 0.9 ? 1 : 2; d.counts[pick]++; d.total++; d.last = r; d.lastPick = pick; } paint(); }
    else if (a === "mdice-reset") { Object.assign(L.mdice, { counts: [0, 0, 0], total: 0, last: null }); paint(); }
    else if (a === "inside-every" || a === "inside-summary" || a === "inside-network") { store.set("train.inside", a.slice(7)); paint(); if (a === "inside-network") netAuto(); }
    else if (a === "ev-trace") evTrace();
    else if (a === "net-run") netRun();
    else if (a === "bignet-net" || a === "bignet-values" || a === "bignet-weights") { store.set("train.netmode", a.slice(7)); paint(); bnLoad(); }
    else if (a === "bn-in" || a === "bn-out") { const cv = $("[data-tr-bignet]"); if (cv) bnZoom(cv, a === "bn-in" ? 2 : 0.5); }
    else if (a === "bn-fit") bnFit();
    else if (a === "bn-full") bnFull();
    else if (a === "ev-left" || a === "ev-right") { EV.col0 = Math.max(0, EV.col0 + (a === "ev-left" ? -PAGE_COLS : PAGE_COLS)); paint(); }
    else if (a === "ev-wup" || a === "ev-wdown") { EV.wrow = Math.max(0, EV.wrow + (a === "ev-wup" ? -PAGE_ROWS : PAGE_ROWS)); loadWeights(); }
    else if (a === "ev-wleft" || a === "ev-wright") { EV.wcol = Math.max(0, EV.wcol + (a === "ev-wleft" ? -PAGE_COLS : PAGE_COLS)); paint(); }
    else if (a === "explain") {
      TR.exBusy = true; paint();
      const r = await post("/api/train/explain", { model: TR.exModel, prompt: TR.exPrompt, tokens: 10 });
      TR.exBusy = false; if (r) TR.explain = r.explain; paint();
    }
    else if (a === "mode-chat" || a === "mode-continue") { TR.chat.mode = a.slice(5); TR.chat.history = []; paint(); }
    else if (a === "chat-clear") { TR.chat.history = []; paint(); }
    else if (a === "send") { sendChat(); }
  });
  async function sendChat() {
    const box = $("#tr-ask"), text = box ? box.value.trim() : "", c = TR.chat;
    if (!text || c.busy) return;
    const history = c.history.slice(); c.history.push({ role: "user", content: text }); c.busy = true; paint();
    const r = await post("/api/train/chat", { model: c.model, prompt: text, mode: c.mode, history: c.mode === "chat" ? history : [], temperature: c.temperature, top_k: c.top_k, top_p: c.top_p });
    c.busy = false; c.history.push({ role: "assistant", content: r ? (r.reply || "(nothing)") : "(no reply)" }); paint();
    const m = $("#tr-msgs"); if (m) m.scrollTop = m.scrollHeight;
  }
  document.addEventListener("keydown", (e) => {
    if (S.view !== "train" || (e.key !== "Enter" && e.key !== " ")) return;
    const g = e.target.closest && e.target.closest("[data-tr-neuron]");
    if (g) { e.preventDefault(); g.dispatchEvent(new MouseEvent("click", { bubbles: true })); }
  });
  document.addEventListener("keydown", (e) => { if (S.view === "train" && e.target.id === "tr-ask" && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); } });
  document.addEventListener("keydown", (e) => { if (S.view === "train" && e.target.id === "tr-paste-settings" && e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); pasteSettings(); } });
  document.addEventListener("input", (e) => {
    if (S.view !== "train" || !e.target.closest("#tr-root")) return;
    const t = e.target, d = t.dataset;
    if (d.trIn) { setPath(d.trIn, t.value); if (d.trIn.startsWith("chat.")) { const b = t.closest(".tr-sl").querySelector("b"); if (b) b.textContent = f(+t.value, 4); return; } paint(); }
    else if (d.trSet && t.type !== "checkbox" && t.tagName !== "SELECT") { const v = t.value.trim(); TR.form[d.trSet] = v === "" || isNaN(+v) ? v : +v; markEdited(); clearTimeout(TR.formT); TR.formT = setTimeout(() => { const ae = document.activeElement && document.activeElement.dataset.trSet; paint(); if (ae) { const el = $('[data-tr-set="' + ae + '"]'); if (el) { el.focus(); const n = el.value.length; try { el.setSelectionRange(n, n); } catch (_) { /* number inputs */ } } } }, 400); }
    else if (d.trQ != null) { qPrompts()[+d.trQ][d.k] = t.value; saveQ(); }
    else if (d.trAct === "q-target") { TR.q.target_loss = t.value.trim(); saveQ(); }
    else if (d.trAct === "q-giveup") { TR.q.give_up = Math.max(3, Math.min(100, +t.value || 10)); saveQ(); }
    else if (d.trAct === "ex-prompt") TR.exPrompt = t.value;
    else if (d.trAct === "ev-tokens") EV.tokens = Math.max(1, Math.min(16, +t.value || 8));
    else if (d.trAct === "model-name") { TR.model = t.value; saveForm(); }
    else if (t.id === "tr-paste-settings") TR.pasteText = t.value;
    else if (d.trMerge != null) TR.merge.triggers[d.trMerge] = t.value;
    else if (d.trAct === "merge-name") TR.merge.name = t.value;
  });
  document.addEventListener("change", async (e) => {
    if (S.view !== "train" || !e.target.closest("#tr-root")) return;
    const t = e.target, d = t.dataset;
    if (d.trMachine) {
      if (!TR.machines.length) TR.machines = TR.ov.plan.share.slice();
      if (t.checked) { if (!TR.machines.includes(d.trMachine)) TR.machines.push(d.trMachine); } else TR.machines = TR.machines.filter((x) => x !== d.trMachine);
      store.set("train.machines", JSON.stringify(TR.machines)); TR.form = null; loadOverview(); return;
    }
    if (d.trBoth !== undefined) { TR.both = t.checked; store.set("train.both", TR.both ? "1" : "0"); TR.form = null; loadOverview(); return; }
    if (d.trSel) {   // the ticks always show TR.sel, so a merge or a settings file that changes it shows too
      delete t.dataset.touched;
      if (t.checked) { if (!TR.sel.includes(d.trSel)) TR.sel.push(d.trSel); } else TR.sel = TR.sel.filter((x) => x !== d.trSel);
      saveSel(); loadOverview();
    }
    else if (d.trSet === "assistant_only") { TR.form.assistant_only = t.checked; markEdited(); paint(); }
    else if (d.trSet === "device") { TR.form.device = t.value; markEdited(); paint(); }
    else if (d.trAct === "files") { uploadFiles(Array.from(t.files || [])); t.value = ""; }
    else if (d.trAct === "settings-file") { const file = t.files && t.files[0]; t.value = ""; uploadSettings(file); }
    else if (d.trAct === "hours") {
      // Custom… from Auto starts the box at Auto's figure; from a fixed time the box already shows it.
      if (t.value === "custom") { if (!isAuto()) return; TR.hours = Math.max(0.05, Math.round(hoursNum() * 100) / 100); }
      else TR.hours = t.value === "auto" ? "auto" : +t.value;
      store.set("train.hours", TR.hours); TR.form = null; loadOverview();
    }
    else if (d.trAct === "hours-custom") {
      const h = Math.max(0.05, Math.min(720, +t.value || hoursNum() || 1));
      TR.hours = h; store.set("train.hours", h); TR.form = null; loadOverview();
    }
    else if (d.trAct === "model-pick") {
      TR.resume = !!t.value; TR.model = t.value; saveForm();
      const m = TR.ov.models.find((x) => x.name === t.value);
      if (m) { TR.form.learning_rate = m.resume_lr || +((m.learning_rate || 1e-3) * 0.3).toPrecision(2); markEdited(); toast("Learning rate set to " + TR.form.learning_rate + " for continuing, from this model's size and how trained it is (see the note below Start)."); }
      loadOverview();   // re-estimate time for the model being continued (its real size), not a fresh one
    }
    else if (d.trAct === "keep-best") { TR.keepBest = t.checked; paint(); }
    else if (d.trAct === "autoresume-pick") { TR.autoResume = t.value; store.set("train.autoresume", t.value); paint(); }
    else if (d.trAct === "ex-model") TR.exModel = t.value;
    else if (d.trAct === "net-src") { const s = L.net; s.src = t.value; store.set("train.netsrc", s.src); paint(); if (s.src && !(EV.trace && EV.trace.trained && EV.trace.model === s.src)) netRun(); }
    else if (d.trAct === "mp-file") {
      TR.mp.file = t.value; TR.mp.speakers = null; TR.mp.speaker = "";
      if (t.value) { try { const r = await getJSON("/api/train/speakers?name=" + encodeURIComponent(t.value)); if (r.ok) { TR.mp.speakers = r.speakers; TR.mp.speaker = r.speakers.length ? r.speakers[0].name : ""; } else toast(r.error); } catch (_) { toast("Couldn't read it."); } }
      paint();
    }
    else if (d.trAct === "mp-speaker") TR.mp.speaker = t.value;
    else if (d.trAct === "preset") { if (t.value) loadPreset(t.value); else resetSettings(); }
    else if (d.trAct === "q-preset") { TR.q.preset = t.value; TR.q.prompts = []; qPrompts(); saveQ(); paint(); if (t.value === "data") sampleFromData(); }
    else if (d.trAct === "q-heldout") { TR.q.held_out = t.value === "1"; saveQ(); sampleFromData(); }
    else if (d.trAct === "q-match") { TR.q.match = t.value; saveQ(); }
    else if (d.trAct === "q-count") { TR.q.count = Math.max(20, Math.min(100, +t.value || 20)); saveQ(); sampleFromData(); }
    else if (d.trAct === "q-pass") { TR.q.pass = +t.value; saveQ(); paint(); }
    else if (d.trAct === "mp-context") TR.mp.context = Math.max(1, Math.min(8, +t.value || 3));
    else if (d.trAct === "mp-names") { TR.mp.names = t.checked; paint(); }
    else if (d.trAct === "chat-model") { TR.chat.model = t.value; TR.chat.history = []; paint(); }
    else if (d.trIn === "ce.target") { L.ce.target = +t.value; paint(); }
  });
  document.addEventListener("change", (e) => {
    if (S.view !== "train" || !e.target.closest || !e.target.closest("#tr-ft")) return;
    const t = e.target;
    if (t.dataset.ftSet) { FT.sel = t.checked ? FT.sel.concat(t.dataset.ftSet) : FT.sel.filter((x) => x !== t.dataset.ftSet); paint(); return; }
    if (t.dataset.ft) { FT[t.dataset.ft] = t.value; if (t.dataset.ft === "base") paint(); }
  });
  document.addEventListener("dragover", (e) => { if (S.view === "train" && e.target.closest && e.target.closest(".tr-drop")) e.preventDefault(); });
  document.addEventListener("drop", (e) => { const z = S.view === "train" && e.target.closest && e.target.closest(".tr-drop"); if (z) { e.preventDefault(); uploadFiles(Array.from(e.dataTransfer.files || [])); } });
  window.addEventListener("resize", () => { if (S.view === "train") drawAll(); });
  // the whole-network picture: drag to move, pinch or ⌘/Ctrl + scroll to zoom, click a neuron, double-click to zoom in
  const bnCv = (e) => S.view === "train" && e.target && e.target.closest ? e.target.closest("[data-tr-bignet]") : null;
  const bnXY = (e, cv) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  document.addEventListener("pointerdown", (e) => {
    const cv = bnCv(e); if (!cv || !BN.view || (e.pointerType === "mouse" && e.button !== 0)) return;
    const [x, y] = bnXY(e, cv); if (!BN.ptr.size) BN.moved = false;
    BN.ptr.set(e.pointerId, { x, y, x0: x, y0: y }); try { cv.setPointerCapture(e.pointerId); } catch (_) { /* gone */ }
    if (BN.ptr.size > 1) BN.moved = true;
    bnTip(cv, null); cv.classList.add("grab");
  });
  document.addEventListener("pointermove", (e) => {
    const cv = bnCv(e); if (!cv || !BN.view) return;
    const [x, y] = bnXY(e, cv), p = BN.ptr.get(e.pointerId);
    if (!p) {                                        // just hovering: name the neuron under the pointer
      const h = e.pointerType === "mouse" ? bnHit(cv, x, y) : null, was = BN.hover; BN.hover = h;
      if (!h !== !was || (h && (h.ci !== was.ci || h.k !== was.k))) bnKick(false);
      bnTip(cv, h, x, y); return;
    }
    if (BN.ptr.size >= 2) {                          // two fingers: pinch to zoom, move them together to pan
      const [a, b] = Array.from(BN.ptr.values()), d0 = Math.hypot(a.x - b.x, a.y - b.y), m0 = [(a.x + b.x) / 2, (a.y + b.y) / 2];
      p.x = x; p.y = y;
      const d1 = Math.hypot(a.x - b.x, a.y - b.y), m1 = [(a.x + b.x) / 2, (a.y + b.y) / 2];
      if (d0 > 0) bnZoom(cv, d1 / d0, m1[0], m1[1]);
      bnPan(cv, m1[0] - m0[0], m1[1] - m0[1]); return;
    }
    if (!BN.moved && Math.hypot(x - p.x0, y - p.y0) > 4) BN.moved = true;
    if (BN.moved) bnPan(cv, x - p.x, y - p.y);
    p.x = x; p.y = y;
  });
  const bnUp = (e) => {
    const p = BN.ptr.get(e.pointerId); if (!p) return;
    BN.ptr.delete(e.pointerId);
    const cv = document.querySelector("[data-tr-bignet]"); if (!cv) return;
    if (e.type === "pointerup" && !BN.moved && !BN.ptr.size) bnSelect(bnHit(cv, p.x, p.y));
    if (!BN.ptr.size) { cv.classList.remove("grab"); if (BN.moved) bnKick(true); }
  };
  document.addEventListener("pointerup", bnUp);
  document.addEventListener("pointercancel", bnUp);
  document.addEventListener("pointerout", (e) => {
    const cv = bnCv(e); if (!cv || (e.relatedTarget && cv.contains(e.relatedTarget)) || BN.ptr.size) return;
    bnTip(cv, null); if (BN.hover) { BN.hover = null; bnKick(false); }
  });
  document.addEventListener("dblclick", (e) => { const cv = bnCv(e); if (!cv || !BN.view) return; e.preventDefault(); const [x, y] = bnXY(e, cv); bnZoom(cv, e.shiftKey ? 0.4 : 2.5, x, y); });
  document.addEventListener("wheel", (e) => {
    const cv = bnCv(e); if (!cv || !BN.view) return;
    const [x, y] = bnXY(e, cv), u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cv.clientHeight : 1;
    let dx = e.deltaX * u, dy = e.deltaY * u;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); bnZoom(cv, Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.006), x, y); return; }   // a trackpad pinch arrives as ctrl + scroll
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    if (bnPan(cv, -dx, -dy)) e.preventDefault();   // at the edge, let the page scroll instead
  }, { passive: false });
  document.addEventListener("keydown", (e) => {     // Esc anywhere leaves the page-filling picture (the browser's own full screen handles Esc itself)
    if (e.key === "Escape" && L.net.full && !fsEl() && !bnCv(e)) bnFull(false);
  });
  document.addEventListener("keydown", (e) => {
    const cv = bnCv(e); if (!cv || !BN.view) return;
    const k = e.key, step = 80;
    if (k === "+" || k === "=") bnZoom(cv, 1.6); else if (k === "-" || k === "_") bnZoom(cv, 1 / 1.6); else if (k === "0") bnFit();
    else if (k === "ArrowLeft") bnPan(cv, step, 0); else if (k === "ArrowRight") bnPan(cv, -step, 0);
    else if (k === "ArrowUp") bnPan(cv, 0, step); else if (k === "ArrowDown") bnPan(cv, 0, -step);
    else if (k === "Escape") { if (BN.sel || !L.net.full) bnSelect(null); else bnFull(false); }
    else if ((k === "f" || k === "F") && !e.metaKey && !e.ctrlKey && !e.altKey) bnFull(); else return;
    e.preventDefault();
  });

  V.train = {
    build() { L.net.full = false; NY.freshHTML($("#view"), html`<div id="tr-root"></div>`); paint(); loadOverview(); TR.since = 0; TR.lines = []; poll(); },
    update() { },
  };
})();
