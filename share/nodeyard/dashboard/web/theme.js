// Apply the theme before the page paints (no flash). "auto" follows the system.
// ?theme=dark or ?theme=light overrides it for this visit only.
(function () {
  var root = document.documentElement;
  var transparency = 45;
  var allTransparent = false;
  function readAppearance() {
    try {
      var saved = localStorage.getItem("nodeyard.windowTransparency");
      if (saved == null) saved = localStorage.getItem("galaxy.windowTransparency");
      transparency = saved == null || saved === "" ? 45 : Math.max(0, Math.min(85, Number(saved) || 0));
      var enabled = localStorage.getItem("nodeyard.allWindowsTransparent");
      if (enabled == null) enabled = localStorage.getItem("galaxy.allWindowsTransparent");
      allTransparent = enabled === "1";
    } catch (e) { transparency = 45; allTransparent = false; }
  }
  function applyAppearance() {
    root.style.setProperty("--ny-window-alpha", (100 - transparency) + "%");
    root.classList.toggle("ny-all-windows-transparent", allTransparent);
  }
  readAppearance();
  applyAppearance();
  window.NodeyardWindowAppearance = {
    read: function () { readAppearance(); return { transparency: transparency, allTransparent: allTransparent }; },
    setTransparency: function (value) {
      transparency = Math.max(0, Math.min(85, Number(value) || 0));
      try { localStorage.setItem("nodeyard.windowTransparency", String(transparency)); } catch (e) {}
      applyAppearance();
    },
    setAllTransparent: function (enabled) {
      allTransparent = !!enabled;
      try { localStorage.setItem("nodeyard.allWindowsTransparent", allTransparent ? "1" : "0"); } catch (e) {}
      applyAppearance();
    },
    refresh: function () { readAppearance(); applyAppearance(); }
  };
  // Experience level (Settings > Experience level): beginner, knowledgeable (the default) or advanced.
  // It is a data-experience attribute on <html>; CSS hides .xp-expert in beginner and shows .xp-advanced
  // only in advanced, so pages need no if-statements of their own. Set before paint, so nothing flashes.
  var LEVELS = ["beginner", "knowledgeable", "advanced"];
  var level = "knowledgeable";
  function readLevel() {
    try { var v = localStorage.getItem("nodeyard.experience"); level = LEVELS.indexOf(v) >= 0 ? v : "knowledgeable"; } catch (e) { level = "knowledgeable"; }
  }
  readLevel();
  root.setAttribute("data-experience", level);
  window.NodeyardExperience = {
    levels: LEVELS.slice(),
    mode: function () { return level; },
    is: function (m) { return level === m; },
    // The value to use for a control: the beginner one when beginner hides it, else what the person chose.
    pick: function (chosen, beginnerValue) { return level === "beginner" ? beginnerValue : chosen; },
    set: function (m) {
      if (LEVELS.indexOf(m) < 0) return false;
      var changed = m !== level;
      level = m;
      try { localStorage.setItem("nodeyard.experience", m); } catch (e) { /* storage blocked: this visit only */ }
      root.setAttribute("data-experience", m);
      if (changed) window.dispatchEvent(new CustomEvent("nodeyard:experience", { detail: { mode: m } }));
      return changed;
    }
  };
  window.addEventListener("storage", function (event) {
    if (["nodeyard.windowTransparency", "nodeyard.allWindowsTransparent", "galaxy.windowTransparency", "galaxy.allWindowsTransparent"].includes(event.key)) {
      readAppearance(); applyAppearance();
    }
    if (event.key === "nodeyard.experience") {
      var before = level; readLevel(); root.setAttribute("data-experience", level);
      if (before !== level) window.dispatchEvent(new CustomEvent("nodeyard:experience", { detail: { mode: level } }));
    }
  });
  try {
    var q = /[?&]theme=([a-z-]+)\b/.exec(location.search);
    var t = q ? q[1] : localStorage.getItem("nodeyard.theme");
    if (t && t !== "auto" && /^[a-z-]{2,24}$/.test(t)) document.documentElement.setAttribute("data-theme", t);
  } catch (e) { /* storage blocked: stay on automatic */ }
  // ?embed=1: just the page itself, without the sidebar and header (the Mac app's terminal windows)
  if (/[?&]embed=1\b/.test(location.search)) document.documentElement.classList.add("embed");
})();
