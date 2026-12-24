// Shared framework: on/off state for all features. Loaded before any feature script.
//
// The on/off switch lives in the browser-action popup (menu.html/menu.js), which writes the
// `warera-ops-enabled` key in storage. This framework watches that key and activates/deactivates
// every registered feature accordingly — there is no on-screen button.
//
// To add a new feature in the future:
//   1. Create extension/yourfeature.js
//   2. Wrap your logic in activate()/deactivate() functions that start/stop everything
//      your feature does (observers, intervals, injected DOM) — deactivate() must undo
//      everything activate() did.
//   3. Call window.WarEraOps.registerFeature({ name: "yourfeature", activate, deactivate })
//   4. Add "yourfeature.js" to the content_scripts "js" array in manifest.json, after common.js.
// The popup toggle will then turn your feature on/off automatically, no changes needed here.
(function () {
  const STORAGE_KEY = "warera-ops-enabled";

  const features = [];
  let enabled = true;
  let storageLoaded = false;

  function safeActivate(feature) {
    try {
      feature.activate();
    } catch (err) {
      console.error(`[WarEra Ops] failed to activate feature "${feature.name}"`, err);
    }
  }

  function safeDeactivate(feature) {
    try {
      feature.deactivate();
    } catch (err) {
      console.error(`[WarEra Ops] failed to deactivate feature "${feature.name}"`, err);
    }
  }

  function registerFeature(feature) {
    features.push(feature);
    if (storageLoaded && enabled) safeActivate(feature);
  }

  function applyEnabled(next) {
    if (next === enabled) return;
    enabled = next;
    for (const feature of features) {
      if (enabled) safeActivate(feature);
      else safeDeactivate(feature);
    }
  }

  function isEnabled() {
    return enabled;
  }

  browser.storage.local.get(STORAGE_KEY).then((res) => {
    enabled = res[STORAGE_KEY] !== false; // default on
    storageLoaded = true;
    if (enabled) {
      for (const feature of features) safeActivate(feature);
    }
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(STORAGE_KEY in changes)) return;
    applyEnabled(changes[STORAGE_KEY].newValue !== false);
  });

  // ---- Shared floating-panel look (so the damage-tracker/country-damage/etc panels all match WarEra's own in-game
  // windows instead of each rolling its own translucent/rounded style) + a click-to-front fix for the
  // fact that WarEra's own floating windows (chat, dialogs) live in a stacking context that a static
  // z-index can never beat: an explicit z-index unconditionally wins against z-index:auto content
  // regardless of magnitude, so there is no single number that both sits above ordinary page chrome
  // AND loses to chat (see tools/dmg-lines/overlay.js's own Z_BASE comment for the fuller CSS
  // explanation — this reuses that same conclusion). Fix: click-to-front, shared between every panel
  // this extension draws and whichever WarEra floating window the user last clicked directly —
  // whichever was interacted with most recently wins, same as ordinary desktop windows.
  const PANEL_STYLE = {
    radius: "4px",
    background: "rgba(16,17,20,0.98)",
    border: "1px solid rgba(255,255,255,0.14)",
    headerBackground: "rgba(8,9,11,0.98)",
    headerBorderBottom: "1px solid rgba(214,140,80,0.4)",
    shadow: "0 6px 20px rgba(0,0,0,0.6)",
    font: "\"Saira\", system-ui, sans-serif", // WarEra's own body font (its decorative headers use other
                                              // display faces, but Saira is what the rest of the UI reads in)
  };

  const PANEL_Z_BASE = 100000;
  let topZ = PANEL_Z_BASE;
  const ourPanels = new Set();

  function registerPanel(el) {
    ourPanels.add(el);
    el.style.zIndex = String(PANEL_Z_BASE);
  }

  function unregisterPanel(el) {
    ourPanels.delete(el);
  }

  function bringPanelToFront(el) {
    topZ += 1;
    el.style.zIndex = String(topZ);
  }

  function isOurs(el) {
    for (const p of ourPanels) if (p === el || p.contains(el)) return true;
    return false;
  }

  // Best-effort guess at "the root of whatever WarEra floating window the user just clicked" — a
  // fixed-position element that isn't one of our own panels and isn't full-viewport (so the page's
  // own always-fixed app-root wrapper doesn't qualify). WarEra's floating windows (chat, dialogs) are
  // each a modestly-sized fixed-position card, confirmed against the chat window's own saved DOM
  // (explicit left/bottom/transform positioning, a width well under the viewport).
  // Only elements the game itself already stacks with an explicit z-index count (the chat window
  // has one). The side menus (#layout-left-icons / #layout-right-icons) are fixed with z-index
  // auto, which keeps them under the page window; giving them our 100000+ z-index on a tap made
  // them float over every page (chat, Progression, battles) until the next reload.
  function findForeignFloatingRoot(target) {
    let el = target;
    while (el && el !== document.body && el !== document.documentElement) {
      if (!isOurs(el)) {
        let cs;
        try { cs = getComputedStyle(el); } catch (_) { cs = null; }
        if (cs && cs.position === "fixed" && cs.zIndex && cs.zIndex !== "auto" && !/^layout-/.test(el.id || "")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.width < window.innerWidth * 0.9 && r.height < window.innerHeight * 0.9) {
            return el;
          }
        }
      }
      el = el.parentElement;
    }
    return null;
  }

  document.addEventListener("mousedown", (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (isOurs(target)) {
      for (const p of ourPanels) {
        if (p === target || p.contains(target)) { bringPanelToFront(p); break; }
      }
      return;
    }
    const foreign = findForeignFloatingRoot(target);
    if (foreign) bringPanelToFront(foreign);
  }, true);

  window.WarEraOps = {
    registerFeature, isEnabled,
    PANEL_STYLE, registerPanel, unregisterPanel, bringPanelToFront,
  };
})();
