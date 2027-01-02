// The Doctor and Settings pages, and the custom background picture. Loaded after app.js.
(function () {
  "use strict";
  const { esc, html, raw, setHTML, fmt } = NY;
  const U = NY.ui;
  const { S, V, $, $$, store, chip, card, empty, toast, getJSON, postJSON, startJob } = U;
  const IMAGE_MAX = 8 * 1024 * 1024;
  // name, label, [background, card, accent, accent 2, text] for the preview
  const THEMES = [
    ["auto", "Automatic", null], ["dark", "Midnight", ["#090d1a", "#131a2e", "#7c8cff", "#22d3ee", "#e9edf7"]],
    ["light", "Daylight", ["#f3f5fb", "#ffffff", "#4f5df0", "#0891b2", "#141a30"]], ["nord", "Nord", ["#242933", "#2e3440", "#88c0d0", "#81a1c1", "#eceff4"]],
    ["dracula", "Dracula", ["#1e1f29", "#282a36", "#bd93f9", "#ff79c6", "#f8f8f2"]], ["solarized-dark", "Solarized dark", ["#00212b", "#073642", "#268bd2", "#2aa198", "#eee8d5"]],
    ["solarized-light", "Solarized light", ["#fdf6e3", "#fffcf0", "#268bd2", "#2aa198", "#073642"]], ["forest", "Forest", ["#0c1510", "#14221a", "#4ade80", "#a3e635", "#e6f2e9"]],
    ["sunset", "Sunset", ["#1a0f14", "#2a1720", "#fb923c", "#f472b6", "#fbece6"]], ["ocean", "Ocean", ["#04131c", "#0a2030", "#22d3ee", "#3b82f6", "#e3f4fb"]],
    ["rose", "Rose", ["#fff5f7", "#ffffff", "#db2777", "#9333ea", "#3b0f20"]], ["paper", "Paper", ["#f4f1ea", "#fffdf8", "#b45309", "#0f766e", "#2b2620"]],
    ["contrast", "High contrast", ["#000000", "#0a0a0a", "#ffd400", "#00e5ff", "#ffffff"]],
  ];
  function setTheme(t) {
    store.set("theme", t);
    if (t === "auto") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", t);
  }
  const themeCard = (cur) => card("Themes", html`<p class="muted small" style="margin-top:0">Saved in this browser. Automatic follows your system's light or dark mode.</p>
    <div class="themes">${THEMES.map(([id, label, c]) => html`<button class="theme-card ${cur === id ? "on" : ""}" data-st="theme" data-theme="${id}" aria-pressed="${cur === id ? "true" : "false"}">
      <div class="sw" style="${c ? "background:" + c[0] : "background:linear-gradient(135deg,#090d1a 50%,#f3f5fb 50%)"}">${c ? raw('<i style="height:34px;background:' + c[1] + ';border:1px solid ' + c[4] + '22"></i><i style="height:24px;background:' + c[2] + '"></i><i style="height:16px;background:' + c[3] + '"></i><span style="margin-left:auto;color:' + c[4] + ';font-weight:700;font-size:15px">Aa</span>') : ""}</div>
      <div class="nm">${label}</div></button>`)}</div>`);
  const T = { settings: null, apikeys: null, apiKeyEditId: null, apiKeySecret: "", apiKeyShown: {}, doctor: null, doctorBusy: false, newPassword: "" };

  // ------------------------------------------------------------------ background picture
  const PRESET_NAMES = { aurora: "Aurora", sunset: "Sunset", ocean: "Ocean", nebula: "Nebula", forest: "Forest", graphite: "Graphite", galaxy: "Galaxy", warp: "Warp", constellation: "Constellation" };
  const ANIMATED = { galaxy: 1, warp: 1, constellation: 1 };   // drawn live by galaxy.js
  let anim = null;
  const isVideo = (bg) => !!bg && (bg.kind === "mp4" || bg.kind === "webm");
  function applyBackground(bg) {
    let el = $("#ny-bg");
    if (!bg || bg.kind === "none") { if (el) el.remove(); document.body.classList.remove("has-bg"); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "ny-bg";
      el.setAttribute("aria-hidden", "true");
      el.innerHTML = '<div class="img"></div><video class="vid" muted loop playsinline preload="auto"></video><div class="dim"></div>';
      document.body.prepend(el);
    }
    // animated ones: a canvas drawn live (galaxy.js)
    const moving = bg.kind === "preset" && ANIMATED[bg.preset] && NY.anim;
    let cv = el.querySelector("canvas.anim");
    if (moving) {
      if (!cv) { cv = document.createElement("canvas"); cv.className = "anim"; el.insertBefore(cv, el.querySelector(".dim")); }
      if (!anim || anim.kind !== bg.preset || !anim.scene.c.isConnected) { if (anim) anim.scene.destroy(); anim = { kind: bg.preset, scene: NY.anim.start(cv, bg.preset) }; }
    } else if (cv) { if (anim) anim.scene.destroy(); anim = null; cv.remove(); }
    const img = el.querySelector(".img"), vid = el.querySelector(".vid"), video = isVideo(bg);
    img.className = "img" + (bg.kind === "preset" && PRESET_NAMES[bg.preset] ? " bgp-" + bg.preset : "");
    img.style.backgroundImage = bg.kind === "preset" || video ? "" : 'url("/api/background?v=' + encodeURIComponent(bg.v) + '")';
    img.style.display = video || moving ? "none" : "";
    if (video) {
      const src = "/api/background?v=" + encodeURIComponent(bg.v);
      const still = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
      vid.autoplay = !still; vid.muted = true; vid.defaultMuted = true;
      if (vid.dataset.src !== src) { vid.dataset.src = src; vid.src = src; vid.addEventListener("canplay", () => { if (!still) vid.play().catch(() => {}); }, { once: true }); }
      vid.style.display = "";
      if (still) vid.pause(); else vid.play().catch(() => { /* starts when it can, or on the next click */ });
    } else if (vid.dataset.src) { vid.pause(); vid.removeAttribute("src"); vid.dataset.src = ""; vid.load(); vid.style.display = "none"; }
    else vid.style.display = "none";
    const blur = bg.blur ? "blur(" + bg.blur + "px)" : "";
    img.style.filter = blur; vid.style.filter = blur; if (cv && moving) cv.style.filter = blur;
    el.querySelector(".dim").style.opacity = String((bg.dim == null ? 45 : bg.dim) / 100);
    document.body.classList.add("has-bg");
  }
  document.addEventListener("visibilitychange", () => { const v = $("#ny-bg .vid"); if (!document.hidden && v && v.dataset.src && v.paused && v.autoplay) v.play().catch(() => {}); });
  // a muted video may only start after the first click on some browsers
  document.addEventListener("click", () => { const v = $("#ny-bg .vid"); if (v && v.dataset.src && v.paused && !(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches)) v.play().catch(() => {}); }, { once: true });
  let loadSeq = 0;
  async function loadSettings() {
    // Ignore a slow/out-of-order response (e.g. the one fired on open) if a newer load or a save
    // has happened since — otherwise it would clobber a value you just saved and "put it back".
    const seq = ++loadSeq;
    const [settingsResult, apiKeysResult] = await Promise.allSettled([getJSON("/api/settings"), getJSON("/api/apikeys")]);
    if (seq === loadSeq && settingsResult.status === "fulfilled") {
      const r = settingsResult.value;
      if (r.ok) {
        T.settings = r; store.set("ai.chatDefaults", JSON.stringify(r.chat_defaults || {})); NY.publicAccess = r.public || null; applyBackground(r.background);
        // the experience level is saved on the server: follow it, unless a change made here is still on its way
        if (r.experience && !T.xpSaving && NY.xp) NY.xp.set(r.experience);
      }
    }
    if (seq === loadSeq) {
      const r = apiKeysResult.status === "fulfilled" ? apiKeysResult.value : null;
      T.apikeys = r && r.ok && Array.isArray(r.keys) && Array.isArray(r.models) && Array.isArray(r.perms) ? r : null;
    }
    return T.settings;
  }
  loadSettings();

  // ------------------------------------------------------------------ doctor
  const STATUS = { ok: ["passed", "good"], pass: ["passed", "good"], issue: ["problem", "bad"], warn: ["warning", "warn"], fail: ["problem", "bad"], error: ["problem", "bad"], skip: ["skipped", ""] };
  async function loadDoctor(fresh) {
    T.doctorBusy = true; renderDoctor();
    try {
      const r = await getJSON("/api/doctor" + (fresh ? "?fresh=1" : ""));
      T.doctor = r.ok ? r.doctor : { error: r.error || "doctor didn't answer." };
    } catch (e) { T.doctor = { error: "Couldn't reach the dashboard server." }; }
    T.doctorBusy = false; renderDoctor();
  }
  function renderDoctor() {
    const el = $("#doc-body"); if (!el) return;
    const D = T.doctor;
    if (!D) return setHTML(el, html`<div class="card"><div class="empty"><div class="spin"></div>Running the checks on this server… (up to a minute)</div></div>`);
    if (D.error) return setHTML(el, html`<div class="card"><div class="empty"><b>Couldn't run doctor</b>${D.error}<div style="margin-top:12px"><button class="btn" data-st="doc-run">Try again</button></div></div></div>`);
    const checks = D.checks || [];
    const bad = checks.filter((c) => c.status !== "ok" && c.status !== "pass" && c.status !== "skip");
    const fixable = bad.filter((c) => c.fix);
    const cats = [...new Set(checks.map((c) => c.category))];
    const row = (c) => { const s = STATUS[c.status] || [c.status, "warn"]; const isBad = c.status !== "ok" && c.status !== "pass" && c.status !== "skip";
      return html`<div class="row doc-check ${isBad ? "bad" : ""}" style="align-items:flex-start;gap:12px">
        <div style="padding-top:2px">${chip(s[0], s[1])}</div>
        <div class="grow" style="min-width:0"><b>${c.title}</b>${c.detail ? html`<div class="muted small">${c.detail}</div>` : ""}${isBad && c.fix ? html`<div class="faint small">Fix: ${c.fix}</div>` : ""}</div>
        ${isBad && c.fix ? html`<button class="btn small" data-st="doc-fix" data-id="${c.id}">Fix</button>` : ""}</div>`; };
    setHTML(el, html`<div class="card"><div class="row wrap" style="gap:10px">
        ${bad.length ? chip(bad.length + " to look at", bad.some((c) => c.status === "fail" || c.status === "error") ? "bad" : "warn") : chip("all checks passed", "good")}
        <span class="muted small">${checks.length} checks on this server${T.settings && T.settings.cluster_name ? " (" + T.settings.cluster_name + ")" : ""}</span><span class="grow"></span>
        ${fixable.length > 1 ? html`<button class="btn primary" data-st="doc-fix-all">Fix all ${fixable.length}</button>` : ""}
        <button class="btn" data-st="doc-run" ${T.doctorBusy ? raw("disabled") : ""}>${T.doctorBusy ? "Checking…" : "Run again"}</button></div>
        <p class="muted small" style="margin:10px 0 0">Every fix can be undone with <span class="mono">sudo nodeyard undo</span>. Doctor checks the machine the dashboard runs on and, from there, the cluster's nodes and pods.</p></div>
      ${bad.length ? html`<div class="mt">${card("Needs a look", bad.map(row))}</div>` : ""}
      ${cats.map((cat) => html`<div class="mt">${card(cat, checks.filter((c) => c.category === cat).map(row))}</div>`)}`);
  }
  V.doctor = {
    build() { NY.freshHTML($("#view"), html`<div id="doc-body"></div>`); if (!T.doctor) loadDoctor(false); else renderDoctor(); },
    update() { },
  };

  // ------------------------------------------------------------------ settings
  const XP_LEVELS = [
    ["beginner", "Beginner", "Fewer choices, with short help. Anything folded away uses the recommended value.",
      ["Starting a model picks its size and machines for you", "Training uses the recommended settings", "Processes, Workloads, Cleanup, Logs, Tuning, Terminal and PwnForge leave the sidebar (search still finds them)"]],
    ["knowledgeable", "Knowledgeable", "The standard dashboard: every main control, with sensible defaults.",
      ["Context length, cache type and machines when you start a model", "Training settings, presets and the log", "Every page in the sidebar"]],
    ["advanced", "Advanced", "Everything, including the tuning knobs and raw values.",
      ["Batch size and MoE offload when you start a model", "Learning rate, LoRA rank and more for fine-tuning", "Training log and formulas open, raw settings on this page"]],
  ];
  const xpCard = (cur) => card("Experience level", html`<p class="muted small" style="margin-top:0">How much of the dashboard to show. Saved on this server, so every browser gets the same level. Change it any time.</p>
    <fieldset class="xp-levels"><legend>Experience level</legend>${XP_LEVELS.map(([id, label, desc, items]) => html`<label class="xp-opt">
      <span class="xp-name"><input type="radio" name="xp-level" value="${id}" ${cur === id ? raw("checked") : ""}>${label}${id === "knowledgeable" ? html`<span class="xp-tag">Default</span>` : ""}</span>
      <p>${desc}</p><ul>${items.map((t) => html`<li>${t}</li>`)}</ul></label>`)}</fieldset>`);
  // advanced: the settings as the server sent them (no secrets: those are only ever yes/no here)
  const rawCard = (s) => card("Raw settings", html`<p class="muted small" style="margin-top:0">What <span class="mono">/api/settings</span> returned, for scripts and bug reports.</p>
    <pre class="logbox" style="max-height:320px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere">${JSON.stringify(s, null, 2)}</pre>
    <button class="btn small" data-copy="${JSON.stringify(s, null, 2)}">Copy</button>`, null, "xp-advanced");
  const field = (label, inner, hint) => html`<label class="field-l">${label}${inner}${hint ? html`<span class="faint small" style="display:block;margin-top:4px">${hint}</span>` : ""}</label>`;
  function renderSettings() {
    const el = $("#set-body"); if (!el) return;
    const s = T.settings;
    if (!s) return setHTML(el, html`<div class="card"><div class="empty"><div class="spin"></div>Loading settings…</div></div>`);
    const theme = store.get("theme", "auto"), bg = s.background;
    const apiKeySecret = T.apiKeySecret;
    const appearance = window.NodeyardWindowAppearance ? window.NodeyardWindowAppearance.read() : { transparency: 45, allTransparent: false };
    const d = s.chat_defaults || {};
    const gateNets = s.gate ? (Array.isArray(s.gate.trusted) ? s.gate.trusted.join("\n") : "") : "127.0.0.0/8\n10.0.0.0/8\n172.16.0.0/12\n192.168.0.0/16\n100.64.0.0/10\n::1/128\nfc00::/7\nfd7a:115c:a1e0::/48";
    NY.freshHTML(el, html`${s.demo ? html`<div class="banner">Demo: changes here aren't saved anywhere.</div>` : ""}
      <div class="setsub" id="set-subtabs" role="tablist" aria-label="Settings sections"><button class="subtab" role="tab" data-st="tab-main">Main</button><button class="subtab" role="tab" data-st="tab-access">Appearance and system</button></div>
      ${xpCard(NY.xp ? NY.xp.mode() : "knowledgeable")}
      ${themeCard(theme)}
      ${card("Window appearance", html`<p class="muted small" style="margin-top:0">Saved in this browser and applied across the Nodeyard dashboard, Music and AI Galaxy.</p>
        ${field(html`Window transparency <b id="st-window-alpha-v">${appearance.transparency}%</b>`, html`<input type="range" id="st-window-alpha" min="0" max="85" step="5" value="${appearance.transparency}" class="range">`, "Choose the transparency level, then turn on the switch to apply it to every window.")}
        <label class="check"><input type="checkbox" id="st-all-windows-transparent" ${appearance.allTransparent ? raw("checked") : ""}> <span>All windows transparent</span></label>`)}
      ${card("Update", html`<p class="muted small" style="margin-top:0">Update nodeyard (the dashboard and its dependencies), <span class="mono">sc-pick</span>, the audio/download tools (ffmpeg, PulseAudio, yt-dlp) and PwnForge if it's installed here, then restart the dashboard on the new version. Runs on the server.</p>
        <button class="btn primary" data-st="update-all">Update everything</button>
        <span id="st-update-msg" class="small faint" style="margin-left:10px"></span>`)}
      ${card("AI chat defaults", html`
        <p class="muted small" style="margin-top:0">Saved on this server. New chats inherit these choices; each chat keeps its own settings after that.</p>
        <div class="xp-help xp-beginner"><svg class="icon"><use href="#i-help"/></svg><p>Creativity sets how adventurous the answers are: lower is more factual, higher is more varied. Reply length, context and compression use the recommended values.</p></div>
        ${field("System prompt", html`<textarea class="input" id="st-chat-system" rows="3" maxlength="12000" placeholder="e.g. You are a concise assistant.">${d.system || ""}</textarea>`)}
        <div class="row wrap" style="gap:18px;align-items:flex-end">
          ${field(html`Creativity <b id="st-chat-temp-v">${d.temperature == null ? 0.7 : d.temperature}</b>`, html`<input type="range" id="st-chat-temp" min="0" max="2" step="0.1" value="${d.temperature == null ? 0.7 : d.temperature}" class="range">`)}
          <span class="xp-expert">${field("Default reply length (tokens)", html`<span class="row" style="gap:10px"><input class="input" id="st-chat-max" type="number" min="16" max="65536" step="16" value="${d.max_tokens || 1024}" style="width:130px" ${d.max_tokens === 0 ? raw("disabled") : ""}>
            <span class="check"><input type="checkbox" id="st-chat-nolimit" ${d.max_tokens === 0 ? raw("checked") : ""}> <span>No limit</span></span></span>`)}</span></div>
        <div class="row wrap xp-expert" style="gap:18px;align-items:flex-end">
          <div>${field("Default model context length", html`<input class="input" id="st-chat-ctx" type="number" min="512" max="131072" step="512" value="${d.context_length || 8192}" style="width:150px" ${d.context_max ? raw("disabled") : ""}>`, "Used when you start a downloaded model. A running model keeps its current context until it is started again.")}
            <label class="check" style="margin-top:6px"><input type="checkbox" id="st-chat-ctxmax" data-st="ctxmax" ${d.context_max ? raw("checked") : ""}> <span>Max context — use the largest that fits free RAM, spread across the machines (ignores the number)</span></label></div>
          ${field("Context compression", html`<select class="select" id="st-chat-compress"><option value="auto" ${d.compress !== "off" ? raw("selected") : ""}>Automatic</option><option value="off" ${d.compress === "off" ? raw("selected") : ""}>Off</option></select>`)}
          ${field("Files", html`<select class="select" id="st-chat-files"><option value="ask" ${!d.files || d.files === "ask" ? raw("selected") : ""}>Only when I ask</option><option value="always" ${d.files === "always" ? raw("selected") : ""}>Always create files</option><option value="never" ${d.files === "never" ? raw("selected") : ""}>Never</option></select>`)}</div>
        <div class="row wrap" style="gap:14px;margin:8px 0">
          <label class="check"><input type="checkbox" id="st-chat-web" ${d.web ? raw("checked") : ""}> <span>Search the web first</span></label>
          <label class="check"><input type="checkbox" id="st-chat-skills" ${d.skills_auto !== false ? raw("checked") : ""}> <span>Choose AI skills automatically</span></label>
          <label class="check xp-expert"><input type="checkbox" id="st-chat-autofix" ${d.autofix ? raw("checked") : ""}> <span>Run and fix code automatically</span></label>
        </div>
        <button class="btn primary" data-st="chat-defaults">Save defaults</button>`)}
      <div class="grid g-2 mt">
      ${card("Sign-in", s.auth ? html`
        ${field("New password", html`<input class="input" type="password" id="st-pw1" autocomplete="new-password">`)}
        ${field("Type it again", html`<input class="input" type="password" id="st-pw2" autocomplete="new-password">`, (s.weak_password ? "Any length." : "6 characters at least.") + " Other browsers have to sign in again; this one stays signed in.")}
        <div class="row wrap" style="gap:8px"><button class="btn primary" data-st="pw-set">Change password</button><button class="btn" data-st="pw-random">Make a random one</button></div>
        ${T.newPassword ? html`<div class="cmd mt"><span class="mono">${T.newPassword}</span><button class="btn small" data-copy="${T.newPassword}">Copy</button></div><p class="small" style="color:var(--warn)">Write it down: it is only shown now (or later on the server: sudo nodeyard dashboard password --show).</p>` : ""}
        <label class="check mt"><input type="checkbox" data-st="weak" ${s.weak_password ? raw("checked") : ""}> <span>Allow any password, with no minimum length or strength</span></label>
        ${s.weak_password ? html`<p class="small" style="color:var(--warn);margin:6px 0 0">${s.public && s.public.dashboard ? html`<b>The dashboard is public</b>, so anyone on the internet can try to guess a short password (they get 5 tries per 5 minutes, and 30 for everyone together).` : "If you make the dashboard public, a short password can be guessed from the internet."}</p>` : ""}
        <div class="row wrap mt" style="gap:8px;align-items:center"><button class="btn danger" data-st="signout-all">Sign out everywhere</button><span class="muted small">${s.sessions} signed-in browser${s.sessions === 1 ? "" : "s"}</span></div>
        ${s.remembered ? html`<div class="mt" style="border-top:1px solid var(--line);padding-top:12px">
          <label class="check"><input type="checkbox" data-st="remember-toggle" ${s.remembered.enabled ? raw("checked") : ""}> <span>Stay signed in for about a month on your own network, so an update doesn't ask for the password again</span></label>
          ${s.remembered.enabled ? (s.remembered.devices.length ? html`
            <div class="faint small" style="margin:10px 0 6px">Remembered browsers. Each one's sign-in address and hardware (MAC) are logged so it's recognised without the password (never over public access):</div>
            <div style="display:flex;flex-direction:column;gap:6px">${s.remembered.devices.map((e) => html`<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">
              <span class="mono">${e.ip || "—"}</span>
              <span class="mono faint" title="Hardware address">${e.mac || "no MAC"}</span>
              <span class="muted small">last seen ${fmt.ago(e.last)} ago</span>
              <button class="btn small" data-st="remember-forget" data-id="${e.id}" style="margin-left:auto">Forget</button></div>`)}</div>
            <button class="btn small danger mt" data-st="remember-forget-all">Forget all & require the password</button>`
            : html`<p class="faint small" style="margin:8px 0 0">No browsers remembered yet — the next sign-in from your network will be.</p>`) : ""}
        </div>` : ""}`
        : empty("No sign-in", "This dashboard only answers on its own machine, so it has no password."))}
      ${card("Background", html`
        <div class="field-l">Built in</div>
        <div class="bg-grid">${(s.background_presets || Object.keys(PRESET_NAMES)).map((n) => raw('<button type="button" class="bg-swatch' + (bg && bg.kind === "preset" && bg.preset === n ? " on" : "") + '" data-st="bg-preset" data-name="' + n + '"><span class="bgp-' + n + '">' + (ANIMATED[n] ? '<i class="bg-play">▶ moves</i>' : "") + "</span>" + (PRESET_NAMES[n] || n) + "</button>"))}
          ${raw('<button type="button" class="bg-swatch none' + (!bg || bg.kind === "none" ? " on" : "") + '" data-st="bg-remove"><span></span>None</button>')}</div>
        <div class="field-l">Your pictures and videos</div>
        <div class="bg-grid">${(s.background_library || []).map((e) => raw('<div class="bg-item"><button type="button" class="bg-swatch' + (bg && bg.id === e.id ? " on" : "") + '" data-st="bg-pick" data-id="' + esc(e.id) + '" title="Use this' + (e.name ? ": " + esc(e.name) : "") + '"><span>' +
            (e.video ? '<video src="/api/background?id=' + esc(e.id) + '#t=0.5" muted playsinline preload="metadata"></video><i class="bg-play">▶</i>' : '<img src="/api/background?id=' + esc(e.id) + '" alt="" loading="lazy">') +
            "</span>" + esc(e.video ? "Video" : "Picture") + ' · ' + esc(fmt.bytes(e.size || 0, 0)) + '</button><button type="button" class="bg-del" data-st="bg-del" data-id="' + esc(e.id) + '" title="Delete it from the server" aria-label="Delete">×</button></div>'))}
          <label class="bg-swatch bg-add" for="st-bg-file" title="Upload a picture or video"><span>＋</span>Upload…</label></div>
        <input type="file" id="st-bg-file" accept="image/png,image/jpeg,image/webp,video/mp4,video/webm" hidden>
        <span class="faint small" style="display:block;margin:-2px 0 8px">PNG, JPEG or WebP up to 8 MB, or MP4 or WebM video up to 80 MB (plays silently on a loop). They stay here to pick again (up to 30, 1 GB in all), are stored on the server and only shown to signed-in browsers.</span>
        <span class="faint small" id="st-bg-progress"></span>
        ${bg && bg.kind !== "none" ? html`${field(html`Blur <span class="faint" id="st-blur-v">${bg.blur || 0}px</span>`, html`<input type="range" id="st-blur" min="0" max="40" value="${bg.blur || 0}" class="range">`)}
          ${field(html`Darken <span class="faint" id="st-dim-v">${bg.dim || 0}%</span>`, html`<input type="range" id="st-dim" min="0" max="95" value="${bg.dim || 0}" class="range">`, "Darker keeps text easy to read.")}` : ""}`)}
      ${card("One shared API key", html`
        <p class="muted small" style="margin-top:0">Use one key for Nodeyard AI, yardcode, the dashboard control API and every split model. The dashboard keeps the running model and this server key in sync. Ollama has no native API-key setting; requests to it go through this key-protected dashboard API. The dashboard sign-in password is separate.${s.gate ? " From your own networks (see Model gate) no API key is needed." : ""}</p>
        <div class="row wrap" style="gap:8px"><button class="btn" data-st="key-reveal">Reveal shared key</button><button class="btn" data-st="key-rotate">Generate a new shared key</button></div>
        <div id="st-key-shown"></div>
        ${field("Or set your own", html`<input class="input mono" id="st-key" placeholder="at least 16 characters" spellcheck="false" autocomplete="off">`)}
        <button class="btn" data-st="key-set">Set the shared key</button>
        ${s.split ? html`<div class="row wrap" style="gap:8px;margin-top:12px"><button class="btn" data-st="key-adopt">Use the running model's key everywhere</button></div>
          <p class="faint small">If your current key works with the model, this makes it the shared key for the dashboard API and yardcode too. The model stays on that key.</p>` : ""}
        <p class="faint small">Changing it restarts the model's front end (about a minute). Update Nodeyard AI and yardcode to use the new shared key.</p>`)}
      ${T.apikeys ? apiKeysCard(T.apikeys, apiKeySecret) : ""}
      ${card("Kubernetes", html`
        <p class="muted small" style="margin-top:0">Restart k3s and every nodeyard service on every machine: workers one at a time, then the control node. Running containers keep running; the cluster is out of reach for a minute or two. Machines that are completely offline are skipped. Use it when nodes act stuck, or after an update that didn't take.</p>
        <button class="btn danger" data-st="k8s-restart">Restart Kubernetes…</button>
        <p class="muted small">For a complete machine restart, workers are drained and rebooted one at a time, then the control server. This interrupts workloads and takes the whole cluster offline briefly.</p>
        <button class="btn danger" data-st="k8s-reboot">Reboot every machine…</button>
        <p class="faint small">Takes a few minutes. Only works from your own network or Tailscale.</p>`, null, "xp-expert")}
      ${card("Hugging Face", html`
        <p class="muted small" style="margin-top:0">Only needed for models you have to accept terms for. ${s.hf_token ? chip("token set", "good") : chip("no token")}</p>
        ${field("Access token", html`<input class="input mono" id="st-hf" placeholder="hf_…" spellcheck="false" autocomplete="off">`, raw('Make one at <a href="https://huggingface.co/settings/tokens" target="_blank" rel="noopener noreferrer">huggingface.co/settings/tokens</a> (read access is enough).'))}
        <div class="row wrap" style="gap:8px"><button class="btn primary" data-st="hf-set">Save token</button>${s.hf_token ? html`<button class="btn danger" data-st="hf-remove">Remove</button>` : ""}</div>`)}
      ${card("Dashboard service", html`
        ${field("Listen on", html`<input class="input mono" id="st-listen" value="${s.listen}" spellcheck="false">`, "auto (this machine + Tailscale), local, tailscale, all, or IP addresses with commas.")}
        <div class="row wrap" style="gap:12px"><div class="grow">${field("Port", html`<input class="input" type="number" id="st-port" min="1024" max="65535" value="${s.port}">`)}</div>
          <div class="grow">${field("Refresh every (seconds)", html`<input class="input" type="number" id="st-int" min="1" max="300" value="${Math.round(s.interval)}">`)}</div></div>
        <button class="btn primary" data-st="svc-apply">Apply and restart</button>
        <p class="faint small">The dashboard restarts (a few seconds) and the page reconnects by itself. Careful: “local” means only the server itself can open it.</p>`, null, "xp-expert")}
      ${card("Model gate", html`
        <p class="muted small" style="margin-top:0">${s.gate ? html`${chip("on", "good")} Requests from these networks need no API key; everywhere else still does.` : html`${chip("off")} The server API key is needed from everywhere.`}</p>
        ${field("No key needed from (one network per line)", html`<textarea class="input mono" id="st-gate" rows="6" spellcheck="false">${gateNets}</textarea>`)}
        <div class="row wrap" style="gap:8px"><button class="btn primary" data-st="gate-apply" ${s.split ? "" : raw("disabled")}>${s.gate ? "Update the gate" : "Turn the gate on"}</button>${s.gate ? html`<button class="btn danger" data-st="gate-remove">Turn it off</button>` : ""}</div>
        ${s.split ? "" : html`<p class="faint small">Run a split model first.</p>`}`, null, "xp-expert")}
      ${card("Secure address (https)", httpsCard(s.https))}
      ${card("Public access", publicCard(s.public))}
      ${card("Node agents", html`
        <p class="muted small" style="margin-top:0">${s.agents ? chip("installed", "good") : chip("not installed")} A small read-only helper on every node: processes, CPU clocks, temperatures and memory detail.</p>
        <div class="row wrap" style="gap:8px">${s.agents ? html`<button class="btn" data-st="agent-install">Reinstall</button><button class="btn danger" data-st="agent-remove">Remove</button>` : html`<button class="btn primary" data-st="agent-install">Install</button>`}</div>`, null, "xp-expert")}
      ${card("Disk limits", html`
        <p class="muted small" style="margin-top:0">How full nodeyard may let a node's disk get with models, weight caches and Ollama. Empty = no limit.</p>
        ${(Array.isArray(s.nodes) ? s.nodes : []).map((n) => html`<div class="row" style="gap:8px;margin:6px 0"><span class="grow">${n.name}</span><input class="input" style="width:90px" type="number" min="1" placeholder="none" data-limit="${n.name}" value="${n.disk_limit || ""}"><span class="muted small">GiB</span><button class="btn small" data-st="limit-set" data-node="${n.name}">Set</button></div>`)}`, null, "xp-expert")}
      ${card("Cluster name", html`
        ${field("Name", html`<input class="input" id="st-name" value="${s.cluster_name}" placeholder="homelab" spellcheck="false">`, "Lowercase letters, digits and dashes. Shown in the sidebar after the dashboard restarts.")}
        <button class="btn" data-st="name-set">Save</button>`)}
      ${rawCard(s)}
      </div>`);
    applySettingsTab();
    // keep keyboard focus on the level just picked (the page redraws for the new level)
    if (Date.now() - (T.xpFocus || 0) < 3000) { const r = el.querySelector('input[name="xp-level"]:checked'); if (r) r.focus(); }
  }
  // Split the settings into Main (what most people need regularly) and Accessibility (appearance +
  // advanced/less-used options). Cards are tagged by their title, so no card content is duplicated.
  function apiKeysCard(data, secret) {
    if (data.locked) return card("API keys", html`
      <p class="muted small" style="margin-top:0">${data.count ? data.count + " named key" + (data.count === 1 ? "" : "s") + "." : "No named keys yet."} Type the dashboard password to see the keys, their usage and permissions, or to change them.</p>
      <div class="row wrap" style="gap:8px;align-items:flex-end">
        ${field("Dashboard password", html`<input class="input" id="st-api-pw" type="password" autocomplete="current-password" style="width:240px">`)}
        <button class="btn primary" data-st="api-unlock">Unlock</button></div>`);
    const keys = data.keys || [], perms = data.perms || [];
    const editing = keys.find((k) => k.id === T.apiKeyEditId) || null;
    const models = [...new Set([...(data.models || []), ...(editing && Array.isArray(editing.models) ? editing.models : [])])];   // keep allowed models that aren't downloaded now
    const modelSet = new Set(editing && Array.isArray(editing.models) ? editing.models : []);
    const allModels = !editing || !modelSet.size;
    const keyCount = (n) => Math.max(0, Number(n) || 0).toLocaleString();
    const usageTokens = (u) => keyCount(((u && u.prompt_tokens) || 0) + ((u && u.completion_tokens) || 0));
    const limitText = (n, unit) => Number(n) > 0 ? keyCount(n) + unit : "no limit";
    const pad = (n) => String(n).padStart(2, "0");
    // A key's end date: the last second of a day, as the day (local time) for the date box and the table.
    const endDay = (t) => { const d = new Date(Number(t) * 1000); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
    const permBox = (p) => html`<label class="check"><input type="checkbox" data-api-perm="${p.id}" ${selectedPerms[p.id] ? raw("checked") : ""}> <span>${p.label}<span class="faint small" style="display:block">${p.help}</span></span></label>`;
    const selectedPerms = editing ? editing.perms || {} : { chat: true, list: true };
    const keyRows = keys.length ? keys.map((k) => {
      const usage = k.usage || {}, today = usage.today || {}, total = usage.total || {};
      const enabledPerms = perms.filter((p) => k.perms && k.perms[p.id]);
      const modelsText = Array.isArray(k.models) && k.models.length ? k.models.join(", ") : "All models";
      const lastUsed = Number(k.last_used) > 0 ? fmt.ago(k.last_used) + " ago" : "never";
      const shown = T.apiKeyShown[k.id];
      return html`<tr>
        <td><b>${k.name}</b></td><td class="mono">${shown ? html`<span class="copy" data-copy="${shown}" title="Click to copy" style="word-break:break-all">${shown}</span>` : k.prefix + "…"}</td><td>${k.disabled ? chip("off") : k.expired ? chip("ended", "bad") : chip("on", "good")}${Number(k.expires) > 0 ? html`<div class="faint small" style="margin-top:3px">${k.expired ? "ended" : "ends"} ${endDay(k.expires)}</div>` : ""}</td>
        <td class="wrap">${modelsText}</td>
        <td class="wrap">${enabledPerms.length ? html`<div class="row wrap" style="gap:4px">${enabledPerms.map((p) => chip(p.label))}</div>` : chip("none")}</td>
        <td class="wrap">RPM ${limitText(k.limits && k.limits.rpm, "/min")}<br>Requests ${limitText(k.limits && k.limits.rpd, "/day")}<br>Tokens ${limitText(k.limits && k.limits.tpd, "/day")}<br>Reply ${limitText(k.limits && k.limits.reply, " tokens")}</td>
        <td>${keyCount(today.requests)} requests<br>${usageTokens(today)} tokens</td><td>${keyCount(total.requests)} requests<br>${usageTokens(total)} tokens</td>
        <td>${lastUsed}</td><td><div class="row wrap" style="gap:5px">
          <button class="btn small" data-st="${shown ? "api-hide" : "api-reveal"}" data-id="${k.id}" ${!shown && !k.revealable ? raw('title="Made before full keys were kept: use New secret"') : ""}>${shown ? "Hide key" : "Show key"}</button>
          <button class="btn small" data-st="api-roll" data-id="${k.id}">New secret</button>
          <button class="btn small" data-st="api-edit" data-id="${k.id}">Edit</button>
          <button class="btn small" data-st="api-toggle" data-id="${k.id}">${k.disabled ? "Turn on" : "Turn off"}</button>
          <button class="btn small" data-st="api-reset" data-id="${k.id}">Reset usage</button>
          <button class="btn small danger" data-st="api-delete" data-id="${k.id}">Delete</button>
        </div></td>
      </tr>`;
    }) : [];
    return card("API keys", html`
      <div class="row wrap" style="gap:8px;align-items:center;margin-bottom:6px"><p class="muted small" style="margin:0;flex:1">The shared key above has full access; named keys only reach the control API (/api/v1) and, with "Sign in to the app", the iPhone app: only what you allow.</p>
        <button class="btn small" data-st="api-lock">Lock</button></div>
      ${data.server && data.server.usage ? html`<p class="small" style="margin:0 0 8px">Shared key usage: today ${keyCount((data.server.usage.today || {}).requests)} requests, ${usageTokens(data.server.usage.today)} tokens · total ${keyCount((data.server.usage.total || {}).requests)} requests, ${usageTokens(data.server.usage.total)} tokens</p>` : ""}
      ${keys.length ? html`<div class="tablewrap"><table class="tbl"><thead><tr><th>Name</th><th>Key</th><th>Status</th><th>Models</th><th>Permissions</th><th>Limits</th><th>Usage today</th><th>Total</th><th>Last used</th><th></th></tr></thead><tbody>${keyRows}</tbody></table></div>` : html`<p class="faint small">No named keys yet.</p>`}
      ${secret ? html`<div class="cmd mt" style="padding-right:72px"><span class="mono">${secret}</span><button class="btn small" data-copy="${secret}">Copy</button></div><p class="small row wrap" style="color:var(--warn);gap:8px;align-items:center">Copy it now: it is never shown again. <button class="btn small" data-st="api-secret-done">I've copied it</button></p>` : ""}
      <div class="mt" style="border-top:1px solid var(--line);padding-top:12px">
        <h4 style="margin:0 0 6px">${editing ? "Edit key" : "New key"}</h4>
        ${field("Name", html`<input class="input" id="st-api-name" maxlength="60" value="${editing ? editing.name : ""}" placeholder="e.g. Laptop" autocomplete="off">`)}
        <div class="field-l">Models</div>
        <div class="checklist">
          <label class="check"><input type="checkbox" data-st="api-all-models" ${allModels ? raw("checked") : ""}> <span>All models</span></label>
          ${models.map((id) => html`<label class="check"><input type="checkbox" data-st="api-model" data-model="${id}" ${modelSet.has(id) ? raw("checked") : ""} ${allModels ? raw("disabled") : ""}> <span>${id}</span></label>`)}
        </div>
        <div class="field-l">Permissions</div>
        <div style="display:flex;flex-direction:column;gap:7px">${perms.filter((p) => !p.app).map(permBox)}</div>
        ${perms.some((p) => p.app) ? html`<div class="field-l">iPhone app <span class="faint">(sign in with the server address and this key)</span></div>
        <div style="display:flex;flex-direction:column;gap:7px">${perms.filter((p) => p.app).map(permBox)}</div>` : ""}
        <div class="field-l">Usage limits <span class="faint">(0 = no limit)</span></div>
        <div class="row wrap" style="gap:12px;align-items:flex-end">
          ${field("Requests per minute", html`<input class="input" id="st-api-rpm" type="number" min="0" step="1" value="${editing && editing.limits ? editing.limits.rpm || 0 : 0}" style="width:150px">`)}
          ${field("Requests per day", html`<input class="input" id="st-api-rpd" type="number" min="0" step="1" value="${editing && editing.limits ? editing.limits.rpd || 0 : 0}" style="width:150px">`)}
          ${field("Tokens per day", html`<input class="input" id="st-api-tpd" type="number" min="0" step="1" value="${editing && editing.limits ? editing.limits.tpd || 0 : 0}" style="width:150px">`)}
          ${field("Longest reply (tokens)", html`<input class="input" id="st-api-reply" type="number" min="0" step="1" value="${editing && editing.limits ? editing.limits.reply || 0 : 0}" style="width:150px">`)}
          ${field("Ends on (empty = never)", html`<input class="input" id="st-api-expires" type="date" value="${editing && Number(editing.expires) > 0 ? endDay(editing.expires) : ""}" style="width:170px">`)}</div>
        <div class="row wrap" style="gap:8px"><button class="btn primary" data-st="api-save">${editing ? "Save changes" : "Create key"}</button>${editing ? html`<button class="btn" data-st="api-cancel">Cancel</button>` : ""}</div>
      </div>`);
  }
  function setAPIKeyEntry(entry) {
    if (!T.apikeys || !entry) return;
    const keys = T.apikeys.keys || [], at = keys.findIndex((k) => k.id === entry.id);
    if (at < 0) keys.push(entry); else keys[at] = entry;
    T.apikeys.keys = keys;
  }
  const SETTINGS_MAIN = new Set(["Experience level", "Update", "AI chat defaults", "Sign-in", "One shared API key", "API keys", "Kubernetes", "Public access"]);
  const SETTINGS_ACCESS = new Set(["Themes", "Window appearance", "Background", "Hugging Face", "Dashboard service", "Model gate", "Secure address (https)", "Node agents", "Disk limits", "Cluster name", "Raw settings"]);
  function settingsGroupOf(title) {
    if (SETTINGS_MAIN.has(title)) return "main";
    if (SETTINGS_ACCESS.has(title)) return "accessibility";
    for (const t of SETTINGS_MAIN) if (title.startsWith(t)) return "main";
    for (const t of SETTINGS_ACCESS) if (title.startsWith(t)) return "accessibility";
    return null;   // unknown card: always show, never hide it
  }
  function applySettingsTab() {
    const el = $("#set-body"); if (!el) return;
    const tab = T.settingsTab === "accessibility" ? "accessibility" : "main";
    el.querySelectorAll(":scope > section.card, :scope > .grid > section.card").forEach((c) => {
      const h = c.querySelector("h3"); if (!h) return;
      const g = settingsGroupOf((h.textContent || "").trim());
      if (g) c.style.display = g === tab ? "" : "none";
    });
    const bar = $("#set-subtabs");
    if (bar) bar.querySelectorAll(".subtab").forEach((b) => { const on = (b.dataset.st === "tab-access") === (tab === "accessibility"); b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false"); });
  }
  function httpsCard(h) {
    h = h || {};
    const here = location.protocol === "https:";
    return html`<p class="muted small" style="margin-top:0">An <b>https://</b> address for this dashboard that only devices on your tailnet can open, with a real certificate (Tailscale Serve). Browsers only allow the microphone, so <b>voice chat</b>, on https:// pages.</p>
      ${h.url ? html`<div class="row wrap" style="gap:8px;align-items:center">${chip("on", "good")}<a class="chip btnlike mono" href="${h.url}">${h.url}</a><span class="grow"></span>
          ${here ? "" : html`<a class="btn small primary" href="${h.url}">Open it</a>`}<button class="btn small danger" data-st="https-off">Turn off</button></div>`
        : h.tailscale === false ? html`<p class="small" style="color:var(--warn)">Tailscale isn't installed on this server.</p>`
        : html`<div class="row wrap" style="gap:8px;align-items:center">${chip("off")}<span class="grow"></span><button class="btn small primary" data-st="https-on">Turn on</button></div>
          <p class="faint small">If it fails, turn on <b>MagicDNS</b> and <b>HTTPS Certificates</b> for your tailnet at login.tailscale.com/admin/dns, then try again.</p>`}`;
  }
  function publicCard(p) {
    if (!p || !p.available) return html`<p class="muted small" style="margin-top:0">Reach the dashboard and model API from anywhere on the internet, without Tailscale on that device (Tailscale Funnel).</p>
      <p class="small" style="color:var(--warn)">Tailscale isn't connected on this server, so this isn't available.</p>`;
    const row = (label, url, what, need) => html`<div class="row wrap" style="gap:8px;margin:8px 0;align-items:center"><b style="min-width:92px">${label}</b>
      ${url ? html`${chip("public", "warn")}<span class="chip btnlike mono" data-copy="${url}">${url}</span><span class="grow"></span><button class="btn small danger" data-st="public-off" data-what="${what}">Turn off</button>`
        : html`${chip("private")}<span class="grow"></span><button class="btn small" data-st="public-on" data-what="${what}">Make public</button>`}</div>
      ${url ? html`<div class="faint small" style="margin:-4px 0 8px 100px">${need}</div>` : ""}`;
    return html`<p class="muted small" style="margin-top:0">Reach these from anywhere on the internet (a phone on mobile data, a work laptop), with no Tailscale needed there. Through Tailscale Funnel, with a real HTTPS certificate.</p>
      ${row("Dashboard", p.dashboard, "dashboard", "Asks for the dashboard password. Wrong passwords from the internet can't lock you out at home.")}
      ${row("Model API", p.api, "api", "Every request from the internet needs the server API key, even if your own network doesn't.")}
      ${portRow(p.ports || {}, !!p.dashboard)}
      <p class="faint small">Anyone can find a public address, so use a strong dashboard password (Sign-in → Make a random one). Turning the dashboard on needs one.</p>`;
  }
  function portRow(ports, dashPublic) {
    const pick = (id, cur) => html`<select id="${id}">${[443, 8443, 10000].map((n) => html`<option value="${n}" ${String(n) === String(cur) ? raw("selected") : ""}>${n}</option>`)}</select>`;
    // the dashboard's own public port only matters while the dashboard is public
    return html`<div class="row wrap" style="gap:8px;margin:12px 0 4px;align-items:center"><b style="min-width:92px">Ports</b>
        <label class="small">Model API ${pick("st-port-api", ports.api || 10000)}</label>
        ${dashPublic ? html`<label class="small">Dashboard ${pick("st-port-dash", ports.dashboard || 8443)}</label>` : ""}
        <span class="grow"></span><button class="btn small" data-st="public-port" data-dash="${ports.dashboard || 8443}">Save ports</button></div>
      <div class="faint small" style="margin:0 0 8px 100px">Funnel allows 443, 8443 and 10000. School and work Wi-Fi often only lets 443 out. The model API on 443 shares it with this dashboard's tailnet address, which stays at https://${location.hostname}/.</div>`;
  }
  V.settings = {
    build() { NY.freshHTML($("#view"), html`<div id="set-body"></div>`); renderSettings(); loadSettings().then(renderSettings); },
    update() { },
  };

  async function post(url, body) {
    try { const r = await postJSON(url, body || {}); if (!r.ok) toast(r.error || "That didn't work."); return r; }
    catch (e) { toast(e.message || "Couldn't reach the dashboard server."); return { ok: false }; }
  }
  const readFile = (file) => new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(fr.result); fr.onerror = reject; fr.readAsDataURL(file); });

  // Experience level: apply it here at once (the page redraws), then save it on the server.
  document.addEventListener("change", async (e) => {
    const t = e.target; if (!t || t.name !== "xp-level" || !NY.xp) return;
    const mode = t.value, label = (XP_LEVELS.find((x) => x[0] === mode) || [mode, mode])[1];
    T.xpFocus = Date.now(); T.xpSaving = (T.xpSaving || 0) + 1;
    NY.xp.set(mode);
    try {
      const r = await post("/api/settings/experience", { mode });
      if (r.ok) { if (T.settings) T.settings.experience = r.experience; toast("Experience level: " + label + "."); }
    } finally { T.xpSaving -= 1; }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target && e.target.id === "st-api-pw") { e.preventDefault(); const b = $("[data-st='api-unlock']"); if (b) b.click(); } });
  document.addEventListener("click", async (e) => {
    const el = e.target.closest("[data-st]"); if (!el) return;
    const a = el.dataset.st, s = T.settings;
    if (a === "tab-main" || a === "tab-access") { T.settingsTab = a === "tab-access" ? "accessibility" : "main"; applySettingsTab(); return; }
    if (a === "update-all") {
      if (!confirm("Update nodeyard, sc-pick and the audio/download tools, then restart the dashboard?")) return;
      const msg = $("#st-update-msg"); if (msg) msg.textContent = "Starting…";
      const r = await post("/api/update/run", {}); if (msg) msg.textContent = r.ok ? (r.message || "Update started.") : (r.error || "Couldn't start.");
    }
    else if (a === "doc-run") loadDoctor(true);
    else if (a === "doc-fix") startJob("doctor-fix", { only: el.dataset.id }, () => loadDoctor(true));
    else if (a === "doc-fix-all") startJob("doctor-fix", {}, () => loadDoctor(true));
    else if (a === "theme") { setTheme(el.dataset.theme); renderSettings(); }
    else if (a === "ctxmax") { const n = $("#st-chat-ctx"); if (n) n.disabled = el.checked; }   // lock the number live when Max context is on
    else if (a === "api-unlock") {
      const pw = $("#st-api-pw"); if (!pw) return;
      const r = await post("/api/apikeys/unlock", { password: pw.value });
      if (r.ok) {
        clearTimeout(T.apiRelock);
        T.apiRelock = setTimeout(async () => { T.apiKeyShown = {}; T.apiKeySecret = ""; await loadSettings(); renderSettings(); }, (r.unlocked_for || 600) * 1000 + 500);
        await loadSettings(); renderSettings();
      } else { pw.value = ""; pw.focus(); }
    }
    else if (a === "api-lock") { await post("/api/apikeys/lock", {}); clearTimeout(T.apiRelock); T.apiKeyShown = {}; T.apiKeySecret = ""; T.apiKeyEditId = null; await loadSettings(); renderSettings(); }
    else if (a === "api-reveal") { const r = await post("/api/apikeys/reveal", { id: el.dataset.id }); if (r.ok && r.key) { T.apiKeyShown[el.dataset.id] = r.key; renderSettings(); } else if (r.locked) { await loadSettings(); renderSettings(); } }
    else if (a === "api-hide") { delete T.apiKeyShown[el.dataset.id]; renderSettings(); }
    else if (a === "api-roll") {
      if (!window.confirm("Make a new secret for this key? Apps using the old one will stop working until you give them the new one.")) return;
      const r = await post("/api/apikeys/roll", { id: el.dataset.id });
      if (r.ok && r.entry) { setAPIKeyEntry(r.entry); T.apiKeyShown[el.dataset.id] = r.key; toast("New secret made."); renderSettings(); }
    }
    else if (a === "api-edit") { T.apiKeyEditId = el.dataset.id; renderSettings(); }
    else if (a === "api-cancel") { T.apiKeyEditId = null; renderSettings(); }
    else if (a === "api-secret-done") { T.apiKeySecret = ""; renderSettings(); }
    else if (a === "api-save") {
      const allModels = $("[data-st='api-all-models']").checked;
      const body = {
        name: $("#st-api-name").value.trim(),
        models: allModels ? [] : $$('[data-st="api-model"]:checked').map((box) => box.dataset.model),
        perms: Object.fromEntries($$('[data-api-perm]').map((box) => [box.dataset.apiPerm, box.checked])),
        limits: { rpm: Math.max(0, +$("#st-api-rpm").value || 0), rpd: Math.max(0, +$("#st-api-rpd").value || 0), tpd: Math.max(0, +$("#st-api-tpd").value || 0), reply: Math.max(0, +$("#st-api-reply").value || 0) },
        expires: $("#st-api-expires").value || 0,   // "YYYY-MM-DD": the key stops at the end of that day
      };
      const editing = T.apiKeyEditId;
      const r = editing ? await post("/api/apikeys/update", { id: editing, ...body }) : await post("/api/apikeys/create", body);
      if (r.ok && r.entry) {
        setAPIKeyEntry(r.entry);
        T.apiKeyEditId = null;
        if (!editing) T.apiKeySecret = r.key || "";
        toast(editing ? "API key saved." : "API key created.");
        renderSettings();
      }
    } else if (a === "api-toggle") {
      const key = T.apikeys && T.apikeys.keys.find((k) => k.id === el.dataset.id);
      if (!key) return;
      const r = await post("/api/apikeys/update", { id: key.id, disabled: !key.disabled });
      if (r.ok && r.entry) { setAPIKeyEntry(r.entry); renderSettings(); }
    } else if (a === "api-reset") {
      if (!window.confirm("Reset usage for this API key?")) return;
      const r = await post("/api/apikeys/reset-usage", { id: el.dataset.id });
      if (r.ok && r.entry) { setAPIKeyEntry(r.entry); renderSettings(); }
    } else if (a === "api-delete") {
      if (!window.confirm("Delete this API key? Apps using it will stop working.")) return;
      const r = await post("/api/apikeys/delete", { id: el.dataset.id });
      if (r.ok && T.apikeys) {
        T.apikeys.keys = T.apikeys.keys.filter((k) => k.id !== el.dataset.id);
        if (T.apiKeyEditId === el.dataset.id) T.apiKeyEditId = null;
        renderSettings();
      }
    }
    else if (a === "chat-defaults") {
      const noLimit = $("#st-chat-nolimit").checked;
      const defaults = {
        system: $("#st-chat-system").value, temperature: +$("#st-chat-temp").value,
        max_tokens: noLimit ? 0 : +$("#st-chat-max").value,
        compress: $("#st-chat-compress").value, files: $("#st-chat-files").value,
        context_length: +$("#st-chat-ctx").value, context_max: $("#st-chat-ctxmax").checked,
        web: $("#st-chat-web").checked, skills_auto: $("#st-chat-skills").checked,
        autofix: $("#st-chat-autofix").checked,
      };
      const r = await post("/api/settings/chat-defaults", { defaults });
      // bump loadSeq so a settings fetch still in flight (e.g. from opening the page) can't overwrite this save
      if (r.ok) { loadSeq++; T.settings.chat_defaults = r.chat_defaults; store.set("ai.chatDefaults", JSON.stringify(r.chat_defaults)); toast("AI chat defaults saved for new chats."); renderSettings(); }
    }
    else if (a === "pw-set") {
      const r = await post("/api/settings/password", { password: $("#st-pw1").value, again: $("#st-pw2").value });
      if (r.ok) { T.newPassword = ""; toast("Password changed. Other browsers have to sign in again."); loadSettings().then(renderSettings); }
    } else if (a === "pw-random") {
      const r = await post("/api/settings/password", { random: true });
      if (r.ok) { T.newPassword = r.password; renderSettings(); }
    } else if (a === "weak") {
      const on = el.checked;
      if (on && !window.confirm("Allow any dashboard password, however short?\n\nOnce the dashboard is public, a weak password can be guessed from the internet.")) { el.checked = false; return; }
      const r = await post("/api/settings/weak-password", { on });
      if (r.ok) loadSettings().then(renderSettings); else el.checked = !on;
    } else if (a === "signout-all") {
      const r = await post("/api/settings/signout-all");
      if (r.ok) location.href = "/login";
    } else if (a === "remember-toggle") {
      const on = el.checked;
      const r = await post("/api/settings/remember", { on });
      if (r.ok) { T.settings.remembered = r.remembered; renderSettings(); } else el.checked = !on;
    } else if (a === "remember-forget") {
      const r = await post("/api/settings/remember-forget", { id: el.dataset.id });
      if (r.ok) { T.settings.remembered = r.remembered; renderSettings(); }
    } else if (a === "remember-forget-all") {
      if (!window.confirm("Forget every remembered browser?\n\nEach one has to enter the dashboard password next time.")) return;
      const r = await post("/api/settings/remember-forget", { all: true });
      if (r.ok) { T.settings.remembered = r.remembered; renderSettings(); }
    } else if (a === "key-reveal") {
      const r = await post("/api/ai/reveal-key");
      if (r.ok) setHTML($("#st-key-shown"), html`<div class="cmd mt"><span class="mono">${r.key}</span><button class="btn small" data-copy="${r.key}">Copy</button></div>`);
    } else if (a === "key-rotate") startJob("key-rotate", {}, () => setHTML($("#st-key-shown"), ""));
    else if (a === "key-set") { const r = await post("/api/settings/model-key", { key: $("#st-key").value }); if (r.ok) { $("#st-key").value = ""; toast("New key saved; the model restarts with it."); } }
    else if (a === "key-adopt") {
      if (!window.confirm("Use the running model's current API key as the server-wide key?\n\nThe model won't restart or change keys. Yardcode and the dashboard control API will use this key too.")) return;
      const r = await post("/api/settings/adopt-model-key", {});
      if (r.ok) { toast("The server key now matches the running model. Keep using your current key in yardcode."); loadSettings().then(renderSettings); }
    }
    else if (a === "k8s-restart") {
      if (!window.confirm("Restart k3s and every nodeyard service on every node?\n\nWorkers restart one at a time, then the control node. Containers keep running, but the cluster is unreachable for a minute or two. Machines that are completely offline are skipped.")) return;
      startJob("restart-cluster", {}, () => U.load(true));
    } else if (a === "k8s-reboot") {
      if (!window.confirm("Fully reboot every machine in the Kubernetes cluster?\n\nWorkers are drained and rebooted one at a time; the control server reboots last. Every workload will be interrupted, and the dashboard will go offline briefly.")) return;
      startJob("reboot-cluster", {}, () => U.load(true));
    } else if (a === "hf-set") { const r = await post("/api/settings/hf-token", { token: $("#st-hf").value }); if (r.ok) { toast("Token saved."); loadSettings().then(renderSettings); } }
    else if (a === "hf-remove") { const r = await post("/api/settings/hf-token", { remove: true }); if (r.ok) loadSettings().then(renderSettings); }
    else if (a === "svc-apply") {
      const port = +$("#st-port").value, body = { listen: $("#st-listen").value, port, interval: +$("#st-int").value };
      const r = await post("/api/settings/service", body);
      if (r.ok && r.restarting) {
        toast("Restarting the dashboard…");
        if (port !== +location.port) setTimeout(() => { location.href = location.protocol + "//" + location.hostname + ":" + port + "/#settings"; }, 6000);
      } else if (r.ok) toast("Saved (demo).");
    } else if (a === "gate-apply") {
      const nets = $("#st-gate").value.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
      startJob("gate-install", { trusted: nets }, () => { U.load(true); loadSettings().then(renderSettings); });
    } else if (a === "gate-remove") startJob("gate-remove", {}, () => { U.load(true); loadSettings().then(renderSettings); });
    else if (a === "agent-install" || a === "agent-remove") startJob(a, {}, () => loadSettings().then(renderSettings));
    else if (a === "limit-set") { const v = ($('[data-limit="' + el.dataset.node + '"]') || {}).value; startJob("disk-limit", { node: el.dataset.node, gib: v ? String(v) : "off" }, () => { U.load(true); loadSettings().then(renderSettings); }); }
    else if (a === "public-on") {
      const what = el.dataset.what, label = what === "api" ? "the model API" : "the dashboard";
      const ok = window.confirm("Make " + label + " reachable from anywhere on the internet?\n\n" + (what === "api" ? "Every request from the internet must carry the server API key." : "Anyone who finds the address sees the sign-in page; the password protects it.") + "\n\nYou can turn it off again here.");
      if (ok) startJob("public-on", { what }, async () => { await post("/api/settings/public-refresh"); loadSettings().then(renderSettings); });
    } else if (a === "https-on" || a === "https-off") {
      startJob(a, {}, async () => { await post("/api/settings/public-refresh"); await loadSettings(); renderSettings();
        const u = T.settings && T.settings.https && T.settings.https.url;
        if (a === "https-on" && u) toast("The secure address is ready: " + u);
      });
    } else if (a === "public-port") {
      const api = $("#st-port-api").value, pickDash = $("#st-port-dash");
      let dashboard = pickDash ? pickDash.value : String(el.dataset.dash || 8443);
      if (api === dashboard) {
        if (pickDash) { toast("The model API and the dashboard need different ports."); return; }
        dashboard = ["8443", "10000", "443"].find((n) => n !== api);   // not public: just keep it out of the way
      }
      // Only a public dashboard on 443 takes this page's tailnet https:// port (it moves to 9443).
      const moving = !!pickDash && location.protocol === "https:" && !location.port && dashboard === "443";
      if (moving && !window.confirm("The public dashboard takes port 443, so this tailnet address moves to port 9443:\n\n" + location.hostname + ":9443\n\nThe page goes there when it's done.")) return;
      const go = () => { location.href = "https://" + location.hostname + ":9443" + location.pathname + location.hash; };
      const started = await startJob("public-port", { api, dashboard }, async (job) => {
        if (moving && job && job.status === "ok") return go();
        await post("/api/settings/public-refresh"); loadSettings().then(renderSettings);
      });
      if (started && moving) setTimeout(go, 25000);
    } else if (a === "public-off") startJob("public-off", { what: el.dataset.what }, async () => { await post("/api/settings/public-refresh"); loadSettings().then(renderSettings); });
    else if (a === "name-set") startJob("cluster-name", { name: $("#st-name").value.trim() });
    else if (a === "bg-remove") { const r = await post("/api/settings/background-remove"); if (r.ok) { applyBackground(null); loadSettings().then(renderSettings); } }
    else if (a === "bg-pick") { const r = await post("/api/settings/background-pick", { id: el.dataset.id }); if (r.ok) { applyBackground(r.background); loadSettings().then(renderSettings); } }
    else if (a === "bg-del") {
      if (!confirm("Delete this from the server? It can't be picked again afterwards.")) return;
      const r = await post("/api/settings/background-delete", { id: el.dataset.id }); if (r.ok) { applyBackground(r.background); loadSettings().then(renderSettings); }
    }
    else if (a === "bg-preset") { const r = await post("/api/settings/background-preset", { name: el.dataset.name }); if (r.ok) { applyBackground(r.background); loadSettings().then(renderSettings); } }
    void s;
  });
  document.addEventListener("change", async (e) => {
    const action = e.target.closest && e.target.closest("[data-st]");
    if (action && action.dataset.st === "api-all-models") {
      $$('[data-st="api-model"]').forEach((box) => { box.checked = false; box.disabled = action.checked; });
      return;
    }
    if (action && action.dataset.st === "api-model") {
      const all = $("[data-st='api-all-models']");
      if (action.checked) all.checked = false;
      else if (!$('[data-st="api-model"]:checked')) all.checked = true;
      $$('[data-st="api-model"]').forEach((box) => { box.disabled = all.checked; });
      return;
    }
    if (e.target.id === "st-chat-nolimit") { $("#st-chat-max").disabled = e.target.checked; return; }
    if (e.target.id === "st-all-windows-transparent") {
      if (window.NodeyardWindowAppearance) window.NodeyardWindowAppearance.setAllTransparent(e.target.checked);
      return;
    }
    if (e.target.id !== "st-bg-file") return;
    const f = e.target.files && e.target.files[0]; if (!f) return;
    const video = /^video\/(mp4|webm)$/.test(f.type);
    if (!video && !/^image\/(png|jpeg|webp)$/.test(f.type)) { toast("Use a PNG, JPEG or WebP picture, or an MP4 or WebM video."); return; }
    if (f.size > (video ? 80 : 8) * 1024 * 1024) { toast(video ? "That video is over 80 MB." : "That picture is over 8 MB."); return; }
    // in pieces of 2 MB (a video is too big for one request)
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join(""), CH = 2 * 1024 * 1024;
    const prog = $("#st-bg-progress");
    let r = null;
    for (let off = 0; off < f.size || off === 0; off += CH) {
      const piece = new Uint8Array(await f.slice(off, off + CH).arrayBuffer());
      let bin = ""; for (let i = 0; i < piece.length; i += 0x8000) bin += String.fromCharCode.apply(null, piece.subarray(i, i + 0x8000));
      const done = off + CH >= f.size;
      r = await post("/api/settings/background-upload", { id, offset: off, data: btoa(bin), done, name: done ? f.name : undefined });
      if (!r.ok) { if (prog) prog.textContent = ""; return; }
      if (prog) prog.textContent = "Uploading… " + Math.min(100, Math.round(((off + piece.length) / f.size) * 100)) + "%";
      if (done) break;
    }
    if (prog) prog.textContent = "";
    e.target.value = "";
    if (r && r.ok && r.background) { applyBackground(r.background); loadSettings().then(renderSettings); toast(video ? "Video background set." : "Background set."); }
  });
  let styleTimer = null;
  document.addEventListener("input", (e) => {
    if (e.target.id === "st-chat-temp") { $("#st-chat-temp-v").textContent = e.target.value; return; }
    if (e.target.id === "st-window-alpha") {
      if (window.NodeyardWindowAppearance) window.NodeyardWindowAppearance.setTransparency(e.target.value);
      const value = $("#st-window-alpha-v"); if (value) value.textContent = e.target.value + "%";
      return;
    }
    if (e.target.id !== "st-blur" && e.target.id !== "st-dim") return;
    const s = T.settings; if (!s || !s.background) return;
    const blur = +$("#st-blur").value, dim = +$("#st-dim").value;
    $("#st-blur-v").textContent = blur + "px"; $("#st-dim-v").textContent = dim + "%";
    applyBackground(Object.assign({}, s.background, { blur, dim }));
    clearTimeout(styleTimer);
    styleTimer = setTimeout(async () => { const r = await post("/api/settings/background-style", { blur, dim }); if (r.ok) s.background = r.background; }, 400);
  });
  void esc; void fmt;
})();
