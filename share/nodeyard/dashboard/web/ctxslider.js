// The context length picker in the Run/Switch dialog (ai.js): a slider from 0 to the most the RAM can hold, which says
// while you drag it how much RAM would stay free and the least to leave. The numbers come from the server's plan
// (/api/ai/ctxmax, "ram"; ctxmax.py): what is in use now and the model itself are already taken off there, so only the
// context's part changes here. Loaded after app.js and before ai.js.
(function () {
  "use strict";
  const { html, raw, setHTML, fmt } = NY;
  const MiB = 1024 * 1024, STEP = 256, LEAST_CTX = 512, BLANK_CTX = 8192, TOP_CTX = 1048576;
  const FRESH = 120;               // seconds a figure is good for (ctxmax.py's FRESH)
  const answers = new Map();       // question -> its last answer: shown at once, then asked again

  // ---- the sums (the same ones as ctxplan.py: left_free_mib and places_plan's "least")
  // MiB this machine (or graphics card) keeps free with a context of ctx tokens. Below 0 it doesn't fit.
  const leftFree = (p, ctx, perTok) => p.free - p.other - Math.max(0, p.model + ctx * perTok * p.share / MiB - p.card);
  // The longest context that still leaves every machine its least.
  function safeCtx(ram, max) {
    let safe = max;
    ram.places.forEach((p) => {
      const room = p.free - p.other - p.least - p.model + p.card, perTok = ram.kv_per_tok * p.share / MiB;
      if (perTok > 0) safe = Math.min(safe, Math.floor(Math.max(0, room) / perTok / STEP) * STEP);
    });
    return safe;
  }
  // What a context of ctx tokens does to each machine, and which one gets tightest.
  function outlook(ram, ctx) {
    const rows = ram.places.map((p) => {
      const left = leftFree(p, ctx, ram.kv_per_tok), taken = p.free - p.other - left, model = Math.min(p.model, taken);
      return { name: p.name, gpu: p.gpu, total: p.total, use: p.total - p.free, model: model + p.other, ctx: taken - model, left, least: p.least,
        state: left < 0 ? "bad" : left < p.least - 1 ? "tight" : "ok" };
    });
    const worst = rows.reduce((a, b) => (b.left - b.least < a.left - a.least ? b : a));
    const sum = (k) => rows.reduce((n, r) => n + (r.gpu ? 0 : Math.max(0, r[k])), 0);
    return { rows, worst, free: sum("left"), use: sum("use"), model: sum("model"), ctx: sum("ctx"), least: sum("least") };
  }

  // ---- words
  const size = (mib) => fmt.bytes(Math.max(0, mib) * MiB, mib >= 1024 ? 1 : 0);
  const count = (n) => Math.round(n).toLocaleString();
  const where = (r) => (r.gpu ? "the graphics card in " + r.name : r.name);
  function verdict(o) {
    const w = o.worst;
    if (w.state === "bad") return { state: "bad", head: "This doesn't fit in RAM", text: "It is " + size(-w.left) + " too much for " + where(w) + ". Pick a shorter context." };
    if (o.rows.length === 1) {
      const head = size(w.left) + " of RAM would stay free on " + w.name;
      return w.state === "tight" ? { state: "tight", head: "Too tight: " + head, text: "Leave at least " + size(w.least) + " free, or the model can run out of memory and restart." }
        : { state: "ok", head, text: "Leave at least " + size(w.least) + " free." };
    }
    const has = " would have " + size(w.left) + " free, and needs at least " + size(w.least) + ".";
    return w.state === "tight" ? { state: "tight", head: "Too tight on " + where(w), text: "It" + has + " Without that the model can run out of memory and restart." }
      : { state: "ok", head: size(o.free) + " of RAM would stay free", text: "Tightest: " + where(w) + has };
  }
  function bars(o) {
    const w = (mib, r) => (Math.max(0, Math.min(100, mib / r.total * 100))).toFixed(2) + "%";
    return html`<ul class="ctx-rows">${o.rows.map((r) => html`<li class="${r.state}"><span class="ctx-name">${r.gpu ? r.name + " graphics card" : r.name}</span>
        <span class="ctx-bar" role="img" aria-label="${where(r)}: ${size(r.use)} in use now, ${size(r.model)} for the model, ${size(r.ctx)} for this context, ${r.left < 0 ? size(-r.left) + " too much" : size(r.left) + " free"} of ${size(r.total)}. Leave at least ${size(r.least)} free."><i class="use" style="width:${w(r.use, r)}"></i><i class="mdl" style="width:${w(r.model, r)}"></i><i class="ctx" style="width:${w(r.ctx, r)}"></i><i class="keep" style="width:${w(r.least, r)}"></i></span>
        <span class="ctx-left">${r.left < 0 ? size(-r.left) + " short" : size(r.left) + " free"} <span class="faint">of ${size(r.total)}</span></span></li>`)}</ul>
      <div class="legend ctx-legend"><span><i class="use"></i>In use now ${size(o.use)}</span><span><i class="mdl"></i>This model ${size(o.model)}</span><span><i class="ctx"></i>This context ${size(o.ctx)}</span><span><i class="keep"></i>Leave free ${size(o.least)}</span></div>`;
  }

  // ---- the form fields. o: {ctx: what the box starts with, max: Max for RAM ticked}
  const field = (o) => html`<div class="field-l ctx-pick" role="group" aria-label="Context length">
      <div class="ctx-head"><label for="ctx-tokens">Context length</label>
        <span class="ctx-num"><input class="input" id="ctx-tokens" data-v="ctx" type="number" inputmode="numeric" min="0" max="${TOP_CTX}" step="${STEP}" value="${o.ctx}" aria-describedby="ctx-verdict ctx-hint"> tokens</span></div>
      <div class="small">How much text it can remember. Attached files count.</div>
      <input class="ctx-range" type="range" data-ctx="range" min="0" max="${BLANK_CTX}" step="${STEP}" value="0" aria-label="Context length in tokens" disabled>
      <div class="ctx-ends" aria-hidden="true"><span>0</span><span data-ctx="top"></span></div>
      <div id="ctx-verdict" data-ctx="verdict"></div>
      <div class="ctx-hint" id="ctx-hint" data-ctx="hint" role="status"></div>
      <label class="check"><input type="checkbox" data-v="ctxmax" ${o.max ? raw("checked") : ""}> <span><b>Max for RAM</b>: use the longest safe context, worked out again when the model loads</span></label></div>`;

  const answerOf = (r) => (r && r.ok && +r.ctx > 0 ? {
    ctx: +r.ctx, max: Math.max(+r.ctx, +r.max || 0), trained: +r.trained || 0, exact: !!r.exact, pending: !!r.pending, note: r.note || "", loaded: r.measured_with || "",
    ram: r.ram && Array.isArray(r.ram.places) && r.ram.places.length && r.ram.kv_per_tok > 0 ? r.ram : null, until: Date.now() + Math.max(5, FRESH - (+r.age || 0)) * 1000,
  } : null);

  // Makes the fields in body work. o: {file, repo, local, closed: a promise that settles when the dialog closes}
  function attach(body, o) {
    const q = (s) => body.querySelector(s), part = (name) => q('[data-ctx="' + name + '"]');
    const box = q('[data-v="ctx"]'), ticked = q('[data-v="ctxmax"]'), kv = q('[data-v="kv"]'), auto = q('[data-v="auto"]'), range = part("range");
    const ticks = Array.from(body.querySelectorAll('input[type="checkbox"][data-v^="n-"]'));
    let answer = null, error = "", own = box.value, asked = "", turn = 0, timer = 0, closed = false;

    const tokens = () => (box.value.trim() === "" ? (ticked.checked && answer ? answer.ctx : BLANK_CTX) : Math.max(0, Math.round(+box.value) || 0));

    function draw() {
      const n = tokens(), load = Math.max(LEAST_CTX, n), on = !!answer, max = on ? answer.max : BLANK_CTX;
      const safe = on && answer.ram ? safeCtx(answer.ram, max) : max, o2 = on && answer.ram ? outlook(answer.ram, load) : null;
      range.disabled = !on;
      range.max = Math.ceil(max / STEP) * STEP;      // a model's own limit needn't be a whole step: pick() cuts it back
      range.value = on ? Math.min(n, +range.max) : 0;
      const at = (v) => Math.min(1, v / +range.max).toFixed(4);
      range.style.setProperty("--ok", on ? at(Math.min(n, safe)) : 0);
      range.style.setProperty("--at", on ? at(n) : 0);
      range.style.setProperty("--safe", safe >= max ? 2 : at(Math.max(n, safe)));   // 2: past the end, no warning part
      const v = o2 && verdict(o2);
      range.setAttribute("aria-valuetext", count(n) + " tokens" + (v ? ". " + v.head : ""));
      part("top").textContent = on ? count(max) + (answer.trained && max >= answer.trained ? ", the most this model can use" : ", the most the RAM can hold") : "";
      const notes = [];
      if (on && answer.ram) {
        if (safe < max) notes.push("Safe up to " + count(safe) + " tokens. Past that the RAM gets too tight.");
        if (answer.loaded) notes.push(answer.loaded === o.file ? "The memory this model holds now counts as free, because it restarts." : "The memory " + answer.loaded + " holds now counts as free, because it is unloaded first.");
        const card = answer.ram.places.find((p) => p.vram > 0);
        if (card) notes.push("The graphics card holds " + size(card.vram) + " of the model. " + (answer.ram.fast ? "Up to about " + count(answer.ram.fast) + " tokens it all stays there; a longer context moves part of it to RAM, so answers get slower." : "A longer context moves more of it to RAM, so answers get slower."));
      }
      if (n < LEAST_CTX) notes.push("It loads with " + LEAST_CTX + " tokens, the least a model can use.");
      if (on && answer.trained && n > answer.trained) notes.push("This model was made for up to " + count(answer.trained) + " tokens. Its answers get bad past that.");
      setHTML(part("verdict"), html`${v ? html`<p class="ctx-verdict ${v.state}"><b>${v.head}</b> <span>${v.text}</span></p>${bars(o2)}` : ""}${notes.map((t) => html`<p class="ctx-note">${t}</p>`)}`);
      const hint = part("hint");
      hint.classList.toggle("bad", !!error);
      hint.textContent = error ? error + (ticked.checked ? " You can still start: it sizes the context to the RAM when it loads." : " You can still type a number.")
        : !on ? "Reading each machine's free memory. This can take a few minutes on a slow cluster, and you can start without waiting."
          : answer.note && !answer.pending ? "These figures are from an earlier check. The newest one failed: " + answer.note
            : !answer.ram ? (answer.pending ? "Checking how much RAM is free…" : "")
              : answer.exact ? "" : "These figures are from an earlier check. Reading the free memory again…";
    }

    // which question the form asks now: the memory type and the machines change the answer
    function question() {
      const nodes = auto.checked ? "" : ticks.filter((el) => el.checked).map((el) => el.dataset.v.slice(2)).join(",");
      const p = { file: o.file, repo: o.repo || "", local: o.local ? "1" : "0", kv: kv.value || "f16", nodes };
      return "/api/ai/ctxmax?" + Object.keys(p).map((k) => k + "=" + encodeURIComponent(p[k])).join("&");
    }
    function show(a) {
      answer = a; error = "";
      if (ticked.checked) box.value = String(a.ctx);
      draw();
    }
    const again = (mine, url, wait, ms) => { clearTimeout(timer); timer = setTimeout(() => ask(mine, url, wait), ms); };
    async function ask(mine, url, wait) {
      if (closed || mine !== turn) return;
      if (document.hidden) { again(mine, url, wait, 3000); return; }   // nobody is looking: don't make the cluster plan
      let r = null;
      try { r = await NY.ui.getJSON(url + "&wait=" + wait); } catch (e) { /* said below */ }
      if (closed || mine !== turn) return;
      const a = answerOf(r);
      if (a) {
        answers.set(url, a); show(a);
        if (a.pending) again(mine, url, 2.5, 1000);
        else if (a.exact) again(mine, url, 0, Math.max(1000, a.until - Date.now() + 500));   // RAM in use changes: keep it true
      } else if (r && r.ok && r.pending) {
        error = ""; draw(); again(mine, url, 2.5, 500);
      } else {
        answer = r ? null : answer;
        error = r ? r.error || "Couldn't work out how much fits." : "Couldn't reach the dashboard server.";
        draw();
        if (!r) again(mine, url, 0, 5000);
      }
    }
    function refresh() {
      const url = question();
      if (url === asked) return;
      asked = url; error = "";
      answer = answers.get(url) || null;
      if (answer) show(Object.assign({}, answer, { exact: answer.exact && Date.now() < answer.until, pending: true, note: "" })); else draw();
      ask(++turn, url, 0);
    }

    // moving the slider or typing is a choice of its own: it turns Max for RAM off
    const pick = () => { ticked.checked = false; box.placeholder = ""; own = box.value; draw(); };
    range.addEventListener("input", () => { box.value = String(Math.min(+range.value, answer ? answer.max : +range.value)); pick(); });
    box.addEventListener("input", pick);
    const toggled = () => {
      box.placeholder = ticked.checked ? "max" : "";
      box.value = ticked.checked ? (answer ? String(answer.ctx) : "") : own;
      draw();
    };
    ticked.addEventListener("change", toggled);
    [kv, auto].concat(ticks).forEach((el) => el.addEventListener("change", refresh));
    const stop = () => { closed = true; clearTimeout(timer); };
    o.closed.then(stop, stop);
    toggled();
    refresh();
  }

  // the "ctx" a run or switch gets from the dialog's values: "max", or a size the model can load with
  const chosen = (vals) => (vals.ctxmax ? "max" : String(vals.ctx).trim() === "" ? BLANK_CTX : Math.max(LEAST_CTX, Math.round(+vals.ctx) || 0));

  NY.ctxSlider = { field, attach, chosen, leftFree, safeCtx, outlook, verdict };
})();
