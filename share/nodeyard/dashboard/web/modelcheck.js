// Why can't the AI model be reached? Checks every step between this server and the model (modelpath.py) and says what to do.
// Any [data-model-check="<chat target>"] button opens it. Loaded after app.js.
(function () {
  "use strict";
  const { html, raw, setHTML } = NY;
  const { $, chip, postJSON, closeModals } = NY.ui;
  // Nothing more to learn from the machine itself for these, so the slower check doesn't start by itself
  const SETTLED = ["ok", "restarted", "none", "unloaded", "loading", "machine"];
  const STATE = { ok: ["good", "OK"], fail: ["bad", "Failed"], warn: ["warn", "Look here"], skip: ["", "Not tested"] };
  const M = { target: "split", run: 0, busy: false, from: null };
  const isOpen = () => $("#modelm").classList.contains("on");

  function buttons() {
    $("#modelagain").disabled = M.busy;
    $("#modelm").setAttribute("aria-busy", String(M.busy));
  }
  function result(r, note) {
    const good = r.ok && r.cause !== "restarted";
    return html`<div class="note ${good ? "good" : "bad"}"><b>${r.summary}</b>${r.fix ? html`<p>${r.fix}</p>` : ""}</div>
      ${note || ""}
      <ol class="full-list model-steps">${(r.steps || []).map((s) => { const [cls, word] = STATE[s.state] || STATE.skip; return html`<li><i class="dot ${cls}"></i><div class="grow"><b>${s.label}</b><span>${s.detail}</span></div>${chip(word, cls)}</li>`; })}</ol>
      ${(r.log || []).length ? html`<details ${good ? "" : raw("open")}><summary class="muted small">The model's last log lines</summary><div class="logbox wrap" tabindex="0">${r.log.join("\n")}</div></details>` : ""}`;
  }
  async function check(deep, before) {
    const run = ++M.run, body = $("#modelbody"), started = Date.now(), current = () => run === M.run && isOpen();
    M.busy = true; buttons();
    const wait = html`<div class="full-wait"><div class="spin"></div><div><b>${deep ? "Looking from the model's own machine…" : "Checking the way to the model…"}</b>
      <div class="muted small">${deep ? "This can take up to a minute. " : ""}<span id="model-time" aria-hidden="true"></span></div></div></div>`;
    setHTML(body, before ? result(before, wait) : wait);
    const timer = setInterval(() => { const el = $("#model-time"); if (el && current()) el.textContent = Math.round((Date.now() - started) / 1000) + " s"; }, 500);
    let r;
    try { r = await postJSON("/api/ai/diagnose", { target: M.target, deep }); } catch (e) { r = { ok: false, error: e.message || "The dashboard didn't answer." }; }
    clearInterval(timer);
    if (!current()) return;                      // closed, or checked again in the meantime
    const seen = r.ok && r.result;
    if (seen && !deep && !SETTLED.includes(seen.cause)) return check(true, seen);
    M.busy = false; buttons();
    if (seen) setHTML(body, result(seen, deep || seen.cause === "none" ? "" : html`<p><button class="btn small" data-mc="deep">Look from the model's own machine too</button></p>`));
    else if (before) setHTML(body, result(before, html`<p class="bad-t">${r.error || "The deeper check didn't work."}</p>`));
    else setHTML(body, html`<p class="bad-t">${r.error || "The check didn't work."}</p>`);
  }
  function open(target, from) {
    closeModals();
    M.target = target || "split"; M.from = from;
    $("#scrim").classList.add("on"); $("#modelm").classList.add("on"); $("#modelm").focus();
    check(false);
  }
  document.addEventListener("click", (e) => {
    const opener = e.target.closest("[data-model-check]"), act = e.target.closest("[data-mc]");
    if (opener) { e.preventDefault(); open(opener.dataset.modelCheck, opener); return; }
    if (!act) return;
    if (act.dataset.mc === "close") { closeModals(); if (M.from && M.from.isConnected) M.from.focus(); }
    else if (!M.busy) check(act.dataset.mc === "deep");
  });
})();
