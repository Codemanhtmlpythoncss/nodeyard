// The Tuning page: per-device AI settings, and CPU/GPU power, clock and overclock controls (tune.py does the work).
// Power changes are shown in full and need a "Run" before anything happens on the machine. Loaded after app.js.
(function () {
  "use strict";
  const { esc, html, raw, setHTML } = NY;
  const U = NY.ui;
  const { S, V, $, card, chip, toast, getJSON, postJSON, ago } = U;
  const TU = { data: null, timer: 0, open: {} };

  async function load() {
    try { const r = await getJSON("/api/tune"); if (r.ok) TU.data = r; } catch (e) { /* signed out */ }
    paint();
    clearTimeout(TU.timer);
    if (S.view === "tune" && TU.data && TU.data.nodes.some((n) => n.probing)) TU.timer = setTimeout(load, 2500);
  }
  async function post(url, body) {
    try { const r = await postJSON(url, body); if (!r.ok) { toast(r.error || "That didn't work."); return null; } return r; }
    catch (e) { toast(e.message || "That didn't work."); return null; }
  }
  const mhz = (khz) => (khz ? (khz / 1e6).toFixed(2) + " GHz" : "–");
  const gib = (b) => (b ? (b / 1073741824).toFixed(0) + " GB" : "–");

  function nodeCard(n) {
    const p = n.probe, ai = n.ai, cpu = n.cpu;
    const recommendedThreads = cpu.cores ? Math.max(1, cpu.cores - (n.roles.some((r) => /control-plane|master/.test(r)) ? 1 : 0)) : null;
    const tips = n.tips.length ? html`<div class="tu-tips">${n.tips.map((t, i) => html`<div class="tu-tip ${t.kind}">
        <div class="grow" style="min-width:0"><b>${t.what}</b><div class="muted small">${t.why}</div></div>
        ${t.fix ? html`<button class="btn small primary" data-tu-fix="${n.node}" data-i="${i}">${t.fix.ai ? "Save" : "Apply…"}</button>` : ""}</div>`)}</div>`
      : html`<div class="muted small">${p ? "Nothing to change: this machine is set up well for AI." : "Read this machine's settings for power and clock advice."}</div>`;
    const power = !p ? html`<div class="empty small">${n.probing ? html`<div class="spin"></div>Reading ${n.node}'s settings…` : n.probe_error ? html`<span class="bad-t">${n.probe_error}</span>` : "Not read yet."}
        <div class="mt"><button class="btn" data-tu-probe="${n.node}" ${n.probing || !n.ready ? "disabled" : ""}>${n.ready ? "Read settings" : "Node isn't ready"}</button></div></div>`
      : html`<div class="tu-grid" data-tu-form="${n.node}">
        ${p.governors && p.governors.length ? html`<label>CPU governor<select class="select" data-k="governor">${raw(p.governors.map((g) => '<option' + (g === p.governor ? " selected" : "") + ">" + esc(g) + "</option>").join(""))}</select>
          <span class="faint small">performance keeps the clock up between tokens</span></label>` : ""}
        ${p.hw_max ? html`<label>CPU speed limit <b data-tu-out="max">${Math.round((p.max || p.hw_max) / 1000)} MHz</b>
          <input type="range" data-k="max_mhz" min="${Math.round(p.hw_min / 1000)}" max="${Math.round(p.hw_max / 1000)}" step="100" value="${Math.round((p.max || p.hw_max) / 1000)}">
          <span class="faint small">${mhz(p.hw_min)} to ${mhz(p.hw_max)} (the hardware's own range)</span></label>` : ""}
        ${p.turbo != null ? html`<label class="row small"><input type="checkbox" data-k="turbo" ${p.turbo ? "checked" : ""}> Turbo boost</label>` : ""}
        ${p.swappiness != null ? html`<label>Swappiness <input class="input" type="number" min="0" max="100" data-k="swappiness" value="${p.swappiness}" style="width:90px">
          <span class="faint small">lower keeps the model in RAM (10 is good for AI)</span></label>` : ""}
        ${p.gpus.map((g) => html`<label>GPU ${g.index} power limit · ${g.name} <b data-tu-out="gpu${g.index}">${Math.round(g.power)} W</b>
          <input type="range" data-gpu="${g.index}" min="${Math.round(g.min)}" max="${Math.round(g.max)}" step="5" value="${Math.round(g.power)}">
          <span class="faint small">${Math.round(g.min)} to ${Math.round(g.max)} W · default ${Math.round(g.default)} W</span></label>`)}
        ${p.intel && p.rapl_pl1 && p.rapl_pl2 ? html`<label>CPU sustained power limit <b data-tu-out="pl1">${Math.round(p.rapl_pl1 / 1e6)} W</b>
          <input type="range" data-k="pl1_w" min="5" max="${Math.round(p.rapl_pl2 / 1e6)}" step="1" value="${Math.round(p.rapl_pl1 / 1e6)}">
          <span class="faint small">up to its ${Math.round(p.rapl_pl2 / 1e6)} W boost limit: higher holds the boost clock longer</span></label>` : ""}
        ${p.epps && p.epps.length ? html`<label>CPU energy preference<select class="select" data-k="epp">${raw(p.epps.map((g) => '<option' + (g === p.epp ? " selected" : "") + ">" + esc(g) + "</option>").join(""))}</select>
          <span class="faint small">performance clocks up the moment a token starts</span></label>` : ""}
        ${p.profiles && p.profiles.length ? html`<label>Platform profile<select class="select" data-k="profile">${raw(p.profiles.map((g) => '<option' + (g === p.profile ? " selected" : "") + ">" + esc(g) + "</option>").join(""))}</select>
          <span class="faint small">the firmware's power and fan setting</span></label>` : ""}
        ${(p.amdgpus || []).filter((g) => g.cap && g.cap_max).map((g) => html`<label>AMD GPU ${g.card} power cap <b data-tu-out="amd${g.card}">${g.cap} W</b>
          <input type="range" data-amd="${g.card}" min="10" max="${g.cap_max}" step="5" value="${g.cap}"><span class="faint small">up to ${g.cap_max} W</span></label>`)}
        ${n.pi_presets.length ? html`<label>Raspberry Pi overclock<select class="select" data-k="pi_preset"><option value="">Leave as it is</option>${raw(n.pi_presets.map((x) => '<option value="' + esc(x.id) + '">' + esc(x.label) + "</option>").join(""))}</select>
          <span class="faint small">Needs the official power supply and a fan or heatsink; applies after a reboot. ${p.pi.throttled && p.pi.throttled !== "0x0" ? "This Pi has been throttled: fix power or cooling first." : ""}</span></label>` : ""}
        <label class="row small"><input type="checkbox" data-k="persist" checked> Keep after a reboot <span class="faint">(on by default — uncheck to apply only until the next restart)</span></label>
        <div class="row wrap"><button class="btn primary" data-tu-review="${n.node}">Review changes…</button><button class="btn" data-tu-restore="${n.node}">Restore defaults…</button>
          <button class="btn small" data-tu-probe="${n.node}" ${n.probing ? "disabled" : ""}>Read again</button></div>
        <div class="faint small">Read ${n.probe_at ? ago(n.probe_at) + " ago" : ""}${p.model ? " · " + p.model : ""}</div>
      </div>`;
    return html`<section class="card tu-node">
      <div class="row wrap" style="gap:8px;align-items:baseline"><h3 style="margin:0">${n.node}</h3>
        ${n.roles.filter((r) => r !== "worker").map((r) => chip(r, "accent"))}${n.ai.main ? chip("runs the model", "violet") : n.ai.share_mib ? chip("holds model layers", "violet") : ""}
        ${n.gpus.length ? chip("GPU", "info") : ""}${!n.ready ? chip("not ready", "warn") : ""}<span class="grow"></span>
        <span class="muted small">${cpu.model || n.arch}${cpu.cores ? " · " + cpu.cores + " cores / " + (cpu.threads || cpu.cores) + " threads" : ""}${cpu.freq_mhz ? " · " + Math.round(cpu.freq_mhz) + " MHz now" : ""}${cpu.temp_c != null ? " · " + Math.round(cpu.temp_c) + " °C" : ""}</span></div>
      <h4>Suggestions</h4>${tips}
      <h4>AI on this machine</h4>
      <div class="tu-grid" data-tu-ai="${n.node}">
        <label>Threads for the model <input class="input" type="number" min="1" max="256" data-a="threads" value="${ai.saved.threads || ""}" placeholder="${recommendedThreads ? "auto (" + recommendedThreads + " suggested)" : "auto"}" style="width:170px">
          <span class="faint small">${ai.rpc_threads ? "The running model uses " + ai.rpc_threads + "." : "Not running here now."}</span></label>
        <label>Memory to keep free (GiB) <input class="input" type="number" min="0" max="64" step="0.5" data-a="reserve_gib" value="${ai.saved.reserve_gib != null ? ai.saved.reserve_gib : ""}" placeholder="auto (1)" style="width:120px">
          <span class="faint small">${n.mem_total ? gib(n.mem_total) + " in this machine. " : ""}Less leaves more room for the model.</span></label>
        <div class="row"><button class="btn" data-tu-ai-save="${n.node}">Save</button><span class="faint small">Used the next time you run or switch a model in AI › Models.</span></div>
      </div>
      <h4>Power and overclock</h4>${p && n.oc ? ocAdvice(n) : ""}${power}
      ${p ? kernelSection(n, p) : ""}
      ${p && p.k3s_service ? leanSection(n, p) : ""}
    </section>`;
  }
  // how far each overclock can go on this machine (tune.py oc_advice), with the recommended settings in one click
  function ocAdvice(n) {
    const o = n.oc;
    return html`<div class="tu-oc"><div class="row" style="justify-content:space-between;gap:8px;align-items:baseline"><b class="small">How far to push it</b>
        ${o.fix ? html`<button class="btn small primary" data-tu-oc="${n.node}">Review the recommended overclock…</button>` : ""}</div>
      ${o.lines.map((l) => html`<div class="tu-oc-line ${l.level}"><i class="dot ${l.level === "go" ? "good" : l.level === "stop" ? "bad" : "warn"}"></i><div><b class="small">${l.what}</b><div class="muted small">${l.advice}</div></div></div>`)}</div>`;
  }
  function kernelSection(n, p) {
    const deep = p.cstates_deep || 0;
    return html`<h4>AI kernel profile</h4><div class="tu-grid" data-tu-ak="${n.node}">
      <div class="muted small">Now: huge pages ${p.thp || "–"} · busy polling ${p.busy_poll ? "on" : "off"} · ${deep ? (p.cstates_deep_off ? p.cstates_deep_off + " of " + deep + " deep sleep states off" : deep + " deep sleep states on") : "no deep sleep states"}${p.readahead_dev ? " · read-ahead " + p.readahead + " KB on " + p.readahead_dev : ""}</div>
      <label class="row small"><input type="checkbox" data-ak="memory" checked> Huge pages and keep the model in RAM <span class="faint">(swappiness 10${p.numa_balancing != null ? ", no NUMA balancing" : ""})</span></label>
      <label class="row small"><input type="checkbox" data-ak="network" ${n.ai.share_mib || n.ai.main ? "checked" : ""}> Low-latency networking for the split model <span class="faint">(busy polling, bigger socket buffers)</span></label>
      ${deep ? html`<label class="row small"><input type="checkbox" data-ak="cstates"> Keep CPU cores out of deep sleep <span class="faint">(faster wake per token; more power and heat)</span></label>` : ""}
      ${p.readahead_dev ? html`<label class="row small"><input type="checkbox" data-ak="readahead" checked> Faster model loading <span class="faint">(4 MB read-ahead on ${p.readahead_dev})</span></label>` : ""}
      <label class="row small"><input type="checkbox" data-ak="persist" checked> Keep after a reboot <span class="faint">(on by default — uncheck for until the next restart)</span></label>
      <div class="row"><button class="btn" data-tu-ak-review="${n.node}">Review…</button><span class="faint small">Kernel settings that matter for LLMs, changed live; no new kernel to install.</span></div></div>`;
  }
  function leanSection(n, p) {
    const o = n.lean_options, server = p.k3s_service === "k3s";
    const comp = (key) => { const x = o && o[key]; if (!x || !x.present) return ""; return html`<label class="row small"><input type="checkbox" data-lk-disable="${key}" ${x.unused ? "checked" : "disabled"}> Turn off ${x.label} <span class="faint">(${x.why})</span></label>`; };
    return html`<h4>Lighter Kubernetes</h4><div class="tu-grid" data-tu-lk="${n.node}">
      <div class="muted small">k3s ${server ? "(control plane)" : "(agent)"} uses ${p.k3s_rss_kb ? Math.round(p.k3s_rss_kb / 1024) + " MB" : "–"}${p.containerd_rss_kb ? ", containerd " + Math.round(p.containerd_rss_kb / 1024) + " MB" : ""}${p.lean ? " · already tuned" : ""}</div>
      <label class="row small"><input type="checkbox" data-lk="gc" checked> Return memory sooner <span class="faint">(a soft memory limit; garbage collection keeps its normal pace)</span></label>
      <label class="row small"><input type="checkbox" data-lk="image_gc" checked> Delete unused container images sooner <span class="faint">(at 75% disk, down to 60%)</span></label>
      ${server ? html`${comp("traefik")}${comp("servicelb")}` : ""}
      <label class="row small"><input type="checkbox" data-lk="restart" checked> Restart k3s to use them <span class="faint">(running pods keep running; the API pauses ~20 s)</span></label>
      <div class="row"><button class="btn" data-tu-lk-review="${n.node}">Review…</button><span class="faint small">Trims the k3s you have without slowing it down.</span></div></div>`;
  }
  function paint() {
    if (S.view !== "tune" || !$("#tu-root")) return;
    const d = TU.data;
    if (!d) { setHTML($("#tu-root"), html`<div class="card"><div class="empty"><div class="spin"></div>Loading…</div></div>`); return; }
    if (document.activeElement && document.activeElement.closest && document.activeElement.closest("#tu-root input, #tu-root select")) return;   // (don't redraw what's being edited)
    setHTML($("#tu-root"), html`<div class="card tu-head"><div class="row wrap" style="justify-content:space-between;gap:10px"><div>
        <h2 style="margin:0">Tuning</h2><div class="muted small mt">Per-device settings for running AI, and power, clock and overclock controls. Nothing on a machine changes until you've seen exactly what will run and pressed Run. Every change is in the audit log.</div></div>
        <div class="row wrap" style="gap:6px"><button class="btn primary" data-tu-all>Tune all for performance</button><button class="btn" data-tu-all-temp title="Tune every machine for performance, but only until the next restart">…just until reboot</button><button class="btn" data-tu-probe="all">Read every machine</button><button class="btn" data-tu-reset-all>Reset all…</button></div></div>
        ${!d.agents ? html`<p class="warn-t small">Install the node agents (Processes page) for CPU and temperature details.</p>` : ""}</div>
      ${d.nodes.map(nodeCard)}`);
  }

  // ---- review, confirm, run ----
  function collect(node) {
    const f = $('[data-tu-form="' + node + '"]'), n = TU.data.nodes.find((x) => x.node === node), p = n.probe, out = {};
    const v = (k) => f.querySelector('[data-k="' + k + '"]');
    if (v("governor") && v("governor").value !== p.governor) out.governor = v("governor").value;
    if (v("max_mhz") && Math.abs(+v("max_mhz").value * 1000 - (p.max || p.hw_max)) > 50000) out.max_mhz = +v("max_mhz").value;
    if (v("turbo") && (v("turbo").checked ? 1 : 0) !== p.turbo) out.turbo = v("turbo").checked;
    if (v("swappiness") && +v("swappiness").value !== p.swappiness) out.swappiness = +v("swappiness").value;
    f.querySelectorAll("[data-gpu]").forEach((el) => { const g = p.gpus.find((x) => x.index === el.dataset.gpu); if (g && Math.abs(+el.value - g.power) >= 1) (out.gpu_power = out.gpu_power || {})[g.index] = +el.value; });
    if (v("pi_preset") && v("pi_preset").value) out.pi_preset = v("pi_preset").value;
    const oc = {};
    if (v("pl1_w") && +v("pl1_w").value !== Math.round(p.rapl_pl1 / 1e6)) oc.pl1_w = +v("pl1_w").value;
    if (v("epp") && v("epp").value !== p.epp) oc.epp = v("epp").value;
    if (v("profile") && v("profile").value !== p.profile) oc.profile = v("profile").value;
    f.querySelectorAll("[data-amd]").forEach((el) => { const g = (p.amdgpus || []).find((x) => x.card === el.dataset.amd); if (g && +el.value !== g.cap) (oc.amd_cap = oc.amd_cap || {})[g.card] = +el.value; });
    if (Object.keys(oc).length) out.oc = oc;
    // Send the keep-after-reboot choice explicitly: on by default, false is the opt-out.
    if (v("persist") && Object.keys(out).length) out.persist = v("persist").checked;
    return out;
  }
  async function review(node, settings) {
    if (!settings || !Object.keys(settings).length) { toast("Nothing has changed yet."); return; }
    const r = await post("/api/tune/apply", { node, settings, confirm: false }); if (!r) return;
    let dlg = document.getElementById("tu-dialog");
    if (!dlg) { dlg = document.createElement("div"); dlg.id = "tu-dialog"; document.body.appendChild(dlg); }
    const risky = (settings.pi_preset && settings.pi_preset !== "stock") || (settings.oc && settings.oc.pl1_w);
    setHTML(dlg, html`<div class="tu-back" data-tu-close></div><div class="tu-box" role="dialog" aria-modal="true" aria-label="Review changes on ${node}">
      <h3 style="margin-top:0">Change ${node}?</h3>
      <ul>${r.plan.map((x) => html`<li>${x}</li>`)}</ul>
      ${(r.skipped || []).length ? html`<p class="muted small">Already set, so left alone: ${r.skipped.join("; ")}.</p>` : ""}
      ${risky ? html`<p class="warn-t small">${settings.pi_preset ? "Overclocking runs the chip faster than it was sold at. It can make the machine crash or not boot until the change is undone (remove the \"nodeyard overclock\" lines from config.txt; a backup is kept next to it). Only do it with good cooling and the official power supply."
        : "A higher power limit makes it run warmer and the fan louder under load. The CPU still slows itself before it gets too hot, and Restore defaults puts the old limit back."}</p>` : ""}
      <details><summary class="small">What will run as root on ${node}</summary><pre class="hl-pre">${r.script}</pre></details>
      <div class="row wrap mt"><button class="btn primary" data-tu-run="${node}">Run on ${node}</button><button class="btn" data-tu-close>Cancel</button></div></div>`);
    dlg.dataset.node = node; dlg._settings = settings; dlg.hidden = false;
    dlg.querySelector("[data-tu-run]").focus();
  }
  // Tune all machines for performance in one go: the safe, reversible levers only — CPU governor and
  // energy/platform preference to "performance", and each GPU's power limit to its own maximum. Overclock
  // and CPU power limits are left per-machine (they're riskier and need a per-machine review).
  async function tuneAllPerformance(persist) {
    const d = TU.data; if (!d) { toast("Reading machines first…"); return; }
    const jobs = [];
    for (const n of d.nodes) {
      const p = n.probe; if (!n.ready || !p) continue;
      const s = {};
      if (p.governors && p.governors.includes("performance") && p.governor !== "performance") s.governor = "performance";
      if (p.epps && p.epps.includes("performance") && p.epp !== "performance") (s.oc = s.oc || {}).epp = "performance";
      if (p.profiles && p.profiles.includes("performance") && p.profile !== "performance") (s.oc = s.oc || {}).profile = "performance";
      (p.gpus || []).forEach((g) => { if (Math.round(g.power) < Math.round(g.max)) (s.gpu_power = s.gpu_power || {})[g.index] = Math.round(g.max); });
      if (Object.keys(s).length) jobs.push({ node: n.node, settings: s });
    }
    if (!jobs.length) { toast("Every machine is already set for performance. (Press “Read every machine” if some haven’t been read yet.)"); return; }
    const keep = persist !== false;
    if (!window.confirm("Set " + jobs.length + " machine" + (jobs.length === 1 ? "" : "s") + " to performance for the fastest AI?\n\n• CPU governor → performance\n• GPU power → each card’s maximum\n• Energy/platform preference → performance\n\n" + (keep ? "These are kept after a reboot (“Reset all” undoes them)." : "These apply only until the next restart.") + "\nThey run warmer and the fan is louder under load; the chips still slow themselves before overheating. Overclocking is NOT changed here.")) return;
    let ok = 0; const failed = [];
    for (const j of jobs) {
      const r = await post("/api/tune/apply", { node: j.node, settings: Object.assign({}, j.settings, { persist: keep }), confirm: true });
      if (r && r.ok) ok++; else failed.push(j.node);
    }
    toast("Performance applied to " + ok + " machine" + (ok === 1 ? "" : "s") + (keep ? ", kept after reboot" : " until the next restart") + (failed.length ? "; couldn’t on: " + failed.join(", ") : "") + ".");
    load().then(paint);
  }
  async function resetAll() {
    const r = await post("/api/tune/reset-all", { confirm: false }); if (!r) return;
    let dlg = document.getElementById("tu-dialog");
    if (!dlg) { dlg = document.createElement("div"); dlg.id = "tu-dialog"; document.body.appendChild(dlg); }
    const nothing = !r.plans.length && !r.ai.length;
    setHTML(dlg, html`<div class="tu-back" data-tu-close></div><div class="tu-box" role="dialog" aria-modal="true" aria-label="Reset every machine">
      <h3 style="margin-top:0">Reset every machine?</h3>
      ${r.plans.map((x) => html`<details><summary><b>${x.node}</b> <span class="muted small">${x.plan.length} change${x.plan.length === 1 ? "" : "s"}</span></summary><ul>${x.plan.map((l) => html`<li class="small">${l}</li>`)}</ul><pre class="hl-pre">${x.script}</pre></details>`)}
      ${r.ai.length ? html`<p class="small">AI threads and memory kept free go back to automatic on ${r.ai.join(", ")}.</p>` : ""}
      ${r.unread.length ? html`<p class="warn-t small">Not read yet, so left as they are: ${r.unread.join(", ")}. Press "Read every machine" first to include them.</p>` : ""}
      ${(r.untouched || []).length ? html`<p class="muted small">Never changed by nodeyard, so left as they are: ${r.untouched.join(", ")}.</p>` : ""}
      ${nothing ? html`<p class="muted">Nothing to reset: read the machines first.</p>` : ""}
      <div class="row wrap mt">${nothing ? "" : html`<button class="btn primary" data-tu-reset-run>Reset ${r.plans.length} machine${r.plans.length === 1 ? "" : "s"}</button>`}<button class="btn" data-tu-close>Cancel</button></div></div>`);
    dlg.hidden = false;
  }
  async function resetRun() {
    const dlg = document.getElementById("tu-dialog"), b = dlg.querySelector("[data-tu-reset-run]");
    b.disabled = true; b.textContent = "Resetting…";
    const r = await post("/api/tune/reset-all", { confirm: true });
    dlg.hidden = true;
    if (r) toast((r.done.length ? "Reset " + r.done.join(", ") + "." : "") + (Object.keys(r.failed).length ? " Failed: " + Object.entries(r.failed).map(([k, v]) => k + " (" + v + ")").join("; ") : "") + (r.ai_cleared.length ? " AI settings back to automatic." : ""));
    load();
  }
  async function run(node) {
    const dlg = document.getElementById("tu-dialog"), b = dlg.querySelector("[data-tu-run]");
    b.disabled = true; b.textContent = "Running…";
    const r = await post("/api/tune/apply", { node, settings: dlg._settings, confirm: true });
    dlg.hidden = true;
    if (r && (r.failed || []).length) {
      // what the machine really shows afterwards, not what was asked for
      setHTML(dlg, html`<div class="tu-back" data-tu-close></div><div class="tu-box" role="dialog" aria-modal="true" aria-label="Not everything took on ${node}">
        <h3 style="margin-top:0">Not everything took on ${node}</h3>
        <ul>${r.results.map((x) => html`<li>${x.ok ? chip("ok", "good") : chip("didn't take", "bad")} ${x.what}: now ${x.now == null ? "unknown" : String(x.now)}</li>`)}</ul>
        <p class="muted small">The machine refused or reset what isn't marked ok (a driver or firmware that doesn't allow it, or something else setting it back). Read again to check.</p>
        <div class="row wrap mt"><button class="btn" data-tu-close>Close</button></div></div>`);
      dlg.hidden = false;
    } else if (r) toast("Done on " + node + (r.results && r.results.length ? " and checked" : "") + ": " + r.done.join("; ") + ".");
    load();
  }
  document.addEventListener("click", async (e) => {
    const t = e.target;
    if (!t.closest || (!t.closest("#tu-root") && !t.closest("#tu-dialog"))) return;
    let b;
    if ((b = t.closest("[data-tu-close]"))) { document.getElementById("tu-dialog").hidden = true; return; }
    if ((b = t.closest("[data-tu-run]"))) { run(b.dataset.tuRun); return; }
    if (t.closest("[data-tu-all-temp]")) { tuneAllPerformance(false); return; }
    if (t.closest("[data-tu-all]")) { tuneAllPerformance(true); return; }
    if (t.closest("[data-tu-reset-all]")) { resetAll(); return; }
    if (t.closest("[data-tu-reset-run]")) { resetRun(); return; }
    if ((b = t.closest("[data-tu-oc]"))) { const n = TU.data.nodes.find((x) => x.node === b.dataset.tuOc); if (n && n.oc && n.oc.fix) review(n.node, n.oc.fix); return; }
    if ((b = t.closest("[data-tu-probe]"))) { b.disabled = true; const r = await post("/api/tune/probe", { node: b.dataset.tuProbe }); if (r) { TU.data = r; setTimeout(load, 1500); } return; }
    if ((b = t.closest("[data-tu-review]"))) { review(b.dataset.tuReview, collect(b.dataset.tuReview)); return; }
    if ((b = t.closest("[data-tu-restore]"))) { review(b.dataset.tuRestore, { restore: true }); return; }
    if ((b = t.closest("[data-tu-ak-review]"))) {
      const f = $('[data-tu-ak="' + b.dataset.tuAkReview + '"]'), c = (k) => { const el = f.querySelector('[data-ak="' + k + '"]'); return !!(el && el.checked); };
      const ak = { memory: c("memory"), network: c("network"), cstates: c("cstates"), readahead: c("readahead") };
      if (!Object.values(ak).some(Boolean)) { toast("Tick at least one."); return; }
      review(b.dataset.tuAkReview, { ai_kernel: ak, persist: c("persist") }); return;
    }
    if ((b = t.closest("[data-tu-lk-review]"))) {
      const f = $('[data-tu-lk="' + b.dataset.tuLkReview + '"]'), c = (k) => { const el = f.querySelector('[data-lk="' + k + '"]'); return !!(el && el.checked); };
      const disable = [...f.querySelectorAll("[data-lk-disable]")].filter((el) => el.checked && !el.disabled).map((el) => el.dataset.lkDisable);
      review(b.dataset.tuLkReview, { lean_k3s: { gc: c("gc"), image_gc: c("image_gc"), disable, restart: c("restart") } }); return;
    }
    if ((b = t.closest("[data-tu-ai-save]"))) {
      const f = $('[data-tu-ai="' + b.dataset.tuAiSave + '"]');
      const r = await post("/api/tune/ai", { node: b.dataset.tuAiSave, threads: f.querySelector('[data-a="threads"]').value, reserve_gib: f.querySelector('[data-a="reserve_gib"]').value });
      if (r) { TU.data = r; toast("Saved. It's used the next time you run or switch a model."); document.activeElement.blur(); paint(); }
      return;
    }
    if ((b = t.closest("[data-tu-fix]"))) {
      const n = TU.data.nodes.find((x) => x.node === b.dataset.tuFix), tip = n && n.tips[+b.dataset.i]; if (!tip || !tip.fix) return;
      if (tip.fix.ai) { const r = await post("/api/tune/ai", Object.assign({ node: n.node, reserve_gib: n.ai.saved.reserve_gib }, tip.fix.ai)); if (r) { TU.data = r; toast("Saved for the next model run."); paint(); } }
      else review(n.node, tip.fix);
    }
  });
  document.addEventListener("input", (e) => {
    const t = e.target; if (!t.closest || !t.closest("#tu-root")) return;
    const f = t.closest("[data-tu-form]"); if (!f) return;
    if (t.dataset.k === "max_mhz") f.querySelector('[data-tu-out="max"]').textContent = t.value + " MHz";
    if (t.dataset.gpu != null) f.querySelector('[data-tu-out="gpu' + t.dataset.gpu + '"]').textContent = t.value + " W";
    if (t.dataset.k === "pl1_w") f.querySelector('[data-tu-out="pl1"]').textContent = t.value + " W";
    if (t.dataset.amd != null) f.querySelector('[data-tu-out="amd' + t.dataset.amd + '"]').textContent = t.value + " W";
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { const d = document.getElementById("tu-dialog"); if (d && !d.hidden) d.hidden = true; } });

  V.tune = {
    build() { NY.freshHTML($("#view"), html`<div id="tu-root"></div>`); paint(); load(); },
    update() { },
  };
})();
