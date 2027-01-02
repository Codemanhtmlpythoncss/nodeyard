// The AI page: chat with the models running on your cluster, load and unload them, download new ones, search
// Hugging Face, and copy-paste examples for the API. Loaded after app.js, which it borrows its helpers from.
(function () {
  "use strict";
  const { esc, html, raw, setHTML, fmt } = NY;
  const U = NY.ui;
  const { S, V, $, $$, store, chip, statusChip, card, seg, empty, ago, toast, copyText, getJSON, postJSON, startJob, openJob } = U;
  const GiB = 1024 ** 3;
  const uid = () => Math.random().toString(36).slice(2, 10);
  const num = (n) => (n == null ? "–" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k" : String(n));

  const A = {
    blocks: {}, wanted: (() => { try { return JSON.parse(store.get("ai.wanted", "") || "null"); } catch (e) { return null; } })(), loadingModel: null,
    tab: store.get("ai.tab", "chat"), targets: null, targetsAt: 0, ollama: null, ollamaAt: 0, disk: null, diskAt: 0, diskErr: "", chats: [], cur: null, stream: null,
    search: { q: "", sort: "downloads", results: null, loading: false, error: "", files: {}, open: "" }, key: "", useKey: false, locked: false,
    attach: [], queued: {}, bridge: null, bridgePair: null, bridgeLoading: false, bridgeTimer: null,
    agentPrompt: null, agentPromptLoading: false,
  };
  const DEFAULT_CHAT_SETTINGS = { system: "", temperature: 0.7, max_tokens: 1024, compress: "auto", web: false, skills_auto: true, autofix: false, files: "ask", context_length: 8192, context_max: false };
  function chatDefaults() {
    let saved = {};
    try { saved = JSON.parse(store.get("ai.chatDefaults", "") || "{}"); } catch (e) { /* use defaults */ }
    const d = Object.assign({}, DEFAULT_CHAT_SETTINGS, saved);
    d.system = typeof d.system === "string" ? d.system.slice(0, 12000) : "";
    d.temperature = Number.isFinite(+d.temperature) && +d.temperature >= 0 && +d.temperature <= 2 ? +d.temperature : DEFAULT_CHAT_SETTINGS.temperature;
    d.max_tokens = Number.isInteger(+d.max_tokens) && +d.max_tokens >= 0 && +d.max_tokens <= 65536 ? +d.max_tokens : DEFAULT_CHAT_SETTINGS.max_tokens;
    d.context_length = Number.isInteger(+d.context_length) && +d.context_length >= 512 && +d.context_length <= 131072 ? +d.context_length : DEFAULT_CHAT_SETTINGS.context_length;
    d.compress = d.compress === "off" ? "off" : "auto";
    d.web = d.web === true; d.skills_auto = d.skills_auto !== false; d.autofix = false;  // never auto-run by default; opt in per chat
    d.files = ["ask", "always", "never"].includes(d.files) ? d.files : "ask";
    d.context_max = d.context_max === true;
    return d;
  }
  // the context to start a model with, from the defaults: "max" (fit free RAM) or the fixed number
  const defaultCtx = () => { const d = chatDefaults(); return d.context_max ? "max" : d.context_length; };
  const INVENTORY_TTL = 30 * 24 * 60 * 60 * 1000;
  function readSavedInventory() {
    try {
      const saved = JSON.parse(store.get("ai.diskInventory", "") || "null");
      if (!saved || !Array.isArray(saved.nodes)) return null;
      const now = Date.now();
      const nodes = saved.nodes.filter((n) => n && typeof n.node === "string" && now - (+n.last_seen || +saved.saved_at || 0) <= INVENTORY_TTL);
      return nodes.length ? { saved_at: +saved.saved_at || now, nodes } : null;
    } catch (e) { return null; }
  }
  let savedInventory = readSavedInventory();
  if (savedInventory) {
    A.disk = { ok: true, nodes: savedInventory.nodes.map((n) => Object.assign({}, n, { inventory_stale: true,
      scan_error: n.scan_error || "Showing the last saved location while this machine is checked." })),
      downloads: [], in_use: "", scanning: true, inventory_stale: true, scan_error: "Checking the saved model locations.", updated: savedInventory.saved_at / 1000 };
  }
  function writeSavedInventory(nodes) {
    const now = Date.now(), saved = [];
    for (const n of nodes || []) {
      const items = (n.items || []).filter((it) => it.kind === "model" && typeof it.name === "string").slice(0, 500);
      if (!items.length || typeof n.node !== "string") continue;
      const old = savedInventory && savedInventory.nodes.find((x) => x.node === n.node);
      const stale = !!(n.scan_error || n.inventory_stale);
      saved.push({ node: n.node, items, last_seen: stale ? +(old && old.last_seen || n.last_seen || now) : now,
        inventory_stale: stale, scan_error: stale ? (n.scan_error || "Last saved location; this machine could not be checked.") : "" });
    }
    savedInventory = saved.length ? { saved_at: now, nodes: saved.slice(0, 100) } : null;
    store.set("ai.diskInventory", savedInventory ? JSON.stringify(savedInventory) : "");
    return savedInventory;
  }
  function mergeDiskInventory(data) {
    const saved = savedInventory || readSavedInventory();
    const old = new Map((saved && saved.nodes || []).map((n) => [n.node, n]));
    // Models the server deleted recently (from any tab, the Mac app or the CLI through the dashboard) are never
    // brought back from this browser's saved list, except on nodes the delete couldn't reach.
    const gone = new Map((data.deleted || []).map((d) => [d.file, d]));
    const deletedOn = (name, node) => { const d = gone.get(name); return !!d && !(d.kept_on || []).includes(node); };
    const now = Date.now(), incomplete = !!(data.scanning || data.inventory_stale || data.scan_error);
    const nodes = (data.nodes || []).map((n) => {
      const prior = old.get(n.node), stale = !!(data.scanning || data.inventory_stale || n.scan_error || n.inventory_stale);
      const currentItems = n.items || [];
      const present = new Set(currentItems.filter((it) => it.kind === "model").map((it) => it.name));
      const items = currentItems.slice();
      if (stale && prior) for (const it of prior.items || []) if (!present.has(it.name) && !deletedOn(it.name, n.node)) items.push(it);
      old.delete(n.node);
      return Object.assign({}, n, { items,
        inventory_stale: stale && !!prior || !!n.inventory_stale,
        scan_error: n.scan_error || (stale && prior ? "Last saved location; this machine could not be checked." : ""),
        last_seen: stale ? +(prior && prior.last_seen || n.last_seen || now) : now });
    });
    if (incomplete) for (const prior of old.values()) {
      if (now - (+prior.last_seen || 0) > INVENTORY_TTL) continue;
      nodes.push(Object.assign({}, prior, { items: (prior.items || []).filter((it) => !deletedOn(it.name, prior.node)), inventory_stale: true,
        scan_error: prior.scan_error || "This machine hasn't appeared in the latest disk scan." }));
    }
    const merged = Object.assign({}, data, { nodes });
    const complete = !data.scanning && !data.inventory_stale && !data.scan_error && !nodes.some((n) => n.scan_error || n.inventory_stale);
    if (complete) writeSavedInventory(nodes);
    else if (nodes.some((n) => (n.items || []).some((it) => it.kind === "model"))) writeSavedInventory(nodes);
    return merged;
  }
  function forgetSavedModel(file) {
    const nodes = (A.disk && A.disk.nodes || []).map((n) => Object.assign({}, n, { items: (n.items || []).filter((it) => !(it.kind === "model" && it.name === file)) }));
    if (A.disk) A.disk = Object.assign({}, A.disk, { nodes });
    const cached = savedInventory ? savedInventory.nodes.map((n) => Object.assign({}, n, { items: (n.items || []).filter((it) => it.name !== file) })) : [];
    writeSavedInventory(cached);
    if (S.view === "ai") U.queueRender();
  }
  try { A.chats = JSON.parse(store.get("chats", "[]")) || []; } catch (e) { A.chats = []; }
  // answers the last page was still receiving when it closed: offer to pick them up again.
  // Auto-run never survives a reload: running the model's code is always a deliberate, this-session choice.
  A.chats.forEach((c) => { c.autofix = false; (c.messages || []).forEach((m) => { if (m.lost && !m.error) m.error = "This answer was still arriving when the page closed."; }); });
  A.cur = store.get("chat.cur", "") || (A.chats[0] && A.chats[0].id) || "";
  const saveChats = () => {
    // attached files are kept too; if that doesn't fit in the browser's storage, only their names are
    const pack = (keep) => JSON.stringify(A.chats.slice(0, 30).map((c) => Object.assign({}, c, { messages: c.messages.slice(-200).map((m) => ({ role: m.role, content: m.content, meta: m.meta, ctxTok: m.ctxTok || undefined, thinking: m.thinking, error: m.error || undefined, cut: m.cut || undefined, agent: m.agent || undefined, workFiles: m.agent && workFiles(m).length ? workFiles(m) : undefined,
      // an answer still being written (or lost on the way) can be picked up again after a reload
      // (replayed from the start: what was shown may be a little ahead of the last event number noted)
      lost: m.pending && m.turn && m.turn.id ? { id: m.turn.id, seq: 0, boot: m.turn.boot, url: m.agent ? "/api/ai/agent" : "/api/ai/chat" } : m.lost || undefined,
      files: m.files ? m.files.map((f) => ({ name: f.name, size: f.size, kind: f.kind, mime: f.mime, width: f.width, height: f.height, text: keep ? f.text : null })) : undefined })) })));
    const put = (v) => { try { localStorage.setItem("nodeyard.chats", v); return true; } catch (e) { return false; } };
    try { put(pack(true)) || put(pack(false)); } catch (e) { /* storage blocked */ }
    store.set("chat.cur", A.cur || "");
  };

  // ------------------------------------------------------------------ data
  let targetsRequest = null, ollamaRequest = null;
  async function loadTargets(force) {
    if (!force && A.targetsAt && Date.now() - A.targetsAt < 8000) return;
    if (targetsRequest) return targetsRequest;
    targetsRequest = (async () => {
      try {
        const r = await getJSON("/api/ai/targets");
        A.targets = r.ok ? r : { targets: [], error: r.error, can_run: false, recent: [] };
        A.targetsAt = Date.now();
      } catch (e) { A.targetsAt = Date.now() - 5000; }   // (dashboard down: ask again in 3 s, not on every redraw)
      finally { targetsRequest = null; }
      if (S.view === "ai") U.queueRender();
    })();
    return targetsRequest;
  }
  async function loadOllama(force) {
    if (!force && A.ollama && Date.now() - A.ollamaAt < 6000) return;
    if (ollamaRequest) return ollamaRequest;
    ollamaRequest = (async () => {
      try {
        const r = await getJSON("/api/ai/ollama");
        A.ollama = r.ok ? r.pods : [];
        A.ollamaAt = Date.now();
      } catch (e) { A.ollamaAt = 0; }
      finally { ollamaRequest = null; }
      if (S.view === "ai" && (A.tab === "models" || A.tab === "search")) U.queueRender();
    })();
    return ollamaRequest;
  }
  let diskRequest = null, diskPollTimer = null, diskScanStartedAt = 0, diskRetryCount = 0;
  const DISK_SCAN_WATCHDOG_MS = 120000, completedDownloadRescans = new Map();
  function diskHasModel(data, file) {
    return ((data && data.nodes) || []).some((n) => (n.items || []).some((it) => it.kind === "model" && it.name === file));
  }
  async function loadDisk(force, refresh) {
    const dl = A.disk && A.disk.downloads && A.disk.downloads.some((d) => d.state === "running");
    if (!force && A.diskAt && Date.now() - A.diskAt < (dl ? 5000 : 30000)) return;
    if (diskRequest) return diskRequest;
    A.diskAt = Date.now();
    diskRequest = (async () => {
      let retryAfterDownload = false;
      try {
        const r = await getJSON("/api/ai/models" + (refresh ? "?refresh=1" : ""));
        if (r.ok) {
          A.disk = mergeDiskInventory(r); A.diskErr = "";
          if (r.scanning) {
            if (!diskScanStartedAt) diskScanStartedAt = Date.now();
            if (Date.now() - diskScanStartedAt > DISK_SCAN_WATCHDOG_MS) {
              const message = "The disk scan is taking too long. Showing the saved inventory; retry when the machines are responding.";
              A.disk = Object.assign({}, r, { scanning: false, scan_error: r.scan_error || message });
              A.diskErr = message; diskScanStartedAt = 0;
            }
          } else diskScanStartedAt = 0;
          if (A.disk && !A.disk.scanning) {
            (r.downloads || []).filter((d) => d.state === "done" && d.file).forEach((d) => {
              if (diskHasModel(r, d.file)) { completedDownloadRescans.delete(d.job); return; }
              // A Kubernetes download can finish just before its file is visible
              // to the disk helper. Retry briefly rather than leaving a model
              // out of the library after a successful download.
              const tries = completedDownloadRescans.get(d.job) || 0;
              if (tries < 8) { completedDownloadRescans.set(d.job, tries + 1); retryAfterDownload = true; }
            });
            while (completedDownloadRescans.size > 200) completedDownloadRescans.delete(completedDownloadRescans.keys().next().value);
          }
        } else {
          A.diskAt = Date.now() - 25000;
          A.diskErr = r.error || "Couldn't look at the disks."; diskScanStartedAt = 0;
          if (A.disk) A.disk = Object.assign({}, A.disk, { scanning: false, scan_error: A.diskErr });
        }
      } catch (e) {
        A.diskAt = Date.now() - 25000;
        A.diskErr = e.message || "Couldn't reach the dashboard server."; diskScanStartedAt = 0;
        if (A.disk) A.disk = Object.assign({}, A.disk, { scanning: false, scan_error: A.diskErr });
      }
      finally { diskRequest = null; }
      clearTimeout(diskPollTimer);
      if (A.disk && A.disk.scanning) diskPollTimer = setTimeout(() => loadDisk(true), 4000);
      else if (retryAfterDownload) diskPollTimer = setTimeout(() => loadDisk(true, true), 250);
      else if (A.diskErr || (A.disk && A.disk.scan_error)) {
        const delay = Math.min(60000, 5000 * (2 ** Math.min(diskRetryCount++, 4)));
        diskPollTimer = setTimeout(() => loadDisk(true, true), delay);
      } else diskRetryCount = 0;
      refreshModelPick();
      if (S.view === "ai" && (A.tab === "models" || A.tab === "search")) U.queueRender();
    })();
    return diskRequest;
  }
  // Automatic model unloading (lifecycle.py): the setting and what it is doing now.
  let lifeRequest = null, lifeTimer = null;
  async function loadLifecycle(force) {
    if (!force && A.life && Date.now() - A.lifeAt < 10000) return;
    if (lifeRequest) return lifeRequest;
    const seq = A.lifeSeq = (A.lifeSeq || 0) + 1;
    lifeRequest = (async () => {
      try {
        const r = await getJSON("/api/ai/lifecycle");
        if (seq !== A.lifeSeq) return;   // a save happened meanwhile: this answer is older than what is shown
        if (r.ok) { A.life = r; A.lifeErr = ""; } else A.lifeErr = r.error || "Couldn't read the automatic unloading setting.";
        A.lifeAt = Date.now();
      } catch (e) { A.lifeErr = e.message || "Couldn't reach the dashboard server."; A.lifeAt = Date.now(); }
      finally { lifeRequest = null; }
      clearTimeout(lifeTimer);
      if (S.view === "ai" && A.tab === "models") { lifeTimer = setTimeout(() => loadLifecycle(true), 15000); U.queueRender(); }
    })();
    return lifeRequest;
  }
  async function saveLifecycle(change) {
    if (A.lifeSaving) return;
    A.lifeSaving = true; A.lifeMsg = "Saving…"; A.lifeSeq = (A.lifeSeq || 0) + 1; U.queueRender();
    try {
      const r = await postJSON("/api/ai/lifecycle", change);
      A.lifeSeq++;
      if (r.ok) { A.life = r.view; A.lifeAt = Date.now(); A.lifeMsg = "Saved."; A.lifeCustom = false; }
      else { A.lifeMsg = ""; toast(r.error || "Couldn't save the setting."); }
    } catch (e) { A.lifeMsg = ""; toast(e.message || "Couldn't reach the dashboard server; the setting wasn't saved."); }
    finally { A.lifeSaving = false; U.queueRender(); setTimeout(() => { if (A.lifeMsg === "Saved.") { A.lifeMsg = ""; U.queueRender(); } }, 2500); }
  }
  const dur = (s) => (s < 90 ? Math.round(s) + " s" : s < 5400 ? Math.round(s / 60) + " min" : Math.floor(s / 3600) + " h" + (Math.round((s % 3600) / 60) ? " " + Math.round((s % 3600) / 60) + " min" : ""));
  function lifecycleCard() {
    const L = A.life;
    if (!L) return card("Model lifecycle", A.lifeErr ? html`<div class="empty"><b>Couldn't read this setting</b><div class="muted small">${A.lifeErr}</div></div>` : html`<div class="empty"><div class="spin"></div>Reading the setting…</div>`);
    const keep = L.settings.keep_loaded !== false, on = L.settings.enabled && !keep, reloadOn = L.settings.auto_reload && !keep;
    const idle = L.settings.idle_seconds, preset = L.presets.includes(idle) && !A.lifeCustom;
    const sp = L.split, busy = A.lifeSaving;
    const stateText = !sp ? "No split model is deployed." : {
      none: "", loading: "The split model is loading; idle time starts once it is ready.",
      checking: "Checking whether the split model is busy…",
      processing: "The split model is answering a request now, so it stays loaded.",
      idle: on ? "The split model has been idle for " + dur(sp.idle_for || 0) + "; it unloads in " + dur(sp.unload_in || 0) + " unless it is used." : "The split model has been idle for " + dur(sp.idle_for || 0) + ". Automatic unloading is off.",
      unload_pending: "The split model is past its idle time and unloads at the next check (when no other model task is running).",
      unloading: "Unloading the split model now…",
      unloaded: "The split model is unloaded (not in memory).",
      auto_unloaded: "The split model was unloaded automatically after being idle. It loads again when you choose it or send a chat.",
      unload_failed: "The last automatic unload failed: " + (sp.error || "unknown error") + (sp.retry_at ? " Retrying " + (sp.retry_at * 1000 > Date.now() ? "in " + dur(sp.retry_at - Date.now() / 1000) : "soon") + "." : ""),
      activity_unknown: "Nodeyard can't see whether the split model is busy" + (sp.activity_error ? " (" + sp.activity_error + ")" : "") + ", so it never unloads it automatically.",
    }[sp.state] || "";
    const reloadText = keep ? "Paused while Keep the model loaded is on." : !L.settings.auto_reload ? "Hourly reload is off." : !sp ? "It starts one hour after the split model is loaded." : ({
      off: "Hourly reload is off.",
      waiting_for_model: "Hourly reload starts after the split model is loaded and ready.",
      scheduled: "Next reload in " + dur(sp.reload_in == null ? 3600 : sp.reload_in) + "; it waits for the model to be idle.",
      waiting_for_idle: "Hourly reload is due. It is waiting for active replies and model jobs to finish.",
      unloading: "Refreshing the model: stopping its servers…",
      waiting_unload: "Refreshing the model: waiting for its servers to stop…",
      loading: "Refreshing the model: loading it again…",
    })[sp.reload_state] || "Hourly reload is waiting for the split model.";
    const reloadTone = sp && sp.reload_error ? "warn" : sp && ["unloading", "waiting_unload", "loading"].includes(sp.reload_state) ? "good" : "";
    const tone = !sp ? "" : sp.state === "unload_failed" || sp.state === "activity_unknown" ? "warn" : sp.state === "processing" || sp.state === "idle" ? "good" : "";
    const options = L.presets.map((v) => '<option value="' + v + '"' + (preset && v === idle ? " selected" : "") + ">" + esc(dur(v)) + "</option>").join("") + '<option value="custom"' + (preset ? "" : " selected") + ">Custom…</option>";
    return card("Model lifecycle", html`
      <label class="check"><input type="checkbox" id="lc-keep-loaded" ${keep ? raw("checked") : ""} ${busy ? raw("disabled") : ""}> <span><b>Keep the model loaded between chats</b><br><span class="muted small">Preloads the active split model after dashboard start and gives Ollama models used by chat an unlimited keep-alive. This uses memory while idle.</span></span></label>
      <label class="check mt" style="margin-left:22px"><input type="checkbox" id="lc-keep-warm" ${L.settings.keep_warm !== false ? raw("checked") : ""} ${busy || !keep ? raw("disabled") : ""}> <span><b>Keep it warm</b><br><span class="muted small">${keep ? "" : "Turn on Keep the model loaded first. "}Sends the loaded model a tiny request every few minutes while idle, so its memory stays resident and the first reply after a quiet spell isn't a slow cold start.</span></span></label>
      <label class="check mt"><input type="checkbox" id="lc-enabled" ${L.settings.enabled ? raw("checked") : ""} ${busy || keep ? raw("disabled") : ""}> <span><b>Automatically unload idle models</b><br><span class="muted small">${keep ? "Paused while Keep the model loaded is on. " : ""}Automatically unload models from memory after they have not been used for a specified period.</span></span></label>
      <label class="check mt"><input type="checkbox" id="lc-auto-reload" ${L.settings.auto_reload ? raw("checked") : ""} ${busy || keep ? raw("disabled") : ""}> <span><b>Automatically reload the split model every hour</b><br><span class="muted small">${keep ? "Paused while Keep the model loaded is on. " : ""}Refreshes the model when idle. An active reply is allowed to finish first.</span></span></label>
      <div class="row wrap mt" style="gap:8px;align-items:center"><label for="lc-idle" class="muted small">Unload after</label>
        ${raw('<select class="input" id="lc-idle" aria-label="Idle time before unloading"' + (busy || keep ? " disabled" : "") + ">" + options + "</select>")}
        ${preset ? "" : html`<input class="input" id="lc-custom" type="number" min="${L.min_idle / 60}" max="${L.max_idle / 60}" step="1" style="width:110px" value="${Math.round(idle / 60)}" aria-label="Custom idle time in minutes"><span class="muted small">minutes</span><button class="btn small" data-ai="lc-custom" ${busy || keep ? raw("disabled") : ""}>Apply</button>`}
        <span class="muted small">Now: <b>${dur(idle)}</b>${on ? "" : keep ? " (paused)" : " (off)"}</span>${A.lifeMsg ? html`<span class="small">${A.lifeMsg}</span>` : ""}</div>
      ${sp ? html`<div class="note small mt ${tone}"><b>${sp.alias || sp.model}</b>: ${stateText}<div class="mt ${reloadTone}"><b>Hourly refresh:</b> ${reloadText}${sp.reload_error ? html`<div class="muted">Last issue: ${sp.reload_error}; Nodeyard will retry.</div>` : ""}</div>${sp.warm_error ? html`<div class="mt"><b class="warn-t">Keep it warm:</b> the last request didn't get through. ${sp.warm_error} <button class="btn small" data-model-check="split">Find out why</button></div>` : ""}${sp.machines && sp.machines.length ? html`<div class="faint mt">Runs on ${sp.machines.join(", ")}; unloading stops all of them together.</div>` : ""}</div>` : html`<p class="muted small mt">${stateText} ${reloadText}</p>`}
      ${L.ollama.length ? html`<div class="mt"><div class="muted small">Ollama models in memory</div>${L.ollama.map((m) => html`<div class="row small" style="gap:8px"><span class="mono">${m.model}</span><span class="faint">${m.node}</span><span class="grow"></span><span class="muted">${m.busy ? "answering now" : keep ? "stays loaded while Keep the model loaded is on" : on ? (m.expires ? "unloads around " + new Date(m.expires).toLocaleTimeString() + " unless used" : "unloads after " + dur(idle) + " idle") : m.pinned ? "stays loaded (loaded from this page)" : (m.expires ? "Ollama's own timer: " + new Date(m.expires).toLocaleTimeString() : "Ollama's own timer")}</span></div>`)}</div>` : ""}
      ${L.events.length ? html`<details class="mt"><summary class="muted small">Recent activity (${L.events.length})</summary>${L.events.slice(0, 10).map((e) => html`<div class="row small" style="gap:8px"><span class="faint">${new Date(e.time * 1000).toLocaleTimeString()}</span>${e.ok === false ? chip("failed", "bad") : e.ok === true ? chip("done", "good") : chip("started")}<span>${e.message}</span></div>`)}</details>` : ""}
      <p class="muted small" style="margin:10px 0 0">When Keep the model loaded is on, Nodeyard preloads the active split model after dashboard start, keeps split models in memory between chats, and gives Ollama models used by chat an unlimited keep-alive. Turn it off to use the idle-unload and hourly-refresh controls above.</p>`,
      keep ? chip("keep loaded", "good") : on || reloadOn ? chip("active", "good") : chip("off"));
  }
  const targetList = () => (A.targets && A.targets.targets) || [];
  const splitState = () => (S.d && S.d.ai && S.d.ai.split) || null;
  const findTarget = (id) => targetList().find((t) => t.id === id);

  // ------------------------------------------------------------------ math (LaTeX the models write: \[..\], \(..\), $..$, $$..$$)
  // A small TeX-to-HTML reader: fractions, roots, sub/superscripts, \text, Greek and the usual symbols. No library.
  // @@tex-start
  const TEX_SYM = { alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν",
    xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
    Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω", sum: "∑", prod: "∏", int: "∫", oint: "∮", infty: "∞", cdot: "·", times: "×", div: "÷", pm: "±", mp: "∓", le: "≤", leq: "≤", ge: "≥", geq: "≥",
    ne: "≠", neq: "≠", approx: "≈", sim: "∼", equiv: "≡", propto: "∝", to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftarrow: "⇐", leftrightarrow: "↔", iff: "⇔", implies: "⇒",
    in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", cup: "∪", cap: "∩", emptyset: "∅", forall: "∀", exists: "∃", partial: "∂", nabla: "∇", ldots: "…", dots: "…", cdots: "⋯",
    vdots: "⋮", circ: "∘", deg: "°", angle: "∠", perp: "⊥", parallel: "∥", mid: "|", lvert: "|", rvert: "|", vert: "|", Vert: "‖", langle: "⟨", rangle: "⟩", lceil: "⌈", rceil: "⌉", lfloor: "⌊",
    rfloor: "⌋", neg: "¬", land: "∧", lor: "∨", wedge: "∧", vee: "∨", oplus: "⊕", otimes: "⊗", star: "⋆", ast: "∗", prime: "′", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ", aleph: "ℵ",
    quad: "\u2003", qquad: "\u2003\u2003", ",": "\u2009", ";": "\u2005", ":": "\u2005", "!": "", " ": " ", "{": "{", "}": "}", "%": "%", "_": "_", "&": "&", "#": "#", "$": "$", "|": "‖" };
  const TEX_WORD = new Set(["log", "ln", "exp", "sin", "cos", "tan", "sec", "csc", "cot", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "max", "min", "lim", "sup", "inf", "det", "gcd", "arg", "Pr", "mod"]);
  const TEX_TEXT = new Set(["text", "textrm", "textit", "textbf", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "operatorname", "mbox", "mathbb", "mathcal"]);
  const TEX_SKIP = new Set(["left", "right", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "displaystyle", "textstyle", "limits", "nolimits", "begin", "end"]);
  function texHTML(src) {
    let i = 0;
    const s = String(src || "");
    const word = () => { let w = ""; while (i < s.length && /[a-zA-Z]/.test(s[i])) w += s[i++]; return w; };
    const raw = () => {   // the text of a {group}, for \text{...}
      while (s[i] === " ") i++;
      if (s[i] !== "{") return s[i++] || "";
      let d = 0, out = ""; i++;
      while (i < s.length) { const c = s[i++]; if (c === "{") d++; else if (c === "}") { if (!d--) break; } out += c; }
      return out;
    };
    const atom = () => {  // one argument: {group}, \command or a character
      while (s[i] === " ") i++;
      if (s[i] === "{") { i++; return seq(true); }
      return one();
    };
    function cmd() {
      i++;   // the backslash
      let name = word();
      if (!name) name = s[i++] || "";
      if (name === "\\") return "<br>";
      if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "cfrac") { const a = atom(), b = atom(); return '<span class="tfrac"><span>' + a + "</span><span>" + b + "</span></span>"; }
      if (name === "binom") { const a = atom(), b = atom(); return '(<span class="tfrac nobar"><span>' + a + "</span><span>" + b + "</span></span>)"; }
      if (name === "sqrt") { let n = ""; if (s[i] === "[") { const j = s.indexOf("]", i); n = s.slice(i + 1, j < 0 ? s.length : j); i = j < 0 ? s.length : j + 1; } return (n ? "<sup>" + esc(n) + "</sup>" : "") + '√<span class="tsqrt">' + atom() + "</span>"; }
      if (TEX_TEXT.has(name)) return '<span class="ttext">' + esc(raw()) + "</span>";
      if (name === "hat" || name === "bar" || name === "overline" || name === "vec" || name === "tilde" || name === "dot") {
        const mark = { hat: "\u0302", bar: "\u0304", overline: "\u0305", vec: "\u20d7", tilde: "\u0303", dot: "\u0307" }[name];
        return atom() + mark;
      }
      if (TEX_SKIP.has(name)) { if (name === "begin" || name === "end") raw(); return ""; }
      if (TEX_WORD.has(name)) return '<span class="ttext">' + name + "</span>\u2009";
      if (name in TEX_SYM) return TEX_SYM[name];
      return esc(name);
    }
    function one() {
      const c = s[i];
      if (c === "\\") return cmd();
      i++;
      if (c === "^") return "<sup>" + atom() + "</sup>";
      if (c === "_") return "<sub>" + atom() + "</sub>";
      if (c === "&") return "\u2003";
      if (c === "~") return "\u00a0";
      if (c === "{") return seq(true);
      if (c === "}") return "";
      return /[a-zA-Z]/.test(c) ? "<i>" + c + "</i>" : esc(c);
    }
    function seq(group) {
      let out = "";
      while (i < s.length) {
        if (group && s[i] === "}") { i++; return out; }
        out += one();
      }
      return out;
    }
    return seq(false);
  }
  const mathSpan = (t, block) => '<span class="' + (block ? "tmath block" : "tmath") + '">' + texHTML(t.trim()) + "</span>";
  // \(..\), and $..$ that looks like math (not "$5 and $10")
  const INLINE_MATH = /(\\\([\s\S]+?\\\)|\$(?=[^\s$\d])[^$\n]*?[^\s$\\]\$(?![\d\w]))/;
  // @@tex-end
  // ------------------------------------------------------------------ markdown (everything is escaped first)
  const inlineText = (seg) => esc(seg)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, "$1<em>$2</em>").replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const inline = (t) => t.split(/(`[^`]+`)/).map((seg) => (/^`[^`]+`$/.test(seg) ? "<code>" + esc(seg.slice(1, -1)) + "</code>" :
    seg.split(INLINE_MATH).map((part, k) => (k % 2 ? mathSpan(part.startsWith("$") ? part.slice(1, -1) : part.slice(2, -2), false) : inlineText(part))).join(""))).join("");
  const tableCells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const RUNNABLE = { python: "python", py: "python", python3: "python", bash: "bash", sh: "bash", shell: "bash", zsh: "bash", javascript: "node", js: "node", node: "node" };
  const runOut = (r) => r.running ? '<div class="runout running"><span class="spin small"></span> Running…</div>' :
    '<div class="runout ' + (r.rc === 0 ? "ok" : "bad") + '"><div class="runhead"><b>' + (r.rc === 0 ? "✓ ran" : r.failed ? "✗ couldn't run" : "✗ failed (exit " + r.rc + ")") + "</b>" + (r.browser ? ' <span class="faint">in this browser</span>' : "") + (r.secs != null ? ' <span class="faint">' + r.secs + " s</span>" : "") +
    '<span class="grow"></span><button class="btn small ' + (r.rc === 0 ? "" : "primary") + '" data-ai="fix-code">' + (r.rc === 0 ? "Tell the AI the result" : "Ask the AI to fix it") + '</button></div><pre>' + esc(r.out || "(no output)") + "</pre></div>";
  const codeBlock = (lang, text, mi, bi) => {
    const run = RUNNABLE[(lang || "").toLowerCase()], c = curChat(), m = c && mi != null && mi >= 0 ? c.messages[mi] : null, r = m && m.runs && m.runs[bi];
    if (m && mi >= 0) { (A.blocks[mi] = A.blocks[mi] || [])[bi] = { lang: run || "", code: text }; }
    return '<div class="code" data-mi="' + mi + '" data-bi="' + bi + '" data-lang="' + esc(run || "") + '"><div class="code-head"><span>' + esc(lang || "text") + "</span><span>" + (run && mi != null && mi >= 0 ? '<button class="btn small primary" data-ai="run-code" title="Run it on your computer and see what happens">▶ Run</button> ' : "") +
      '<button class="btn small" data-ai="copy-code">Copy</button>' + (workFiles(m).length ? "" : ' <button class="btn small" data-ai="dl-code">Download</button>') + '</span></div><pre><code>' + esc(text) + "</code></pre>" +
      (run && mi != null && mi >= 0 ? '<label class="run-stdin"><span class="faint small">Input the program will read — one answer per line, if it asks for any (leave empty if it needs none):</span><textarea class="input small" data-ai-stdin rows="2" spellcheck="false" placeholder="e.g. for a rock-paper-scissors loop:&#10;rock&#10;quit">' + esc((r && r.stdin) || "") + "</textarea></label>" : "") +
      (r ? runOut(r) : "") + "</div>";
  };
  const toolCallName = (body) => { const m = /<function=([\w.-]+)>/.exec(body) || /"name"\s*:\s*"([^"]{1,80})"/.exec(body); return m ? m[1] : ""; };
  function toolTextNote(name, pending) {
    const c = curChat(), skills = c && (c.skills_auto !== false || (c.plugins || []).length), what = name ? " (<b>" + esc(name) + "</b>)" : "";
    return '<div class="agent-note tooltext" role="note"><svg class="icon"><use href="#i-warn"/></svg><span>' + (pending ? "The model is writing a tool call" + what + "…" :
      "The model wrote a tool call" + what + " as text, so nothing ran: this answer was written without AI skills. " +
      (skills ? "Press Regenerate to answer again with them." : "Turn them on with <code>/skills on</code> and ask again.")) + "</span></div>";
  }
  function md(src, mi, pending) {
    if (mi != null && mi >= 0) A.blocks[mi] = [];
    let bi = 0;
    let think = "";
    src = (src || "").replace(/<think>([\s\S]*?)(<\/think>|$)/g, (m, t) => { think += t; return ""; });
    // a tool call the model wrote as text (nothing runs it in a plain answer): a short note instead of raw XML
    const tcalls = [];
    src = src.split(/(```[\s\S]*?(?:```|$))/).map((part, k) => (k % 2 ? part :     // (not inside a code block: that one is shown)
      part.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)|<function=([\w.-]+)>[\s\S]*?(?:<\/function>|$)/g, (m, body, fn) => {
        tcalls.push(fn || toolCallName(body || "")); return "\n\n\u0001T" + (tcalls.length - 1) + "\u0001\n\n"; }))).join("");
    // files the model made: taken out first, put back as file cards after the markdown
    const pf = parseFiles(src);
    src = pf.text.replace(/```[\w+#.-]*[ \t]*\n((?:\s*\u0001F\d+\u0001\s*)+)```/g, "$1");
    if (pending) src = src.replace(/<\/?(?:f|fi|fil|file|fo|fol|fold|folde|folder)?(?:\s[^>\n]*)?$/, "");  // a tag still being written
    const out = []; let inCode = false, lang = "", code = [], list = null, para = [];
    const flushPara = () => { if (para.length) { out.push("<p>" + inline(para.join(" ")) + "</p>"); para = []; } };
    // an ordered list keeps the model's own numbers ("2." after a blank line is still item 2, not a new "1.")
    const flushList = () => { if (list) { out.push("<" + list.t + (list.start > 1 ? ' start="' + list.start + '"' : "") + ">" + list.items.map((x) => "<li>" + inline(x) + "</li>").join("") + "</" + list.t + ">"); list = null; } };
    const lines = src.replace(/\r/g, "").split("\n");
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (inCode) { if (/^\s*```/.test(line)) { out.push(codeBlock(lang, code.join("\n"), mi, bi++)); inCode = false; code = []; } else code.push(line); continue; }
      let m;
      if ((m = line.match(/^\s*```\s*([\w+#.-]*)/))) { flushPara(); flushList(); inCode = true; lang = m[1]; continue; }
      // display math: \[ .. \] or $$ .. $$, on one line or several
      if ((m = line.match(/^\s*(\\\[|\$\$)(.*)$/))) {
        const close = m[1] === "$$" ? "$$" : "\\]";
        let body = m[2], end = body.indexOf(close), k = li;
        while (end < 0 && k + 1 < lines.length) { body += "\n" + lines[++k]; end = body.indexOf(close); }
        if (end >= 0 || pending) {
          flushPara(); flushList();
          const rest = end >= 0 ? body.slice(end + close.length).trim() : "";
          out.push('<div class="tmath-wrap">' + mathSpan(end >= 0 ? body.slice(0, end) : body, true) + "</div>");
          if (rest) para.push(rest);
          li = k; continue;
        }
      }
      // tables: a | row |, then | --- | under it
      if (/^\s*\|.*\|/.test(line) || (/\|/.test(line) && li + 1 < lines.length && TABLE_SEP.test(lines[li + 1]) && /\|/.test(lines[li + 1]))) {
        if (li + 1 < lines.length && TABLE_SEP.test(lines[li + 1])) {
          flushPara(); flushList();
          const head = tableCells(line), align = tableCells(lines[li + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : ""));
          const cell = (tag, c, j) => "<" + tag + (align[j] ? ' style="text-align:' + align[j] + '"' : "") + ">" + inline(c) + "</" + tag + ">";
          let k = li + 2; const rows = [];
          while (k < lines.length && /\|/.test(lines[k]) && lines[k].trim()) rows.push(tableCells(lines[k++]));
          out.push('<div class="mdtable"><table><thead><tr>' + head.map((c, j) => cell("th", c, j)).join("") + "</tr></thead><tbody>" +
            rows.map((r) => "<tr>" + head.map((_, j) => cell("td", r[j] || "", j)).join("") + "</tr>").join("") + "</tbody></table></div>");
          li = k - 1; continue;
        }
      }
      if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) { flushPara(); flushList(); const n = Math.min(m[1].length + 2, 6); out.push("<h" + n + ">" + inline(m[2]) + "</h" + n + ">"); continue; }
      if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) { flushPara(); if (!list || list.t !== "ul") { flushList(); list = { t: "ul", items: [] }; } list.items.push(m[1]); continue; }
      if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) { flushPara(); if (!list || list.t !== "ol") { flushList(); list = { t: "ol", items: [], start: Math.min(+m[1], 1e6) || 1 }; } list.items.push(m[2]); continue; }
      if (list && list.items.length && /^\s{2,}\S/.test(line)) { list.items[list.items.length - 1] += " " + line.trim(); continue; }   // the item goes on
      if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); flushList(); out.push("<blockquote>" + inline(m[1]) + "</blockquote>"); continue; }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushPara(); flushList(); out.push("<hr>"); continue; }
      if (!line.trim()) { flushPara(); flushList(); continue; }
      flushList(); para.push(line.trim());
    }
    if (inCode) out.push(codeBlock(lang, code.join("\n"), -1, bi++));   // (still being written: no Run yet)
    flushPara(); flushList();
    const body = out.join("").replace(/<p>\u0001F(\d+)\u0001<\/p>/g, (m, k) => fileCard(pf.files[+k], mi, +k, pending)).replace(/\u0001F(\d+)\u0001/g, (m, k) => fileCard(pf.files[+k], mi, +k, pending))
      .replace(/<p>\u0001T(\d+)\u0001<\/p>/g, (m, k) => toolTextNote(tcalls[+k], pending)).replace(/\u0001T(\d+)\u0001/g, (m, k) => toolTextNote(tcalls[+k], pending));
    return (think.trim() ? '<details class="think"' + (pending ? " open" : "") + '><summary>' + (pending ? '<span class="spin small"></span> ' : "") + 'Model reasoning</summary><div>' + esc(think.trim()).replace(/\n/g, "<br>") + "</div></details>" : "") + body + filesBar(pf, mi, pending);
  }

  // ------------------------------------------------------------------ files the model makes
  // The model is asked (FILES_PROMPT) to write every file in a <file path="..."> block. Each shows as a
  // card to open, copy or download; several (or folders) also download together as one .zip.
  // (kept short: on a slow cluster every word of it is read at the start of a chat)
  const FILES_PROMPT = [
    "When asked to write or create a script, program, page, config or document, give each file in this format, not as plain text:",
    '<file path="folder/name.ext">',
    "complete file contents",
    "</file>",
    'Folders in the path make folders (app/src/main.py); an empty folder is <folder path="app/data"/>. Always the whole file, no ``` fences inside. Then say briefly what each file does and how to use it. Attached files arrive in the same format.',
  ].join("\n");
  // Replies only become files when you ask for one (or set the chat to "Always"): "write a script" stays a normal code block.
  const ASKS_FOR_FILE = new RegExp([
    // "make / give me / put it in ... a file": the file is what is being produced (at most 4 words in between, so "parses a log file" doesn't count)
    "\\b(?:make|create|generate|write|give|send|save|export|provide|produce|put|build)\\b\\s+(?:me\\s+|us\\s+)?(?:(?:a|an|the|that|this|it|them|those|these|new|single|one|separate|downloadable|\\.?\\w{1,12})\\s+){0,4}(?:files?|zips?|downloads?|downloadable|attachments?)\\b",
    "\\bas\\s+(?:an?\\s+)?(?:\\.?\\w{1,12}\\s+)?(?:file|zip)\\b",                      // "as a file", "as a .py file", "as a zip"
    "\\bdownload(?:able|s)?\\b",
    "\\b(?:save|export)\\s+(?:\\w+\\s+){0,3}(?:as|to|into)\\s+[\\w./-]+\\.\\w{1,5}\\b",   // "save it as app.py"
  ].join("|"), "i");
  function wantFiles(c, extra) {
    const mode = c.files === false || c.files === "never" ? "never" : c.files === "always" ? "always" : "ask";
    if (mode !== "ask") return mode === "always";
    const last = extra ? extra.content : ((c.messages.slice().reverse().find((m) => m.role === "user") || {}).content);
    return ASKS_FOR_FILE.test(last || "");
  }
  const FILE_RX = /<file\s+(?:path|name)\s*=\s*["']([^"'\n]{1,300})["'][^>\n]*>\n?([\s\S]*?)(<\/file>|$)/g;
  const FOLDER_RX = /<folder\s+(?:path|name)\s*=\s*["']([^"'\n]{1,300})["'][^>\n]*?\/?>(?:\s*<\/folder>)?/g;
  const cleanPath = (p) => p.replace(/\\/g, "/").split("/").filter((x) => x && x !== "." && x !== "..").map((x) => x.replace(/[\u0000-\u001f<>:"|?*]/g, "_").slice(0, 120)).join("/") || "file.txt";
  const baseName = (p) => p.split("/").pop() || "file.txt";
  function parseFiles(src) {
    const files = [], folders = [];
    const text = (src || "").replace(FILE_RX, (m, path, body, end) => {
      const fenced = body.match(/^\s*```[\w+#.-]*[ \t]*\n([\s\S]*?)\n?```\s*$/);  // (some models fence it anyway)
      files.push({ path: cleanPath(path), content: fenced ? fenced[1] + "\n" : body, done: !!end });
      return "\n\n\u0001F" + (files.length - 1) + "\u0001\n\n";
    }).replace(FOLDER_RX, (m, path) => { folders.push(cleanPath(path)); return ""; });
    return { text, files, folders };
  }
  const lineCount = (t) => (t ? t.split("\n").length - (t.endsWith("\n") ? 1 : 0) : 0);
  function fileCard(f, mi, k, pending) {
    if (!f) return "";
    const writing = pending && !f.done;
    return '<details class="filecard" data-mi="' + mi + '" data-fi="' + k + '"><summary><svg class="icon"><use href="#i-file"/></svg><span class="fname">' + esc(f.path) + '</span><span class="faint small nowrap">' +
      (writing ? "writing… " : !f.done ? '<span class="chip warn">unfinished: the answer stopped</span> ' : "") + lineCount(f.content) + " lines · " + fmt.bytes(f.content.length) + '</span><span class="grow"></span>' +
      (writing ? '<span class="spin small"></span>' : '<button class="btn small" data-ai="file-copy">Copy</button><button class="btn small primary" data-ai="file-dl"><svg class="icon"><use href="#i-download"/></svg>Download</button>') +
      "</summary><pre><code>" + esc(f.content) + "</code></pre></details>";
  }
  function filesBar(pf, mi, pending) {
    if (pending || !(pf.files.length > 1 || pf.folders.length)) return "";
    const n = pf.files.length, d = pf.folders.length;
    return '<div class="filebar"><svg class="icon"><use href="#i-zip"/></svg><span>' + n + " file" + (n === 1 ? "" : "s") + (d ? " and " + d + " empty folder" + (d === 1 ? "" : "s") : "") +
      '</span><span class="grow"></span><button class="btn small primary" data-ai="files-zip" data-mi="' + mi + '"><svg class="icon"><use href="#i-download"/></svg>Download all (.zip)</button></div>';
  }
  function saveBlob(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const saveText = (text, name) => saveBlob(new Blob([text], { type: "application/octet-stream" }), name);
  const msgFiles = (mi) => { const c = curChat(), m = c && c.messages[+mi]; return m ? parseFiles(m.content) : { files: [], folders: [] }; };
  function zipName(pf) {
    const paths = pf.files.map((f) => f.path).concat(pf.folders), tops = new Set(paths.map((p) => p.split("/")[0]));
    return (tops.size === 1 && paths.every((p) => p.includes("/")) ? [...tops][0] : "files") + ".zip";
  }
  // a .zip without compression ("stored"): small, and every unzip tool reads it
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function makeZip(entries) {  // [{path, text}] files, [{path, dir: true}] folders
    const enc = new TextEncoder(), parts = [], central = [], d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    let off = 0;
    for (const e of entries) {
      const name = enc.encode(e.dir ? e.path.replace(/\/?$/, "/") : e.path), data = e.dir ? new Uint8Array(0) : enc.encode(e.text), crc = crc32(data);
      const mode = e.dir ? 0o40755 : /^#!/.test(e.text || "") ? 0o100755 : 0o100644;
      const h = new DataView(new ArrayBuffer(30));
      [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, data.length, 4], [22, data.length, 4], [26, name.length, 2], [28, 0, 2]]
        .forEach(([o, v, n]) => (n === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true)));
      parts.push(new Uint8Array(h.buffer), name, data);
      const c = new DataView(new ArrayBuffer(46));
      [[0, 0x02014b50, 4], [4, 0x031e, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, data.length, 4], [24, data.length, 4], [28, name.length, 2],
        [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, ((mode << 16) | (e.dir ? 0x10 : 0)) >>> 0, 4], [42, off, 4]]
        .forEach(([o, v, n]) => (n === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true)));
      central.push(new Uint8Array(c.buffer), name);
      off += 30 + name.length + data.length;
    }
    const size = central.reduce((n, x) => n + x.length, 0), end = new DataView(new ArrayBuffer(22));
    [[0, 0x06054b50, 4], [8, entries.length, 2], [10, entries.length, 2], [12, size, 4], [16, off, 4]].forEach(([o, v, n]) => (n === 4 ? end.setUint32(o, v, true) : end.setUint16(o, v, true)));
    return new Blob(parts.concat(central, [new Uint8Array(end.buffer)]), { type: "application/zip" });
  }
  const EXT = { python: "py", py: "py", javascript: "js", js: "js", jsx: "jsx", typescript: "ts", ts: "ts", tsx: "tsx", bash: "sh", sh: "sh", shell: "sh", zsh: "sh", html: "html", css: "css", json: "json",
    yaml: "yaml", yml: "yml", markdown: "md", md: "md", c: "c", cpp: "cpp", "c++": "cpp", h: "h", java: "java", go: "go", rust: "rs", rs: "rs", ruby: "rb", php: "php", sql: "sql", powershell: "ps1",
    ps1: "ps1", toml: "toml", ini: "ini", xml: "xml", csv: "csv", lua: "lua", kotlin: "kt", swift: "swift", csharp: "cs", cs: "cs", r: "r", perl: "pl", dockerfile: "Dockerfile", makefile: "Makefile" };
  function codeName(lang, text) {
    const m = ((text.split("\n")[0] || "").trim()).match(/^(?:#|\/\/|--|;|<!--|\/\*)\s*(?:file(?:name)?:\s*)?([\w./-]+\.[A-Za-z0-9]{1,8})\s*(?:-->|\*\/)?$/);
    if (m) return baseName(cleanPath(m[1]));
    const e = EXT[(lang || "").toLowerCase()] || "txt";
    return /^[A-Z]/.test(e) ? e : "code." + e;
  }

  // ------------------------------------------------------------------ dialogs
  function dialog(title, body, okLabel, opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      const m = $("#confirmm");
      NY.freshHTML($("#confirmtitle"), title);
      NY.freshHTML($("#confirmbody"), body);
      const ok = $("#confirmok"), cancel = $("#confirmcancel");
      ok.textContent = okLabel || "OK";
      ok.className = "btn " + (opts.danger ? "danger" : "primary");
      $("#scrim").classList.add("on"); m.classList.add("on");
      const done = (v) => {
        m.classList.remove("on"); if (!S.drawer) $("#scrim").classList.remove("on");
        const vals = {}; $$("[data-v]", m).forEach((el) => { vals[el.dataset.v] = el.type === "checkbox" ? el.checked : el.value; });
        ok.onclick = cancel.onclick = null; resolve(v ? vals : null);
      };
      ok.onclick = () => done(true); cancel.onclick = () => done(false);
      // focus the first field you can see (some are folded away at the Beginner level), else the main button
      const first = $$("[data-v]", m).find((el) => el.offsetParent !== null);
      (first || ok).focus();
    });
  }

  // ------------------------------------------------------------------ view
  V.ai = {
    build() {
      A.built = null;
      NY.freshHTML($("#view"), html`<div class="toolbar"><span class="seg" id="ai-tabs" role="tablist">${[["chat", "Chat"], ["research", "Research"], ["models", "Models"], ["recommended", "Recommended"], ["search", "Find models"], ["permissions", "Permissions"], ["api", "API"]].map(([id, l]) => raw('<button data-ai-tab="' + id + '">' + l + "</button>"))}</span>
        <label class="model-pick"><span>AI model</span><select class="select" id="ai-model" aria-label="AI model: pick the one that runs on your cluster"><option>Loading…</option></select></label><span class="grow"></span><span id="ai-status"></span></div><div id="ai-pane"></div>`);
      loadTargets(true);
      loadDisk();
      loadBridge(true);
      if (!A.bridgeTimer) A.bridgeTimer = setInterval(() => { if (S.view === "ai") loadBridge(true); }, 10000);
      selectTab(A.tab);
    },
    update() { loadRemoteChats(); loadTargets(); if (A.tab === "models" || A.tab === "search") { loadOllama(); loadDisk(); } maybeOpenConsoleOnReady(); refreshTab(); },
  };
  // When the split model comes up on its own — the "Keep the model loaded" preload after startup, or
  // an automatic reload — open the chat console and focus the message box so you can type to it right
  // away. Fires once per load, on the false->true edge, and never steals focus mid-answer or when a
  // console is already focused. (Scoped to the AI page being open.)
  function maybeOpenConsoleOnReady() {
    const sp = S.d && S.d.ai && S.d.ai.split;
    const ready = !!(sp && sp.ready && sp.loaded !== false);
    const was = A.splitReadyWas;
    A.splitReadyWas = ready;
    if (!ready || was !== false) return;                 // only a genuine not-ready -> ready transition
    const keepOn = !(A.life && A.life.settings) || A.life.settings.keep_loaded !== false;   // keep-loaded is the default
    if (!keepOn || S.view !== "ai" || A.stream) return;  // only an automatic preload, on the page, not mid-answer
    if (A.tab === "chat" && document.activeElement && document.activeElement.id === "prompt") return;
    if (A.tab !== "chat") selectTab("chat");
    const ta = $("#prompt"); if (ta) { try { ta.focus(); } catch (e) { /* focus is best-effort */ } }
  }
  function selectTab(t) {
    A.tab = t; store.set("ai.tab", t);
    $$("#ai-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.aiTab === t));
    A.built = null;
    refreshTab();
    if (t === "models") { loadOllama(true); loadDisk(true); loadLifecycle(true); }
    else if (t === "search") { loadDisk(); loadOllama(); }
    else if (t === "research") loadResearchList();
    else if (t === "recommended") { loadRecommended(); loadOllama(); }
    else if (t === "permissions") { loadPerms(true); loadBridge(true); }
  }
  function refreshTab() {
    if (S.view !== "ai" || !$("#ai-pane")) return;
    const first = A.built !== A.tab;
    if (A.tab === "chat") (first ? buildChat : refreshChat)();
    else if (A.tab === "models") renderModels();
    else if (A.tab === "search") (first ? buildSearch : refreshSearch)();
    else if (A.tab === "research") (first ? buildResearch : refreshResearch)();
    else if (A.tab === "recommended") renderRecommended();
    else if (A.tab === "permissions") renderPermissions();
    else renderApi();
    A.built = A.tab;
    refreshModelPick();
    const sp = S.d && S.d.ai && S.d.ai.split;
    if (!A.perm && !A.permLoading) loadPerms();
    const permChip = A.perm ? raw('<button class="chip btnlike ' + (A.perm.mode === "all" ? "bad" : A.perm.mode === "auto" ? "warn" : "") + '" data-ai-tab-link="permissions" title="What the AI may do without asking">' + esc(PERM_LABEL[A.perm.mode]) + "</button>") : "";
    const modelChip = A.targets && A.targets.targets.length ? chip(plural(A.targets.targets.filter((t) => t.ready).length, "model") + " ready", "good") : (sp ? chip(sp.loaded === false ? "model unloaded" : sp.download === "running" ? "downloading" : "model loading" + (sp.load && sp.load.phase === "loading" && sp.load.pct != null && Number.isFinite(+sp.load.pct) ? " " + (+sp.load.pct).toFixed(0) + "%" : ""), "warn") : chip("no models running"));
    if (!A.search && !A.searchLoading) loadSearch();
    if (!A.agentPrompt && !A.agentPromptLoading) loadAgentPrompt();
    const searchChip = searchOff() ? raw('<button class="chip btnlike warn" data-ai-tab-link="permissions" title="The AI answers without searching the web">web search off</button>') : "";
    setHTML($("#ai-status"), html`${permChip} ${searchChip} ${modelChip}`);
  }
  async function postRun(action, params) {
    const body = Object.assign({ action }, params || {});
    let r;
    try { r = await postJSON("/api/run", body); }
    catch (e) { toast(e.message || "Couldn't reach the dashboard server."); return null; }
    if (r.answering) {
      const yes = await dialog("Model is answering", html`The model is answering another chat right now. Switch anyway? That answer will be cut off.`, "Switch anyway", { danger: true });
      if (!yes) { toast("Not switched."); return null; }
      try { r = await postJSON("/api/run", Object.assign({}, body, { force: true })); }
      catch (e) { toast(e.message || "Couldn't reach the dashboard server."); return null; }
    }
    return r;
  }
  async function startAIJob(button, action, params, onDone) {
    if (button && button.dataset.aiStarting === "1") return;
    const oldHTML = button && button.innerHTML;
    if (button) {
      button.dataset.aiStarting = "1";
      button.disabled = true;
      button.textContent = "Starting…";
    }
    try {
      if (action === "split-unload") {
        const r = await postRun(action, params);
        if (!r) return;
        if (!r.ok) { toast(r.error || "Couldn't start that."); return; }
        openJob(r.job, onDone);
      } else await startJob(action, params, onDone);
    }
    finally {
      if (button) {
        delete button.dataset.aiStarting;
        button.disabled = false;
        button.innerHTML = oldHTML;
      }
    }
  }
  const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");

  // ------------------------------------------------------------------ the AI model menu
  // Exactly the model files downloaded on your machines (from the same disk scan as Downloaded models).
  // Picking one runs it from the disk it is on: the old model is unloaded and its files deleted
  // (unless you keep them), then the new one loads. No download, no Hugging Face lookup.
  function installed() {
    const seen = {};
    ((A.disk && A.disk.nodes) || []).forEach((n) => (n.items || []).forEach((it) => {
      if (it.kind !== "model") return;
      const m = seen[it.name] || (seen[it.name] = { file: it.name, size: 0, node: n.node, nodes: [], unverified: [] });
      if ((it.bytes || 0) > m.size) { m.size = it.bytes || 0; m.node = n.node; }
      if (!m.nodes.includes(n.node)) m.nodes.push(n.node);
      if (n.scan_error && !m.unverified.includes(n.node)) m.unverified.push(n.node);
    }));
    return Object.values(seen).sort((a, b) => a.file.localeCompare(b.file));
  }
  function refreshModelPick() {
    const sel = $("#ai-model"); if (!sel || document.activeElement === sel) return;
    const sp = splitState(), running = (sp && sp.model) || "", shown = (A.wanted && A.wanted.file) || running, list = installed(), busy = A.targets && A.targets.busy;
    A.pick = {};
    const state = sp && sp.loaded === false ? "unloaded" : sp && sp.ready ? "running" : "loading";
    const opts = list.map((m) => { A.pick[m.file] = m; return '<option value="' + esc(m.file) + '"' + (m.file === shown ? " selected" : "") + ">" + esc(m.file.replace(/\.gguf$/i, "") + " · " + fmt.bytes(m.size, 1) + " · " + m.node + (m.file === running ? " · " + state : "")) + "</option>"; });
    if (A.wanted && A.disk && !A.pick[A.wanted.file]) { A.wanted = null; store.set("ai.wanted", ""); }
    const scanningEmpty = A.disk && A.disk.scanning && !((A.disk.nodes || []).some((n) => (n.items || []).some((it) => it.kind === "model")));
    const none = !A.disk || scanningEmpty ? "Looking at the disks…" : A.disk.scan_error ? "Disk scan incomplete · refresh Models" : !list.length ? "No GGUF models saved" : "No model running: pick one";
    const htmlStr = (shown && A.pick[shown] ? "" : '<option value="" selected>' + esc(running ? running.replace(/\.gguf$/i, "") + " · " + state : none) + "</option>") + opts.join("");
    if (sel.dataset.sig !== htmlStr) { sel.dataset.sig = htmlStr; sel.innerHTML = htmlStr; }
    sel.disabled = !!busy || !list.length;
    sel.title = busy ? "A change to the model is still running" : "";
  }
  // Picking a model only selects it: it is loaded (and waited for) when you send your next message.
  async function pickModel(sel) {
    const m = A.pick && A.pick[sel.value], sp = splitState(), c = curChat();
    sel.dataset.sig = ""; sel.blur();
    if (!m) { A.wanted = null; store.set("ai.wanted", ""); refreshModelPick(); refreshChat(); return; }
    if (sp && sp.model === m.file && sp.loaded !== false) {
      A.wanted = null; store.set("ai.wanted", "");
      if (c && c.target !== "split") { c.target = "split"; saveChats(); }
      refreshModelPick(); refreshChat(); return;
    }
    // Remember what was running when this was picked: if another client (yardcode, the Mac app, another tab)
    // changes the model before the next message, this pick is dropped instead of switching it back.
    A.wanted = { file: m.file, size: m.size, node: m.node, running: (sp && sp.model) || "", at: Date.now() }; store.set("ai.wanted", JSON.stringify(A.wanted));
    toast(m.file.replace(/\.gguf$/i, "") + " will load when you send your next message.");
    refreshModelPick(); refreshChat();
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const aliasFor = (file) => file.replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 40) || "model";
  const elapsedText = (ms) => {
    const seconds = Math.max(1, Math.floor(ms / 1000));
    return seconds < 60 ? seconds + " s" : Math.floor(seconds / 60) + " min" + (seconds % 60 ? " " + (seconds % 60) + " s" : "");
  };
  const busyChange = (message) => {
    const prefix = "Another change to the model is still running";
    if (typeof message !== "string" || !message.startsWith(prefix)) return null;
    const match = /\(([^)]*)\)/.exec(message);
    return (match && match[1] ? match[1] : "another model change").slice(0, 120);
  };
  // does sending need to load the selected model first?
  const WANTED_TTL = 30 * 60 * 1000;
  function wantedStillValid(sp) {
    const w = A.wanted;
    if (!w) return false;
    const stale = !w.at || Date.now() - w.at > WANTED_TTL || (sp && sp.model && sp.model !== w.file && sp.model !== (w.running || ""));
    if (stale) {
      if (sp && sp.model && sp.model !== w.file && w.at) toast("The cluster now runs " + sp.model.replace(/\.gguf$/i, "") + ", so your earlier pick (" + w.file.replace(/\.gguf$/i, "") + ") was dropped instead of switching models again.");
      A.wanted = null; store.set("ai.wanted", ""); return false;
    }
    return true;
  }
  const pendingLoad = (c) => { const sp = splitState(), t = c && findTarget(c.target);
    if (A.wanted && wantedStillValid(sp) && (!sp || sp.model !== A.wanted.file || sp.loaded === false)) return A.wanted;
    if (c && c.target && c.target !== "split" && t) return null;
    if (sp && sp.loaded === false) return { file: sp.model, same: true }; return null; };
  async function autoLoad(c, want) {
    const sp = splitState(), name = ((want && want.file) || (sp && sp.model) || "the model").replace(/\.gguf$/i, "");
    const initialModel = sp && sp.model, queuedUntil = Date.now() + 25 * 60 * 1000;
    const loading = A.loadingModel = { chat: c.id, file: (want && want.file) || (sp && sp.model) || "", name, t0: Date.now(), cancelled: false, line: "", waitingFor: "", answering: false };
    paintSend(); refreshChat();
    try {
      const startLoad = () => {
        const current = splitState();
        const sameNow = !want || (current && current.model === want.file) || (want.same && current && current.model === initialModel);
        if (sameNow) return postJSON("/api/run", { action: "split-load" });
        return postJSON("/api/run", { action: current ? "switch" : "deploy", local: true, file: want.file, ctx: defaultCtx(), alias: aliasFor(want.file), nodes: [], keep_old: true });
      };
      let r, alreadyLoading = false;
      for (;;) {
        if (loading.cancelled) return false;
        const current = splitState();
        if (current && current.model === loading.file && (current.ready || current.loaded === true)) { alreadyLoading = true; break; }
        r = await startLoad();
        if (loading.cancelled) return false;
        if (r.ok) break;
        const waitingFor = r.answering ? "the model to finish another chat's answer" : busyChange(r.error);
        if (!waitingFor) { toast(r.error || "Couldn't start loading the model."); return false; }
        if (Date.now() >= queuedUntil) { toast("Waited 25 minutes for another model change to finish. Please send your message again."); return false; }
        loading.waitingFor = waitingFor; loading.answering = !!r.answering; refreshChat();
        await sleep(Math.min(3000, queuedUntil - Date.now()));
        if (loading.cancelled) return false;
        if (Date.now() >= queuedUntil) { toast("Waited 25 minutes for another model change to finish. Please send your message again."); return false; }
      }
      loading.waitingFor = ""; loading.answering = false; refreshChat();
      if (!alreadyLoading) {
        let status = "running";
        while (status === "running") {
          await sleep(1500); if (loading.cancelled) return false;
          const j = await getJSON("/api/job?id=" + encodeURIComponent(r.job) + "&since=0"); status = j.status || "failed";
          loading.line = ((j.lines || []).slice(-1)[0] || "").trim(); refreshChat();
          if (status === "failed") { toast("Loading failed: " + loading.line); return false; }
        }
      }
      const end = Date.now() + 25 * 60 * 1000;      // the model server loads in the background: wait until it answers
      for (;;) {
        await loadTargets(true); const t = findTarget("split"); if (t && t.ready) break;
        if (loading.cancelled) return false;
        if (Date.now() > end) { toast("The model is still loading. Send again in a minute."); return false; }
        await sleep(3000); refreshChat();
      }
      c.target = "split"; A.wanted = null; store.set("ai.wanted", ""); saveChats(); refreshModelPick();
      return true;
    } catch (e) { toast("Couldn't load the model: " + (e.message || "the dashboard couldn't reach the server.")); return false; }
    finally { A.loadingModel = null; paintSend(); refreshChat(); loadDisk(true); }
  }


  // ---- chats shared with yardcode: kept on the server, listed here with a badge, continued here or there
  function rawToMessages(raw) {
    const out = []; let last = null;
    for (const m of raw || []) {
      if (m.role === "user") {
        if (["ack", "tool", "hook", "summary", "nudge"].includes(m.synthetic)) continue;
        out.push({ role: "user", content: (m.content || "").replace(/\n\n<environment>[\s\S]*?<\/environment>\s*$/, "") }); last = null;
      } else if (m.role === "assistant") {
        if (m.synthetic) continue;
        if (!last) { last = { role: "assistant", content: "", agent: true, tools: [] }; out.push(last); }
        if (m.content && m.content.trim()) last.content += (last.content ? "\n\n" : "") + m.content;
        for (const tc of m.tool_calls || []) {
          let a = ""; try { a = Object.values(JSON.parse(tc.function.arguments || "{}")).map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(", "); } catch (e) { a = (tc.function.arguments || "").slice(0, 60); }
          last.tools.push({ id: tc.id, name: tc.function.name, summary: tc.function.name + "(" + a.slice(0, 80) + ")", status: "ok" });
        }
      } else if (m.role === "tool" && last) {
        const x = last.tools.find((k) => k.id === m.tool_call_id); if (x) { x.text = (m.content || "").slice(0, 2500); x.result = (m.content || "").split("\n")[0].slice(0, 70); }
      }
    }
    return out.filter((m) => m.role === "user" || m.content || (m.tools && m.tools.length));
  }
  async function loadRemoteChats(force) {
    if (A.remoteBusy || (!force && A.remoteAt && Date.now() - A.remoteAt < 15000) || (force && A.remoteAt && Date.now() - A.remoteAt < 3000)) return;
    A.remoteBusy = true; A.remoteAt = Date.now();
    try {
      const r = await getJSON("/api/v1/chats"); if (!r || !r.ok) return;
      const ids = new Set((r.chats || []).map((x) => x.id)); let changed = false;
      for (const sm of r.chats || []) {
        let c = A.chats.find((x) => x.remote && x.remote.id === sm.id);
        if (c && (c.remote.updated >= sm.updated || (A.stream && A.stream.chat === c.id))) continue;
        let full; try { full = (await getJSON("/api/v1/chat?id=" + encodeURIComponent(sm.id))).chat; } catch (e) { continue; }
        if (!full) continue;
        const msgs = rawToMessages(full.messages);
        if (c) { c.messages = msgs; c.title = full.title || c.title; c.remote.updated = full.updated; c.remote.shown = msgs.length; }
        else { const d = chatDefaults(); A.chats.unshift({ id: uid(), title: full.title || "yardcode chat", target: (targetList().find((t) => t.ready) || {}).id || "", messages: msgs, system: d.system, temperature: d.temperature, max_tokens: d.max_tokens, compress: d.compress, web: d.web, skills_auto: d.skills_auto, autofix: d.autofix, files: d.files, plugins: [],
          created: (full.created || 0) * 1000 || Date.now(), remote: { id: sm.id, source: sm.source, host: sm.host, cwd: sm.cwd, updated: full.updated, shown: msgs.length } }); }
        changed = true;
      }
      const before = A.chats.length; A.chats = A.chats.filter((c) => !c.remote || ids.has(c.remote.id)); if (A.chats.length !== before) changed = true;
      if (changed) { if (A.cur && !curChat()) A.cur = (A.chats[0] || {}).id || ""; saveChats(); renderChatList(); if (!A.stream && $("#thread")) refreshChat(true); }
    } catch (e) { /* not signed in, or the server is busy: try again later */ } finally { A.remoteBusy = false; }
  }
  // after a turn in a shared chat: send what is new, so yardcode can carry on from here
  async function syncBack(c) {
    if (!c || !c.remote) return;
    const fresh = c.messages.slice(c.remote.shown || 0).filter((m) => !m.error && !m.pending);
    const raw = fresh.map((m) => ({ role: m.role, content: m.role === "user" ? apiContent(m, true) : (m.content || "") })).filter((m) => m.content);
    if (!raw.length) { c.remote.shown = c.messages.length; return; }
    try { const r = await postJSON("/api/v1/chats/append", { id: c.remote.id, messages: raw }); if (r.ok) { c.remote.shown = c.messages.length; c.remote.updated = r.updated; saveChats(); } } catch (e) { /* offline: it goes next time */ }
  }

  // ---- context size, compression and web research
  const estTokens = (msgs) => Math.round(msgs.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length :
    (m.content || []).reduce((sum, part) => sum + (part.type === "image_url" ? 3584 : (part.text || "").length), 0)) + 16, 0) / 3.5);
  const imagePayloadBytes = (msgs) => msgs.reduce((sum, m) => sum + (Array.isArray(m.content) ? m.content.reduce((n, part) => {
    const url = part.type === "image_url" && part.image_url && part.image_url.url;
    return n + (typeof url === "string" ? Math.floor((url.length - url.indexOf(",") - 1) * 3 / 4) : 0);
  }, 0) : 0), 0);
  // Context in use: the model's real count from the last answer that reported one (agent chats:
  // the AI's instructions, tool list, tool calls and files read, which the estimate can't see),
  // plus an estimate of what came after it; otherwise the estimate alone.
  const CTX_TIP = "How much of the model's memory this chat fills. In an agent chat this includes the AI's instructions, its tool list, every tool call and the files it read, not just the messages you see.";
  const READ_TIP = "Tokens read: text the model had to read before answering. A new agent chat starts with about 3,000 (the AI's instructions and tool list), plus your message and any files it opens. Text it still holds from the last answer is not read again. It holds one chat at a time, so after another chat, or 20 quiet minutes, it reads the whole chat again.";
  function ctxUsed(c) {
    const from = Math.min(c.summaryUpTo || 0, c.messages.length);
    for (let i = c.messages.length - 1; i >= from; i--) {
      const m = c.messages[i];
      if (m.ctxTok > 0 && !m.pending) return m.ctxTok + estTokens(c.messages.slice(i + 1).filter((x) => !x.error && !x.pending).map((x) => ({ content: x.content })));
    }
    return estTokens(chatMessages(c, null));
  }
  const chatCtx = (t) => (t && t.id === "split" ? +((splitState() && splitState().ctx) || chatDefaults().context_length) : 0);
  const SUMMARY_PROMPT = "Summarize the conversation so far so it can continue without the original messages. Use these sections and leave out empty ones: ## Request (what the user wants and any preferences), ## Done so far, ## Files and facts (exact names, numbers, errors), ## Decisions, ## Open questions and next steps. Be concise (under 350 words) but keep every detail needed to carry on. Never invent anything.";
  const WEB_PROMPT = "Some user messages include <web_results>: search results and page excerpts fetched from the internet for that question. Use them for current facts, quote carefully, and mention the source addresses you relied on. If they don't answer the question, say so.";
  // the messages the model gets: system prompt, a summary of what was compressed away, then the rest
  function chatMessages(c, extra, prune, dropPriorImages) {
    const sys = [wantFiles(c, extra) ? FILES_PROMPT : "", c.system || "", c.web ? WEB_PROMPT : ""].filter(Boolean).join("\n\n");
    const from = Math.min(c.summaryUpTo || 0, c.messages.length), out = sys ? [{ role: "system", content: sys }] : [];
    if (c.summary && from > 0) out.push({ role: "user", content: "[Summary of the earlier part of our conversation, compressed to save space]\n\n" + c.summary }, { role: "assistant", content: "Understood. I'll continue from that summary." });
    const rest = c.messages.slice(from).concat(extra ? [extra] : []).filter((m) => !m.error && !m.pending);
    const keepFrom = prune ? Math.max(0, rest.length - 4) : 0;   // pruning: old attached files and web pages are left out of what is sent
    return out.concat(rest.map((m, i) => ({ role: m.role, content: apiContent(m, i < keepFrom, dropPriorImages && i < rest.length - 1) })));
  }
  async function streamText(target, messages, maxTok, signal) {
    let text = "";
    const id = uid() + uid();
    if (signal) signal.addEventListener("abort", () => postJSON("/api/ai/stop", { id }).catch(() => {}), { once: true });
    for await (const j of followTurn({ url: "/api/ai/chat", id, signal, body: { target, messages, temperature: 0.2, max_tokens: maxTok, stream_id: id } })) {
      if (j === "[DONE]") continue;
      if (j.error) throw new Error(typeof j.error === "string" ? j.error : j.error.message || "The model reported an error.");
      const d = j.choices && j.choices[0] && j.choices[0].delta;
      if (d && d.content) text += d.content;
    }
    return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  }
  // Replace the older messages by a summary the model writes. Returns true if it compressed something.
  async function compressChat(c, opts) {
    const t = findTarget(c.target);
    if (!t || !t.ready) { if (opts && opts.manual) toast("That model isn't ready."); return false; }
    const from = Math.min(c.summaryUpTo || 0, c.messages.length);
    let cut = c.messages.length - 4;
    while (cut > from && c.messages[cut].role !== "user") cut--;      // never cut between a question and its answer
    if (cut - from < 2) { if (opts && opts.manual) toast("There isn't enough earlier conversation to compress yet."); return false; }
    const old = c.messages.slice(from, cut).filter((m) => !m.error && !m.pending);
    let transcript = old.map((m) => (m.role === "user" ? "USER: " : "ASSISTANT: ") + (apiContent(m, true) || "").slice(0, 2500)).join("\n\n");
    const budget = Math.max(2000, Math.floor(((chatCtx(t) || 8192) * 3.5) / 2));
    if (transcript.length > budget) transcript = transcript.slice(0, budget >> 1) + "\n... [middle left out] ...\n" + transcript.slice(-(budget >> 1));
    const prompt = (c.summary && from > 0 ? "Summary so far:\n" + c.summary + "\n\nMore of the conversation follows. Update the summary to include it.\n\n" : "") + "<conversation>\n" + transcript + "\n</conversation>\n\n" + SUMMARY_PROMPT;
    A.compressing = c.id; refreshChat();
    const ctrl = new AbortController(); A.sumCtrl = ctrl;
    try {
      const summary = await streamText(c.target, [{ role: "system", content: "You write precise summaries of conversations between a user and an AI assistant." }, { role: "user", content: prompt }], 700, ctrl.signal);
      if (!summary) throw new Error("The model returned an empty summary.");
      c.summary = summary; c.summaryUpTo = cut; saveChats();
      toast("Compressed " + (cut - from) + " earlier messages into a summary.");
      return true;
    } catch (e) {
      if (e.name !== "AbortError") toast("Couldn't compress: " + (e.message || e));
      return false;
    } finally { A.compressing = null; A.sumCtrl = null; renderThread(); refreshChat(); }
  }
  async function webResearch(query) {
    const r = await postJSON("/api/ai/web", { query: query.slice(0, 300) });
    if (!r.ok) throw new Error(r.error || "Web search failed.");
    return r;
  }


  // ---- plugins: the AI uses tools (search, pages, Wikipedia, maths, Python, files) while it answers
  const pluginList = (c) => {
    if (!A.plugins) { fetch("/api/ai/plugins", { cache: "no-store" }).then((r) => r.json()).then((j) => { A.plugins = j.plugins || []; const el = $("#plugin-list"); if (el) setHTML(el, pluginList(curChat() || c)); }).catch(() => {}); return html`<span class="muted small">Loading…</span>`; }
    const automatic = c.skills_auto !== false;
    return raw(A.plugins.map((p) => {
      const needsBridge = p.code && !p.available && /^connect your computer/i.test(p.why || "");
      return '<label class="check plug"><input type="checkbox" id="cp-' + esc(p.id) + '"' + (!automatic && (c.plugins || []).includes(p.id) ? " checked" : "") + ((p.available || needsBridge) && !automatic ? "" : " disabled") + '> <span><b>' + esc(p.label) + "</b>: " + esc(p.desc) +
        (p.available ? "" : ' <span class="faint">(' + esc(needsBridge ? "Connect your computer first" : p.why) + ")</span>") + "</span></label>";
    }).join(""));
  };
  // A model stuck in a loop makes the same calls over and over (A A A, or A B A B): show such a run once, with a count.
  const toolKey = (x) => x.name + "\u0000" + (x.summary || "");
  function groupTools(list) {
    const out = [];
    for (let i = 0; i < list.length;) {
      let period = 1, times = 1;
      for (let p = 1; p <= 3 && i + 2 * p <= list.length; p++) {
        let k = 1;
        while (i + (k + 1) * p <= list.length && list.slice(i + k * p, i + (k + 1) * p).every((x, j) => toolKey(x) === toolKey(list[i + j]))) k++;
        if (k > 1 && k * p > period * times) { period = p; times = k; }
      }
      for (let j = 0; j < period; j++) out.push({ first: list[i + j], last: list[i + (times - 1) * period + j], count: times });
      i += period * times;
    }
    return out;
  }
  // Files the AI changed in its work folder (pasted code, attachments, files it made): one download each, of the file as
  // it is now, once the answer is done. (Each step's edit is not a file of its own: the last one has them all.)
  // [path, chat] pairs; saved with the chat as m.workFiles, so they survive a reload (tool rows are not saved)
  const workFiles = (m) => { if (!m || !m.agent) return []; if (!m.tools) return m.workFiles || []; const seen = new Map(); for (const x of m.tools) if (x.file && x.chat && x.status === "ok") seen.set(x.file, x.chat); return [...seen]; };
  const workFilesHTML = (m) => {
    const fs = m.pending ? [] : workFiles(m); if (!fs.length) return "";
    return '<div class="workfiles"><svg class="icon"><use href="#i-file"/></svg><span>' + (fs.length === 1 ? "The finished file" : fs.length + " finished files") + '</span><span class="grow"></span>' +
      fs.map(([p, chat]) => '<a class="btn small primary" href="/api/ai/agent/file?chat=' + encodeURIComponent(chat) + "&amp;path=" + encodeURIComponent(p) + '" download="' + esc(baseName(p)) +
        '" title="Download ' + esc(p) + ' with all of the AI\'s changes"><svg class="icon"><use href="#i-download"/></svg><span>' + esc(baseName(p)) + "</span></a>").join("") + "</div>";
  };
  // Notes from the AI's helper (it stopped a loop, hit the step limit, compressed the context...): shown under the answer.
  const notesHTML = (m) => (m.notes || []).map((n) => '<div class="agent-note' + (n.stop ? " stop" : "") + '" role="status"><svg class="icon"><use href="#i-warn"/></svg><span>' + esc(n.text) + "</span></div>").join("");
  const toolsHTML = (m) => {
    if (!m.agent) return "";
    const todo = m.todos && m.todos.length ? '<div class="toolcard todo"><b>Tasks</b>' + m.todos.map((x) => '<div class="' + esc(x.status) + '">' + (x.status === "completed" ? "☒ " : x.status === "in_progress" ? "◐ " : "☐ ") + esc(x.content) + "</div>").join("") + "</div>" : "";
    const cards = groupTools(m.tools || []).map((g) => { const x = g.last, f = g.first, open = x.status === "running" && !m.pending;
      return '<details class="toolcard ' + (open ? "bad" : x.status || "") + '"><summary><span class="tdot"></span><b>' + esc(x.name) + "</b>" + (g.count > 1 ? '<span class="tcount" title="The same call, made ' + g.count + ' times">×' + g.count + "</span>" : "") +
      " <span class=\"mono small\">" + esc((x.summary || "").replace(/^[A-Za-z_]+\(/, "(")) + '</span>' + (x.bridgeName ? '<span class="bridge-ran">ran on ' + esc(x.bridgeName) + "</span>" : "") + '<span class="tres">' + esc(x.result || (open ? "No result" : x.status === "running" ? "running…" : "")) + "</span>" +
      "</summary>" +
      (f.text ? "<pre>" + esc(f.text) + "</pre>" : "") + (f.diff ? "<pre>" + esc(f.diff.join("\n")) + "</pre>" : "") + (x !== f && x.text && x.text !== f.text ? "<pre>" + esc(x.text) + "</pre>" : "") + "</details>"; }).join("");
    const p = m.perm, perm = p ? '<div class="permcard"><b>' + esc(p.tool) + "</b>: " + esc(p.reason || "needs your OK") + (p.risk ? '<div class="err">This ' + esc(p.risk) + ".</div>" : "") + (p.command ? "<pre>" + esc(p.command) + "</pre>" : "") + (p.target ? '<div class="mono small">' + esc(p.target) + "</div>" : "") +
      (p.diff ? "<pre>" + esc(p.diff.lines.join("\n")) + "</pre>" : "") + '<div class="row" style="gap:8px;margin-top:8px"><button class="btn primary small" data-ai="agent-allow">Allow</button>' + (p.suggest ? '<button class="btn small" data-ai="agent-always">Allow for this chat</button>' : "") + '<button class="btn small danger" data-ai="agent-deny">Deny</button></div></div>' : "";
    return todo + cards + perm;
  };
  function agentReply(c, a) {
    const m = c && c.messages.slice().reverse().find((x) => x.perm); if (!m) return;
    const p = m.perm; m.perm = null; paintLast();
    // If the answer doesn't reach the server the AI would wait forever: put the card back and say so.
    const restore = (why) => { if (!m.perm && m.pending) { m.perm = p; paintLast(); } toast(why); };
    postJSON("/api/ai/agent/reply", { chat: c.id, id: p.id, decision: a === "agent-deny" ? "deny" : "allow", scope: a === "agent-always" ? "session" : "once" })
      .then((r) => { if (!r.ok) restore(r.error || "Your answer didn't reach the AI. Try again."); })
      .catch(() => restore("Couldn't reach the dashboard server. Try again."));
  }
  // regen: answer the last message (already in the chat) again, from a fresh helper that gets the chat so far
  async function sendAgent(c, mine, text, t, regen) {
    if (regen) await postJSON("/api/ai/agent/reset", { chat: c.id }).catch(() => {});
    else { c.messages.push(mine); A.attach = []; renderAttach(); }
    if (c.title === "New chat") c.title = text.slice(0, 48);
    const history = c.messages.slice(0, -1).filter((m) => !m.error && !m.pending).map((m) => ({ role: m.role, content: m.content || "" }));
    const msg = { role: "assistant", content: "", thinking: "", pending: true, agent: true, tools: [], todos: null, perm: null };
    c.messages.push(msg); renderThread(); renderChatList();
    const sid = uid() + uid();
    return agentTurn(c, msg, t, { url: "/api/ai/agent", id: sid,
      body: { chat: c.id, turn: sid, target: c.target || "split", text: apiContent(mine), plugins: c.plugins, auto_skills: c.skills_auto !== false, history, max_tokens: c.max_tokens || 0, no_search: mine.noSearch || undefined } });
  }
  // One answer of the AI with skills: a new one (topts.body) or one picked up again (topts.seq, no body).
  async function agentTurn(c, msg, t, topts) {
    const ctrl = new AbortController(), st = { ctrl, chat: c.id, sid: topts.id, agent: true, queuedAt: 0 };
    A.stream = st; msg.pending = true; msg.error = ""; msg.lost = null; paintSend(); paintLast();
    const queue = await queueWait(c, topts.body ? t : null);   // a picked-up answer is already on the model
    const t0 = performance.now(); let raf = 0, usage = null, ended = false, helperGone = false;
    // Over the whole answer: tokens written (text, thinking and tool calls) and the time they took, and prompt tokens read.
    let genTok = 0, genSec = 0, readTok = 0, cachedTok = 0;
    const paint = () => { raf = 0; paintLast(); }, schedule = () => { if (!raf) raf = requestAnimationFrame(paint); };
    // Each model step's text is a paragraph of its own; a step that says exactly what an earlier one said is dropped.
    const said = new Set(); let segFrom = msg.content.length, newSeg = false;
    const normText = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
    try {
      for await (const ev of followTurn(Object.assign({}, topts, { signal: ctrl.signal, onState: (s, info) => turnState(msg, schedule)(s, info) }))) {
        if (ev.type === "text") {
          if (ev.delta) { queue.end(); liveTok(1); }
          if (newSeg && ev.delta && msg.content.trim()) { msg.content = msg.content.replace(/\s*$/, "\n\n"); segFrom = msg.content.length; }
          if (ev.delta) newSeg = false;
          msg.content += ev.delta; liveRead(msg);
        }
        else if (ev.type === "text_end") {
          const seg = normText(msg.content.slice(segFrom));
          if (seg && said.has(seg)) msg.content = msg.content.slice(0, segFrom).replace(/\s*$/, "");
          else if (seg) said.add(seg);
          newSeg = true;
        }
        else if (ev.type === "thinking") { if (ev.delta) { queue.end(); liveTok(1); } msg.thinking += ev.delta; }
        else if (ev.type === "gen") { queue.end(); liveTok(+ev.n || 1); }   // tokens of a tool call being written
        else if (ev.type === "progress") liveReadTok(readTok + Math.max(0, (+ev.done || 0) - (+ev.cached || 0)));
        else if (ev.type === "tool_use") msg.tools.push({ id: ev.id, name: ev.name, summary: ev.summary, status: "running" });
        else if (ev.type === "remote_tool") msg.tools.push({ id: ev.id, name: ev.name, summary: ev.summary || "", bridgeName: ev.bridge_name || "", status: "running" });
        else if (ev.type === "tool_result") { const x = msg.tools.find((k) => k.id === ev.id); if (x) { x.status = ev.ok ? "ok" : "bad"; x.result = ev.summary; x.text = (ev.text || "").slice(0, 2500); x.diff = ev.diff ? ev.diff.lines.slice(0, 40) : null; if (ev.file) { x.file = String(ev.file); x.chat = c.id; } } }
        else if (ev.type === "permission") msg.perm = ev;
        else if (ev.type === "auto_allowed") msg.tools.push({ id: "auto-" + uid(), name: ev.tool, summary: ev.summary, status: "ok", result: "allowed automatically" });
        else if (ev.type === "todos") msg.todos = ev.items;
        else if (ev.type === "injected") {   // a message sent with "Send now" went in: show it where the AI read it
          const next = sentNowArrived(c, msg, ev);
          if (next) { msg = next; said.clear(); segFrom = 0; newSeg = false; }
        }
        else if (ev.type === "usage") {
          usage = ev;
          if (+ev.prompt > 0) msg.ctxTok = +ev.prompt + (+ev.completion || 0);   // the model's real count: instructions, tools and all
          readTok += Math.max(0, +(ev.read != null ? ev.read : ev.prompt) || 0); cachedTok += +ev.cached || 0; liveReadTok(readTok);
          if (+ev.completion > 0 && +ev.tok_s > 0) { genTok += +ev.completion; genSec += ev.completion / ev.tok_s; }
        }
        else if (ev.type === "error") { msg.error = ev.text; if (/stopped in the middle/i.test(ev.text || "")) msg.cut = true; }
        else if (ev.type === "warn" && ev.text) { msg.notes = msg.notes || []; if (!msg.notes.some((n) => n.text === ev.text)) msg.notes.push({ text: ev.text, stop: ev.stop || "" }); }
        if (ev.type === "exit") helperGone = true;
        if (ev.type === "done" || ev.type === "exit") ended = true;
        schedule();
      }
      if (!ended && !ctrl.signal.aborted && !msg.error && (msg.content || msg.tools.length)) { msg.cut = true; msg.error = CUT_TEXT; }
    } catch (e) {
      if (e.name !== "AbortError") turnFailed(msg, e);
    } finally {
      queue.end();
      if (ctrl.signal.aborted) { if (TTS.msg === msg) stopReading(); } else liveRead(msg, true);
      msg.pending = false; msg.perm = null; msg.conn = null;
      // a tool that never answered (stopped, or the helper went away): say so instead of "running…" for ever
      for (const x of msg.tools) if (x.status === "running") { x.status = "bad"; x.result = ctrl.signal.aborted ? "Stopped" : "No result"; }
      if (helperGone && !msg.error) {
        const why = "The AI's helper stopped before it finished (it may have crashed or run out of memory).";
        if (msg.content) { msg.notes = msg.notes || []; msg.notes.push({ text: why + " This answer may be incomplete.", stop: "exit" }); }
        else msg.error = why + " Try again.";
      }
      if (!msg.error && !msg.content && !(msg.notes && msg.notes.length))
        msg.error = ctrl.signal.aborted ? "Stopped." : msg.tools.length ? "The AI used its tools but didn't write an answer." : "The AI sent an empty answer.";
      if (msg.error === "Stopped." && msg.content) msg.error = "";
      const tps = genSec > 0 ? (genTok / genSec).toFixed(1) : usage && usage.tok_s ? usage.tok_s : 0;
      msg.meta = [tps ? tps + " tokens/s" : "", readTok ? readTok.toLocaleString() + " tokens read" : "", msg.tools.length ? msg.tools.length + " tool call" + (msg.tools.length === 1 ? "" : "s") : "", ((performance.now() - t0) / 1000).toFixed(1) + " s", t.name].filter(Boolean).join(" · ");
      A.stream = null; paintSend(); saveChats(); paintLast(); refreshChat(); refreshLoaded();
      if (!msg.lost) setTimeout(() => afterTurn(c, msg, st), 50);
    }
  }
  // "Send now" during an answer with skills: the AI took the message at its next step. The answer so far stays
  // as it is, the message shows in the chat where the AI read it, and the rest of the answer goes in a new bubble.
  function sentNowArrived(c, msg, ev) {
    const q = A.queued[c.id] || [], k = q.findIndex((x) => x.id === ev.id);
    const text = k >= 0 ? q[k].text : String(ev.text || "");
    if (k >= 0) { q.splice(k, 1); renderQueue(); }
    if (!text.trim() || (ev.id && c.messages.some((m) => m.qid === ev.id))) return null;   // (seen already: an answer picked up again)
    msg.pending = false; msg.perm = null; msg.conn = null;
    const at = c.messages.indexOf(msg);
    if (at >= 0 && !msg.content && !msg.thinking && !msg.tools.length && !(msg.notes && msg.notes.length)) c.messages.splice(at, 1);
    const next = { role: "assistant", content: "", thinking: "", pending: true, agent: true, tools: [], todos: msg.todos, perm: null, t0: Date.now() };
    c.messages.push({ role: "user", content: text, qid: ev.id || uid(), sentNow: true }, next);
    if (A.cur === c.id) renderThread();
    saveChats();
    return next;
  }


  // ---- running the code the AI wrote, and telling the AI what happened
  const msgNode = (i) => { const el = $("#thread"); return el && el.querySelector('.msg.assistant[data-i="' + i + '"]'); };
  function repaintMsg(i) {
    const c = curChat(), m = c && c.messages[i], node = msgNode(i); if (!m || !node) return;
    const near = $("#thread").scrollHeight - $("#thread").scrollTop - $("#thread").clientHeight < 120;
    node.outerHTML = msgHTML(m, i, i === c.messages.length - 1);
    if (near) $("#thread").scrollTop = $("#thread").scrollHeight;
  }
  function browserRunJS(code) {
    return new Promise((resolve) => {
      const start = performance.now();
      const workerSource = [
        "const logs = [];",
        "function show(v) { if (typeof v === 'string') return v; try { return JSON.stringify(v); } catch (_) { return String(v); } }",
        "const captured = {};",
        "for (const level of ['log','info','warn','error','debug']) captured[level] = (...args) => { if (logs.length < 200) logs.push((level === 'log' ? '' : level + ': ') + args.map(show).join(' ').slice(0, 2000)); };",
        "self.console = Object.freeze(captured);",
        "self.onmessage = async (event) => { try { await (async function() {\n" + String(code) + "\n}).call(self); postMessage({rc:0, logs}); } catch (err) { postMessage({rc:1, logs, error:String(err && (err.stack || err.message) || err)}); } };",
      ].join("\n");
      let worker, url, ended = false;
      const done = (result) => {
        if (ended) return;
        ended = true; clearTimeout(timer);
        if (worker) worker.terminate();
        if (url) URL.revokeObjectURL(url);
        result.secs = +((performance.now() - start) / 1000).toFixed(1);
        resolve(result);
      };
      const timer = setTimeout(() => done({ rc: -1, failed: true, out: "Browser run stopped after 10 seconds." }), 10000);
      try {
        url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
        worker = new Worker(url);
        worker.onmessage = (event) => {
          const data = event.data || {}, lines = Array.isArray(data.logs) ? data.logs : [];
          if (data.error) lines.push(data.error);
          done({ rc: Number(data.rc) || 0, out: lines.join("\n"), failed: data.rc !== 0 });
        };
        worker.onerror = (event) => done({ rc: 1, failed: true, out: event.message || "Browser code failed." });
        worker.postMessage(String(code));
      } catch (e) { done({ rc: 1, failed: true, out: e.message || "Couldn't start a browser worker." }); }
    });
  }
  async function postRunCode(body) {
    const response = await fetch("/api/ai/run-code", { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-Nodeyard": "1" }, body: JSON.stringify(body) });
    if (response.status === 401) location.href = "/login";
    const result = await response.json();
    result.http_status = response.status;
    return result;
  }
  async function runCode(c, mi, bi, lang, code, stdin) {
    const m = c.messages[mi]; if (!m) return null;
    stdin = stdin || "";
    m.runs = m.runs || {}; m.runs[bi] = { running: true, stdin }; repaintMsg(mi);
    let res;
    try {
      const r = await postRunCode({ lang, code, stdin, chat: c.id });
      if (r.http_status === 409 && lang === "node") {
        const local = await browserRunJS(code);
        res = Object.assign(local, { lang, code, stdin, browser: true });
      } else res = r.ok ? { rc: r.rc, out: r.out, secs: r.seconds, lang, code, stdin } : { rc: -1, failed: true, out: r.error || "Couldn't run it.", lang, code, stdin };
    }
    catch (e) { res = { rc: -1, failed: true, out: "Couldn't reach the dashboard.", lang, code, stdin }; }
    m.runs[bi] = res; saveChats(); repaintMsg(mi);
    return res;
  }
  function runCodeBlock(el) {
    const box = el.closest(".code"), c = curChat(); if (!box || !c) return;
    const si = box.querySelector("[data-ai-stdin]");
    runCode(c, +box.dataset.mi, +box.dataset.bi, box.dataset.lang, box.querySelector("pre").textContent, si ? si.value : "");
  }
  const fixPrompt = (r) => "I ran this " + r.lang + " code:\n```" + (r.lang === "node" ? "javascript" : r.lang) + "\n" + r.code + "\n```\n" + (r.rc === 0 ? "It printed:\n```\n" + (r.out || "(nothing)") + "\n```\nIs that right? If something is wrong, fix it and give me the complete corrected code." :
    "It failed" + (r.failed ? "" : " (exit code " + r.rc + ")") + ":\n```\n" + (r.out || "(no output)") + "\n```\nPlease find the problem and give me the complete corrected code.");
  function fixCode(el) {
    const box = el.closest(".code"), c = curChat(); if (!box || !c) return;
    const r = (c.messages[+box.dataset.mi] || {}).runs && c.messages[+box.dataset.mi].runs[+box.dataset.bi]; if (!r) return;
    send(fixPrompt(r));
  }
  // opt-in: after an answer, run its last code block; if it fails, send the error back (up to 3 times)
  async function autoRun(c, msg) {
    if (!c || !c.autofix || !msg || msg.error || !msg.content) return;
    const mi = c.messages.indexOf(msg); if (mi < 0) return;
    md(msg.content, mi, false);
    const blocks = (A.blocks[mi] || []).map((b, i) => [b, i]).filter(([b]) => b && b.lang);
    if (!blocks.length) return;
    const [b, bi] = blocks[blocks.length - 1];
    const r = await runCode(c, mi, bi, b.lang, b.code);
    if (r && r.rc !== 0 && (c.fixRounds || 0) < 3) { c.fixRounds = (c.fixRounds || 0) + 1; A.autoSend = true; send(fixPrompt(r)); }
  }


  // ---- / commands in the message box
  const esc2 = (t) => esc(String(t));
  const COMMANDS = [
    ["help", "", "Show every command"], ["new", "", "Start a new chat (also /clear)"], ["clear", "", "Start a new chat"], ["compact", "", "Compress the earlier messages to free up the model's memory"],
    ["model", "[name]", "Pick the model for this chat"], ["models", "", "Open the Models tab (load, download, delete)"], ["unload", "", "Unload the model to free memory"], ["max", "[tokens|none]", "Set the longest reply (none = no limit)"],
    ["web", "[on|off]", "Always search the web first"], ["search", "[on|off]", "Let the AI use web search at all (every chat)"], ["nosearch", "message", "Send one message without any web search"], ["skills", "[on|off]", "Let the AI choose its available skills automatically"], ["plugins", "[on|off NAME]", "Show or switch skills manually (search, Wikipedia, Python...)"], ["system", "[text]", "Set the system prompt"],
    ["temp", "[0-2]", "Set creativity"], ["run", "", "Run the last code block the AI wrote"], ["fix", "", "Ask the AI to fix the last code that failed"], ["autofix", "[on|off]", "Run code automatically and let the AI fix errors"],
    ["files", "[ask|always|never]", "When the AI delivers files (default: only when you ask)"], ["retry", "", "Answer the last message again"], ["stop", "", "Stop the answer"], ["copy", "", "Copy the last answer"], ["read", "[on|off]", "Read the last answer aloud; on/off reads every answer as it arrives"], ["talk", "", "Voice chat: talk to it and it answers out loud (Esc ends it)"], ["export", "", "Download this chat as a file"], ["context", "", "How full the model's memory is"],
  ];
  const lastBlock = (c) => { for (let i = c.messages.length - 1; i >= 0; i--) { const m = c.messages[i]; if (m.role !== "assistant" || !m.content || m.error) continue; md(m.content, i, false); const bl = (A.blocks[i] || []).map((b, k) => [b, k]).filter(([b]) => b && b.lang); if (bl.length) return { i, b: bl[bl.length - 1][0], k: bl[bl.length - 1][1] }; } return null; };
  async function slash(line) {
    const c = curChat(); if (!c) return true;
    const [cmd0, ...rest] = line.slice(1).trim().split(/\s+/), cmd = (cmd0 || "").toLowerCase(), arg = rest.join(" ");
    const on = (v) => !/^(off|no|false|0)$/i.test(v || "on");
    switch (cmd) {
      case "": case "help": case "?":
        await dialog("Chat commands", raw('<table class="cmds">' + COMMANDS.map((x) => "<tr><td><code>/" + esc(x[0]) + " " + esc(x[1]) + "</code></td><td>" + esc(x[2]) + "</td></tr>").join("") + "</table>"), "OK"); break;
      case "new": case "clear": newChat(); refreshChat(true); break;
      case "compact": await compressChat(c, { manual: true }); break;
      case "models": selectTab("models"); break;
      case "model": {
        const list = targetList();
        if (!arg) { await dialog("Models to chat with", raw("<p>" + (list.length ? list.map((t) => esc(t.name) + (t.ready ? "" : " (not ready)")).join("<br>") : "No model is running.") + "</p><p class=\"muted small\">Switch with /model NAME.</p>"), "OK"); break; }
        const hit = list.find((t) => t.name.toLowerCase().includes(arg.toLowerCase()) || t.id === arg);
        const dl = !hit && installed().find((m) => m.file.toLowerCase().includes(arg.toLowerCase()));
        if (dl) { A.wanted = { file: dl.file, size: dl.size, node: dl.node }; store.set("ai.wanted", JSON.stringify(A.wanted)); refreshModelPick(); refreshChat(); toast(dl.file.replace(/\.gguf$/i, "") + " will load when you send your next message."); }
        else if (!hit) toast("No model matches “" + arg + "”."); else { c.target = hit.id; saveChats(); refreshChat(true); toast("Using " + hit.name); } break;
      }
      case "unload": { const v = await dialog("Unload the model?", raw("<p>Nothing can answer until you load one again. Its memory is freed on every machine.</p>"), "Unload"); if (v) { const r = await postRun("split-unload"); if (r) toast(r.ok ? "Unloading…" : (r.error || "Couldn't unload.")); } break; }
      case "max": if (!arg) toast(c.max_tokens ? "Replies stop at " + c.max_tokens + " tokens." : "No limit on the reply length."); else if (/^(none|no|off|unlimited|0)$/i.test(arg)) { c.max_tokens = 0; saveChats(); toast("No limit on the reply length."); } else if (+arg > 0) { c.max_tokens = Math.min(65536, Math.max(16, +arg | 0)); saveChats(); toast("Replies stop at " + c.max_tokens + " tokens."); } else toast("Give a number, or none."); refreshChat(); break;
      case "web": c.web = on(arg); saveChats(); toast("Web search first: " + (c.web ? "on" : "off") + (c.web && searchOff() ? " (but web search is off in AI › Permissions)" : "")); break;
      case "search": await setSearch(on(arg) ? "auto" : "off"); break;
      case "nosearch": { const msg = line.replace(/^\/nosearch\s*/i, ""); if (!msg.trim()) { toast("Type the message after /nosearch."); break; } A.noSearchNext = true; return send(msg); }
      case "skills": c.skills_auto = on(arg); saveChats(); postJSON("/api/ai/agent/reset", { chat: c.id }).catch(() => {}); refreshChat(); toast("Automatic AI skills: " + (c.skills_auto ? "on" : "off")); break;
      case "autofix": c.autofix = on(arg); saveChats(); toast("Run and fix code automatically: " + (c.autofix ? "on" : "off")); break;
      case "plugins": case "plugin": {
        if (!A.plugins) { try { A.plugins = (await (await fetch("/api/ai/plugins", { cache: "no-store" })).json()).plugins || []; } catch (e) { A.plugins = []; } }
        const [verb, name] = rest;
        if (verb === "on" || verb === "off") {
          const p = A.plugins.find((x) => x.id === (name || "").toLowerCase() || x.label.toLowerCase() === (name || "").toLowerCase());
          if (!p) { toast("No plugin called “" + (name || "") + "”."); break; } if (verb === "on" && !p.available) { toast(p.label + ": " + p.why); break; }
          c.skills_auto = false; c.plugins = (c.plugins || []).filter((x) => x !== p.id).concat(verb === "on" ? [p.id] : []); saveChats(); postJSON("/api/ai/agent/reset", { chat: c.id }).catch(() => {}); refreshChat(); toast(p.label + " " + verb);
        } else await dialog("AI skills", raw("<p>" + (c.skills_auto !== false ? "● <b>Automatic</b>: the AI chooses from every skill available in this chat. Use /skills off to choose manually.<br><br>" : "○ <b>Automatic</b>: off. Use /skills on to let the AI choose.<br><br>") + A.plugins.map((p) => ((!c.skills_auto && (c.plugins || []).includes(p.id)) ? "● " : "○ ") + "<b>" + esc(p.label) + "</b> <span class=\"muted small\">/plugins on " + esc(p.id) + (p.available ? "" : " (" + esc(p.why) + ")") + "</span>").join("<br>") + "</p>"), "OK");
        break;
      }
      case "system": c.system = arg; saveChats(); toast(arg ? "System prompt set." : "System prompt cleared."); break;
      case "temp": if (arg && !isNaN(+arg)) { c.temperature = Math.min(2, Math.max(0, +arg)); saveChats(); toast("Creativity " + c.temperature); } else toast("Creativity is " + c.temperature + ". Give a number from 0 to 2."); break;
      case "run": { const lb = lastBlock(c); if (!lb) { toast("No code the AI wrote can be run (python, bash or javascript)."); break; } await runCode(c, lb.i, lb.k, lb.b.lang, lb.b.code); break; }
      case "fix": { const lb = lastBlock(c); const r = lb && c.messages[lb.i].runs && c.messages[lb.i].runs[lb.k]; if (!r || r.running) { toast("Run the code first (▶ Run, or /run)."); break; } send(fixPrompt(r)); break; }
      case "files": { const v = (arg || "").toLowerCase(); if (["ask", "always", "never"].includes(v)) { c.files = v; saveChats(); toast(v === "ask" ? "Files only when you ask for one." : v === "always" ? "Scripts, pages and documents come as files." : "No files: everything stays in the chat."); } else toast("Files: " + (c.files === "always" ? "always" : c.files === false || c.files === "never" ? "never" : "only when you ask") + ". Use /files ask, always or never."); break; }
      case "retry": send("", true); break;
      case "stop": stopStream(); break;
      case "talk": case "call": talkStart(); break;
      case "read": case "speak": case "voice": {
        if (/^(on|off|yes|no|true|false|1|0)$/i.test(arg)) { setAutoRead(on(arg)); break; }
        if (TTS.msg) { stopReading(); break; }
        const m = c.messages.slice().reverse().find((x) => x.role === "assistant" && x.content);
        if (m) readMessage(m); else toast("Nothing to read yet.");
        break;
      }
      case "copy": { const m = c.messages.slice().reverse().find((x) => x.role === "assistant" && x.content); if (m) copyText(m.content); else toast("Nothing to copy."); break; }
      case "export": { const md = c.messages.filter((m) => m.content).map((m) => (m.role === "user" ? "## You\n\n" : "## AI\n\n") + m.content).join("\n\n"); const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([md], { type: "text/markdown" })); a.download = (c.title || "chat").replace(/[^\w.-]+/g, "-").slice(0, 40) + ".md"; a.click(); break; }
      case "context": { const t = findTarget(c.target), cx = chatCtx(t), used = ctxUsed(c); toast(cx ? "About " + used.toLocaleString() + " of " + cx.toLocaleString() + " tokens used (" + Math.round((100 * used) / cx) + "%)." : "About " + used.toLocaleString() + " tokens so far."); break; }
      default: toast("Unknown command /" + cmd + ". Type /help."); break;
    }
    return true;
  }
  // the pop-up list while typing a /command
  function slashMenu() {
    const ta = $("#prompt"), host = $(".chat-main"); if (!ta || !host) return;
    let m = $("#slash-menu");
    const v = ta.value;
    if (!/^\/[a-z?]*$/i.test(v)) { if (m) m.remove(); return; }
    const q = v.slice(1).toLowerCase(), items = COMMANDS.filter((x) => x[0].startsWith(q));
    if (!items.length) { if (m) m.remove(); return; }
    if (!m) { m = document.createElement("div"); m.id = "slash-menu"; m.className = "slash-menu"; host.appendChild(m); }
    const sel = Math.min(+m.dataset.sel || 0, items.length - 1);
    m.dataset.sel = sel; m.dataset.items = items.map((x) => x[0]).join(",");
    m.innerHTML = items.map((x, i) => '<div class="slash-item' + (i === sel ? " on" : "") + '" data-ai="slash-pick" data-cmd="' + esc(x[0]) + '"><b>/' + esc(x[0]) + '</b> <span class="faint">' + esc(x[1]) + "</span><span class=\"grow\"></span><span class=\"muted\">" + esc(x[2]) + "</span></div>").join("");
  }
  function slashMenuRedraw() { const m = $("#slash-menu"); if (!m) return; [...m.children].forEach((c, i) => c.classList.toggle("on", i === +m.dataset.sel)); }
  function slashPick(name) { const ta = $("#prompt"); if (!ta) return; ta.value = "/" + name + " "; const m = $("#slash-menu"); if (m) m.remove(); ta.focus(); }

  // ------------------------------------------------------------------ chat
  const curChat = () => A.chats.find((c) => c.id === A.cur);
  function newChat(target) {
    const d = chatDefaults();
    const c = { id: uid(), title: "New chat", target: target || (targetList().find((t) => t.ready) || {}).id || "", messages: [], system: d.system, temperature: d.temperature, max_tokens: d.max_tokens, compress: d.compress, web: d.web, skills_auto: d.skills_auto, autofix: d.autofix, files: d.files, plugins: [], created: Date.now() };
    A.chats.unshift(c); A.cur = c.id; saveChats();
    return c;
  }
  function buildChat() {
    loadRemoteChats(true);
    if (!curChat()) { if (A.chats.length) A.cur = A.chats[0].id; else newChat(); }
    setHTML($("#ai-pane"), html`<div class="chat">
      <aside class="chat-side card"><button class="btn primary wide" data-ai="new-chat">+ New chat</button><div id="chat-list" class="chat-list"></div></aside>
      <section class="chat-main card"><header class="chat-head"><select class="select grow" id="chat-target" aria-label="Model"></select>
        ${canSpeak() ? raw('<button class="btn small" data-ai="voice-toggle" aria-pressed="' + (VOICE.auto ? "true" : "false") + '" title="Read every answer aloud as it arrives (your computer\'s voice)">' + (VOICE.auto ? "🔊 Reading on" : "🔈 Read aloud") + "</button>") : ""}
        <button class="btn small" data-ai="chat-settings" aria-label="Chat settings">Settings</button><button class="btn small" data-ai="clear-chat">Clear</button></header>
        <div class="chat-settings hide" id="chat-settings"></div>
        <div class="thread" id="thread" aria-live="polite"></div>
        <div class="queue-list hide" id="queue-list" aria-live="polite"></div>
        <div class="attach-list hide" id="attach-list"></div>
        <form class="composer" id="composer"><button type="button" class="btn icon-btn" data-ai="attach" title="Attach several text, code, or image files. Images are sent to vision-capable models for OCR. You can also drop or paste files." aria-label="Attach files"><svg class="icon"><use href="#i-clip"/></svg></button>
          <input type="file" id="attach-input" accept="text/*,application/json,image/png,image/jpeg,image/webp,image/gif,image/bmp,.yaml,.yml,.toml,.py,.js,.ts,.sh,.log,.csv,.md" multiple hidden>
          <textarea id="prompt" rows="1" placeholder="Message the model…  (Enter to send, Shift+Enter for a new line)" aria-label="Message"></textarea>
          <button type="button" class="btn icon-btn talk-btn" data-ai="talk" title="Voice chat: talk to it, it answers out loud" aria-label="Voice chat">🎙</button>
          <button class="btn primary" type="submit" id="send">Send</button></form><div class="talk-state hide" id="talk-state" aria-live="polite"></div><div class="faint small" id="chat-note"></div><div class="dropzone" id="dropzone">Drop files to attach them</div></section></div>`);
    renderAttach(); renderQueue();
    refreshChat(true);
    const ta = $("#prompt"); if (ta) ta.focus();
    setTimeout(() => flushQueue(curChat()), 0);   // queued here while you were in another chat, and that answer is over
  }
  // Live speed of the answer being written, for the line under the box: tokens in the last few seconds.
  function liveTok(n) { const st = A.stream; if (!st || !n) return; st.tok = (st.tok || 0) + n; if (!st.hist) st.hist = [[performance.now(), 0]]; }
  // Prompt tokens the model has read for the answer being written (text it had read before comes from its cache).
  function liveReadTok(n) { const st = A.stream; if (st && n >= (st.read || 0)) st.read = n; }
  function liveTpsText(c) {
    const st = A.stream; if (!c) return "";
    const read = (n) => n ? " · " + n.toLocaleString() + " tokens read" : "";
    if (!st || st.chat !== c.id || !st.hist) {   // nothing being written: the last answer's speed
      const last = [...c.messages].reverse().find((m) => m.role === "assistant" && m.meta && /tokens\/s|tokens read/.test(m.meta));
      const m = last && last.meta.match(/([\d.]+) tokens\/s/), r = last && last.meta.match(/([\d,]+) tokens read/);
      if (st && st.chat === c.id) return " · waiting for the first token" + read(st.read);
      return (m ? " · last answer " + m[1] + " tokens/s" : "") + (r ? " · " + r[1] + " tokens read" : "");
    }
    const now = performance.now(); st.hist.push([now, st.tok]);
    while (st.hist.length > 2 && now - st.hist[1][0] >= 3000) st.hist.shift();   // keep about the last 3 s
    const [t0, n0] = st.hist[0], dt = (now - t0) / 1000;
    return (dt >= 0.5 ? " · " + ((st.tok - n0) / dt).toFixed(1) + " tokens/s now" : "") + read(st.read);
  }
  setInterval(() => {
    const el = $("[data-live-tps]"); if (!el || document.hidden) return;
    const txt = liveTpsText(curChat()); if (el.textContent !== txt) el.textContent = txt;
  }, 1000);
  function refreshChat(force) {
    if (!$("#thread")) return;
    renderChatList();
    const c = curChat(), list = targetList();
    const sel = $("#chat-target");
    const sig = list.map((t) => t.id + t.ready).join("|") + "|" + (c ? c.target : "");
    if (sel && (force || sel.dataset.sig !== sig)) {
      sel.dataset.sig = sig;
      if (c && !findTarget(c.target) && list.length) c.target = (list.find((t) => t.ready) || list[0]).id;
      sel.innerHTML = list.length ? list.map((t) => '<option value="' + esc(t.id) + '"' + (c && t.id === c.target ? " selected" : "") + ">" + esc(t.name + " · " + t.detail + (t.ready ? "" : " (not ready)")) + "</option>").join("") : '<option value="">No model is running</option>';
    }
    if (force || (!A.stream && A.threadSig !== (c ? c.id + ":" + c.messages.length : ""))) renderThread();
    const t = c && findTarget(c.target);
    paintSend();
    const cx = c && t ? chatCtx(t) : 0, used = c && t && cx ? ctxUsed(c) : 0;
    const ld = A.loadingModel && c && A.loadingModel.chat === c.id ? A.loadingModel : null, split = splitState(), sl = split && split.load;
    const pct = sl && sl.pct != null && Number.isFinite(+sl.pct) && ["loading", "warming up"].includes(sl.phase) &&
      (!ld || !ld.waitingFor) && (!ld || !ld.file || !split.model || split.model === ld.file) ? Math.max(0, Math.min(100, +sl.pct)) : null;
    const eta = pct == null ? (ld ? loadEta(null) : null) : loadEta(sl, split.model);
    const elapsed = ld ? elapsedText(Date.now() - ld.t0) : "";
    const queuedAt = A.stream && c && A.stream.chat === c.id ? A.stream.queuedAt : 0;
    const cancelLoad = html`<button class="btn small" type="button" data-ai="stop-load" title="Stop waiting here; the model change can continue">Cancel</button>`;
    const loadNote = ld ? ld.cancelled ? html`Cancelling the wait…` :
      ld.waitingFor ? (ld.answering ? html`Waiting for ${ld.waitingFor}… ${elapsed} elapsed. ${cancelLoad}` : html`Waiting for another model change to finish (${ld.waitingFor})… ${elapsed} elapsed. ${cancelLoad}`) :
      pct != null ? html`<div>Loading <b>${ld.name}</b> — ${Math.round(pct)}%${eta != null && sl.phase === "loading" ? " · about " + etaText(eta) + " left" : ""} · elapsed ${elapsed}.</div>
        <div class="bar mt" role="progressbar" aria-label="${"Loading " + ld.name}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct)}" aria-valuetext="${Math.round(pct)} percent"><i style="width:${pct.toFixed(1)}%"></i></div>
        <div class="row wrap muted small" style="gap:4px 12px;margin-top:6px"><span>Your message goes out when it is ready.</span>${cancelLoad}</div>` :
      html`Loading <b>${ld.name}</b>… ${ld.line ? "(" + ld.line.slice(0, 70) + ")" : "Waiting for model progress…"} · elapsed ${elapsed}. Your message goes out when it is ready. ${cancelLoad}` :
      A.wanted && (!findTarget("split") || findTarget("split").ready === false || (split && split.model !== A.wanted.file)) ? html`<b>${A.wanted.file.replace(/\.gguf$/i, "")}</b> will be loaded when you send your message.` : null;
    setHTML($("#chat-note"), loadNote ? loadNote : queuedAt ? html`The model is answering another chat — yours is next. Waiting ${Math.floor((Date.now() - queuedAt) / 1000)} s` : !list.length && A.targets && !A.wanted ? html`Nothing to chat with yet. <a href="#" data-ai-tab-link="models">Run a model</a> on the Models tab, or find one under <a href="#" data-ai-tab-link="search">Find models</a>.` : t && !t.ready ? html`${t.name} isn't loaded yet.` :
      A.compressing && c && A.compressing === c.id ? html`Compressing the earlier messages… <button class="btn small" type="button" data-ai="stop-compress">Stop</button>` : A.searching && c && A.searching === c.id ? html`Searching the web…` :
      cx ? html`${c.remote ? "From " + (c.remote.source || "yardcode") + (c.remote.host ? " on " + c.remote.host : "") + " · " : ""}<span title="${CTX_TIP}">Context: about ${used.toLocaleString()} of ${cx.toLocaleString()} tokens (${Math.min(100, Math.round((100 * used) / cx))}%)</span>${c.summary ? " · earlier messages compressed" : ""}${c.max_tokens ? "" : " · no reply limit"}<span data-live-tps title="${READ_TIP}">${liveTpsText(c)}</span>` : "");
  }
  // Send turns into Stop while an answer is coming, wherever you are (another chat, back from another page),
  // and Stop always works: it ends the request and tells the model to stop working on it.
  function paintSend() {
    const b = $("#send"); if (!b) return;
    const ta = $("#prompt"), ph = A.stream ? "Type your next message: Enter queues it until the answer ends" : "Message the model…  (Enter to send, Shift+Enter for a new line)";
    if (ta && ta.placeholder !== ph) ta.placeholder = ph;
    const c = curChat(), t = c && findTarget(c.target);
    if (A.loadingModel) { b.type = "button"; delete b.dataset.ai; b.textContent = "Loading…"; b.classList.remove("danger"); b.disabled = true; b.title = "The model is loading; your message goes out when it is ready"; return; }
    if (A.stream) { b.type = "button"; b.dataset.ai = "stop"; b.textContent = "Stop"; b.classList.remove("primary"); b.classList.add("danger"); b.disabled = false; b.title = "Stop the answer"; }
    else { b.type = "submit"; delete b.dataset.ai; b.textContent = "Send"; b.classList.add("primary"); b.classList.remove("danger"); b.disabled = !((t && t.ready) || pendingLoad(c) || (A.wanted && c && !t)); b.title = A.wanted ? "Loads " + A.wanted.file.replace(/\.gguf$/i, "") + " first" : ""; }
  }
  // ---- messages typed while an answer is being written: queued, sent (as one) when it ends, or "Send now"
  function queueMsg(text) {
    const c = curChat(); text = (text || "").trim(); if (!c || !text) return;
    (A.queued[c.id] = A.queued[c.id] || []).push({ id: uid() + uid(), text, state: "" });
    renderQueue();
  }
  function renderQueue() {
    const el = $("#queue-list"); if (!el) return;
    const c = curChat(), q = (c && A.queued[c.id]) || [];
    el.classList.toggle("hide", !q.length);
    setHTML(el, raw(!q.length ? "" : '<div class="queue-head"><b>' + (q.length === 1 ? "1 message" : q.length + " messages") + ' queued</b><span class="faint">' +
      (q.length > 1 ? "they go out together when the answer ends" : "it goes out when the answer ends") + "</span></div>" +
      q.map((x) => '<div class="queued' + (x.state ? " " + x.state : "") + '"><span class="qtext">' + esc(x.text) + "</span>" +
        (x.state === "sending" ? '<span class="qstate faint small"><span class="spin small"></span> The AI reads it at its next step</span>' :
          '<button type="button" class="btn small primary" data-ai="q-now" data-id="' + esc(x.id) + '" title="Give it to the AI now instead of waiting for the answer to end">Send now</button>' +
          '<button type="button" class="btn small" data-ai="q-edit" data-id="' + esc(x.id) + '" title="Put it back in the message box">Edit</button>') +
        '<button type="button" class="x" data-ai="q-rm" data-id="' + esc(x.id) + '" aria-label="Remove this queued message" title="Remove">×</button></div>').join("")));
  }
  function takeQueued(c, id) {
    const q = (c && A.queued[c.id]) || [], k = q.findIndex((x) => x.id === id);
    const x = k >= 0 ? q.splice(k, 1)[0] : null;
    if (!q.length && c) delete A.queued[c.id];
    renderQueue();
    return x;
  }
  // queued messages back into the message box (after Stop, or a model that isn't ready), so nothing is lost
  function unqueue(c) {
    const q = c && A.queued[c.id]; if (!q || !q.length) return;
    delete A.queued[c.id]; renderQueue();
    const ta = $("#prompt"); if (!ta || c !== curChat()) return;
    ta.value = [ta.value.trim(), ...q.map((x) => x.text)].filter(Boolean).join("\n\n");
    ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 240) + "px"; ta.focus();
  }
  function flushQueue(c) {
    const q = c && A.queued[c.id];
    if (!q || !q.length || A.stream || A.loadingModel || c !== curChat()) return false;
    const t = findTarget(c.target);
    if (!(t && t.ready) && !pendingLoad(c) && !A.wanted) { unqueue(c); toast("The model isn't ready, so your queued message is back in the box."); return true; }
    delete A.queued[c.id]; renderQueue();
    send(q.map((x) => x.text).join("\n\n"));
    return true;
  }
  // After an answer: what was queued goes out now, else autofix may run its code. Stop puts the queue back in the box.
  function afterTurn(c, msg, st) {
    syncBack(c);
    const cur = curChat();
    if (st.ctrl.signal.aborted && !st.sendNow) { if (cur === c) unqueue(c); return; }
    if (!flushQueue(cur)) autoRun(c, msg);
  }
  // Send now: with skills the AI reads it before its next step (yardcode's inject); a plain answer can't take
  // more in, so it stops and the message goes out at once.
  async function sendNow(id) {
    const c = curChat(), x = c && (A.queued[c.id] || []).find((k) => k.id === id); if (!x || x.state) return;
    const st = A.stream;
    if (!st) { takeQueued(c, id); send(x.text); return; }
    if (st.agent && st.chat === c.id) {
      x.state = "sending"; renderQueue();
      try { const r = await postJSON("/api/ai/agent/inject", { chat: c.id, id: x.id, text: x.text }); if (r.ok) return; } catch (e) { /* stop and send instead */ }
      x.state = ""; renderQueue();
    }
    if (A.stream !== st) { flushQueue(c); return; }   // that answer ended meanwhile
    if (st.chat !== c.id) toast("Stopped the answer in the other chat to send this one.");
    st.sendNow = true; stopStream();
  }
  function editQueued(id) {
    const c = curChat(), x = takeQueued(c, id), ta = $("#prompt"); if (!x || !ta) return;
    ta.value = [ta.value.trim(), x.text].filter(Boolean).join("\n\n");
    ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 240) + "px"; ta.focus();
  }
  // Before asking again, stop an answer the dashboard may still be writing for a page that lost it.
  function stopLost(c) {
    const m = c.messages[c.messages.length - 1]; if (!m || !m.lost) return;
    if (m.agent) postJSON("/api/ai/agent/stop", { chat: c.id }).catch(() => {}); else postJSON("/api/ai/stop", { id: m.lost.id }).catch(() => {});
    m.lost = null;
  }
  function stopStream() {
    const st = A.stream; if (!st) return;
    if (st.agent) postJSON("/api/ai/agent/stop", { chat: st.chat }).catch(() => {}); else postJSON("/api/ai/stop", { id: st.sid }).catch(() => {});
    st.ctrl.abort();
  }
  async function splitBusy(t) {
    if (!t || t.id !== "split") return false;
    try { const a = await getJSON("/api/ai/activity"); return !!(a && a.ok && +a.processing > 0); }
    catch (e) { return false; }
  }
  // Before sending (so our own request isn't counted): is the model busy with another chat? Shows a note
  // until queue.end(). Waits at most 1.5 s for the answer.
  async function queueWait(c, t) {
    const st = A.stream; let timer = 0, done = false;
    const busy = await Promise.race([splitBusy(t), sleep(1500).then(() => false)]);
    const end = () => {
      done = true; if (timer) clearInterval(timer), timer = 0;
      if (st && st.queuedAt) { st.queuedAt = 0; if (A.cur === st.chat) refreshChat(); }
    };
    if (busy && st && !st.ctrl.signal.aborted) {
      st.queuedAt = Date.now(); if (A.cur === c.id) refreshChat();
      timer = setInterval(() => { if (!done && A.stream === st && st.queuedAt && A.cur === c.id) refreshChat(); }, 1000);
    }
    return { end };
  }
  // ---- attached text and images. Image pixels are resized before being sent,
  // so several phone photos fit inside one chat request.
  const MAX_FILE = 512 * 1024, MAX_IMAGE_SOURCE = 20 * 1024 * 1024, MAX_IMAGE_DATA = 2 * 1024 * 1024;
  const IMAGE_EXT = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" };
  function extension(name) { const m = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/); return m ? m[1] : ""; }
  async function prepareImage(file) {
    if (file.size > MAX_IMAGE_SOURCE) throw new Error("is over 20 MB");
    let source, width, height, close = null;
    if (window.createImageBitmap) {
      const bitmap = await window.createImageBitmap(file);
      source = bitmap; width = bitmap.width; height = bitmap.height; close = () => bitmap.close();
    } else {
      const url = URL.createObjectURL(file), img = new Image();
      try {
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error("couldn't read this image")); img.src = url; });
        source = img; width = img.naturalWidth; height = img.naturalHeight;
      } finally { URL.revokeObjectURL(url); }
    }
    try {
      if (!width || !height || width * height > 80000000) throw new Error("has image dimensions this browser can't safely process");
      const scale = Math.min(1, 2048 / Math.max(width, height), Math.sqrt(16000000 / (width * height)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("couldn't prepare this image");
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const originalType = IMAGE_EXT[extension(file.name)] || file.type;
      let mime = originalType === "image/png" ? "image/png" : "image/jpeg";
      let dataUrl = canvas.toDataURL(mime, 0.88);
      if (dataUrl.length > MAX_IMAGE_DATA * 4 / 3) { mime = "image/jpeg"; dataUrl = canvas.toDataURL(mime, 0.82); }
      if (dataUrl.length > MAX_IMAGE_DATA * 4 / 3) throw new Error("is too large after resizing; choose a smaller image");
      return { dataUrl, mime, width: canvas.width, height: canvas.height };
    } finally { if (close) close(); }
  }
  async function addFiles(list) {
    for (const f of Array.from(list || [])) {
      if (A.attach.length >= 10) { toast("Up to 10 files at a time."); break; }
      const ext = extension(f.name), imageMime = IMAGE_EXT[ext];
      if (imageMime) {
        try {
          const image = await prepareImage(f);
          const queuedBytes = A.attach.filter((x) => x.kind === "image").reduce((sum, x) => sum + Math.floor((x.dataUrl.length - x.dataUrl.indexOf(",") - 1) * 3 / 4), 0);
          const imageBytes = Math.floor((image.dataUrl.length - image.dataUrl.indexOf(",") - 1) * 3 / 4);
          if (queuedBytes + imageBytes > 8 * 1024 * 1024) { toast("These images are too large together. Remove one or choose smaller files."); continue; }
          A.attach.push({ name: cleanPath(f.name), size: f.size, kind: "image", mime: image.mime, width: image.width, height: image.height, dataUrl: image.dataUrl });
        } catch (e) { toast(f.name + " " + (e.message || "couldn't be read")); }
        continue;
      }
      if (f.size > MAX_FILE) { toast(f.name + " is over 512 KB: too much text for one attachment."); continue; }
      let text = null;
      try { const buf = new Uint8Array(await f.arrayBuffer()); text = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch (e) { text = null; }
      if (text == null || text.slice(0, 8192).includes("\u0000")) { toast(f.name + " isn't supported. Attach text, code, CSV, JSON, logs, or a PNG/JPEG/WebP/GIF/BMP image."); continue; }
      A.attach.push({ name: cleanPath(f.name), size: f.size, kind: "text", text });
    }
    renderAttach();
  }
  function renderAttach() {
    const el = $("#attach-list"); if (!el) return;
    el.classList.toggle("hide", !A.attach.length);
    const chips = A.attach.map((f, i) => raw('<span class="att"><svg class="icon"><use href="#i-file"/></svg><span class="mono">' + esc(f.name) + '</span><span class="faint">' + (f.kind === "image" ? "image · OCR" : fmt.bytes(f.size)) +
      '</span><button type="button" class="x" data-ai="att-rm" data-i="' + i + '" aria-label="Remove ' + esc(f.name) + '">×</button></span>'));
    if (A.attach.some((f) => f.kind === "image")) chips.push(html`<span class="faint small" style="align-self:center">Image OCR needs a vision-capable model.</span>`);
    setHTML(el, chips);
  }
  // Text and images use the OpenAI chat format shared by llama.cpp and Ollama.
  const apiContent = (m, prune, dropImages) => {
    if (m.role !== "user") return m.content;
    let out = m.content || "";
    const images = [];
    if (m.files && m.files.length) for (const f of m.files) {
      if (f.kind === "image") {
        if (!prune && !dropImages && f.dataUrl) images.push({ type: "image_url", image_url: { url: f.dataUrl } });
        else out += (out ? "\n\n" : "") + "[Image attachment: " + f.name + (prune ? "; omitted to save context" : dropImages ? "; omitted to keep the request within size limits" : "; not saved in this browser, attach it again to analyze") + "]";
      } else out += (out ? "\n\n" : "") + '<file path="' + f.name.replace(/"/g, "'") + '">\n' +
        (f.text == null ? "(not kept by the browser: attach it again)\n" : f.text + (f.text.endsWith("\n") ? "" : "\n")) + "</file>";
    }
    if (images.length) out += (out ? "\n\n" : "") + "Inspect the attached image(s) when answering. If the request involves OCR, transcribe visible text in reading order, preserve line breaks, and mark uncertain words.";
    if (m.web && m.web.text && !prune) out += "\n\n<web_results query=\"" + m.web.query.replace(/"/g, "'") + "\">\n" + m.web.text + "\n</web_results>";
    return images.length ? [{ type: "text", text: out }, ...images] : out;
  };
  // Chats whose AI helper is still running on the server. Each one holds memory and one of the few helper slots,
  // so the list marks them and offers "unload": close the helper, keep every message.
  A.loaded = A.loaded || new Set();
  async function refreshLoaded() {
    try { const r = await getJSON("/api/ai/agent/loaded"); A.loaded = new Set(r.chats || []); } catch (_) { return; }
    renderChatList();
  }
  function unloadChat(id) {
    if (A.stream && A.stream.chat === id) A.stream.ctrl.abort();
    A.loaded.delete(id); renderChatList();
    postJSON("/api/ai/agent/reset", { chat: id }).then((r) => { toast(r.ok ? "Chat unloaded. Its messages are kept." : r.error || "Could not unload that chat."); refreshLoaded(); }).catch(() => { toast("Could not unload that chat."); refreshLoaded(); });
  }
  setInterval(() => { if (!document.hidden && $("#chat-list")) refreshLoaded(); }, 20000);
  setTimeout(() => { if ($("#chat-list")) refreshLoaded(); }, 1500);
  function renderChatList() {
    setHTML($("#chat-list"), A.chats.map((c) => { const up = A.loaded.has(c.id); return raw('<div class="chat-item' + (c.id === A.cur ? " on" : "") + (up ? " loaded" : "") + '" data-ai="open-chat" data-id="' + esc(c.id) + '">' + (up ? '<i class="dot" title="Loaded: its AI helper is running"></i>' : "") + '<span>' + esc(c.title) + (c.remote ? ' <span class="chip small" title="From ' + esc(c.remote.source || "yardcode") + (c.remote.host ? " on " + esc(c.remote.host) : "") + '">' + esc(c.remote.source || "yardcode") + "</span>" : "") + '</span>' + (up ? '<button class="x un" data-ai="unload-chat" data-id="' + esc(c.id) + '" title="Unload: close its AI helper, keep the chat" aria-label="Unload chat">⏏</button>' : "") + '<button class="x" data-ai="del-chat" data-id="' + esc(c.id) + '" aria-label="Delete chat">×</button></div>'); }));
  }
  const webChips = (m) => m.web && m.web.sources && m.web.sources.length ? '<details class="srcs"><summary>Searched the web · ' + m.web.sources.length + " source" + (m.web.sources.length === 1 ? "" : "s") + "</summary>" +
    m.web.sources.map((x) => '<a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(x.title || x.url) + '</a>').join("") + "</details>" : "";
  // The browser's own wording for a dropped connection ("Failed to fetch", "Load failed", "NetworkError…") means nothing to people.
  // ------------------------------------------------------------------ reading answers aloud
  // The browser's own speech (Web Speech API): the computer's voices, nothing is sent anywhere. Each answer has a
  // Read aloud button; with "read answers aloud" on (per browser), every answer is read sentence by sentence as the
  // model writes it.
  const VOICE = (() => { const d = { auto: false, voice: "", rate: 1 }; try { return Object.assign(d, JSON.parse(store.get("ai.voice", "{}")) || {}); } catch (e) { return d; } })();
  const saveVoice = () => store.set("ai.voice", JSON.stringify(VOICE));
  const canSpeak = () => typeof window.speechSynthesis !== "undefined" && typeof window.SpeechSynthesisUtterance !== "undefined";
  const TTS = { msg: null, queue: 0, live: false };
  const spoken = new WeakMap();   // answer -> how much of its speakable text is already queued
  function speechText(src) {
    return String(src || "")
      .replace(/<think>[\s\S]*?(<\/think>|$)/g, " ")
      .replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, " ")
      .replace(/```[\s\S]*?(```|$)/g, " (code) ")
      .replace(/<file\b[\s\S]*?(<\/file>|$)/g, " (a file) ")
      .replace(/!\[[^\]]*\]\([^)]*\)?/g, " ")
      .replace(/\[([^\]]+)\]\([^)\s]*\)?/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/https?:\/\/\S+/g, " a link ")
      .replace(/^\s*\|.*$/gm, " ")                 // tables
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(/[*_~#|`[\]]+/g, "")
      .replace(/\n{2,}/g, ".\n")                     // a new paragraph is a pause
      .replace(/([.!?:])\.\n/g, "$1\n")
      .replace(/[ \t]+/g, " ");
  }
  function chunks(text) {   // Chrome stops long utterances part way: say at most ~220 characters at a time
    const out = []; let t = text.replace(/\s+/g, " ").trim();
    while (t.length > 220) {
      let k = Math.max(t.lastIndexOf(". ", 220), t.lastIndexOf("! ", 220), t.lastIndexOf("? ", 220));
      if (k < 80) k = t.lastIndexOf(", ", 220);
      if (k < 80) k = t.lastIndexOf(" ", 220);
      if (k < 1) k = 220;
      out.push(t.slice(0, k + 1)); t = t.slice(k + 1).trim();
    }
    if (t) out.push(t);
    return out;
  }
  const voiceList = () => (canSpeak() ? speechSynthesis.getVoices() : []);
  // Automatic choice: the most natural-sounding voice in your language (Premium / Enhanced / Neural / "Natural"
  // voices, then Chrome's Google voices), never the novelty or robotic ones.
  const ROBOTIC = /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|eddy|flo|fred|good news|grandma|grandpa|jester|junior|kathy|organ|ralph|reed|rocko|sandy|shelley|superstar|trinoids|whisper|wobble|zarvox|compact|eloquence)\b/i;
  function voiceScore(v) {
    const want = (navigator.language || "en").slice(0, 2).toLowerCase();
    let sc = (v.lang || "").toLowerCase().startsWith(want) ? 100 : 0;
    if (/premium|neural|natural/i.test(v.name)) sc += 60; else if (/enhanced|siri/i.test(v.name)) sc += 45; else if (/^google/i.test(v.name)) sc += 35;
    if (ROBOTIC.test(v.name)) sc -= 90;
    if (v.default) sc += 4;
    if (v.localService) sc += 2;
    return sc;
  }
  const naturalVoice = (v) => voiceScore(v) >= 135;
  const bestVoice = () => voiceList().slice().sort((a, b) => voiceScore(b) - voiceScore(a))[0] || null;
  const pickVoice = () => voiceList().find((v) => v.name === VOICE.voice) || bestVoice();
  function say(text) {
    const voice = pickVoice();
    for (const piece of chunks(text)) {
      const u = new SpeechSynthesisUtterance(piece);
      if (voice) { u.voice = voice; u.lang = voice.lang; }
      u.rate = Math.min(2, Math.max(0.5, +VOICE.rate || 1)); u.pitch = 1;
      u.onend = u.onerror = () => { TTS.queue = Math.max(0, TTS.queue - 1); if (!TTS.queue && !TTS.live) { TTS.msg = null; paintSpeak(); } };
      TTS.queue++;
      speechSynthesis.speak(u);
    }
  }
  function stopReading() {
    TTS.msg = null; TTS.queue = 0; TTS.live = false;
    if (canSpeak()) speechSynthesis.cancel();
    paintSpeak();
  }
  function readMessage(m) {
    if (!canSpeak()) { toast("This browser can't read aloud."); return; }
    stopReading();
    const text = speechText(m.content).trim(); if (!text) return;
    TTS.msg = m; say(text); paintSpeak();
  }
  // while an answer streams in: each finished sentence is read as soon as it's there
  function liveRead(m, final) {
    if (!(VOICE.auto || TALK.on) || !canSpeak() || !m) return;
    if (TTS.msg !== m) { stopReading(); TTS.msg = m; TTS.live = true; spoken.set(m, 0); paintSpeak(); }
    const t = speechText(m.content), from = Math.min(spoken.get(m) || 0, t.length);
    let end = t.length;
    if (!final) { end = -1; const re = /[.!?]["')\]]?(?=\s)|\n/g; let x; while ((x = re.exec(t))) end = x.index + x[0].length; }
    if (end > from) { spoken.set(m, end); const piece = t.slice(from, end); if (piece.trim()) say(piece); }
    if (final) { TTS.live = false; if (!TTS.queue) TTS.msg = null; paintSpeak(); }
  }
  function paintSpeak() {
    const c = curChat();
    $$('[data-ai="read-msg"]').forEach((b) => { const m = c && c.messages[+b.dataset.i]; b.textContent = m && TTS.msg === m ? "■ Stop reading" : "🔊 Read aloud"; });
    const t = $('[data-ai="voice-toggle"]'); if (t) { t.textContent = VOICE.auto ? "🔊 Reading on" : "🔈 Read aloud"; t.setAttribute("aria-pressed", VOICE.auto ? "true" : "false"); t.classList.toggle("on", !!VOICE.auto); }
  }
  function setAutoRead(on) {
    if (on && !canSpeak()) { toast("This browser can't read aloud."); return; }
    VOICE.auto = !!on; saveVoice();
    if (!on && TTS.live) stopReading();
    paintSpeak();
    toast(on ? "Answers are read aloud as they arrive." : "Reading aloud is off.");
  }
  const voiceOptions = () => { const best = bestVoice();
    return '<option value=""' + (VOICE.voice ? "" : " selected") + ">Automatic" + (best ? ": " + esc(best.name) : "") + "</option>" +
      voiceList().slice().sort((a, b) => voiceScore(b) - voiceScore(a)).map((v) => '<option value="' + esc(v.name) + '"' + (v.name === VOICE.voice ? " selected" : "") + ">" +
        esc(v.name + " (" + v.lang + ")" + (naturalVoice(v) ? " · natural" : "") + (v.localService ? "" : " · online")) + "</option>").join(""); };
  if (canSpeak()) speechSynthesis.addEventListener("voiceschanged", () => { const el = $("#cs-voice"); if (el) el.innerHTML = voiceOptions(); });

  // ------------------------------------------------------------------ voice chat
  // Talk to it like a phone call: it listens, sends what you said when you pause, reads the answer aloud as it's
  // written, then listens again. Speech recognition is the browser's own (Chrome sends the audio to Google, Safari
  // can do it on the computer); browsers only allow the microphone on https:// pages (nodeyard dashboard https on).
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const TALK = { on: false, rec: null, listening: false, heard: "", silence: 0, watch: 0, waiting: false };
  const speaking = () => TTS.queue > 0 || (canSpeak() && speechSynthesis.speaking);
  function talkStart() {
    if (!SR || !canSpeak()) { toast("This browser can't do voice chat. Use Chrome, Edge or Safari, or the Mac app."); return; }
    if (!window.isSecureContext) { secureDialog(); return; }
    const c = curChat(); if (!c) return;
    TALK.on = true; stopReading();
    clearInterval(TALK.watch); TALK.watch = setInterval(talkTick, 400);
    talkListen(); paintTalk();
  }
  function talkEnd() { TALK.on = false; clearInterval(TALK.watch); talkStopListening(); stopReading(); const box = $("#prompt"); if (box && TALK.heard) box.value = ""; TALK.heard = ""; paintTalk(); }
  function talkTick() {   // listen again once the answer has been written and read out
    if (!TALK.on) return;
    if (!TALK.listening && !TALK.waiting && !A.stream && !speaking()) talkListen();
    paintTalk();
  }
  function talkListen() {
    if (!TALK.on || TALK.listening) return;
    let rec;
    try { rec = new SR(); } catch (e) { toast("Speech recognition didn't start."); talkEnd(); return; }
    rec.lang = navigator.language || "en-US"; rec.continuous = true; rec.interimResults = true;
    try { if ("processLocally" in rec) rec.processLocally = true; } catch (e) { /* older browsers: their default */ }
    TALK.rec = rec; TALK.heard = ""; TALK.listening = true;
    rec.onresult = (ev) => {
      let text = ""; for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
      TALK.heard = text.trim();
      const box = $("#prompt"); if (box) box.value = TALK.heard;
      clearTimeout(TALK.silence); TALK.silence = setTimeout(talkSendHeard, 1400);   // a pause: you've finished
      paintTalk();
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") { toast("The browser wasn't allowed to use the microphone."); talkEnd(); }
      else if (e.error === "network") { toast("Speech recognition couldn't reach its service."); talkEnd(); }
      else if (e.error === "language-not-supported") { toast("Speech recognition doesn't support " + rec.lang + " here."); talkEnd(); }
    };
    rec.onend = () => { if (TALK.rec === rec) { TALK.rec = null; TALK.listening = false; } paintTalk(); };   // (Chrome stops after silence: talkTick restarts it)
    try { rec.start(); } catch (e) { TALK.listening = false; TALK.rec = null; }
    paintTalk();
  }
  function talkStopListening() { clearTimeout(TALK.silence); const r = TALK.rec; TALK.rec = null; TALK.listening = false; if (r) { try { r.abort(); } catch (e) { /* gone */ } } }
  function talkSendHeard() {
    const text = TALK.heard.trim(); if (!text || !TALK.on || A.stream) return;
    talkStopListening(); TALK.heard = "";
    const box = $("#prompt"); if (box) box.value = "";
    TALK.waiting = true; paintTalk();
    Promise.resolve(send(text)).catch(() => {}).finally(() => { TALK.waiting = false; paintTalk(); });
  }
  function talkButton() {
    if (!TALK.on) return talkStart();
    if (speaking()) { stopReading(); talkListen(); return; }   // talk over it: it stops and listens
    if (TALK.listening && TALK.heard) { clearTimeout(TALK.silence); talkSendHeard(); return; }   // send now
    talkEnd();
  }
  function paintTalk() {
    const b = $('[data-ai="talk"]'), st = $("#talk-state"); if (!b) return;
    const state = !TALK.on ? "" : TALK.listening ? (TALK.heard ? "Listening… pause (or tap) to send" : "Listening… say something")
      : (A.stream || TALK.waiting) ? (speaking() ? "Answering…" : "Thinking…") : speaking() ? "Speaking · tap to interrupt" : "…";
    b.classList.toggle("talking", TALK.on); b.classList.toggle("hearing", TALK.on && TALK.listening);
    b.innerHTML = TALK.on ? "■" : "🎙"; b.title = TALK.on ? "Voice chat: tap to interrupt, send or end (Esc ends it)" : "Voice chat: talk to it, it answers out loud";
    if (st) { st.textContent = state; st.classList.toggle("hide", !TALK.on); }
  }
  async function secureDialog() {
    const url = S.res && S.res.https_url;
    if (url) {
      const go = await dialog("Voice chat needs the secure address", html`<p style="margin-top:0">Browsers only let pages use the microphone over <b>https://</b>. This dashboard has one on your tailnet:</p><p class="mono">${url}</p>`, "Open it");
      if (go) location.href = url.replace(/\/$/, "") + "/#ai";
    } else {
      await dialog("Voice chat needs a secure address", html`<p style="margin-top:0">Browsers only let pages use the microphone over <b>https://</b>, and this page is <span class="mono">http://</span>. Give the dashboard a secure address on your tailnet: on the server run</p>
        <p><span class="mono">sudo nodeyard dashboard https on</span></p><p class="muted small">It uses Tailscale Serve (your tailnet only, a real certificate). If it asks, turn on MagicDNS and HTTPS Certificates at login.tailscale.com/admin/dns first. Or use voice chat in the Nodeyard AI Mac app, which doesn't need this.</p>`, "OK");
    }
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && TALK.on) talkEnd(); });

  const CUT_TEXT = "The model stopped in the middle of its answer: the connection to it ended before it finished. Press Continue to pick up where it stopped.";
  const netError = (e, fallback) => (e && e.name === "TypeError" && /fetch|network|load failed/i.test(e.message || "")
    ? "Couldn't reach the dashboard (network or server restart). Try again in a moment."
    : (e && e.message) || fallback);

  // ---- answers that survive a dropped connection (turns.py on the server)
  // The POST starts the answer under an id the page picks. The server keeps every event it sends, numbered, so when the
  // connection drops (Wi-Fi, a laptop waking up, a proxy) the page asks for the rest with GET /api/ai/stream?id=…&from=N
  // while the model carries on. Sending the same id again never asks the model twice.
  const TURN_STALL_MS = 45000;     // the server pings every 15 s: this long with nothing at all means the line is dead
  const TURN_RETRY_MS = 180000;    // keep reconnecting this long (the server keeps an unread answer for 5 minutes)
  const turnErr = (message, kind, extra) => Object.assign(new Error(message), { kind }, extra || {});
  const sleepFor = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(() => { window.removeEventListener("online", early); res(); }, ms);
    const early = () => { clearTimeout(t); res(); };
    window.addEventListener("online", early, { once: true });
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("Aborted", "AbortError")); }, { once: true });
  });
  function readOrStall(reader, signal) {
    let t;
    const stall = new Promise((res, rej) => { t = setTimeout(() => rej(turnErr("No data for " + TURN_STALL_MS / 1000 + " s", "stall")), TURN_STALL_MS); });
    return Promise.race([reader.read(), stall]).finally(() => clearTimeout(t));
  }
  // Yields each event of the answer (parsed JSON, or the string "[DONE]") exactly once, reconnecting as needed.
  // opts: { url, body (null: only pick up an answer already running), id, seq, boot, signal, onState(state, info) }
  async function* followTurn(opts) {
    let seq = opts.seq || 0, boot = opts.boot || "", started = !opts.body, since = 0, tries = 0;
    const state = (s, info) => { try { opts.onState && opts.onState(s, Object.assign({ id: opts.id, seq, boot, tries }, info || {})); } catch (e) { /* display only */ } };
    for (;;) {
      let r = null, why = "";
      state(started || tries ? "reconnecting" : "connecting");
      try {
        r = started ? await fetch("/api/ai/stream?id=" + encodeURIComponent(opts.id) + "&from=" + seq, { cache: "no-store", signal: opts.signal })
          : await fetch(opts.url, { method: "POST", cache: "no-store", signal: opts.signal, headers: { "Content-Type": "application/json", "X-Nodeyard": "1" }, body: JSON.stringify(opts.body) });
      } catch (e) {
        if (e.name === "AbortError") throw e;
        why = (e && e.message) || "network error";
      }
      if (r && r.status === 401) { location.href = "/login"; throw turnErr("Signed out.", "auth"); }
      if (r && r.status === 404 && started) {
        let j = {}; try { j = await r.json(); } catch (e) { /* not JSON */ }
        const restarted = j.boot && boot && j.boot !== boot;
        throw turnErr(restarted ? "The dashboard restarted while it was answering, so this answer was lost" + (j.restart && j.restart.why ? " (" + j.restart.why + ")" : "") + ". Try again."
          : "The dashboard no longer has this answer (it expired or the dashboard restarted). Try again.", restarted ? "restarted" : "gone");
      }
      if (r && !r.ok && r.status < 500) {    // the request itself was refused: no point sending it again
        let j = {}; try { j = await r.json(); } catch (e) { /* not JSON */ }
        throw turnErr(j.error || "The dashboard refused the request (HTTP " + r.status + ").", "http");
      }
      if (r && r.ok) {
        started = true;
        boot = boot || r.headers.get("X-Nodeyard-Boot") || "";
        state("open");
        const reader = r.body.getReader(), dec = new TextDecoder();
        let buf = "", cur = -1;
        try {
          for (;;) {
            const { value, done } = await readOrStall(reader, opts.signal);
            if (done) { why = "the stream ended early"; break; }
            tries = 0; since = 0;
            buf += dec.decode(value, { stream: true });
            let nl;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
              if (line.startsWith("id:")) { cur = +line.slice(3).trim(); continue; }
              if (!line.startsWith("data:")) continue;
              const n = cur; cur = -1;
              if (n >= 0) { if (n < seq) continue; seq = n + 1; }    // (already had it before the reconnect)
              const payload = line.slice(5).trim();
              let ev;
              if (payload === "[DONE]") ev = payload; else { try { ev = JSON.parse(payload); } catch (e) { continue; } }
              if (ev && ev.type === "turn_end") {
                state("done", { result: ev.result });
                if (ev.result === "orphaned") throw turnErr(ev.detail || "The answer was stopped.", "gone");
                return;
              }
              yield ev;
            }
          }
        } catch (e) {
          if (e.name === "AbortError" || (e.kind && e.kind !== "stall")) throw e;
          why = (e && e.message) || "network error";
        } finally { try { reader.cancel().catch(() => {}); } catch (e) { /* already closed */ } }   // (rejects after Stop)
      } else if (r) why = "HTTP " + r.status;
      // lost it: try again (the same POST is safe, the server attaches to the answer it already has)
      tries++;
      since = since || Date.now();
      console.warn("chat: connection lost (" + why + "); reconnecting, attempt " + tries);
      if (Date.now() - since > TURN_RETRY_MS) throw turnErr("Lost the connection to the dashboard (" + why + "). The answer may still be on the server.", "lost", { resume: { id: opts.id, seq, boot, url: opts.url } });
      state("reconnecting", { why });
      await sleepFor(Math.min(10000, 1000 * tries), opts.signal);
    }
  }
  // what a connection problem looks like in the chat, while it lasts
  const connNote = (m) => (m.conn && m.conn.state === "reconnecting" ? '<div class="conn-note"><span class="spin small"></span> Connection lost' + (m.conn.why ? " (" + esc(m.conn.why) + ")" : "") + ". Reconnecting" + (m.conn.tries > 1 ? ", attempt " + m.conn.tries : "") + "… the model keeps working.</div>" : "");
  const turnState = (msg, paint) => (s, info) => {
    msg.conn = { state: s, tries: info.tries, why: info.why || "" }; msg.turn = { id: info.id, seq: info.seq, boot: info.boot };
    if (s === "open" && !info.seq) saveChats();     // so a reload can pick this answer up again
    paint();
  };
  window.addEventListener("pagehide", () => { if (A.stream) saveChats(); });
  const turnFailed = (msg, e) => { msg.error = e.message || "Something went wrong."; if (e.kind === "lost") msg.lost = e.resume; if (e.kind === "restarted" || e.kind === "gone") msg.lost = null; };
  // While the model reads the prompt (minutes on CPU nodes) say so, with the time so far, instead of bare dots.
  const waitText = (m) => {
    if (m.conn && m.conn.state === "connecting") return "Connecting to the dashboard…";
    const secs = Math.max(0, Math.round((Date.now() - (m.t0 || Date.now())) / 1000)), p = m.progress;
    if (p && p.total > 0) return "Reading the prompt: " + Math.min(p.processed, p.total).toLocaleString() + " of " + p.total.toLocaleString() + " tokens (" + Math.min(100, Math.round((100 * p.processed) / p.total)) + "%) · " + secs + " s";
    return secs < 3 ? "Thinking…" : "Waiting for the first token · " + secs + " s";
  };
  const waitHint = (m) => (Date.now() - (m.t0 || Date.now()) > 30000 ? "Big models on CPU nodes read the whole conversation before the first word, which can take a few minutes. Stop cancels it." : "");
  const waitHTML = (m) => '<div class="wait"><span class="typing"><i></i><i></i><i></i></span> <span class="wait-t muted small">' + esc(waitText(m)) + '</span><div class="wait-h faint small">' + esc(waitHint(m)) + "</div>" + connNote(m) + "</div>";
  function tickWait(m) {
    const node = $("#thread .msg.assistant:last-child .wait-t"); if (!node) return;
    node.textContent = waitText(m);
    const hint = node.parentNode.querySelector(".wait-h"); if (hint) hint.textContent = waitHint(m);
  }
  // How an error starts when the model can't be reached: a plain chat's words, then yardcode's (CUT_OFF in agentapi.py)
  const CUT_OFF = ["Couldn't reach the model", "Can't reach the model API", "The model API stopped answering", "The connection to the model broke"];
  const msgHTML = (m, i, last) => {
    if (m.role === "user") return '<div class="msg user"><div class="bubble">' + (m.sentNow ? '<div class="sent-now">Sent while the AI was working</div>' : "") + esc(m.content || "").replace(/\n/g, "<br>") + webChips(m) + (m.files && m.files.length ? '<div class="att-chips">' + m.files.map((f, k) =>
      '<button class="att" data-ai="att-dl" data-mi="' + i + '" data-fi="' + k + '" title="Download"><svg class="icon"><use href="#i-file"/></svg><span>' + esc(f.name) + '</span><span class="dim">' + fmt.bytes(f.size) + "</span></button>").join("") + "</div>" : "") + "</div></div>";
    const body = m.error ? (m.content ? md(m.content, i, false) : "") + '<div class="err">' + esc(m.error) + "</div>" +
        (CUT_OFF.some((w) => m.error.startsWith(w)) ? '<button class="btn small primary" data-model-check="' + esc((curChat() || {}).target || "split") + '">Find out why</button> ' : "") +
        (m.lost && last ? '<button class="btn small primary" data-ai="resume" title="Pick up the answer the dashboard may still be writing">Resume the answer</button> ' : "") +
        (m.cut && m.content && last ? '<button class="btn small primary" data-ai="continue" title="Ask the model to carry on from where it stopped">Continue</button> ' : "") + '<button class="btn small" data-ai="retry">' + (m.cut && m.content ? "Start the answer again" : "Try again") + "</button>"
      : (m.content || m.thinking ? md((m.thinking ? "<think>" + m.thinking + "</think>" : "") + m.content, i, !!m.pending) + (m.pending ? connNote(m) : "") + (m.cutNote ? '<div class="faint small">(cut off here; continued below)</div>' : "") : m.pending ? waitHTML(m) : (m.notes && m.notes.length) || (m.tools && m.tools.length) ? "" : '<span class="faint small">(no answer)</span>');
    const meta = m.meta ? '<div class="meta">' + esc(m.meta) + "</div>" : "";
    const tools = !m.pending && !m.error && m.content ? '<div class="tools"><button data-ai="copy-msg" data-i="' + i + '">Copy</button>' +
      (canSpeak() ? '<button data-ai="read-msg" data-i="' + i + '">' + (TTS.msg === m ? "■ Stop reading" : "🔊 Read aloud") + "</button>" : "") + (last ? '<button data-ai="regen">Regenerate</button>' : "") + "</div>" : "";
    return '<div class="msg assistant" data-i="' + i + '"><div class="avatar">AI</div><div class="bubble">' + toolsHTML(m) + '<div class="md">' + body + (m.pending && m.content ? '<span class="caret"></span>' : "") + "</div>" + workFilesHTML(m) + notesHTML(m) + meta + tools + "</div></div>";
  };
  function renderThread() {
    const c = curChat(), el = $("#thread"); if (!c || !el) return;
    A.threadSig = c.id + ":" + c.messages.length;
    if (!c.messages.length) {
      el.innerHTML = '<div class="chat-empty"><div class="logo big"><svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="8" r="2.2"/><circle cx="9" cy="18" r="2.2"/><path d="m8 7 8 1M7 8l2 8M17 10l-6 7"/></svg></div><h2>Chat with your cluster</h2><p class="muted">Runs on your own machines. Nothing leaves your network.</p><div class="row wrap" style="justify-content:center;gap:8px">' +
        ["Explain how a model is split across several machines", "Write a Python function that parses a log file", "What is the binary value 1010100101 << 2 in decimal?", "Give me a one-paragraph summary of what Kubernetes does"].map((s) => '<button class="chip btnlike" data-ai="suggest">' + esc(s) + "</button>").join("") + "</div></div>";
      return;
    }
    el.innerHTML = c.messages.map((m, i) => (c.summary && i === c.summaryUpTo && i > 0 ? '<div class="compress-note"><span>Earlier messages were compressed into a summary to save the model\'s memory</span><details><summary>Show the summary</summary><div class="md">' + md(c.summary, -1, false) + "</div></details></div>" : "") +
      msgHTML(m, i, i === c.messages.length - 1)).join("");
    el.scrollTop = el.scrollHeight;
  }
  function paintLast() {
    const c = curChat(), el = $("#thread"); if (!c || !el) return;
    const i = c.messages.length - 1, m = c.messages[i], node = el.querySelector('.msg.assistant[data-i="' + i + '"]');
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (!node) { renderThread(); return; }
    node.outerHTML = msgHTML(m, i, true);
    if (near) el.scrollTop = el.scrollHeight;
  }
  function settingsPanel() {
    const c = curChat(); if (!c) return;
    const p = $("#chat-settings");
    if (!p.classList.toggle("hide")) {
      setHTML(p, html`<label>System prompt<textarea id="cs-system" rows="2" placeholder="e.g. You are a concise assistant.">${c.system}</textarea></label>
        <div class="row" style="gap:18px;flex-wrap:wrap"><label>Creativity <b id="cs-t-v">${c.temperature}</b><input type="range" id="cs-temp" min="0" max="2" step="0.1" value="${c.temperature}"></label>
        <label class="xp-expert">Max reply length (tokens)<span class="row" style="gap:10px"><input class="input" id="cs-max" type="number" min="16" max="65536" step="16" value="${c.max_tokens || 1024}" style="width:110px" ${c.max_tokens ? "" : raw("disabled")}>
          <span class="check"><input type="checkbox" id="cs-nolimit" ${c.max_tokens ? "" : raw("checked")}> <span>No limit</span></span></span></label></div>
        <div class="xp-help xp-beginner"><svg class="icon" aria-hidden="true"><use href="#i-help"/></svg><p>Lower creativity gives steadier, more factual answers; higher gives more varied ones. Long chats are shortened for the model automatically.</p></div>
        <div class="row xp-expert" style="gap:18px;align-items:flex-end"><label>Context compression<select class="select" id="cs-compress"><option value="auto" ${c.compress !== "off" ? raw("selected") : ""}>Automatic (when it gets full)</option><option value="off" ${c.compress === "off" ? raw("selected") : ""}>Off</option></select></label>
          <button class="btn small" data-ai="compress-now" type="button" title="Summarise the earlier messages now to free up the model's memory">Compress now</button></div>
        <p class="muted small xp-expert" style="margin:4px 0 0">Near the model's context length, older messages are replaced by a short summary the model writes, so the chat can go on.</p>
        <label class="check"><input type="checkbox" id="cs-web" ${c.web ? raw("checked") : ""}> <span><b>Web search</b>: look each question up on the internet and give the model what it finds (with sources)</span></label>
        <div class="plugins"><b>AI skills</b> <label class="check"><input type="checkbox" id="cs-auto-skills" ${c.skills_auto !== false ? raw("checked") : ""}> <span><b>Choose automatically</b>: the AI can use any available skill when it helps. File changes and code still ask before running.</span></label>
          <span class="muted small xp-expert">Automatic mode sends the available skill list with each message and can add a little delay. Turn it off to select individual skills.</span>
          <div id="plugin-list">${pluginList(c)}</div></div>
        <label class="check xp-expert"><input type="checkbox" id="cs-autofix" ${c.autofix ? raw("checked") : ""}> <span><b>Run and fix code automatically</b>: runs the code the AI writes on your computer and sends errors back so it fixes them, up to 3 tries. Off by default and resets off each time you reload — code only runs when you turn this on or press ▶ Run.</span></label>
        ${canSpeak() ? html`<div class="plugins"><b>Read aloud</b> <label class="check"><input type="checkbox" id="cs-voice-auto" ${VOICE.auto ? raw("checked") : ""}> <span><b>Read answers aloud</b> as they're written, sentence by sentence (this browser, every chat). Uses your computer's own voices; nothing is sent anywhere.</span></label>
          <div class="row" style="gap:12px;flex-wrap:wrap;align-items:flex-end"><label>Voice<select class="select" id="cs-voice">${raw(voiceOptions())}</select></label>
          <label>Speed<select class="select" id="cs-rate">${raw([0.8, 1, 1.15, 1.3, 1.5, 1.75, 2].map((r) => '<option value="' + r + '"' + (+VOICE.rate === r ? " selected" : "") + ">" + r + "×</option>").join(""))}</select></label>
          <button class="btn small" type="button" data-ai="voice-test">Test</button></div></div>` : ""}
        <label>Files<select class="select" id="cs-files"><option value="ask" ${!c.files || c.files === true || c.files === "ask" ? raw("selected") : ""}>Only when I ask for a file</option><option value="always" ${c.files === "always" ? raw("selected") : ""}>Always: scripts, pages and documents as files</option><option value="never" ${c.files === false || c.files === "never" ? raw("selected") : ""}>Never</option></select></label>`);
    }
  }
  async function send(text, regen) {
    const c = curChat(); if (!c || A.stream) return;
    let t = findTarget(c.target);
    const sp = splitState();
    if (A.wanted && sp && sp.model === A.wanted.file && sp.loaded !== false) {
      A.wanted = null; store.set("ai.wanted", "");
      c.target = "split"; saveChats(); t = findTarget("split");
    }
    const want = pendingLoad(c);
    if (want || !t) { if (want || A.wanted) { if (!(await autoLoad(c, want || A.wanted))) return; t = findTarget("split") || findTarget(c.target); } }
    if (!t || !t.ready) { toast("That model isn't ready."); return; }
    let mine = null;
    if (!A.autoSend) c.fixRounds = 0;
    A.autoSend = false;
    if (!regen) {
      text = (text || "").trim(); if (!text && !A.attach.length) return;
      const hasImages = A.attach.some((f) => f.kind === "image");
      mine = { role: "user", content: text || (hasImages ? "Please transcribe the visible text in the attached image(s), preserving line breaks and marking anything unclear." : ""), files: A.attach.length ? A.attach.slice() : undefined };
    }
    const hasImageAttachment = !!(mine && (mine.files || []).some((f) => f.kind === "image"));
    const skillsOn = !!(c.skills_auto !== false || (c.plugins || []).length);
    const wantsSkills = !!(mine && text && skillsOn);
    // Regenerate / Try again: the same way as a new message, or a chat with skills gets an answer without tools
    // (the model then writes its tool calls as text)
    const again = regen ? [...c.messages].reverse().find((m) => m.role === "user") : null;
    if (again && skillsOn && (again.content || "").trim() && !(again.files || []).some((f) => f.kind === "image")) { A.noSearchNext = false; return sendAgent(c, again, again.content, t, true); }
    const noSearch = A.noSearchNext || searchOff(); A.noSearchNext = false;   // ("/nosearch …", or web search off: the server enforces it too)
    if (mine && noSearch) mine.noSearch = true;
    if (wantsSkills && !hasImageAttachment) return sendAgent(c, mine, text, t);
    if (wantsSkills && hasImageAttachment) toast("This image message goes straight to the vision model; AI skills are skipped for this turn.");
    const noLimit = !c.max_tokens;
    if (mine && c.web && text && noSearch) toast("Web search is off" + (searchOff() ? " (AI › Permissions)" : " for this message") + ": answering without it.");
    if (mine && c.web && text && !noSearch) {   // look things up first, so the model answers with what it found
      A.searching = c.id; refreshChat();
      try { const w = await webResearch(text); mine.web = { query: text.slice(0, 300), text: w.text, sources: w.sources || [] }; }
      catch (e) { toast("Web search didn't work: " + (e.message || e)); }
      finally { A.searching = null; refreshChat(); }
    }
    let msgs = chatMessages(c, mine);
    if (imagePayloadBytes(msgs) > 8 * 1024 * 1024) {
      msgs = chatMessages(c, mine, false, true);
      toast("Older images in this chat were left out to fit this request. Attach them again if you need them analyzed.");
    }
    if (imagePayloadBytes(msgs) > 8 * 1024 * 1024) { toast("This request has too many or too-large images. Remove some attachments and try again."); return; }
    const ctx = chatCtx(t);
    let est = estTokens(msgs);
    if (ctx && c.compress !== "off" && est + Math.min(c.max_tokens || 512, 512) > ctx * 0.75) {   // nearly full: shorten it first
      msgs = chatMessages(c, mine, true); est = estTokens(msgs);                                    // cheap step: drop old attached files and pages
      if (est + Math.min(c.max_tokens || 512, 512) > ctx * 0.75 && await compressChat(c)) { msgs = chatMessages(c, mine); est = estTokens(msgs); }
    }
    // the model only remembers its context length: say so instead of sending something it can't read
    if (ctx && est + Math.min(c.max_tokens || 512, 512) > ctx) {
      await dialog("Too much for the model", html`<p style="margin-top:0">This would be about <b>${est.toLocaleString()}</b> tokens, but the model only remembers <b>${(+ctx).toLocaleString()}</b> (its context length).</p>
        <p>Attach a smaller file or fewer files, start a new chat, turn on <b>context compression</b> in the chat's Settings, or run the model with a longer context (pick it again in the <b>AI model</b> menu and raise the context length).</p>`, "OK");
      return;
    }
    if (mine) {
      c.messages.push(mine); A.attach = []; renderAttach();
      if (c.title === "New chat") c.title = (text || mine.files.map((f) => f.name).join(", ")).slice(0, 48);
    }
    const msg = { role: "assistant", content: "", thinking: "", pending: true, t0: Date.now() };
    c.messages.push(msg);
    renderThread(); renderChatList();
    const sid = uid() + uid();
    return chatTurn(c, msg, t, { url: "/api/ai/chat", id: sid, body: { target: c.target, messages: msgs, temperature: c.temperature, max_tokens: noLimit ? 0 : c.max_tokens, stream_id: sid, no_search: noSearch || undefined } });
  }
  // One plain answer: a new one (topts.body) or one picked up again (topts.seq, no body).
  async function chatTurn(c, msg, t, topts) {
    const ctrl = new AbortController(), st = { ctrl, chat: c.id, sid: topts.id, queuedAt: 0 };
    A.stream = st; msg.pending = true; msg.error = ""; msg.lost = null; msg.t0 = msg.t0 || Date.now();
    paintSend(); paintLast();
    const queue = await queueWait(c, topts.body ? t : null);   // a picked-up answer is already on the model
    const waitTimer = setInterval(() => { if (!msg.content && !msg.thinking && A.cur === c.id) tickWait(msg); }, 1000);
    const t0 = performance.now(); let first = 0, chunks = 0, timings = null, raf = 0, ended = false;
    const paint = () => { raf = 0; paintLast(); };
    try {
      for await (const j of followTurn(Object.assign({}, topts, { signal: ctrl.signal, onState: turnState(msg, () => { if (!raf) raf = requestAnimationFrame(paint); }) }))) {
        if (j === "[DONE]") { ended = true; continue; }
        if (j.error) { if (j.error.type === "incomplete") msg.cut = true; throw new Error(typeof j.error === "string" ? j.error : j.error.message || "The model reported an error."); }
        if (j.choices && j.choices[0] && j.choices[0].finish_reason) ended = true;
        if (j.timings) { timings = j.timings; if (+timings.prompt_n > 0) liveReadTok(+timings.prompt_n); }
        if (j.prompt_progress && !msg.content) {   // llama.cpp: how much of the prompt it has read
          const pp = j.prompt_progress;
          msg.progress = { processed: +pp.processed || 0, total: +pp.total || 0, cache: +pp.cache || 0 };
          liveReadTok(Math.max(0, msg.progress.processed - msg.progress.cache));
          if (A.cur === c.id) tickWait(msg);
        }
        const d = j.choices && j.choices[0] && j.choices[0].delta;
        if (d && (d.content || d.reasoning_content)) {
          queue.end();
          if (!first) first = performance.now();
          chunks++; liveTok(1);
          if (d.content) { msg.content += d.content; liveRead(msg); }
          if (d.reasoning_content) msg.thinking += d.reasoning_content;
          if (!raf) raf = requestAnimationFrame(paint);
        }
      }
      // the answer ended without the model saying it was done: don't pass half an answer off as whole
      if (!ended && !ctrl.signal.aborted && (msg.content || msg.thinking)) { msg.cut = true; msg.error = CUT_TEXT; }
    } catch (e) {
      if (e.name !== "AbortError") turnFailed(msg, e);
    } finally {
      queue.end();
      clearInterval(waitTimer);
      if (ctrl.signal.aborted) { if (TTS.msg === msg) stopReading(); } else liveRead(msg, true);
      msg.pending = false; msg.conn = null; delete msg.progress;
      if (!msg.error && !msg.content && !msg.thinking) msg.error = ctrl.signal.aborted ? "Stopped." : "The model sent an empty answer.";
      const secs = (performance.now() - (first || t0)) / 1000, tps = timings && timings.predicted_per_second ? timings.predicted_per_second : (chunks > 1 && secs > 0 ? (chunks - 1) / secs : 0);
      if (timings && +timings.prompt_n >= 0 && (+timings.prompt_n || +timings.cache_n)) msg.ctxTok = (+timings.prompt_n || 0) + (+timings.cache_n || 0) + (+timings.predicted_n || 0);
      if (!msg.error || msg.content) msg.meta = [tps ? tps.toFixed(1) + " tokens/s" : "", (timings && timings.predicted_n ? timings.predicted_n : chunks) + " tokens", timings && timings.prompt_n ? (+timings.prompt_n).toLocaleString() + " tokens read" : "", ((performance.now() - t0) / 1000).toFixed(1) + " s", t.name].filter(Boolean).join(" · ");
      if (msg.error === "Stopped." && msg.content) msg.error = "";
      A.stream = null;
      paintSend();
      saveChats(); paintLast(); refreshChat(); refreshLoaded();
      if (!msg.lost) setTimeout(() => afterTurn(c, msg, st), 50);
    }
  }

  // ------------------------------------------------------------------ models
  // loading progress: the % from the server, an ETA from how fast it has been rising
  const loadHist = [];
  let loadHistModel = "";
  function loadEta(ld, model) {
    const pct = ld && ld.pct != null ? +ld.pct : NaN;
    if (!ld || !["loading", "warming up"].includes(ld.phase) || !Number.isFinite(pct)) {
      loadHist.length = 0; loadHistModel = ""; return null;
    }
    const now = Date.now() / 1000, key = model || "";
    if (loadHistModel !== key || (loadHist.length && pct < loadHist[loadHist.length - 1][1])) {
      loadHist.length = 0; loadHistModel = key;
    }
    if (!loadHist.length || loadHist[loadHist.length - 1][1] !== pct) loadHist.push([now, pct]);
    while (loadHist.length > 2 && now - loadHist[0][0] > 120) loadHist.shift();
    let eta = ld.eta != null && Number.isFinite(+ld.eta) ? Math.max(0, +ld.eta) : null; // server history survives a reload
    if (eta == null && loadHist.length >= 2) {
      const [t0, p0] = loadHist[0], rate = (pct - p0) / (now - t0);
      if (rate > 0.001) eta = Math.max(0, (100 - pct) / rate);
    }
    return eta;
  }
  function loadBlock(ld) {
    const sp = splitState(), eta = loadEta(ld, sp && sp.model);
    if (!ld || ld.phase === "ready") return "";
    const pct = ld.pct != null && Number.isFinite(+ld.pct) ? Math.max(0, Math.min(100, +ld.pct)) : null;
    if (ld.phase === "waiting") {
      const dl = A.disk && (A.disk.downloads || []).find((d) => sp && d.file === sp.model && d.state !== "done");
      if (ld.why === "downloading" && dl) return html`<div class="mt"><div class="row"><b>Downloading</b><span class="grow"></span>
        <span class="muted small">${dl.size ? Math.min(100, (100 * dl.got) / dl.size).toFixed(0) + "%" : ""}${dl.rate ? " · " + fmt.rate(dl.rate) : ""}${dl.eta != null ? " · about " + etaText(dl.eta) + " left" : ""}</span></div>
        <div class="bar"><i style="width:${dl.size ? Math.min(100, (100 * dl.got) / dl.size).toFixed(1) : 0}%"></i></div><div class="muted small" style="margin-top:6px">Then it loads into memory on each machine.</div></div>`;
      return html`<div class="mt"><div class="row"><b>Waiting</b><span class="grow"></span><span class="muted small">${ld.why === "downloading" ? "for the download to finish" : "getting llama.cpp"}</span></div></div>`;
    }
    if (ld.phase === "starting") return html`<div class="mt muted small">Starting the model server (${ld.why})…</div>`;
    return html`<div class="mt"><div class="row"><b>${ld.phase === "warming up" ? "Almost ready: warming up" : "Loading into memory"}</b><span class="grow"></span>
        <span class="muted small">${pct == null ? "" : pct.toFixed(0) + "%"}${eta != null && ld.phase === "loading" ? " · about " + etaText(eta) + " left" : ""}</span></div>
      <div class="bar"><i style="width:${pct == null ? 0 : pct}%"></i></div>
      <div class="row wrap muted small" style="gap:4px 16px;margin-top:6px">${(ld.nodes || []).map((n) => html`<span>${n.node}: ${fmt.bytes(n.got_mib * 1048576, 1)} of ${fmt.bytes(n.share_mib * 1048576, 1)}</span>`)}
        ${ld.file_pct != null ? html`<span>model file read: ${Math.min(100, ld.file_pct).toFixed(0)}%</span>` : ""}</div></div>`;
  }
  function splitCard() {
    const sp = splitState();
    if (!sp) return card("Split model", empty("No model is running across your machines", html`Pick one under <a href="#" data-ai-tab-link="search">Find models</a>; nodeyard downloads it and shares it out over your nodes.`));
    const ld = sp.load;
    const state = sp.loaded === false ? ["Unloaded", "warn"] : sp.ready ? ["Serving", "good"] : sp.download === "running" ? ["Downloading", "warn"] : ["Loading" + (ld && ld.phase === "loading" && ld.pct != null && Number.isFinite(+ld.pct) ? " " + (+ld.pct).toFixed(0) + "%" : ""), "warn"];
    const busy = A.targets && A.targets.busy;
    return card("Split model", html`${U.aiSummary(sp)}${loadBlock(ld)}
      <div class="row wrap" style="margin-top:16px;gap:8px">
        ${sp.ready ? html`<button class="btn primary" data-ai="goto-chat" data-target="split">Chat</button>` : ""}
        ${sp.loaded === false ? html`<button class="btn" data-ai="split-load" ${busy ? raw("disabled") : ""}>Load into memory</button>` : html`<button class="btn" data-ai="split-unload" ${busy ? raw("disabled") : ""}>Unload (free the memory)</button>`}
        <button class="btn" data-ai="split-status">Check progress</button><button class="btn" data-model-check="split">Check connection</button>${sp.ready ? html`<button class="btn" data-ai="split-test">Speed test</button>` : ""}
        ${sp.loaded !== false || sp.download === "running" ? html`<button class="btn danger" data-ai="split-force-stop" ${busy ? raw("disabled") : ""}>Force stop</button>` : ""}
        <button class="btn danger" data-ai="split-remove" ${busy ? raw("disabled") : ""}>Remove…</button></div>
      <p class="muted small" style="margin:12px 0 0">${sp.loaded === false ? "The files are still on disk, so loading again takes a minute or two." : "Unloading frees the memory on every machine but keeps the downloaded file."}${sp.download === "running" ? " Force stop also cancels pending downloads." : ""}</p>`, chip(state[0], state[1]));
  }
  function ollamaCard() {
    const has = ((S.d && S.d.pods) || []).some((p) => p.namespace === "ai-inference" && p.name.startsWith("ollama"));
    if (!has) return card("Ollama (one model per machine)", empty("Ollama isn't set up on the cluster", html`<button class="btn primary" data-ai="ollama-deploy" style="margin-top:12px">Set up Ollama on every node</button>`));
    const pods = A.ollama || [];
    const rows = [];
    pods.forEach((p) => p.models.forEach((m) => rows.push({ pod: p.pod, node: p.node, m })));
    const cols = [
      { k: "name", t: "Model", v: (r) => r.m.name, r: (r) => html`<b>${r.m.name}</b><div class="sub">${[r.m.params, r.m.quant].filter(Boolean).join(" · ")}</div>` },
      { k: "node", t: "On", v: (r) => r.node, r: (r) => r.node },
      { k: "size", t: "Size", cls: "num", v: (r) => r.m.size, r: (r) => fmt.bytes(r.m.size) },
      { k: "state", t: "State", v: (r) => (r.m.loaded ? 1 : 0), r: (r) => (r.m.loaded ? chip("In memory · " + fmt.bytes(r.m.memory), "good") : chip("On disk")) },
      { k: "act", t: "", cls: "right nowrap", r: (r) => raw('<button class="btn small" data-ai="o-chat" data-pod="' + esc(r.pod) + '" data-model="' + esc(r.m.name) + '">Chat</button> ' +
        (r.m.loaded ? '<button class="btn small" data-ai="o-unload" data-pod="' + esc(r.pod) + '" data-model="' + esc(r.m.name) + '">Unload</button>' : '<button class="btn small" data-ai="o-load" data-pod="' + esc(r.pod) + '" data-model="' + esc(r.m.name) + '">Load</button>') +
        ' <button class="btn small danger" data-ai="o-rm" data-model="' + esc(r.m.name) + '" title="Delete from every node">Delete</button>') },
    ];
    return card("Ollama (one model per machine)", html`${A.ollama == null ? html`<div class="empty">Asking Ollama…</div>` : U.table("ollama", cols, rows, { k: "name", empty: "No models downloaded yet", emptySub: "Download one below." })}
      ${pods.filter((p) => p.error).map((p) => html`<p class="small" style="color:var(--warn)">${p.node}: ${p.error}</p>`)}
      <div class="row" style="margin-top:14px;gap:8px"><input class="input grow" id="o-pull" placeholder="Download a model, e.g. llama3.2:3b or hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M" aria-label="Model to download" spellcheck="false">
        <button class="btn primary" data-ai="o-pull">Download to every node</button></div>
      <p class="muted small" style="margin:8px 0 0">“Load” keeps the model in memory until you unload it or Ollama restarts; this uses that machine's memory. “Unload” frees it right away.</p>`, html`${plural(pods.length, "node")}`);
  }
  // Downloaded split models, unfinished downloads and weight caches on every node, with free disk.
  const cacheKey = (f) => f.replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  const etaText = (t) => (t < 90 ? Math.round(t) + " s" : t < 3600 ? Math.round(t / 60) + " min" : Math.floor(t / 3600) + " h " + Math.round((t % 3600) / 60) + " min");
  function diskCard() {
    const D = A.disk;
    if (!D) return card("Downloaded models", A.diskErr ? html`<div class="empty"><b>Couldn't check model storage</b><div class="muted small">${A.diskErr}</div><button class="btn small mt" data-ai="disk-refresh">Retry scan</button></div>` : html`<div class="empty"><div class="spin"></div>Checking model storage…</div>`);
    const hasInventory = (D.nodes || []).some((n) => (n.items || []).length);
    if (D.scanning && !hasInventory) return card("Downloaded models", html`<div class="empty"><div class="spin"></div><b>Checking model storage</b><div class="muted small">Looking for saved models on each machine. This refreshes automatically.</div>${D.scan_error ? html`<div class="note small mt">${D.scan_error}</div>` : ""}</div>`);
    const kindName = { model: "Model file", partial: "Unfinished download", cache: "Weight cache" };
    const rows = [], byModel = {};
    let reclaim = 0;
    const nodes = Array.isArray(D.nodes) ? D.nodes : [];
    nodes.forEach((n) => (n.items || []).forEach((it) => {
      if (it.kind === "disk") return;
      if (it.kind === "model") {
        const m = byModel[it.name] || (byModel[it.name] = { file: it.name, size: 0, nodes: [], unverified: [] });
        m.size = Math.max(m.size, it.bytes || 0);
        if (!m.nodes.includes(n.node)) m.nodes.push(n.node);
        if (n.scan_error && !m.unverified.includes(n.node)) m.unverified.push(n.node);
        return;
      }
      const base = it.kind === "partial" ? it.name.replace(/\.(part\d*|joining|copying)$/, "") : it.name;
      const busy = (D.downloads || []).some((d) => d.state === "running" && d.file === base);
      const inUse = it.kind === "cache" ? !!D.in_use && it.name === cacheKey(D.in_use) : busy;
      if (!inUse) reclaim += it.bytes;
      rows.push({ node: n.node, it, base, inUse, busy });
    }));
    const models = Object.values(byModel).sort((a, b) => a.file.localeCompare(b.file));
    const split = splitState();
    const aiBusy = A.targets && A.targets.busy;
    const disks = nodes.map((n) => { const d = (n.items || []).find((x) => x.kind === "disk"); return d ? { node: n.node, free: d.free, cap: d.capacity } : null; }).filter(Boolean);
    const cols = [
      { k: "name", t: "File", cls: "wrap mono", v: (r) => r.it.name, r: (r) => html`${r.it.name}<div class="sub">${kindName[r.it.kind]}</div>` },
      { k: "node", t: "On", v: (r) => r.node, r: (r) => r.node },
      { k: "size", t: "Size", cls: "num", v: (r) => r.it.bytes, r: (r) => fmt.bytes(r.it.bytes) },
      { k: "state", t: "", v: (r) => (r.inUse ? 1 : 0), r: (r) => (r.inUse ? chip(r.busy ? "downloading" : "in use", r.busy ? "warn" : "good") : r.it.kind === "model" ? chip("on disk") : chip("can go", "warn")) },
      { k: "act", t: "", cls: "right nowrap", r: (r) => ((r.inUse && !r.busy) || r.it.kind === "cache" ? "" :
        raw('<button class="btn small danger" data-ai="m-rm" data-file="' + esc(r.base) + '">' + (r.busy ? "Stop + delete" : "Delete") + "</button>")) },
    ];
    const dls = (D.downloads || []).filter((d) => d.state !== "done");
    return card("Downloaded models", html`${D.scanning ? html`<div class="muted small" style="margin-bottom:10px"><span class="spin small"></span> Refreshing the saved disk inventory…</div>` : ""}${D.scan_paused ? html`<div class="muted small" style="margin-bottom:10px">Disk scan paused while the model loads, to keep that machine steady.</div>` : ""}${D.scan_error ? html`<div class="note small">The inventory is partial: ${D.scan_error}</div>` : ""}<div class="disks">${disks.map((d) => { const used = 1 - d.free / Math.max(1, d.cap); return html`<div><div class="row"><b>${d.node}</b><span class="grow"></span><span class="muted small">${fmt.bytes(d.free)} free of ${fmt.bytes(d.cap)}</span></div><div class="bar ${used > 0.9 ? "bad" : used > 0.8 ? "warn" : ""}"><i style="width:${(used * 100).toFixed(1)}%"></i></div></div>`; })}</div>
      ${dls.map((d) => html`<div class="mt"><div class="row"><span class="mono small grow" style="word-break:break-all">${d.file}</span><span class="muted small">${d.state === "stuck" ? "stuck: not enough disk" : d.state === "failed" ? "failed" : d.note ? d.note : fmt.bytes(d.got) + " of " + fmt.bytes(d.size) + (d.rate ? " · " + fmt.rate(d.rate) : "") + (d.eta != null ? " · about " + etaText(d.eta) + " left" : "")} · ${d.node}</span></div><div class="bar ${d.state === "running" ? "" : "bad"}"><i style="width:${d.size ? Math.min(100, (100 * d.got) / d.size).toFixed(1) : 0}%"></i></div></div>`)}
      <div class="ai-model-list">${models.length ? models.map((m) => {
        const active = m.file === D.in_use || !!(split && split.model === m.file);
        const locations = m.nodes.slice().sort();
        const run = active ? (split && split.model === m.file && split.loaded === false
          ? '<button class="btn small" data-ai="m-load"' + (aiBusy ? ' disabled' : '') + '>Load into memory</button>'
          : split && split.model === m.file && split.ready
            ? '<button class="btn small primary" data-ai="goto-chat" data-target="split">Chat</button>'
            : '<button class="btn small" disabled>Starting…</button>')
          : '<button class="btn small primary" data-ai="m-run" data-file="' + esc(m.file) + '" data-size="' + m.size + '"' + (aiBusy ? ' disabled' : '') + '>Run model</button>';
        const remove = active ? "" : ' <button class="btn small danger" data-ai="m-rm" data-file="' + esc(m.file) + '">Delete</button>';
        return html`<article class="ai-model-row"><div class="ai-model-icon" aria-hidden="true">AI</div><div class="ai-model-main"><div class="ai-model-heading"><b class="ai-model-name">${m.file}</b>${active ? chip(split && split.model === m.file && split.ready ? "Serving" : "In use", split && split.model === m.file && split.ready ? "good" : "warn") : ""}</div><div class="muted small">${fmt.bytes(m.size)} model file · saved on ${plural(locations.length, "machine")}</div><div class="ai-model-locations">${locations.map((node) => html`<span class="ai-model-location ${m.unverified.includes(node) ? "stale" : ""}" title="${m.unverified.includes(node) ? "Last saved location; this machine could not be checked" : "Verified in the latest scan"}"><i></i>${node}${m.unverified.includes(node) ? " · last seen" : ""}</span>`)}</div></div><div class="ai-model-actions">${raw(run + remove)}</div></article>`;
      }) : html`<div class="empty"><b>${D.scan_error ? "Some machine disks could not be checked" : "No saved GGUF models found"}</b><div class="muted small">${D.scan_error || "This list shows GGUF files managed by nodeyard. Ollama models appear in the Ollama section."}</div><button class="btn small mt" data-ai="disk-refresh">Retry disk scan</button></div>`}</div>
      ${rows.length ? html`<details class="ai-disk-details"><summary>Storage details <span class="muted small">${plural(rows.length, "item")}</span></summary><div class="mt">${U.table("disk-items", cols, rows, { k: "size", empty: "No unfinished downloads or weight caches." })}</div></details>` : ""}
      <div class="row wrap" style="margin-top:14px;gap:8px">
        <button class="btn primary" data-ai="clean">Free up space${reclaim ? " (" + fmt.bytes(reclaim) + ")" : ""}</button>
        <button class="btn" data-ai="clean-models">…including unused models</button>
        <button class="btn" data-ai-tab-link="search">Download another</button>
        <button class="btn" data-ai="disk-refresh" ${D.scanning ? raw("disabled") : ""}>${D.scanning ? "Refreshing…" : "Refresh"}</button></div>
      <p class="muted small" style="margin:10px 0 0">Every machine keeps a weight cache (its share of a model) so loading is quick. “Free up space” deletes caches of models that aren't running and unfinished downloads nothing is working on. The running model is never touched.</p>`, html`${plural(nodes.length, "machine")}`);
  }
  function renderModels() {
    if (!$("#ai-pane")) return;
    if (!A.life && !A.lifeErr) loadLifecycle();
    const recent = (A.targets && A.targets.recent) || [];
    setHTML($("#ai-pane"), html`${splitCard()}<div class="mt">${lifecycleCard()}</div><div class="mt">${diskCard()}</div><div class="mt">${ollamaCard()}</div>
      ${recent.length ? html`<div class="mt">${card("Recent tasks", html`<div class="tasks">${recent.slice(0, 6).map((j) => html`<div class="row task" data-ai="open-job" data-id="${j.id}"><b>${j.title}</b><span class="grow"></span>${j.status === "running" ? chip("running…", "warn") : j.status === "ok" ? chip("done", "good") : j.status === "cancelled" ? chip("cancelled", "warn") : chip("failed", "bad")}<span class="faint small">${ago(j.started)} ago</span></div>`)}</div>`)}</div>` : ""}`);
  }

  // ------------------------------------------------------------------ search
  const fitFor = (size) => {
    const d = S.d || {}, splitPods = (d.pods || []).filter((p) => p.namespace === "ai-split");
    // RAM free on every machine, plus the video memory of the GPU machine the model's main server runs on
    // (the planner puts layers on a card set up for it first: its whole size less 1 GiB kept for buffers, as ai_split.sh).
    let free = 0, big = 0, gpuBest = 0;
    (d.nodes || []).forEach((n) => {
      if (!n.ready) return;
      const avail = n.hw && n.hw.mem_available != null ? n.hw.mem_available : Math.max(0, (n.mem_total || 0) - (n.mem_used || 0));
      const mine = splitPods.filter((p) => p.node === n.name).reduce((s, p) => s + (p.mem || 0), 0);
      const f = Math.max(0, avail + mine - GiB);
      const vram = +((n.labels || {})["nodeyard.io/gpu-vram-mib"] || 0) * 1048576, g = vram > 1.5 * GiB ? vram - GiB : 0; // set by `ai gpu enable`
      free += f; big = Math.max(big, f + g); gpuBest = Math.max(gpuBest, g);
    });
    free += gpuBest;
    const need = size * 1.07 + GiB;
    return { free, big, need, split: free >= need * 1.05 ? "fits" : free >= need ? "tight" : "no", single: big >= size * 1.1 + 0.5 * GiB ? "fits" : "no" };
  };
  const verdict = (v) => (v === "fits" ? chip("fits", "good") : v === "tight" ? chip("tight", "warn") : chip("too big", "bad"));
  function downloadedSearchCard() {
    const D = A.disk, models = installed(), split = splitState(), busy = A.targets && A.targets.busy;
    const ollama = {}, ollamaPods = A.ollama || [];
    ollamaPods.forEach((p) => (p.models || []).forEach((m) => {
      const saved = ollama[m.name] || (ollama[m.name] = { name: m.name, size: 0, nodes: [], pods: [] });
      saved.size = Math.max(saved.size, m.size || 0);
      if (p.node && !saved.nodes.includes(p.node)) saved.nodes.push(p.node);
      saved.pods.push({ pod: p.pod, node: p.node, loaded: !!m.loaded });
    }));
    const ollamaModels = Object.values(ollama).sort((a, b) => a.name.localeCompare(b.name));
    const hasInventory = D && (D.nodes || []).some((n) => (n.items || []).length);
    if (!D && A.diskErr) return card("Already downloaded", html`<div class="empty"><b>Couldn't check model storage</b><div class="muted small">${A.diskErr}</div><button class="btn small mt" data-ai="disk-refresh">Retry scan</button></div>`);
    if ((!D || (D.scanning && !hasInventory)) && !ollamaModels.length) return card("Already downloaded", html`<div class="empty"><div class="spin"></div><b>Checking your model library</b><div class="muted small">Looking for GGUF files and Ollama models on your machines…</div>${D && D.scan_error ? html`<div class="note small mt">${D.scan_error}</div>` : ""}</div>`);
    if (!models.length && !ollamaModels.length) {
      const downloads = (D && D.downloads || []).filter((d) => d.state === "running");
      return card("Already downloaded", html`<div class="empty"><b>${D && D.scan_error ? "Some machine disks could not be checked" : downloads.length ? "Your download is in progress" : "No saved models found yet"}</b><div class="muted small">${D && D.scan_error || (downloads.length ? "Completed downloads appear here automatically when the files are ready." : "Download a GGUF or Ollama model from Find models, then run or chat with it here.")}</div>${downloads.map((d) => html`<div class="ai-download-pending"><div class="row"><span class="mono small">${d.file}</span><span class="grow"></span><span class="muted small">${d.node}</span></div><div class="bar"><i style="width:${d.size ? Math.min(100, 100 * d.got / d.size).toFixed(1) : 0}%"></i></div></div>`)}<button class="btn small mt" data-ai="disk-refresh">Refresh library</button></div>`);
    }
    return card("Already downloaded", html`<div class="ai-model-list">${models.map((m) => {
      const active = !!(split && split.model === m.file) || m.file === D.in_use;
      const run = active ? (split && split.model === m.file && split.loaded === false
        ? '<button class="btn small" data-ai="m-load"' + (busy ? ' disabled' : '') + '>Load into memory</button>'
        : split && split.model === m.file && split.ready
          ? '<button class="btn small primary" data-ai="goto-chat" data-target="split">Chat</button>'
          : '<button class="btn small" disabled>Starting…</button>')
        : '<button class="btn small primary" data-ai="m-run" data-file="' + esc(m.file) + '" data-size="' + m.size + '"' + (busy ? ' disabled' : '') + '>Run model</button>';
      return html`<article class="ai-model-row"><div class="ai-model-icon" aria-hidden="true">AI</div><div class="ai-model-main"><div class="ai-model-heading"><b class="ai-model-name">${m.file}</b>${active ? chip(split && split.ready && split.model === m.file ? "Serving" : "In use", split && split.ready && split.model === m.file ? "good" : "warn") : ""}</div><div class="muted small">${fmt.bytes(m.size)} · saved on ${plural(m.nodes.length, "machine")}</div><div class="ai-model-locations">${m.nodes.slice().sort().map((node) => html`<span class="ai-model-location ${m.unverified.includes(node) ? "stale" : ""}" title="${m.unverified.includes(node) ? "Last saved location; this machine could not be checked" : "Verified in the latest scan"}"><i></i>${node}${m.unverified.includes(node) ? " · last seen" : ""}</span>`)}</div></div><div class="ai-model-actions">${raw(run)}</div></article>`;
    })}${ollamaModels.map((m) => {
      const target = m.pods.find((p) => p.loaded) || m.pods[0];
      return html`<article class="ai-model-row"><div class="ai-model-icon ollama-model-icon" aria-hidden="true">OL</div><div class="ai-model-main"><div class="ai-model-heading"><b class="ai-model-name">${m.name}</b>${chip("Ollama", "violet")}${m.pods.some((p) => p.loaded) ? chip("In memory", "good") : ""}</div><div class="muted small">${m.size ? fmt.bytes(m.size) + " · " : ""}saved on ${plural(m.nodes.length, "machine")}</div><div class="ai-model-locations">${m.nodes.slice().sort().map((node) => html`<span class="ai-model-location"><i></i>${node}</span>`)}</div></div><div class="ai-model-actions">${raw('<button class="btn small primary" data-ai="o-chat" data-pod="' + esc(target.pod) + '" data-model="' + esc(m.name) + '">Chat</button>')}</div></article>`;
    })}</div><p class="muted small" style="margin:10px 0 0">GGUF models can be run across the cluster. Ollama models stay managed by Ollama and open in their own chat.</p>`, plural(models.length + ollamaModels.length, "model"));
  }
  function buildSearch() {
    setHTML($("#ai-pane"), html`<div id="s-downloaded" style="margin-bottom:18px"></div><div class="toolbar"><input class="input grow" id="s-q" placeholder="Search Hugging Face for GGUF models: qwen coder, llama 3.2, gemma…" value="${A.search.q}" aria-label="Search models" spellcheck="false" style="min-width:280px">
      <span class="seg" id="s-sort">${[["downloads", "Most downloaded"], ["likes", "Most liked"], ["trending", "Trending"], ["recent", "Recent"]].map(([v, l]) => raw('<button data-ai-sort="' + v + '">' + l + "</button>"))}</span></div>
      <div class="row wrap" id="s-chips" style="gap:6px;margin-bottom:14px">${["qwen coder", "llama 3.2", "gemma 3", "mistral", "deepseek", "phi", "abliterated"].map((s) => raw('<button class="chip btnlike" data-ai="s-chip" data-q="' + esc(s) + '">' + esc(s) + "</button>"))}</div>
      <div id="s-results"></div>`);
    if (!A.search.results && !A.search.loading) runSearch();
    refreshSearch();
  }
  async function runSearch() {
    const seq = A.search.seq = (A.search.seq || 0) + 1;   // only the newest search may fill the list
    A.search.loading = true; A.search.error = ""; refreshSearch();
    try {
      const r = await getJSON("/api/ai/search?q=" + encodeURIComponent(A.search.q) + "&sort=" + encodeURIComponent(A.search.sort) + "&limit=24");
      if (seq !== A.search.seq) return;
      if (r.ok) A.search.results = r.results; else { A.search.error = r.error || "Search failed."; A.search.results = []; }
    } catch (e) { if (seq !== A.search.seq) return; A.search.error = "Couldn't reach the dashboard server."; }
    A.search.loading = false; refreshSearch();
  }
  function refreshSearch() {
    const saved = $("#s-downloaded"); if (saved) setHTML(saved, downloadedSearchCard());
    const el = $("#s-results"); if (!el) return;
    $$("#s-sort button").forEach((b) => b.classList.toggle("on", b.dataset.aiSort === A.search.sort));
    const s = A.search;
    if (s.loading && !s.results) return setHTML(el, html`<div class="empty"><div class="spin"></div>Searching Hugging Face…</div>`);
    if (s.error) return setHTML(el, html`<div class="card"><div class="empty"><b>Couldn't search</b>${s.error}</div></div>`);
    if (!s.results || !s.results.length) return setHTML(el, html`<div class="card"><div class="empty"><b>No GGUF models found</b>Try a shorter search.</div></div>`);
    setHTML(el, s.results.map((m) => html`<div class="card result"><div class="row" style="gap:10px;align-items:flex-start"><div class="grow" style="min-width:0"><div style="font-weight:650;word-break:break-all">${m.id}</div>
      <div class="row wrap muted small" style="gap:6px 14px;margin-top:4px"><span>↓ ${num(m.downloads)}</span><span>♥ ${num(m.likes)}</span>${m.updated ? html`<span>updated ${m.updated.slice(0, 10)}</span>` : ""}</div>
      <div class="row wrap" style="gap:5px;margin-top:8px">${m.tags.map((t) => chip(t))}</div></div>
      <button class="btn small" data-ai="s-files" data-repo="${m.id}">${s.open === m.id ? "Hide files" : "Show files"}</button></div>${s.open === m.id ? filesPanel(m.id) : ""}</div>`));
  }
  function filesPanel(repo) {
    const f = A.search.files[repo];
    if (!f) return html`<div class="muted" style="padding:12px 0"><div class="spin" style="margin:0 8px 0 0;display:inline-block;vertical-align:middle;width:18px;height:18px"></div>Reading the file list…</div>`;
    if (f.error) return html`<div class="small" style="color:var(--bad);padding:12px 0">${f.error}</div>`;
    if (!f.files.length) return html`<div class="muted" style="padding:12px 0">This repository has no GGUF files.</div>`;
    const cols = [
      { k: "file", t: "File", cls: "wrap mono", v: (x) => x.file, r: (x) => x.file },
      { k: "quant", t: "Quality", v: (x) => x.quant, r: (x) => (x.helper ? html`${chip("helper file", "warn")} <span class="faint small">not a model on its own</span>` : x.quant ? chip(x.quant, "violet") : "") },
      { k: "size", t: "Size", cls: "num", v: (x) => x.size, r: (x) => fmt.bytes(x.size) + (x.parts > 1 ? " · " + x.parts + " parts" : "") },
      { k: "fit", t: "Fits on your cluster?", v: (x) => x.size, r: (x) => { const fit = fitFor(x.size); return html`<span class="nowrap">${verdict(fit.split)} <span class="faint small">split</span></span> <span class="nowrap">${verdict(fit.single)} <span class="faint small">one machine</span></span>`; } },
      { k: "act", t: "", cls: "right nowrap", r: (x) => raw((x.split_ok ? '<button class="btn small primary" data-ai="s-run" data-repo="' + esc(repo) + '" data-file="' + esc(x.file) + '" data-size="' + x.size + '">Run split</button> ' : "") +
        (x.split_ok ? '<button class="btn small" data-ai="s-download" data-repo="' + esc(repo) + '" data-file="' + esc(x.file) + '" title="Download now, run it later">Download</button> ' : "") +
        (x.ollama ? '<button class="btn small" data-ai="s-ollama" data-name="' + esc(x.ollama) + '">Run on Ollama</button> ' : "") + (x.split_ok ? '<button class="btn small" data-ai="s-plan" data-repo="' + esc(repo) + '" data-file="' + esc(x.file) + '" title="Show which machines it would use and its estimated speed">Check speed</button> ' : "") + '<button class="btn small" data-ai="s-copy" data-repo="' + esc(repo) + '" data-file="' + esc(x.file) + '">Copy command</button>') },
    ];
    return html`<div class="card" style="padding:4px;margin-top:12px;background:var(--panel2)">${U.table("files-" + repo, cols, f.files, { k: "size", empty: "No files" })}</div>
      <p class="muted small" style="margin:8px 4px 0">“Run split” shares the model over your machines (needs one file, not several parts). “Run on Ollama” downloads it into Ollama on every node. Sizes are checked against free memory right now.</p>`;
  }
  async function showFiles(repo) {
    const s = A.search; s.open = s.open === repo ? "" : repo; refreshSearch();
    if (s.open === repo && !s.files[repo]) {
      try { const r = await getJSON("/api/ai/files?repo=" + encodeURIComponent(repo)); s.files[repo] = r.ok ? { files: r.files } : { error: r.error || "Couldn't read the file list." }; } catch (e) { s.files[repo] = { error: "Couldn't reach the dashboard server." }; }
      refreshSearch();
    }
  }
  // the old model's file size on disk (what deleting it frees, caches not counted)
  const fileBytes = (file) => { let b = 0; ((A.disk && A.disk.nodes) || []).forEach((n) => (n.items || []).forEach((it) => { if (it.kind === "model" && it.name === file) b += it.bytes; })); return b; };
  async function runModel(repo, file, size, localNode, localFile) {
    const d = S.d || {}, sp = splitState(), nodes = (d.nodes || []).filter((n) => n.ready && n.mem_total >= 1.5 * GiB);
    const fit = size ? fitFor(size) : null, old = sp && sp.model && sp.model !== file ? sp.model : "", oldBytes = old ? fileBytes(old) : 0, have = !!localNode || !!localFile || installed().some((m) => m.file === file);
    const holders = localNode || localFile ? ((installed().find((m) => m.file === file) || {}).nodes || (localNode ? [localNode] : [])) : [];
    const alias = file.replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 40);
    const pending = dialog(old ? "Switch the AI model" : "Run this model across your machines", html`<p style="margin-top:0">${repo ? html`<b>${repo}</b><br>` : ""}<span class="mono small">${file}</span>${size ? " · " + fmt.bytes(size) : ""}${localNode ? " · on " + localNode : ""}</p>
      ${fit ? html`<p>${verdict(fit.split)} It needs about ${fmt.bytes(fit.need)} of your ${fmt.bytes(fit.free)} of free memory (RAM + video memory)${old ? " (counting what the old model frees)" : ""}.</p>` : ""}
      <p class="muted small">${localNode ? "It's already downloaded on " + localNode + ", so by default it runs from there (" + localNode + " coordinates) and starts in a few minutes. Untick " + localNode + " below and it's copied to a machine you picked first." : have ? "It's already downloaded, so it starts in a few minutes." : "It downloads first" + (size ? " (" + fmt.bytes(size, 1) + ")" : "") + ", then loads."}</p>
      ${old ? html`<div class="note"><b>First, ${sp.alias || old} is unloaded:</b> its servers stop and every machine gets its memory back. Its file stays on disk, so switching back is quick.
        <label class="check" style="margin-top:8px"><input type="checkbox" data-v="purge"> <span>Also delete its file and weight caches from every machine${oldBytes ? html` (frees ${fmt.bytes(oldBytes, 1)} and more)` : ""}</span></label></div>` : ""}
      ${sp && !old ? html`<p style="color:var(--warn)">This restarts the running model with these settings.</p>` : ""}
      <div class="xp-sum xp-beginner">It uses the recommended context length and memory setting, on the fastest machines. To choose these yourself, set the experience level to Knowledgeable in Settings.</div>
      <div class="xp-expert">
      <label class="field-l">Name for the API<input class="input" data-v="alias" value="${alias}" spellcheck="false"></label>
      ${NY.ctxSlider.field({ ctx: (sp && sp.model === file && +sp.ctx) || chatDefaults().context_length, max: !(sp && sp.model === file) && chatDefaults().context_max })}
      <label class="field-l">Conversation memory (KV cache)<select class="select" data-v="kv">
        <option value="f16">Full precision</option>
        <option value="q8_0" ${fit && fit.need > fit.free ? "selected" : ""}>Half the memory (q8_0): practically the same answers</option>
        <option value="q4_0">A quarter of the memory (q4_0): fits the most, a little less exact</option></select>
        <span class="faint small" style="display:block;margin-top:4px">What the model remembers of the conversation takes about 1.5 GB at 16k tokens for a 30B model. A smaller one lets a model fit that otherwise wouldn't.</span></label>
      <div class="field-l">Machines to use
        <label class="check" style="margin-top:8px"><input type="checkbox" data-v="auto" checked> <span><b>Pick the fastest machines automatically</b> (fewer, faster machines usually win: every extra one adds a network hop per word)</span></label>
        <div class="checklist">${nodes.map((n) => html`<label class="check"><input type="checkbox" data-v="n-${n.name}" checked> <span>${n.name}</span> <span class="faint small">${fmt.bytes(n.mem_total, 0)}</span>${holders.includes(n.name) ? html` ${chip("has the file", "good")}` : ""}</label>`)}</div>
        <div class="faint small" style="margin-top:6px">The ticks only count when automatic is off.</div></div>
      </div>
      <div class="xp-advanced"><div class="xp-fields">
        <label class="field-l">Batch size (ubatch)<input class="input" type="number" inputmode="numeric" min="16" max="2048" step="16" data-v="ubatch" placeholder="512"><span class="faint small">16 to 2048. Smaller leaves room for a longer context; larger reads long prompts faster.</span></label>
        <label class="field-l">MoE experts on the CPU<input class="input" data-v="moecpu" placeholder="Off" spellcheck="false" autocomplete="off"><span class="faint small"><span class="mono">all</span>, or a number of layers. Mixture-of-experts models only; helps on a small GPU.</span></label>
      </div></div>
      <p class="muted small">${localNode || localFile ? "The saved model file is reused: no download. If none of the machines you tick has it, it's copied over your network to one of them first (that takes a while for a big file). You can close the progress window and watch on the Models tab." : "The file (" + fmt.bytes(size, 1) + ") goes to the machine with the most free disk, then each machine loads its share. Use “Check speed” in the file list to see the plan and its estimated speed first. You can close the progress window and watch on the Models tab."}</p>`,
    old ? "Switch" : "Run it");
    NY.ctxSlider.attach($("#confirmbody"), { file, repo, local: !!(localNode || localFile), closed: pending });
    const vals = await pending;
    if (!vals) return;
    const chosen = vals.auto ? [] : nodes.filter((n) => vals["n-" + n.name]).map((n) => n.name);
    if (!vals.auto && !chosen.length) { toast("Pick at least one machine."); return; }
    // Deleting the old model's file is opt-in: a switch must never cost you a download you didn't ask to lose.
    const action = sp ? "switch" : "deploy";
    const params = Object.assign(localNode || localFile ? { local: true } : { repo }, { file, ctx: NY.ctxSlider.chosen(vals), alias: vals.alias, nodes: chosen, keep_old: !vals.purge, kv_cache: vals.kv || "f16" });
    // the Advanced-only knobs go along only when filled in (otherwise ai_split.sh's defaults stand)
    if (NY.xp && NY.xp.is("advanced")) {
      const ub = String(vals.ubatch || "").trim(), moe = String(vals.moecpu || "").trim().toLowerCase();
      if (ub) { const n = +ub; if (!Number.isInteger(n) || n < 16 || n > 2048) { toast("Batch size: use a whole number from 16 to 2048."); return; } params.ubatch = n; }
      if (moe && moe !== "off") { if (moe !== "all" && !/^\d{1,3}$/.test(moe)) { toast("MoE experts: use “all” or a number of layers."); return; } params.moe_cpu = moe; }
    }
    const r = await postRun(action, params);
    if (!r) return;
    if (!r.ok) { toast(r.error || "Couldn't start that."); return; }
    openJob(r.job, (job) => { loadTargets(true); if (job.status === "ok" && old && vals.purge) forgetSavedModel(old); loadDisk(true, true); });
  }

  // ------------------------------------------------------------------ permissions
  // What the chat's AI may do without asking (agentapi.py): ask first, auto-accept everyday actions, or anything.
  const PERM_LABEL = { ask: "Asks first", auto: "Auto-accept", all: "Allows everything" };
  A.perm = null; A.permLoading = false;
  async function loadBridge(force) {
    if (A.bridgeLoading || (!force && A.bridge)) return;
    A.bridgeLoading = true;
    let previous = A.bridge && A.bridge.connected;
    try { A.bridge = await getJSON("/api/ai/bridge/status"); }
    catch (e) { A.bridge = { ok: false, connected: false }; }
    A.bridgeLoading = false;
    if (previous !== A.bridge.connected) {
      A.plugins = null;
      const c = curChat(), list = $("#plugin-list");
      if (list && c) setHTML(list, pluginList(c));
    }
    if (S.view === "ai" && A.tab === "permissions") renderPermissions();
  }
  function bridgePanel() {
    const b = A.bridge || {}, pair = A.bridgePair && A.bridgePair.expires * 1000 > Date.now() ? A.bridgePair : null;
    if (A.bridgePair && !pair) A.bridgePair = null;
    const connected = b.connected ? "Connected: " + (b.name || "Computer") + " - " + (b.folder || "folder unknown") + ", last seen " + new Date(b.last_seen * 1000).toLocaleTimeString() : A.bridgeLoading ? "Checking connection…" : "Not connected";
    const command = pair ? "python3 nodeyard-bridge.py --url " + location.origin + " --code " + pair.code + " --folder ~/nodeyard-work" : "";
    return html`<div class="card ai-bridge"><h3 style="margin:0">Your computer</h3>
      <p class="muted small mt" id="bridge-status">${connected}</p>
      <div class="row wrap mt" style="gap:8px"><button class="btn primary small" data-ai="bridge-pair">Pair this computer</button>
        <a class="btn small" href="/api/ai/bridge/script" download="nodeyard-bridge.py">Download nodeyard-bridge.py</a>
        <button class="btn danger small" data-ai="bridge-forget">Forget</button></div>
      ${pair ? html`<div class="bridge-pairing mt"><div>Pairing code <b class="mono">${pair.code}</b> <span class="faint small">Expires ${new Date(pair.expires * 1000).toLocaleTimeString()}</span></div>
        <div class="row mt bridge-command"><input class="input mono" id="bridge-command" readonly value="${command}" aria-label="Pairing command"><button class="btn small" data-ai="bridge-copy">Copy</button></div>
        <p class="faint small">Run this on the computer you want the AI to use.</p></div>` : ""}</div>`;
  }
  async function loadPerms(force) {
    if (A.permLoading || (A.perm && !force)) return;
    A.permLoading = true;
    try { const r = await getJSON("/api/ai/permissions"); if (r.ok) A.perm = r; } catch (e) { /* signed out */ }
    A.permLoading = false;
    if (S.view === "ai") refreshTab();
  }
  // Web search: automatic, or off (aisearch.py enforces it on the server)
  const searchOff = () => !!(A.search && A.search.mode === "off");
  async function loadSearch() {
    A.searchLoading = true;
    try { const r = await getJSON("/api/ai/websearch"); if (r.ok) A.search = r; } catch (e) { /* signed out */ }
    A.searchLoading = false;
    if (S.view === "ai") refreshTab();
  }
  async function setSearch(mode) {
    try { const r = await postJSON("/api/ai/websearch", { mode }); if (r.ok) { A.search = r; toast(mode === "off" ? "Web search off: the AI answers from the conversation, files and what it knows." : "Web search on: the AI may search when it helps."); } else toast(r.error || "Couldn't change it."); }
    catch (e) { toast("Couldn't reach the dashboard server."); }
    refreshTab();
  }
  async function loadAgentPrompt() {
    A.agentPromptLoading = true;
    let loaded = false;
    try { const r = await getJSON("/api/ai/agentprompt"); if (r.ok) { A.agentPrompt = r; loaded = true; } } catch (e) { /* signed out */ }
    A.agentPromptLoading = false;
    if (loaded && S.view === "ai") refreshTab();
  }
  async function setAgentPrompt(mode) {
    try { const r = await postJSON("/api/ai/agentprompt", { mode }); if (r.ok) { A.agentPrompt = r; toast("Agent prompts: " + (mode === "off" ? "as sent" : mode) + "."); } else toast(r.error || "Couldn't change it."); }
    catch (e) { toast("Couldn't reach the dashboard server."); }
    refreshTab();
  }
  async function setPerm(mode) {
    if (mode === "all") {
      const ok = await dialog("Let the AI do anything?", html`<p style="margin-top:0">It will run any command and change any file on your computer without asking first, including deleting things. Only your deny rules stop it.</p>
        <p class="muted small">You can switch back here at any time.</p>`, "Allow everything");
      if (!ok) { renderPermissions(); return; }
    }
    try { const r = await postJSON("/api/ai/permissions", { mode }); if (r.ok) { A.perm = r; toast(PERM_LABEL[mode] + ": used from the next message in each chat."); } else toast(r.error || "Couldn't change it."); }
    catch (e) { toast("Couldn't reach the dashboard server."); }
    refreshTab();
  }
  function renderPermissions() {
    const pane = $("#ai-pane"); if (!pane) return;
    const P = A.perm;
    if (!P) { setHTML(pane, card("Permissions", html`<div class="empty"><div class="spin"></div>Loading…</div>`)); return; }
    const opt = (mode, title, sub, items, tone) => html`<button class="perm-opt ${P.mode === mode ? "on" : ""} ${tone}" data-ai="perm-set" data-mode="${mode}" aria-pressed="${P.mode === mode}">
      <div class="row" style="gap:8px;align-items:center"><span class="perm-radio"></span><b>${title}</b>${P.mode === mode ? chip("in use", "good") : ""}</div>
      <div class="muted small" style="margin-top:4px">${sub}</div><ul class="small">${items.map((x) => html`<li>${x}</li>`)}</ul></button>`;
    setHTML(pane, html`${bridgePanel()}<div class="card mt"><h3 style="margin:0">Permissions</h3>
      <div class="muted small mt">What the chat's AI may do without asking you first, when its skills let it change things: Python, files and the shell on your computer, fetching pages you didn't point it to, and saving playlists. Searching, reading and looking things up never need asking.</div>
      <div class="perm-grid mt">
        ${opt("ask", "Ask me first", "Every change waits for your Allow or Deny in the chat.", ["Editing or creating a file", "Running a command or Python", "Fetching a page the conversation didn't point to", "Saving a playlist"], "")}
        ${opt("auto", "Auto-accept", "Everyday actions go ahead; it still asks when something could do damage.", ["Goes ahead: edits in its work folder, Python, ordinary commands, playlists, pages", "Still asks: risky commands (deleting lots of files, sudo, installing software)", "Still asks: secrets, sensitive files and anything outside its work folder"], "warn")}
        ${opt("all", "Allow everything", "No questions at all. Fast, and it can break things.", ["Runs any command and changes any file on your computer", "Only your deny rules stop it", "Still never through public access"], "bad")}
      </div>
      ${!P.code ? html`<p class="warn-t small mt">Python, files and the shell are off here (${P.code_why}), so this only covers pages and playlists.</p>` : ""}
      <p class="faint small mt">A change is used from the next message in each chat. Things that went ahead by themselves show in the chat as "allowed automatically".</p></div>
      <div class="card mt"><h3 style="margin:0">Web search</h3>
      <div class="muted small mt">Whether the AI may look things up on the internet (web search, pages, Wikipedia, arXiv, your search APIs and Research reports). The dashboard enforces it for every chat and model, not just by asking the model.</div>
      <div class="perm-grid mt">${(() => { const m = (A.search && A.search.mode) || "auto", o = (mode, title, sub) => html`<button class="perm-opt ${m === mode ? "on" : ""}" data-ai="search-set" data-mode="${mode}" aria-pressed="${m === mode}">
        <div class="row" style="gap:8px;align-items:center"><span class="perm-radio"></span><b>${title}</b>${m === mode ? chip("in use", "good") : ""}</div><div class="muted small" style="margin-top:4px">${sub}</div></button>`;
        return html`${o("auto", "Automatic", "It may search when it helps (and when a chat asks it to search first).")}${o("off", "Off", "It answers from the conversation, your files and what the model already knows, and says so when it can't check something current.")}`; })()}</div>
      <p class="faint small mt">For one message only, type <span class="mono">/nosearch</span> before it. <span class="mono">/search on</span> or <span class="mono">/search off</span> changes this setting from the chat.</p></div>
      <div class="card mt"><h3 style="margin:0">Agent prompts</h3>
      <div class="muted small mt">For apps using the API (Hermes and others). A smaller prompt is read faster: the first reply comes sooner.</div>
      <div class="perm-grid mt">${(() => { const m = (A.agentPrompt && A.agentPrompt.mode) || "lean", o = (mode, title, sub) => html`<button class="perm-opt ${m === mode ? "on" : ""}" data-ai="agentprompt-set" data-mode="${mode}" aria-pressed="${m === mode}">
        <div class="row" style="gap:8px;align-items:center"><span class="perm-radio"></span><b>${title}</b>${m === mode ? chip("in use", "good") : ""}</div><div class="muted small" style="margin-top:4px">${sub}</div></button>`;
        return html`${o("off", "As sent", "The app's prompt goes to the model unchanged (only cut if it doesn't fit).")}${o("lean", "Lean", "Shorter tool descriptions and tidied whitespace. Same behaviour, faster first reply.")}${o("tight", "Tight", "Also drops parameter descriptions and cuts a very long system prompt to its start and end. Fastest, but the agent may follow its own instructions less well.")}`; })()}</div></div>`);
  }

  // ------------------------------------------------------------------ recommended
  // The model to run for each kind of work, picked for these machines by modelrecs.py (best that still answers at a
  // decent speed here) next to the best one overall. Run, Run on Ollama and Check speed are Find models' own buttons.
  A.rec = { data: null, loading: false, error: "", at: 0 };
  async function loadRecommended(force) {
    if (A.rec.loading || (!force && A.rec.data && Date.now() - A.rec.at < 120000)) return;
    A.rec.loading = true; if (A.tab === "recommended") renderRecommended();
    try { const r = await getJSON("/api/ai/recommended"); if (r.ok) { A.rec.data = r; A.rec.error = ""; A.rec.at = Date.now(); } else A.rec.error = r.error || "Couldn't work out recommendations."; }
    catch (e) { A.rec.error = "Couldn't reach the dashboard server."; }
    A.rec.loading = false;
    if (S.view === "ai" && A.tab === "recommended") renderRecommended();
  }
  const recSpeed = (c) => (c.fits ? c.tps + " tokens/s" + (c.runner === "split" && c.machines > 1 ? " on " + c.machines + " machines" : c.runner === "ollama" ? " with Ollama" : "") : "");
  function recButtons(c) {
    const out = [];
    if (c.fits && c.runner === "split" && c.file && c.repo) {
      out.push('<button class="btn small primary" data-ai="s-run" data-repo="' + esc(c.repo) + '" data-file="' + esc(c.file) + '" data-size="' + c.size + '">Run it</button>');
      out.push('<button class="btn small" data-ai="s-plan" data-repo="' + esc(c.repo) + '" data-file="' + esc(c.file) + '" title="Which machines it would use, and its speed">Check speed</button>');
    }
    if (c.ollama && (c.runner === "ollama" || c.fits)) out.push('<button class="btn small' + (c.runner === "ollama" ? " primary" : "") + '" data-ai="s-ollama" data-name="' + esc(c.ollama) + '">Run on Ollama</button>');
    if (c.repo && (!c.file || !c.fits)) out.push('<button class="btn small" data-ai="rec-files" data-repo="' + esc(c.repo) + '">See its files</button>');
    return raw(out.join(" "));
  }
  function recCard(c, kind) {
    if (!c) return html`<div class="rec-card empty-ish"><div class="faint small">${kind}</div><div class="muted">Nothing fits your machines right now.</div></div>`;
    return html`<div class="rec-card ${kind === "Best overall" ? "overall" : "mine"}">
      <div class="faint small">${kind}</div>
      <div class="row wrap" style="gap:6px;align-items:baseline;margin-top:2px"><b style="font-size:15px">${c.name}</b>
        ${chip(c.quant, "violet")}${chip(fmt.bytes(c.size, 1) + (c.estimated ? " (about)" : ""))}${c.fits ? chip(recSpeed(c), c.tps >= 5 ? "good" : c.tps >= 3 ? "warn" : "bad") : chip("too big here", "bad")}</div>
      <div class="muted small" style="margin-top:4px">${c.note}${c.params ? html` · ${c.active < c.params ? c.params + "B, " + c.active + "B active" : c.params + "B"}` : ""}</div>
      ${c.why ? html`<div class="small" style="margin-top:4px">${c.why}</div>` : ""}
      ${c.multi_part ? html`<div class="faint small">Comes in several files, so it runs on Ollama rather than split.</div>` : ""}
      <div class="row wrap" style="gap:6px;margin-top:8px">${recButtons(c)}</div></div>`;
  }
  function renderRecommended() {
    const pane = $("#ai-pane"); if (!pane) return;
    const R = A.rec, d = R.data;
    if (!d) { setHTML(pane, R.error ? card("Recommended models", html`<div class="empty"><b>Couldn't work them out</b>${R.error}<div class="mt"><button class="btn" data-ai="rec-refresh">Try again</button></div></div>`)
      : card("Recommended models", html`<div class="empty"><div class="spin"></div>Checking your machines and the models' sizes…</div>`)); if (!R.loading) loadRecommended(); return; }
    const h = d.hardware;
    setHTML(pane, html`<div class="card"><div class="row wrap" style="justify-content:space-between;gap:10px;align-items:flex-start"><div><h3 style="margin:0">Recommended models</h3>
        <div class="muted small mt">For each kind of work: the best model that still answers at a decent speed on <b>your ${plural(h.machines, "machine")}</b> (${fmt.bytes(h.free, 0)} of free memory${h.gpus ? ", " + plural(h.gpus, "GPU") : ""}), and the best one overall. Speeds are estimates, like Check speed's: generating text reads the model's active weights for every word, so fewer, faster machines and "active" (mixture-of-experts) models win.</div></div>
        <button class="btn small" data-ai="rec-refresh" ${R.loading ? "disabled" : ""}>${R.loading ? "Checking…" : "Check again"}</button></div>
      ${!d.ollama ? html`<p class="faint small" style="margin:8px 0 0">Vision models run on Ollama (split models take no images): set up Ollama on the Models tab to use them.</p>` : ""}</div>
      ${d.categories.map((c) => html`<div class="card mt"><h3 style="margin:0">${c.label}</h3><div class="muted small">${c.sub}</div>
        <div class="rec-grid mt">${recCard(c.pick, "Best for your machines")}${recCard(c.best, "Best overall")}</div>
        ${c.others.length ? html`<details class="mt"><summary class="small">Other good fits</summary>${c.others.map((o) => html`<div class="row wrap" style="gap:8px;align-items:center;padding:6px 0;border-top:1px solid var(--line)">
          <b class="small">${o.name}</b><span class="faint small">${o.quant} · ${fmt.bytes(o.size, 1)} · ${recSpeed(o)}</span><span class="grow"></span>${recButtons(o)}</div>`)}</details>` : ""}</div>`)}`);
  }

  // ------------------------------------------------------------------ research
  // Research Mode (research.py): plan searches, read pages, write a report that cites only what was read.
  // Runs on the server, so it carries on if this page is closed; sessions are listed and can be reopened.
  A.research = { list: null, cur: null, curId: store.get("ai.research", ""), timer: 0, starting: false };
  const R_DONE = ["done", "failed", "cancelled"];
  async function loadResearchList() {
    try { const r = await getJSON("/api/ai/research"); if (r.ok) A.research.list = r.sessions; } catch (e) { /* offline: keep the old list */ }
    if (!A.research.cur && A.research.curId) await loadResearch(A.research.curId);
    if (S.view === "ai" && A.tab === "research") refreshResearch();
  }
  async function loadResearch(id) {
    clearTimeout(A.research.timer);
    try {
      const r = await getJSON("/api/ai/research?id=" + encodeURIComponent(id));
      if (r.ok) { A.research.cur = r; A.research.curId = id; store.set("ai.research", id); }
      else if (A.research.curId === id) { A.research.cur = null; A.research.curId = ""; store.set("ai.research", ""); }
    } catch (e) { /* try again on the next tick */ }
    const cur = A.research.cur;
    if (cur && cur.id === id && !R_DONE.includes(cur.status)) A.research.timer = setTimeout(() => loadResearch(id), 2000);
    else if (cur && R_DONE.includes(cur.status)) loadResearchList();
    if (S.view === "ai" && A.tab === "research") refreshResearch();
  }
  function buildResearch() {
    const ready = targetList().filter((t) => t.ready), c = curChat();
    const pick = (c && ready.some((t) => t.id === c.target)) ? c.target : (ready[0] || {}).id || "";
    NY.freshHTML($("#ai-pane"), html`<div class="research">
      <section class="card"><h3>Research a question</h3>
        <p class="muted small" style="margin-top:0">Nodeyard searches the web from your server, reads the best pages, and has the model write a report that cites only what it read. Every source is listed with when it was read, and every citation is checked.</p>
        <textarea class="input" id="rs-q" rows="3" placeholder="e.g. What changed in llama.cpp's RPC backend this year, and does it support GPU offload?" spellcheck="true"></textarea>
        <div class="row wrap mt" style="gap:8px;align-items:center">
          <label class="muted small" for="rs-target">Model</label>
          <select class="select" id="rs-target" aria-label="Model that writes the report"></select>
          <label class="muted small" for="rs-depth">Depth</label>
          <select class="select" id="rs-depth"><option value="quick">Quick (1 search, 3 pages)</option><option value="standard" selected>Standard (3 searches, 6 pages)</option><option value="deep">Deep (4 searches, 10 pages)</option></select>
          <span class="grow"></span><button class="btn primary" data-ai="rs-start">Start research</button>
        </div></section>
      <div class="research-body mt"><div id="rs-session"></div><aside id="rs-list" class="card"></aside></div></div>`);
    fillResearchTargets(pick);
    refreshResearch();
    if (!A.research.list) loadResearchList();
  }
  // The model menu fills in (and keeps your choice) as the list of ready models arrives or changes.
  function fillResearchTargets(prefer) {
    const sel = $("#rs-target"); if (!sel) return;
    const ready = targetList().filter((t) => t.ready), keep = sel.value || prefer || "";
    const htmlStr = ready.length ? ready.map((t) => '<option value="' + esc(t.id) + '"' + (t.id === keep ? " selected" : "") + ">" + esc(t.name + (t.kind === "ollama" ? " · " + t.detail.replace(/^Ollama on /, "") : " · split model")) + "</option>").join("")
      : '<option value="">' + (A.targets ? "No model is ready" : "Loading models…") + "</option>";
    if (sel.dataset.sig !== htmlStr) { sel.dataset.sig = htmlStr; sel.innerHTML = htmlStr; }
  }
  const rsStatus = { planning: ["planning", "warn"], searching: ["searching", "warn"], reading: ["reading pages", "warn"], writing: ["writing", "warn"], done: ["done", "good"], failed: ["failed", "bad"], cancelled: ["cancelled", "warn"] };
  function refreshResearch() {
    const list = $("#rs-list"), box = $("#rs-session"); if (!list || !box) return;
    if (document.activeElement !== $("#rs-target")) fillResearchTargets();
    const L = A.research.list || [];
    setHTML(list, html`<h3>Earlier research</h3>${L.length ? L.slice(0, 25).map((x) => html`<button class="rs-item ${x.id === A.research.curId ? "on" : ""}" data-ai="rs-open" data-id="${x.id}"><span>${x.question}</span><span class="faint small">${(rsStatus[x.status] || [x.status])[0]} · ${plural(x.sources, "source")} · ${ago(x.created)} ago</span></button>`) : html`<p class="muted small">Nothing yet.</p>`}`);
    const s = A.research.cur;
    if (!s) { setHTML(box, html`<section class="card"><div class="empty"><b>No research open</b><div class="muted small">Ask a question above. It runs on the server, so you can leave this page and come back.</div></div></section>`); return; }
    const running = !R_DONE.includes(s.status), st = rsStatus[s.status] || [s.status, ""];
    const read = s.sources.filter((x) => x.status === "read").length, c = s.citations;
    const reportHTML = s.report ? md(s.report, -1, false).replace(/\[(\d+)\]/g, (m, n) => '<a class="cite" href="#rs-src-' + n + '" data-ai="rs-cite" data-n="' + n + '">[' + n + "]</a>") : "";
    setHTML(box, html`<section class="card"><h3>${s.question}<span class="right">${chip(st[0], st[1])}</span></h3>
      <div class="row wrap muted small" style="gap:6px 16px">${s.queries.length ? html`<span>Searches: ${s.queries.join(" · ")}</span>` : ""}<span>${read} of ${plural(s.sources.length, "source")} read</span><span>started ${ago(s.created)} ago</span></div>
      <div class="row wrap mt" style="gap:8px">${running ? html`<button class="btn danger small" data-ai="rs-cancel">Cancel</button>` : html`<a class="btn small" href="/api/ai/research/export?id=${s.id}" download="research.md">Export Markdown</a><button class="btn small" data-ai="rs-chat">Discuss in chat</button>`}</div>
      ${s.error ? html`<div class="note bad mt">${s.error}</div>` : ""}
      ${c && (c.uncited || c.invalid.length || c.unread.length) ? html`<div class="note warn mt"><b>Citation check:</b> ${[c.uncited ? "the report cites no sources, so treat it as unverified" : "", c.invalid.length ? "cites " + c.invalid.map((n) => "[" + n + "]").join(" ") + ", which match no source" : "", c.unread.length ? "cites " + c.unread.map((n) => "[" + n + "]").join(" ") + ", which could not be read (search snippet only)" : ""].filter(Boolean).join("; ")}.</div>` : c ? html`<div class="note good mt">Citation check: every citation points at a source that was read.</div>` : ""}
      ${reportHTML ? html`<div class="md rs-report mt">${raw(reportHTML)}</div>` : running ? html`<div class="empty"><div class="spin"></div>${(s.steps[s.steps.length - 1] || {}).text || "Starting…"}</div>` : ""}
      </section>
      ${s.sources.length ? html`<section class="card mt"><h3>Sources<span class="right muted small">fetched by your server, with the time each was read</span></h3>${s.sources.map((x) => html`<details class="rs-src" id="rs-src-${x.n}" ${x.status === "read" ? "" : ""}><summary><b>[${x.n}]</b> <a href="${x.url}" target="_blank" rel="noopener noreferrer nofollow">${x.title || x.url}</a> ${x.status === "read" ? chip("read " + (x.retrieved_at ? new Date(x.retrieved_at * 1000).toLocaleTimeString() : ""), "good") : x.error ? chip("couldn't read", "bad") : chip("search result only")}<div class="faint small mono">${x.url}</div></summary>
        ${x.status === "read" ? html`<div class="small rs-excerpt">${x.excerpt}</div>` : html`<div class="small muted">${x.error ? "Not read: " + x.error + ". " : ""}Search snippet: ${x.snippet || "(none)"}</div>`}<div class="faint small">Found by: “${x.query}” (${x.engine})</div></details>`)}</section>` : ""}
      <section class="card mt"><details ${running ? raw("open") : ""}><summary><b>Research steps</b> <span class="muted small">${plural(s.steps.length, "step")}</span></summary><div class="rs-steps">${s.steps.map((x) => html`<div class="row small" style="gap:8px"><span class="faint">${new Date(x.time * 1000).toLocaleTimeString()}</span>${x.ok === false ? chip("problem", "warn") : ""}<span>${x.text}</span></div>`)}</div></details></section>`);
  }
  async function startResearch(btn) {
    const q = (($("#rs-q") || {}).value || "").trim(), target = ($("#rs-target") || {}).value, depth = ($("#rs-depth") || {}).value || "standard";
    if (q.length < 3) { toast("Type a question first."); return; }
    if (!target) { toast("No model is ready: start one on the Models tab."); return; }
    if (A.research.starting) return;
    A.research.starting = true; if (btn) { btn.disabled = true; btn.textContent = "Starting…"; }
    try {
      const r = await postJSON("/api/ai/research", { question: q, target, depth });
      if (!r.ok) { toast(r.error || "Couldn't start the research."); return; }
      $("#rs-q").value = ""; A.research.cur = null; await loadResearch(r.id); loadResearchList();
    } catch (e) { toast(netError(e, "Couldn't reach the dashboard server.")); }
    finally { A.research.starting = false; if (btn) { btn.disabled = false; btn.textContent = "Start research"; } }
  }

  // ------------------------------------------------------------------ API examples
  function renderApi() {
    const d = S.d || {}, sp = splitState(), host = location.hostname, port = sp && (sp.node_port || (sp.gate && sp.gate.port));
    const controlBase = location.origin + "/api/v1";
    const ollamaTarget = targetList().find((t) => t.kind === "ollama" && t.ready);
    const ollamaModel = ollamaTarget ? ollamaTarget.id : "ollama:ollama-0:MODEL_NAME";
    const base = sp ? (port ? "http://" + host + ":" + port + "/v1" : "http://NODE-IP:31435/v1") : controlBase;
    const model = sp ? (sp.alias || "model") : (ollamaTarget ? ollamaModel : "your-model");
    const key = A.key || "YOUR_API_KEY", keyless = !!(sp && sp.gate) && !A.useKey;
    const hdr = (pad) => (keyless ? "" : pad + "-H 'Authorization: Bearer " + key + "' \\\n");
    const ips = (d.nodes || []).map((n) => n.internal_ip);
    const k2 = keyless ? "not-needed" : key;
    const ex = {
      curl: `curl ${base}/chat/completions \\\n  -H 'Content-Type: application/json' \\\n${hdr("  ")}  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello!"}]}'`,
      stream: `curl -N ${base}/chat/completions \\\n  -H 'Content-Type: application/json' \\\n${hdr("  ")}  -d '{"model":"${model}","stream":true,"messages":[{"role":"user","content":"Write a haiku about clusters."}]}'`,
      models: keyless ? `curl ${base}/models` : `curl ${base}/models -H 'Authorization: Bearer ${key}'`,
      python: `from openai import OpenAI   # pip install openai\n\nclient = OpenAI(base_url="${base}", api_key="${k2}")\n\nreply = client.chat.completions.create(\n    model="${model}",\n    messages=[{"role": "user", "content": "Explain recursion in one sentence."}],\n)\nprint(reply.choices[0].message.content)\n\n# streaming\nfor chunk in client.chat.completions.create(model="${model}", stream=True,\n        messages=[{"role": "user", "content": "Count to five."}]):\n    print(chunk.choices[0].delta.content or "", end="", flush=True)`,
      requests: `import requests   # pip install requests\n\nr = requests.post(\n    "${base}/chat/completions",${keyless ? "" : `\n    headers={"Authorization": "Bearer ${key}"},`}\n    json={"model": "${model}", "messages": [{"role": "user", "content": "Hello!"}]},\n    timeout=600,\n)\nprint(r.json()["choices"][0]["message"]["content"])`,
      js: `// Node 18+ or any browser\nconst res = await fetch("${base}/chat/completions", {\n  method: "POST",\n  headers: { "Content-Type": "application/json"${keyless ? "" : `, Authorization: "Bearer ${key}"`} },\n  body: JSON.stringify({ model: "${model}", messages: [{ role: "user", content: "Hello!" }] }),\n});\nconsole.log((await res.json()).choices[0].message.content);`,
      editor: `# Continue (VS Code / JetBrains) config.yaml\nmodels:\n  - name: ${model}\n    provider: openai\n    model: ${model}\n    apiBase: ${base}\n    apiKey: ${k2}\n    roles: [chat, edit, apply]\n\n# Open WebUI / LibreChat / most chat apps: add an "OpenAI-compatible" connection\n#   URL: ${base}\n#   Key: ${k2}`,
      hermes: `# ~/.hermes/config.yaml  (Hermes Desktop)\nmodel:\n  provider: nodeyard\n  api_mode: chat_completions\n  base_url: ${controlBase}\n  key_env: HERMES_NODEYARD_API_KEY\n  default: ${model}\n\nproviders:\n  nodeyard:\n    name: nodeyard ai\n    base_url: ${controlBase}\n    key_env: HERMES_NODEYARD_API_KEY\n    discover_models: true\n    model: ${model}`,
    };
    const block = (title, text) => html`<div class="mt"><div class="muted small" style="margin-bottom:6px;font-weight:600">${title}</div><div class="cmd">${text}<button class="btn small" data-copy="${text}"><svg class="icon" style="width:14px;height:14px"><use href="#i-copy"/></svg>Copy</button></div></div>`;
    const oll = (d.pods || []).some((p) => p.namespace === "ai-inference" && p.name.startsWith("ollama"));
    setHTML($("#ai-pane"), html`<div class="grid g-2">
      ${card("Connect to the split model", sp ? html`<div class="kvl"><span class="muted">Base URL</span><span class="chip btnlike" data-copy="${base}"><span class="mono">${base}</span></span></div>
        <div class="kvl"><span class="muted">Model name</span><span class="chip btnlike" data-copy="${model}"><span class="mono">${model}</span></span></div>
        <div class="kvl"><span class="muted">API key</span><span>${sp.gate ? chip("not needed on your network", "good") : ""}${sp.auth ? (A.key ? html` <span class="chip btnlike" data-copy="${A.key}"><span class="mono">${A.key}</span></span>` : html` <button class="btn small" data-ai="reveal-key">Reveal the key</button>`) : (sp.gate ? "" : chip("none needed", "warn"))}</span></div>
        ${sp.gate ? html`<p class="muted small" style="margin:10px 0 0"><b>No key is needed from</b> ${(Array.isArray(sp.gate.trusted) ? sp.gate.trusted : []).map((n) => html`<span class="mono">${n}</span> `)}(your machines, LAN and Tailscale). <b>From anywhere else</b>, such as a router port-forward from the internet, send the key.</p>
          <label class="check" style="margin-top:10px"><input type="checkbox" data-ai="use-key" ${A.useKey ? raw("checked") : ""}> Show the examples for access from outside (with the key)</label>` : ""}
        <p class="muted small" style="margin:12px 0 0">The server API key is <b>not</b> the dashboard password. It lives on the server in <span class="mono">/etc/nodeyard/secrets/ai-split-api-key</span>. It works on any machine address: ${ips.slice(0, 5).map((ip) => html`<span class="mono copy" data-copy="http://${ip}:${port || 31435}/v1">${ip}</span> `)}</p>` : empty("No split model is running", "Run one from the Models or Find models tabs to get its API address."))}
      ${sp ? card("Connect Hermes Desktop", html`<p class="muted small" style="margin-top:0">Use these models in <b>Hermes Desktop</b> (or any OpenAI app). It discovers every model on the cluster by name.</p>
        <div class="kvl"><span class="muted">Base URL</span><span class="chip btnlike" data-copy="${controlBase}"><span class="mono">${controlBase}</span></span></div>
        <div class="kvl"><span class="muted">API key</span><span>${A.key ? html`<span class="chip btnlike" data-copy="${A.key}"><span class="mono">${A.key}</span></span>` : html`<button class="btn small" data-ai="reveal-key">Reveal the key</button>`}</span></div>
        <ol class="muted small" style="margin:10px 0 2px;padding-left:18px"><li>Put the key in <span class="mono">~/.hermes/.env</span> as <span class="mono">HERMES_NODEYARD_API_KEY</span>.</li><li>Add the provider below to <span class="mono">~/.hermes/config.yaml</span>, then restart Hermes.</li><li>In the model picker, hit <b>Refresh models</b>.</li></ol>
        <div class="cmd mt">${ex.hermes}<button class="btn small" data-copy="${ex.hermes}"><svg class="icon" style="width:14px;height:14px"><use href="#i-copy"/></svg>Copy</button></div>
        <p class="muted small" style="margin:8px 0 0">Don't add a <span class="mono">models:</span> list under the provider — it pins one entry and hides the real names.</p>`) : ""}
      ${sp && NY.publicAccess && NY.publicAccess.api ? card("From the internet", html`<p class="muted small" style="margin-top:0">Public through Tailscale Funnel: works from any device, no Tailscale needed. The API key is always required here.</p>
        <div class="kvl"><span class="muted">Base URL</span><span class="chip btnlike" data-copy="${NY.publicAccess.api}"><span class="mono">${NY.publicAccess.api}</span></span></div>
        <div class="cmd mt">${"curl " + NY.publicAccess.api + "/chat/completions -H 'Content-Type: application/json' -H 'Authorization: Bearer " + (A.key || "YOUR_API_KEY") + "' -d '{\"model\":\"" + model + "\",\"messages\":[{\"role\":\"user\",\"content\":\"Hello!\"}]}'"}<button class="btn small" data-copy="${"curl " + NY.publicAccess.api + "/chat/completions -H 'Content-Type: application/json' -H 'Authorization: Bearer " + (A.key || "YOUR_API_KEY") + "' -d '{\"model\":\"" + model + "\",\"messages\":[{\"role\":\"user\",\"content\":\"Hello!\"}]}'"}">Copy</button></div>`) : ""}
      ${sp ? html`${card("What the API understands", html`<p class="muted small" style="margin-top:0">It speaks the OpenAI API, so most tools just work: set the base URL and key and pick the model name.</p>
        <div class="tablewrap"><table class="tbl"><tbody>
          <tr><td class="mono">POST /v1/chat/completions</td><td class="muted">chat; add <span class="mono">"stream": true</span> for live tokens</td></tr>
          <tr><td class="mono">POST /v1/completions</td><td class="muted">plain text completion</td></tr>
          <tr><td class="mono">GET /v1/models</td><td class="muted">the model's name</td></tr>
          <tr><td class="mono">GET /health</td><td class="muted">is it ready? (no key needed)</td></tr>
          <tr><td class="mono">GET /</td><td class="muted">llama.cpp's own chat page</td></tr></tbody></table></div>
        <p class="muted small" style="margin-bottom:0">Reasoning models may spend part of <span class="mono">max_tokens</span> thinking: raise it if answers get cut off.</p>`)}${block("curl", ex.curl)}${block("curl: stream the answer as it's written", ex.stream)}${block("curl: list models", ex.models)}${block("Python: OpenAI library", ex.python)}${block("Python: requests only", ex.requests)}${block("JavaScript", ex.js)}${block("Editors and chat apps", ex.editor)}` : ""}
      ${oll ? html`<div class="section-title">Ollama through the shared API key</div>
        <div class="kvl"><span class="muted">Gateway URL</span><span class="chip btnlike" data-copy="${controlBase}"><span class="mono">${controlBase}</span></span></div>
        <div class="kvl"><span class="muted">Model value</span><span class="chip btnlike" data-copy="${ollamaModel}"><span class="mono">${ollamaModel}</span></span></div>
        <div class="kvl"><span class="muted">Shared API key</span><span>${A.key ? html`<span class="chip btnlike" data-copy="${A.key}"><span class="mono">${A.key}</span></span>` : html`<button class="btn small" data-ai="reveal-key">Reveal the key</button>`}</span></div>
        ${block("Ollama via the Nodeyard gateway", `curl -N ${controlBase}/chat/completions \\\n  -H 'Content-Type: application/json' \\\n  -H 'Authorization: Bearer ${key}' \\\n  -d '{"model":"${ollamaModel}","messages":[{"role":"user","content":"Hello!"}],"stream":true}'`)}
        ${block("Python: Ollama via the shared key", `from openai import OpenAI\n\nclient = OpenAI(base_url="${controlBase}", api_key="${key}")\nreply = client.chat.completions.create(\n    model="${ollamaModel}",\n    messages=[{"role": "user", "content": "Hello!"}],\n)\nprint(reply.choices[0].message.content)`)}
        <p class="muted small">Ollama has no native API key. These examples go through Nodeyard's key-protected gateway, so they use the same server key as the split model and dashboard control API. Keep Ollama's direct port inside trusted networks.</p>` : ""}`);
  }

  // ------------------------------------------------------------------ events
  document.addEventListener("click", async (e) => {
    const t = e.target, tabLink = t.closest("[data-ai-tab-link]");
    if (tabLink) { e.preventDefault(); selectTab(tabLink.dataset.aiTabLink); return; }
    const tab = t.closest("[data-ai-tab]");
    if (tab) { selectTab(tab.dataset.aiTab); return; }
    const sortBtn = t.closest("[data-ai-sort]");
    if (sortBtn) { A.search.sort = sortBtn.dataset.aiSort; A.search.results = null; runSearch(); return; }
    const el = t.closest("[data-ai]"); if (!el) return;
    const a = el.dataset.ai, c = curChat();
    if (a === "new-chat") { newChat(); buildChat(); }
    else if (a === "open-chat") { A.cur = el.dataset.id; saveChats(); buildChat(); }
    else if (a === "unload-chat") { e.stopPropagation(); unloadChat(el.dataset.id); }
    else if (a === "del-chat") { e.stopPropagation(); const gone = A.chats.find((x) => x.id === el.dataset.id); if (gone && gone.remote) postJSON("/api/v1/chats/delete", { id: gone.remote.id }).then((r) => { if (!r.ok) throw new Error(r.error); }).catch((err) => toast("The server still has this chat, so it will come back: " + (err.message || "it couldn't be deleted."))); postJSON("/api/ai/agent/reset", { chat: el.dataset.id, forget: true }).catch(() => {});  /* close its AI helper too, so it doesn't hold a slot, and drop its work folder */ A.chats = A.chats.filter((x) => x.id !== el.dataset.id); if (A.cur === el.dataset.id) A.cur = (A.chats[0] || {}).id || ""; saveChats(); buildChat(); }
    else if (a === "clear-chat" && c) { if (TALK.on) talkEnd(); stopReading(); if (A.stream) A.stream.ctrl.abort(); postJSON("/api/ai/agent/reset", { chat: c.id, forget: true }).catch(() => {}); c.messages = []; c.summary = ""; c.summaryUpTo = 0; c.title = "New chat"; saveChats(); renderThread(); renderChatList(); refreshChat(); }
    else if (a === "compress-now" && c) { compressChat(c, { manual: true }); }
    else if (a === "agent-allow" || a === "agent-always" || a === "agent-deny") { agentReply(c, a); }
    else if (a === "stop-load") { if (A.loadingModel) { A.loadingModel.cancelled = true; refreshChat(); } }
    else if (a === "stop-compress") { if (A.sumCtrl) A.sumCtrl.abort(); }
    else if (a === "chat-settings") settingsPanel();
    else if (a === "bridge-pair") {
      try {
        const r = await postJSON("/api/ai/bridge/pair", {});
        if (r.ok) { A.bridgePair = { code: r.code, expires: r.expires }; renderPermissions(); }
        else toast(r.error || "Couldn't pair this computer.");
      } catch (err) { toast("Couldn't reach the dashboard."); }
    }
    else if (a === "bridge-copy") { const input = $("#bridge-command"); if (input) copyText(input.value); }
    else if (a === "bridge-forget") {
      try {
        const r = await postJSON("/api/ai/bridge/forget", {});
        if (r.ok) { A.bridgePair = null; A.plugins = null; toast("Bridge forgotten."); await loadBridge(true); }
        else toast(r.error || "Couldn't forget this computer.");
      } catch (err) { toast("Couldn't reach the dashboard."); }
    }
    else if (a === "suggest") { send(el.textContent); }
    else if (a === "stop") stopStream();
    else if (a === "slash-pick") { slashPick(el.dataset.cmd); }
    else if (a === "run-code") { runCodeBlock(el); }
    else if (a === "fix-code") { fixCode(el); }
    else if (a === "copy-code") { const pre = el.closest(".code").querySelector("pre"); copyText(pre.textContent); }
    else if (a === "dl-code") { const box = el.closest(".code"), text = box.querySelector("pre").textContent; saveText(text.endsWith("\n") ? text : text + "\n", codeName(box.querySelector(".code-head span").textContent, text)); }
    else if (a === "file-dl" || a === "file-copy") {
      e.preventDefault();  // (the buttons sit in the card's summary: don't open/close it)
      const card = el.closest(".filecard"), f = msgFiles(card.dataset.mi).files[+card.dataset.fi];
      if (!f) return;
      if (a === "file-dl") saveText(f.content, baseName(f.path)); else copyText(f.content);
    } else if (a === "files-zip") {
      const pf = msgFiles(el.dataset.mi);
      saveBlob(makeZip(pf.files.map((f) => ({ path: f.path, text: f.content })).concat(pf.folders.map((p) => ({ path: p, dir: true })))), zipName(pf));
    } else if (a === "attach") { const inp = $("#attach-input"); if (inp) inp.click(); }
    else if (a === "att-rm") { A.attach.splice(+el.dataset.i, 1); renderAttach(); }
    else if (a === "q-now") sendNow(el.dataset.id);
    else if (a === "q-edit") editQueued(el.dataset.id);
    else if (a === "q-rm") takeQueued(c, el.dataset.id);
    else if (a === "att-dl" && c) {
      const f = (c.messages[+el.dataset.mi].files || [])[+el.dataset.fi];
      if (f && f.dataUrl) { const a = document.createElement("a"); a.href = f.dataUrl; a.download = baseName(f.name); a.click(); }
      else if (f && f.text != null) saveText(f.text, baseName(f.name));
      else toast("That file wasn't kept by this browser. Attach it again to open or analyze it.");
    }
    else if (a === "copy-msg" && c) copyText(c.messages[+el.dataset.i].content);
    else if (a === "read-msg" && c) { const m = c.messages[+el.dataset.i]; if (m && TTS.msg === m) stopReading(); else if (m) readMessage(m); }
    else if (a === "voice-toggle") setAutoRead(!VOICE.auto);
    else if (a === "talk") talkButton();
    else if (a === "voice-test") { if (canSpeak()) { stopReading(); say("Hello! This is how answers will sound."); } }
    else if (a === "continue" && c && !A.stream) {
      const m = c.messages[c.messages.length - 1];
      if (m && m.cut) { m.error = ""; m.cut = false; m.cutNote = true; saveChats(); }   // keep the part it wrote, so the model sees it
      send("Your last answer was cut off. Continue exactly where it stopped, without repeating what you already wrote.");
    }
    else if (a === "regen" && c && !A.stream) { while (c.messages.length && c.messages[c.messages.length - 1].role !== "user") c.messages.pop(); send("", true); }
    else if (a === "resume" && c && !A.stream) {
      const m = c.messages[c.messages.length - 1], t = findTarget(c.target) || { name: c.target || "model" };
      if (m && m.lost) {
        const lost = m.lost, keep = { content: m.content, thinking: m.thinking, tools: m.tools, todos: m.todos };
        if (!lost.seq) { m.content = ""; m.thinking = ""; m.todos = null; if (m.agent) m.tools = []; }    // replayed from the start
        (m.agent ? agentTurn : chatTurn)(c, m, t, { url: lost.url, id: lost.id, seq: lost.seq, boot: lost.boot })
          .then(() => { if (m.error && !m.content && keep.content) { Object.assign(m, keep); saveChats(); paintLast(); } });
      }
    }
    else if (a === "retry" && c && !A.stream) { stopLost(c); while (c.messages.length && c.messages[c.messages.length - 1].role !== "user") c.messages.pop(); send("", true); }
    else if (a === "goto-chat") { newChat(el.dataset.target); selectTab("chat"); }
    else if (a === "o-chat") { newChat("ollama:" + el.dataset.pod + ":" + el.dataset.model); selectTab("chat"); }
    else if (a === "split-unload") { const v = await dialog("Unload the split model?", html`Every machine gets its memory back. The downloaded file stays on disk, so loading again takes a minute or two. Chat stops working until you load it.`, "Unload"); if (v) startAIJob(el, "split-unload", {}, () => loadTargets(true)); }
    else if (a === "split-load") startAIJob(el, "split-load", {}, () => loadTargets(true));
    else if (a === "m-load") startAIJob(el, "split-load", {}, () => loadTargets(true));
    else if (a === "split-status") startAIJob(el, "status");
    else if (a === "split-test") startAIJob(el, "test");
    else if (a === "split-remove") {
      const sp = splitState(), file = sp && sp.model, bytes = file ? fileBytes(file) : 0;
      const v = await dialog("Remove the split model?", html`<p style="margin-top:0">It is <b>unloaded first</b> (its servers stop and every machine gets its memory back), then removed.</p>
        ${file ? html`<label class="check"><input type="checkbox" data-v="files"> <span>Also delete its downloaded file and weight caches from every machine${bytes ? " (frees " + fmt.bytes(bytes, 1) + " and more)" : ""}. Otherwise they stay, so running it again is quick.</span></label>` : ""}`, "Remove it", { danger: true });
      if (v) startAIJob(el, "undeploy", {}, (j) => { loadTargets(true); if (v.files && file && j.status === "ok") startJob("split-rm", { file }, (removed) => { if (removed.status === "ok") forgetSavedModel(file); loadDisk(true, true); }); else loadDisk(true, true); });
    }
    else if (a === "split-force-stop") {
      const v = await dialog("Force stop the split model?", html`<p style="margin-top:0">This immediately stops model servers and cancels downloads in progress. Completed model files and weight caches stay on disk. Run a saved model again when Kubernetes is ready.</p>`, "Force stop", { danger: true });
      if (v) startAIJob(el, "force-stop", {}, () => { loadTargets(true); loadDisk(true); });
    }
    else if (a === "ollama-deploy") startAIJob(el, "ollama-deploy", {}, () => { loadOllama(true); loadTargets(true); });
    else if (a === "o-pull") { const name = ($("#o-pull") || {}).value; if (!name || !name.trim()) { toast("Type a model name first."); return; } startAIJob(el, "pull", { name: name.trim() }, () => loadOllama(true)); }
    else if (a === "o-load" || a === "o-unload") {
      el.disabled = true; el.textContent = a === "o-load" ? "Loading…" : "Unloading…";
      try { const r = await postJSON("/api/ai/ollama-load", { pod: el.dataset.pod, model: el.dataset.model, load: a === "o-load" }); if (!r.ok) toast(r.error || "That didn't work."); }
      catch (err) { toast(err.message || "Couldn't reach Ollama."); }
      finally { el.disabled = false; loadOllama(true); loadTargets(true); }
    } else if (a === "open-job") openJob(el.dataset.id);
    else if (a === "o-rm") { const v = await dialog("Delete this Ollama model?", html`<span class="mono">${el.dataset.model}</span> is deleted from every machine that runs Ollama. You can download it again later.`, "Delete", { danger: true }); if (v) startAIJob(el, "ollama-rm", { name: el.dataset.model }, () => loadOllama(true)); }
    else if (a === "m-rm") { const file = el.dataset.file, v = await dialog("Delete this model?", html`<span class="mono">${file}</span>, any unfinished parts of it and its weight caches are deleted from every machine. A download of it that is still running is stopped.`, "Delete", { danger: true }); if (v) startAIJob(el, "split-rm", { file }, (j) => { if (j.status === "ok") forgetSavedModel(file); loadDisk(true, true); }); }
    else if (a === "m-run") runModel("", el.dataset.file, +el.dataset.size, "", true);
    else if (a === "clean") startAIJob(el, "clean", {}, () => loadDisk(true));
    else if (a === "clean-models") { const v = await dialog("Free up space, including models?", html`This also deletes every downloaded model file that isn't running now. The running model stays.`, "Delete them", { danger: true }); if (v) startAIJob(el, "clean", { models: true }, () => loadDisk(true, true)); }
    else if (a === "disk-refresh") { diskRetryCount = 0; loadDisk(true, true); }
    else if (a === "rs-start") startResearch(el);
    else if (a === "rs-open") { A.research.cur = null; loadResearch(el.dataset.id); }
    else if (a === "rs-cancel" && A.research.cur) { try { const r = await postJSON("/api/ai/research/cancel", { id: A.research.cur.id }); if (!r.ok) toast(r.error || "Couldn't cancel."); } catch (err) { toast(netError(err, "Couldn't reach the dashboard server.")); } loadResearch(A.research.cur.id); }
    else if (a === "rs-cite") { e.preventDefault(); const d = $("#rs-src-" + el.dataset.n); if (d) { d.open = true; d.scrollIntoView({ behavior: "smooth", block: "center" }); } }
    else if (a === "rs-chat" && A.research.cur) {
      const s = A.research.cur, t = targetList().find((x) => x.id === s.target && x.ready);
      newChat(t ? s.target : undefined); const c = curChat();
      c.messages.push({ role: "user", content: "Here is a research report with its sources. I may ask follow-up questions.\n\nQuestion: " + s.question + "\n\n" + s.report + "\n\nSources:\n" + s.sources.map((x) => "[" + x.n + "] " + (x.title || x.url) + " " + x.url + (x.status === "read" ? "" : " (not read)")).join("\n") },
        { role: "assistant", content: "Got it. I have the report and its sources. What would you like to know?" });
      c.title = ("Research: " + s.question).slice(0, 48); saveChats(); selectTab("chat");
    }
    else if (a === "lc-custom") {
      const minutes = +(($("#lc-custom") || {}).value || 0);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) { toast("Enter a whole number of minutes between 1 and 10080 (7 days)."); return; }
      saveLifecycle({ idle_seconds: minutes * 60 });
    }
    else if (a === "s-download") {
      // Pick where the file goes: the machine that will run it, so it isn't copied over later.
      // Cordoned (SchedulingDisabled) and not-ready machines can't run a model, so they aren't offered.
      const mem = (n) => (n.mem_total || 0) + ((NY.gpuMem(n) || {}).total || 0);
      const disk = (name) => { const dn = ((A.disk && A.disk.nodes) || []).find((x) => x.node === name); const d = dn && (dn.items || []).find((x) => x.kind === "disk"); return d ? d.free : null; };
      const ok = ((S.d && S.d.nodes) || []).filter((n) => n.ready && !n.unschedulable && n.mem_total >= 1.5 * GiB).sort((x, y) => mem(y) - mem(x));
      if (!ok.length) { toast("No machine can take the download right now."); return; }
      const pick = ok.some((n) => n.name === A.dlNode) ? A.dlNode : ok[0].name;
      const v = await dialog("Download to which machine?", html`<p class="muted small" style="margin-top:0"><span class="mono">${el.dataset.file}</span> is saved on the machine you pick. Pick the one that will run it: a model on another machine is copied over your network first.</p>
        <label class="field-l">Machine<select class="select" data-v="node">${ok.map((n) => html`<option value="${n.name}" ${n.name === pick ? raw("selected") : ""}>${n.name} · ${NY.gpuMem(n) ? fmt.bytes(n.mem_total, 0) + " RAM + " + fmt.bytes(NY.gpuMem(n).total, 0) + " VRAM" : fmt.bytes(n.mem_total, 0) + " RAM"}${disk(n.name) != null ? " · " + fmt.bytes(disk(n.name), 0) + " disk free" : ""}</option>`)}</select></label>`, "Download");
      if (v && v.node) { A.dlNode = v.node; startAIJob(el, "download", { repo: el.dataset.repo, file: el.dataset.file, node: v.node }, () => { loadDisk(true); }); }
    }
    else if (a === "s-plan") startAIJob(el, "plan", { repo: el.dataset.repo, file: el.dataset.file });
    else if (a === "s-chip") { A.search.q = el.dataset.q; const i = $("#s-q"); if (i) i.value = A.search.q; A.search.results = null; runSearch(); }
    else if (a === "s-files") showFiles(el.dataset.repo);
    else if (a === "s-run") runModel(el.dataset.repo, el.dataset.file, +el.dataset.size);
    else if (a === "s-ollama") { if (!((S.d && S.d.pods) || []).some((p) => p.namespace === "ai-inference" && p.name.startsWith("ollama"))) { toast("Set up Ollama first (Models tab)."); selectTab("models"); return; } const v = await dialog("Download into Ollama?", html`<span class="mono">${el.dataset.name}</span> is downloaded onto every machine that runs Ollama. Large models can take a while.`, "Download"); if (v) startAIJob(el, "pull", { name: el.dataset.name }, () => loadOllama(true)); }
    else if (a === "s-copy") copyText("sudo nodeyard ai split deploy --model " + el.dataset.repo + ":" + el.dataset.file);
    else if (a === "rec-refresh") loadRecommended(true);
    else if (a === "perm-set") setPerm(el.dataset.mode);
    else if (a === "search-set") setSearch(el.dataset.mode);
    else if (a === "agentprompt-set") setAgentPrompt(el.dataset.mode);
    else if (a === "rec-files") { A.search.q = el.dataset.repo; A.search.results = null; A.search.open = ""; selectTab("search"); runSearch().then(() => showFiles(el.dataset.repo)); }
    else if (a === "reveal-key") { try { const r = await postJSON("/api/ai/reveal-key", {}); if (r.ok) { A.key = r.key; A.useKey = true; renderApi(); } else toast(r.error || "Couldn't read the key."); } catch (err) { /* signed out */ } }
    else if (a === "use-key") { A.useKey = el.checked; renderApi(); }
  });
  document.addEventListener("submit", (e) => {
    if (e.target.id !== "composer") return;
    e.preventDefault();
    const ta = $("#prompt"), text = ta.value; ta.value = ""; ta.style.height = "auto";
    const mm = $("#slash-menu"); if (mm) mm.remove();
    if (/^\/[a-z?]*(\s|$)/i.test(text.trim()) && !/^\/\//.test(text.trim())) { slash(text.trim()); return; }
    if (A.stream) { queueMsg(text.replace(/^\/\//, "/")); return; }   // (it used to be dropped)
    send(text.replace(/^\/\//, "/"));
  });
  document.addEventListener("input", (e) => { if (e.target.id === "prompt") slashMenu(); });
  document.addEventListener("keydown", (e) => {
    const sm = $("#slash-menu");
    if (sm && e.target.id === "prompt") {
      const names = (sm.dataset.items || "").split(","), n = names.length, sel = +sm.dataset.sel || 0;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); sm.dataset.sel = (sel + (e.key === "ArrowDown" ? 1 : n - 1)) % n; slashMenuRedraw(); return; }
      if (e.key === "Tab" || (e.key === "Enter" && $("#prompt").value.slice(1).toLowerCase() !== names[sel])) { e.preventDefault(); slashPick(names[sel]); return; }
      if (e.key === "Escape") { sm.remove(); return; }
    }
    if (e.target.id === "prompt" && e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#composer").requestSubmit(); }
    else if (e.target.id === "prompt" && e.key === "ArrowUp" && !e.target.value) {   // an empty box: edit the last queued message
      const c = curChat(), q = c && A.queued[c.id], x = q && [...q].reverse().find((k) => !k.state);
      if (x) { e.preventDefault(); editQueued(x.id); }
    }
    if (e.target.id === "s-q" && e.key === "Enter") { A.search.q = e.target.value; A.search.results = null; runSearch(); }
    if (e.key === "Escape" && $("#confirmm").classList.contains("on")) $("#confirmcancel").click();
    else if (e.key === "Escape" && A.stream && S.view === "ai" && A.tab === "chat") stopStream();
  });
  // attach by dropping files on the chat, or pasting them into the message box
  let dragDepth = 0;
  const dz = (on) => { const z = $("#dropzone"); if (z) z.classList.toggle("on", on); };
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  document.addEventListener("dragenter", (e) => { if (!hasFiles(e) || !e.target.closest || !e.target.closest(".chat-main")) return; dragDepth++; dz(true); });
  document.addEventListener("dragleave", (e) => { if (!hasFiles(e) || !e.target.closest || !e.target.closest(".chat-main")) return; if (--dragDepth <= 0) { dragDepth = 0; dz(false); } });
  document.addEventListener("dragover", (e) => { if (hasFiles(e) && e.target.closest && e.target.closest(".chat-main")) e.preventDefault(); });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e) || !e.target.closest || !e.target.closest(".chat-main")) return;
    e.preventDefault(); dragDepth = 0; dz(false); addFiles(e.dataTransfer.files);
  });
  document.addEventListener("paste", (e) => { if (e.target.id === "prompt" && e.clipboardData && e.clipboardData.files && e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } });
  document.addEventListener("input", (e) => {
    const t = e.target, c = curChat();
    if (t.id === "prompt") { t.style.height = "auto"; t.style.height = Math.min(220, t.scrollHeight) + "px"; }
    else if (t.id === "cs-system" && c) { c.system = t.value; saveChats(); }
    else if (t.id === "cs-temp" && c) { c.temperature = +t.value; $("#cs-t-v").textContent = t.value; saveChats(); }
    else if (t.id === "cs-max" && c) { c.max_tokens = Math.max(16, Math.min(65536, +t.value || 1024)); saveChats(); }
    else if (t.id === "cs-nolimit" && c) { c.max_tokens = t.checked ? 0 : (+($("#cs-max").value) || 1024); $("#cs-max").disabled = t.checked; saveChats(); }
    else if (t.id === "cs-compress" && c) { c.compress = t.value; saveChats(); refreshChat(); }
    else if (t.id === "cs-web" && c) { c.web = t.checked; saveChats(); }
    else if (t.id === "cs-auto-skills" && c) { c.skills_auto = t.checked; saveChats(); postJSON("/api/ai/agent/reset", { chat: c.id }).catch(() => {}); setHTML($("#plugin-list"), pluginList(c)); }
    else if (t.id === "cs-autofix" && c) { c.autofix = t.checked; saveChats(); }
    else if (t.id && t.id.startsWith("cp-") && c) {
      const id = t.id.slice(3), plugin = (A.plugins || []).find((p) => p.id === id);
      if (t.checked && plugin && plugin.code && !plugin.available) { t.checked = false; toast("Connect your computer first."); return; }
      c.skills_auto = false; c.plugins = (c.plugins || []).filter((x) => x !== id).concat(t.checked ? [id] : []); saveChats(); postJSON("/api/ai/agent/reset", { chat: c.id }).catch(() => {}); setHTML($("#plugin-list"), pluginList(c));
    }
  });
  document.addEventListener("change", (e) => {
    const c = curChat();
    if (e.target.id === "chat-target") { if (c) { c.target = e.target.value; saveChats(); refreshChat(true); } }
    else if (e.target.id === "ai-model") pickModel(e.target);
    else if (e.target.id === "attach-input") { addFiles(e.target.files).then(() => { e.target.value = ""; }); }
    else if (e.target.id === "cs-files" && c) { c.files = e.target.value; saveChats(); }
    else if (e.target.id === "cs-voice-auto") setAutoRead(e.target.checked);
    else if (e.target.id === "cs-voice") { VOICE.voice = e.target.value; saveVoice(); }
    else if (e.target.id === "cs-rate") { VOICE.rate = +e.target.value || 1; saveVoice(); }
    else if (e.target.id === "lc-keep-loaded") saveLifecycle({ keep_loaded: e.target.checked });
    else if (e.target.id === "lc-enabled") saveLifecycle({ enabled: e.target.checked });
    else if (e.target.id === "lc-keep-warm") saveLifecycle({ keep_warm: e.target.checked });
    else if (e.target.id === "lc-auto-reload") saveLifecycle({ auto_reload: e.target.checked });
    else if (e.target.id === "lc-idle") { if (e.target.value === "custom") { A.lifeCustom = true; U.queueRender(); } else saveLifecycle({ idle_seconds: +e.target.value }); }
  });
  NY.ai = { streaming: () => !!A.stream, followTurn };   // (followTurn: the Desk and Galaxy chats reconnect the same way)   // (the page waits for an answer to finish before reloading onto an update)
})();
