// The one floating "WarEra Ops" window: a tab strip hosting every panel-style feature (loot sniper,
// profit tracking, craft advisor, settings, ...) instead of each drawing its own floating panel.
//
// Clicking the toolbar icon toggles it (background.js flips opsWindowVisible — there's no popup
// anymore). There's no close button, only minimize, which animates the window into the top-right
// corner where the toolbar icon lives, so it's obvious where to click to get it back.
//
// Features register a tab from their own script (loaded after this one):
//   window.WarEraOps.opsWindow.registerTab({
//     id, title,
//     gated,          // true = only available while logged in with Discord (whitelist)
//     mount(el),      // tab opened (or page loaded with it open): build UI into el
//     unmount(),      // tab closed / became unavailable: stop everything, el is removed afterwards
//     onShow(), onHide(), // tab became / stopped being what's on screen (window visible + active tab)
//   });
// A mounted tab stays mounted (its DOM kept, just hidden) while another tab is active or the window
// is minimized; each feature decides for itself whether to keep working in the background then.
//
// On a narrow screen (phones: Firefox for Android, Orion on iOS) the same window switches to a
// "compact" bottom-sheet layout with a floating launcher button — see COMPACT_MQ below. Tabs don't
// need to know: they get a narrower pane that scrolls sideways when their content is wider.
(function () {
  const ROOT_ID = "warera-ops-window";
  const K_VISIBLE = "opsWindowVisible";
  const K_TABS = "opsWindowTabs";
  const K_ACTIVE = "opsWindowActiveTab";
  const K_RECT = "opsWindowRect";
  const DEFAULT_TABS = ["loot-sniper", "battle-loot", "profit", "craft-advisor", "workforce", "settings"];
  // Tabs added after people already had a stored layout: opened for them once, next to the loot sniper.
  // From then on it's theirs to close.
  const ADDED_TABS = ["battle-loot"];
  const K_ADDED = "opsWindowAddedTabs";
  // Tab ids that were renamed: a stored layout using the old id gets the new one.
  const TAB_ALIASES = { "craft-calc": "craft-advisor" };
  const migrateTabs = (ids) => [...new Set(ids.map((id) => TAB_ALIASES[id] || id))];
  const MIN_W = 380, MIN_H = 260;

  // Phone layout ("compact"): on a narrow screen the window becomes a full-width bottom sheet
  // (height adjustable via its grab bar, drag it far down to minimize), and a small floating
  // launcher button opens it — on mobile browsers the extension's toolbar icon is buried in a menu.
  const COMPACT_MQ = window.matchMedia("(max-width: 760px)");
  const K_SHEET = "opsWindowSheetHeight";   // sheet height as a fraction of the viewport height
  const K_LAUNCHER = "opsLauncherEnabled";  // Settings toggle, default on
  const K_LAUNCHER_POS = "opsLauncherPos";   // launcher position { right, bottom } in px from the bottom-right corner
  const LAUNCHER_ID = "warera-ops-launcher";
  const SHEET_MIN = 0.3, SHEET_MAX = 0.95, SHEET_DISMISS = 0.22;
  let compact = COMPACT_MQ.matches;
  let sheetFrac = 0.72;
  let launcherEnabled = true;
  let launcherPos = null; // null = default spot (see defaultLauncherPos)
  const LAUNCHER_SIZE = 48, LAUNCHER_MARGIN = 4;
  let launcher = null;

  const PS = (window.WarEraOps && window.WarEraOps.PANEL_STYLE) || {
    radius: "4px", background: "rgba(16,17,20,0.98)", border: "1px solid rgba(255,255,255,0.14)",
    headerBackground: "rgba(8,9,11,0.98)", headerBorderBottom: "1px solid rgba(214,140,80,0.4)",
    shadow: "0 6px 20px rgba(0,0,0,0.6)", font: "\"Saira\", system-ui, sans-serif",
  };
  const ACCENT = "rgb(214,140,80)";
  // Matched to WarEra's own UI rather than the shared PANEL_STYLE: its panel surface color as rendered
  // on screen (sampled from the live page — its surfaces are translucent layers, so no single theme
  // variable equals it), a slightly darker strip for the header, and its 6px card radius. No outline.
  const WIN_BG = "rgb(12,18,20)";
  const WIN_HEADER_BG = "rgb(9,14,15)";
  const WIN_RADIUS = "6px";

  const registry = new Map(); // id -> tab def, in registration order
  const mounted = new Map();  // id -> { el, shown }
  let stateLoaded = false;
  let openTabs = DEFAULT_TABS.slice();
  let activeTab = null;
  let visible = false;
  let rect = null;
  let loggedIn = false;
  let root = null;
  let anim = null;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  let features = []; // per-user feature flags from the backend (see background.js getFeatures)
  // A tab with `feature` is only for users the backend grants that flag (e.g. members of one Discord
  // server); for everyone else it's not just locked but hidden, even from the "+" menu.
  const isAvailable = (id) => {
    const def = registry.get(id);
    if (!def) return false;
    if (def.feature) return loggedIn && features.includes(def.feature);
    return !def.gated || loggedIn;
  };
  const isHidden = (id) => !!registry.get(id)?.feature && !isAvailable(id);
  const shownTabIds = () => openTabs.filter(isAvailable);

  // ── DOM ─────────────────────────────────────────────────────────────────────────────────────────
  const CSS = `
    #${ROOT_ID} { position: fixed; display: none; flex-direction: column; box-sizing: border-box;
      min-width: ${MIN_W}px; min-height: ${MIN_H}px; overflow: hidden;
      background: ${WIN_BG}; border: none; border-radius: ${WIN_RADIUS};
      box-shadow: ${PS.shadow}; color: #eef0f4; font: 12px/1.4 ${PS.font}; }
    #${ROOT_ID} * { box-sizing: border-box; }
    #${ROOT_ID} .ow-head { display: flex; align-items: stretch; flex: 0 0 auto; min-height: 36px;
      background: ${WIN_HEADER_BG}; border-bottom: ${PS.headerBorderBottom}; cursor: move; user-select: none; }
    #${ROOT_ID} .ow-logo { width: 18px; height: 18px; margin: 9px 6px 0 10px; flex: none; opacity: .9; }
    #${ROOT_ID} .ow-tabs { display: flex; align-items: stretch; min-width: 0; overflow-x: auto; overflow-y: hidden;
      scrollbar-width: none; touch-action: pan-x; overscroll-behavior-x: contain; }
    #${ROOT_ID} .ow-tabs.ow-dragging, #${ROOT_ID} .ow-tabs.ow-dragging .ow-tab { cursor: grabbing; }
    #${ROOT_ID} .ow-tabs::-webkit-scrollbar { display: none; }
    #${ROOT_ID} .ow-tab { display: flex; align-items: center; gap: 6px; padding: 0 8px 0 12px; cursor: pointer;
      white-space: nowrap; font-weight: 600; font-size: 12px; opacity: .6; border-bottom: 2px solid transparent;
      margin-bottom: -1px; }
    #${ROOT_ID} .ow-tab:hover { opacity: .85; background: rgba(255,255,255,0.04); }
    #${ROOT_ID} .ow-tab.active { opacity: 1; border-bottom-color: ${ACCENT}; background: rgba(255,255,255,0.05); }
    #${ROOT_ID} .ow-tab-x { opacity: .45; font-size: 13px; line-height: 1; padding: 2px 3px; border-radius: 3px; }
    #${ROOT_ID} .ow-tab-x:hover { opacity: 1; background: rgba(255,255,255,0.12); }
    #${ROOT_ID} .ow-btn { display: flex; align-items: center; justify-content: center; width: 30px; flex: none;
      cursor: pointer; opacity: .7; font-size: 16px; }
    #${ROOT_ID} .ow-btn:hover { opacity: 1; background: rgba(255,255,255,0.06); }
    #${ROOT_ID} .ow-spacer { flex: 1 1 auto; min-width: 12px; }
    #${ROOT_ID} .ow-body { position: relative; flex: 1 1 auto; min-height: 0; }
    #${ROOT_ID} .ow-rz { position: absolute; z-index: 3; }
    #${ROOT_ID} .ow-rz[data-resize="e"]  { top: 36px; right: 0; bottom: 14px; width: 6px; cursor: ew-resize; }
    #${ROOT_ID} .ow-rz[data-resize="w"]  { top: 36px; left: 0; bottom: 14px; width: 6px; cursor: ew-resize; }
    #${ROOT_ID} .ow-rz[data-resize="s"]  { left: 14px; right: 14px; bottom: 0; height: 6px; cursor: ns-resize; }
    #${ROOT_ID} .ow-rz[data-resize="sw"] { left: 0; bottom: 0; width: 14px; height: 14px; cursor: nesw-resize; }
    #${ROOT_ID} .ow-rz[data-resize="se"] { right: 0; bottom: 0; width: 14px; height: 14px; cursor: nwse-resize;
      background: linear-gradient(135deg, transparent 55%, rgba(255,255,255,0.28) 55%, rgba(255,255,255,0.28) 62%,
        transparent 62%, transparent 72%, rgba(255,255,255,0.28) 72%, rgba(255,255,255,0.28) 79%, transparent 79%); }
    #${ROOT_ID} .ow-pane { position: absolute; inset: 0; overflow-y: auto; padding: 10px 12px; }
    #${ROOT_ID} .ow-pane::-webkit-scrollbar { width: 8px; }
    #${ROOT_ID} .ow-pane::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.12); border-radius: 4px; }
    #${ROOT_ID} .ow-empty { padding: 24px 12px; text-align: center; opacity: .55; }
    #${ROOT_ID} .ow-menu { position: absolute; z-index: 2; min-width: 200px; padding: 4px;
      background: ${WIN_HEADER_BG}; border: none; border-radius: ${WIN_RADIUS}; box-shadow: ${PS.shadow}; cursor: default; }
    #${ROOT_ID} .ow-menu-item { padding: 6px 10px; border-radius: 3px; cursor: pointer; font-weight: 600; }
    #${ROOT_ID} .ow-menu-item:hover { background: rgba(255,255,255,0.08); }
    #${ROOT_ID} .ow-menu-item.locked { opacity: .4; cursor: default; background: none; }
    #${ROOT_ID} .ow-menu-note { padding: 6px 10px; font-size: 11px; opacity: .55; max-width: 240px; }
    #${ROOT_ID} .ow-grab { display: none; }

    /* ── phone layout: bottom sheet ── */
    #${ROOT_ID}.ow-compact { min-width: 0; min-height: 0; border-radius: 12px 12px 0 0; font-size: 13px;
      box-shadow: 0 -6px 24px rgba(0,0,0,0.6); }
    #${ROOT_ID}.ow-compact .ow-grab { display: block; position: absolute; top: 0; left: 0; right: 0; height: 14px;
      z-index: 4; touch-action: none; cursor: ns-resize; }
    #${ROOT_ID}.ow-compact .ow-grab::after { content: ""; position: absolute; left: 50%; top: 5px; width: 40px;
      height: 4px; margin-left: -20px; border-radius: 2px; background: rgba(255,255,255,0.3); }
    #${ROOT_ID}.ow-compact .ow-head { min-height: 50px; padding-top: 12px; cursor: default; }
    #${ROOT_ID}.ow-compact .ow-logo { display: none; }
    #${ROOT_ID}.ow-compact .ow-tab { padding: 0 8px 0 14px; font-size: 13px; }
    #${ROOT_ID}.ow-compact .ow-tab-x { font-size: 17px; padding: 6px 7px; }
    #${ROOT_ID}.ow-compact .ow-btn { width: 44px; font-size: 20px; }
    #${ROOT_ID}.ow-compact .ow-spacer { min-width: 0; }
    #${ROOT_ID}.ow-compact .ow-rz { display: none; }
    #${ROOT_ID}.ow-compact .ow-pane { overflow: auto; padding: 10px 10px calc(10px + env(safe-area-inset-bottom, 0px));
      overscroll-behavior: contain; -webkit-overflow-scrolling: touch; }
    #${ROOT_ID}.ow-compact .ow-menu-item { padding: 11px 12px; }

    #${LAUNCHER_ID} { position: fixed; width: 48px; height: 48px; border-radius: 50%;
      display: none; align-items: center; justify-content: center; background: ${WIN_HEADER_BG};
      border: 1px solid rgba(214,140,80,0.55); box-shadow: ${PS.shadow}; touch-action: none;
      user-select: none; -webkit-user-select: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
    #${LAUNCHER_ID} img { width: 28px; height: 28px; pointer-events: none; }
  `;

  function ensureRoot() {
    if (root) return root;
    const style = document.createElement("style");
    style.id = ROOT_ID + "-css";
    style.textContent = CSS;
    document.head.appendChild(style);

    root = document.createElement("div");
    root.id = ROOT_ID;
    let logo = "";
    try { logo = `<img class="ow-logo" src="${esc(browser.runtime.getURL("icons/icon32.png"))}" alt="">`; } catch (_) {}
    root.innerHTML = `
      <div class="ow-grab" data-grab title="Drag to resize — drag down to minimize"></div>
      <div class="ow-head" data-drag>
        ${logo}
        <div class="ow-tabs" data-tabs></div>
        <div class="ow-btn" data-plus title="Open a tab">+</div>
        <div class="ow-spacer"></div>
        <div class="ow-btn" data-minimize title="Minimize (click the WarEra Ops toolbar icon to reopen)">&#8212;</div>
      </div>
      <div class="ow-body" data-body></div>
      <div class="ow-rz" data-resize="e"></div><div class="ow-rz" data-resize="w"></div>
      <div class="ow-rz" data-resize="s"></div><div class="ow-rz" data-resize="sw"></div>
      <div class="ow-rz" data-resize="se"></div>`;
    document.body.appendChild(root);
    if (window.WarEraOps && window.WarEraOps.registerPanel) window.WarEraOps.registerPanel(root);

    root.querySelector("[data-minimize]").addEventListener("click", () => {
      browser.storage.local.set({ [K_VISIBLE]: false });
    });
    root.querySelector("[data-plus]").addEventListener("click", (e) => { e.stopPropagation(); togglePlusMenu(); });
    root.querySelector("[data-tabs]").addEventListener("click", (e) => {
      const x = e.target.closest("[data-close-tab]");
      if (x) { closeTab(x.getAttribute("data-close-tab")); return; }
      const tab = e.target.closest("[data-tab]");
      if (tab) setActive(tab.getAttribute("data-tab"));
    });
    // pointerdown (not mousedown) so a tap outside closes the menu on touch screens too.
    document.addEventListener("pointerdown", (e) => {
      const menu = root.querySelector(".ow-menu");
      if (menu && !menu.contains(e.target) && !e.target.closest("[data-plus]")) menu.remove();
    });
    makeDraggable();
    makeTabsScrollable();
    makeResizable();
    makeSheetResizable();
    window.addEventListener("resize", () => { if (visible) applyRect(); updateLauncher(); });
    COMPACT_MQ.addEventListener("change", (e) => {
      compact = e.matches;
      applyLayoutMode();
      if (visible) applyRect();
      updateLauncher();
    });
    applyLayoutMode();
    return root;
  }

  function applyLayoutMode() {
    if (!root) return;
    root.classList.toggle("ow-compact", compact);
    root.querySelector("[data-minimize]").title = compact
      ? "Minimize (tap the WarEra Ops button to reopen)"
      : "Minimize (click the WarEra Ops toolbar icon to reopen)";
  }

  // ── phone layout: launcher button + sheet height ────────────────────────────────────────────────
  function ensureLauncher() {
    if (launcher) return launcher;
    ensureRoot(); // injects the stylesheet the launcher's rules live in
    launcher = document.createElement("div");
    launcher.id = LAUNCHER_ID;
    launcher.title = "WarEra Ops";
    launcher.setAttribute("role", "button");
    launcher.setAttribute("aria-label", "Open WarEra Ops");
    try { launcher.innerHTML = `<img src="${esc(browser.runtime.getURL("icons/icon48.png"))}" alt="">`; } catch (_) {}
    document.body.appendChild(launcher);
    launcher.style.zIndex = root.style.zIndex || "2147483000";
    // A tap opens the window; dragging moves the button anywhere on the screen (so it never has to
    // sit on top of game UI).
    let press = null; // { x, y, pos, moved }
    launcher.addEventListener("pointerdown", (e) => {
      press = { x: e.clientX, y: e.clientY, pos: clampLauncherPos(launcherPos || defaultLauncherPos()), moved: false };
      launcher.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    launcher.addEventListener("pointermove", (e) => {
      if (!press) return;
      const dx = e.clientX - press.x, dy = e.clientY - press.y;
      if (!press.moved && Math.hypot(dx, dy) < 6) return;
      press.moved = true;
      launcherPos = clampLauncherPos({ right: press.pos.right - dx, bottom: press.pos.bottom - dy });
      placeLauncher();
    });
    const end = () => {
      if (!press) return;
      const { moved } = press;
      press = null;
      if (moved) browser.storage.local.set({ [K_LAUNCHER_POS]: launcherPos });
      else browser.storage.local.set({ [K_VISIBLE]: true });
    };
    launcher.addEventListener("pointerup", end);
    launcher.addEventListener("pointercancel", () => { press = null; });
    return launcher;
  }
  // Default spot: the left edge, a bit below the middle — clear of WarEra's own round icon column
  // (bottom-right, above its menu bar) so the two aren't mistaken for one menu.
  function defaultLauncherPos() {
    return { right: window.innerWidth - LAUNCHER_SIZE - 12, bottom: Math.round(window.innerHeight * 0.4) };
  }
  function clampLauncherPos(p) {
    const maxR = Math.max(LAUNCHER_MARGIN, window.innerWidth - LAUNCHER_SIZE - LAUNCHER_MARGIN);
    const maxB = Math.max(LAUNCHER_MARGIN, window.innerHeight - LAUNCHER_SIZE - LAUNCHER_MARGIN);
    return {
      right: Math.max(LAUNCHER_MARGIN, Math.min(maxR, Number(p.right) || 0)),
      bottom: Math.max(LAUNCHER_MARGIN, Math.min(maxB, Number(p.bottom) || 0)),
    };
  }
  function placeLauncher() {
    const p = clampLauncherPos(launcherPos || defaultLauncherPos());
    launcher.style.right = p.right + "px";
    launcher.style.bottom = p.bottom + "px";
  }
  function updateLauncher() {
    const show = stateLoaded && compact && launcherEnabled && !visible;
    if (!show && !launcher) return;
    ensureLauncher();
    placeLauncher();
    launcher.style.display = show ? "flex" : "none";
  }

  // Drag the grab bar to set the sheet's height; release it near the bottom to minimize.
  function makeSheetResizable() {
    const grab = root.querySelector("[data-grab]");
    let dragging = false;
    grab.addEventListener("pointerdown", (e) => {
      if (!compact) return;
      dragging = true;
      grab.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    grab.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const frac = (window.innerHeight - e.clientY) / window.innerHeight;
      root.style.height = Math.round(Math.max(0.12, Math.min(SHEET_MAX, frac)) * window.innerHeight) + "px";
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      const frac = (window.innerHeight - e.clientY) / window.innerHeight;
      if (frac < SHEET_DISMISS) {
        applyRect(); // restore the stored height, so it reopens at its usual size
        browser.storage.local.set({ [K_VISIBLE]: false });
        return;
      }
      sheetFrac = Math.max(SHEET_MIN, Math.min(SHEET_MAX, frac));
      applyRect();
      browser.storage.local.set({ [K_SHEET]: sheetFrac });
    };
    grab.addEventListener("pointerup", end);
    grab.addEventListener("pointercancel", end);
  }

  // ── geometry ────────────────────────────────────────────────────────────────────────────────────
  function defaultRect() {
    const width = Math.min(640, window.innerWidth - 32);
    return { left: Math.max(0, window.innerWidth - width - 16), top: 80, width, height: Math.min(560, window.innerHeight - 100) };
  }
  function applyRect() {
    if (compact) {
      // Bottom sheet: full width, docked to the bottom; only its height is the user's choice.
      Object.assign(root.style, {
        left: "0px", right: "0px", top: "auto", bottom: "0px", width: "100%",
        height: Math.round(sheetFrac * window.innerHeight) + "px",
      });
      return;
    }
    root.style.right = root.style.bottom = "";
    if (!rect) rect = defaultRect();
    rect.width = Math.max(MIN_W, Math.min(rect.width, window.innerWidth));
    rect.height = Math.max(MIN_H, Math.min(rect.height, window.innerHeight));
    rect.left = Math.max(0, Math.min(rect.left, window.innerWidth - 80));
    rect.top = Math.max(0, Math.min(rect.top, window.innerHeight - 40));
    Object.assign(root.style, {
      left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px",
    });
  }
  let saveTimer = null;
  function saveRect() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => browser.storage.local.set({ [K_RECT]: rect }), 400);
  }
  function makeDraggable() {
    const head = root.querySelector("[data-drag]");
    let dragging = false, offX = 0, offY = 0;
    head.addEventListener("mousedown", (e) => {
      if (compact || e.button !== 0 || e.target.closest("[data-tab], [data-plus], [data-minimize], .ow-menu")) return;
      dragging = true;
      offX = e.clientX - rect.left; offY = e.clientY - rect.top;
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      rect.left = e.clientX - offX; rect.top = e.clientY - offY;
      applyRect();
    });
    window.addEventListener("mouseup", () => { if (dragging) { dragging = false; saveRect(); } });
  }
  // More tabs than fit: the strip scrolls sideways — mouse wheel (vertical wheels too), click-and-drag
  // with the mouse (a drag doesn't count as a click on the tab it started on), and finger swipes
  // (native, touch-action: pan-x).
  function makeTabsScrollable() {
    const strip = root.querySelector("[data-tabs]");
    strip.addEventListener("wheel", (e) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return;
      strip.scrollLeft += e.deltaMode === 1 ? d * 16 : d;
      e.preventDefault();
    }, { passive: false });
    let drag = null, suppressClick = false;
    strip.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "mouse" || e.button !== 0 || strip.scrollWidth <= strip.clientWidth) return;
      drag = { x: e.clientX, left: strip.scrollLeft, moved: false, id: e.pointerId };
    });
    strip.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 5) return;
      if (!drag.moved) { drag.moved = true; strip.classList.add("ow-dragging"); try { strip.setPointerCapture(e.pointerId); } catch (_) {} }
      strip.scrollLeft = drag.left - dx;
    });
    const end = () => {
      if (!drag) return;
      if (drag.moved) { suppressClick = true; setTimeout(() => { suppressClick = false; }, 0); }
      strip.classList.remove("ow-dragging");
      drag = null;
    };
    strip.addEventListener("pointerup", end);
    strip.addEventListener("pointercancel", end);
    // Capture phase, so the tab's own click handler never sees the click that ends a drag.
    strip.addEventListener("click", (e) => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } }, true);
  }
  function scrollActiveTabIntoView() {
    const strip = root && root.querySelector("[data-tabs]");
    const tab = strip && strip.querySelector(".ow-tab.active");
    if (!tab) return;
    const l = tab.offsetLeft - strip.offsetLeft, r = l + tab.offsetWidth;
    if (l < strip.scrollLeft) strip.scrollLeft = l - 8;
    else if (r > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = r - strip.clientWidth + 8;
  }
  // Our own edge/corner handles rather than CSS `resize: both`: the native grip lives in the
  // bottom-right corner underneath the scrolling tab pane, so it couldn't be grabbed reliably.
  function makeResizable() {
    let drag = null; // { dir, x, y, rect }
    root.addEventListener("mousedown", (e) => {
      const handle = e.target.closest("[data-resize]");
      if (compact || !handle || e.button !== 0) return;
      drag = { dir: handle.getAttribute("data-resize"), x: e.clientX, y: e.clientY, rect: { ...rect } };
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y, r0 = drag.rect;
      if (drag.dir.includes("e")) rect.width = Math.max(MIN_W, r0.width + dx);
      if (drag.dir.includes("s")) rect.height = Math.max(MIN_H, r0.height + dy);
      if (drag.dir.includes("w")) {
        const width = Math.max(MIN_W, r0.width - dx);
        rect.left = r0.left + (r0.width - width);
        rect.width = width;
      }
      applyRect();
    });
    window.addEventListener("mouseup", () => { if (drag) { drag = null; saveRect(); } });
  }

  // ── minimize / restore animation (towards the toolbar icon, top-right of the browser) ──────────
  // In the phone layout the sheet slides down instead, towards where the launcher button reappears.
  function iconOffset() {
    if (compact) return "translateY(100%)";
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    return `translate(${window.innerWidth - 60 - cx}px, ${-40 - cy}px) scale(0.05)`;
  }
  function applyVisible(next, animate) {
    visible = next;
    ensureRoot();
    if (anim) { anim.cancel(); anim = null; }
    if (visible) {
      root.style.display = "flex";
      applyRect();
      if (animate && root.animate) {
        anim = root.animate(
          [{ transform: iconOffset(), opacity: 0.2 }, { transform: "none", opacity: 1 }],
          { duration: 380, easing: "cubic-bezier(.2,.8,.3,1)" },
        );
        anim.onfinish = () => { anim = null; };
      }
    } else if (animate && root.animate && root.style.display !== "none") {
      anim = root.animate(
        [{ transform: "none", opacity: 1 }, { transform: iconOffset(), opacity: 0.15 }],
        { duration: 420, easing: "cubic-bezier(.55,0,.75,.2)" },
      );
      anim.onfinish = () => { anim = null; if (!visible) root.style.display = "none"; };
    } else {
      root.style.display = "none";
    }
    updateShown();
    updateLauncher();
  }

  // ── tabs ────────────────────────────────────────────────────────────────────────────────────────
  function persistTabs() {
    browser.storage.local.set({ [K_TABS]: openTabs, [K_ACTIVE]: activeTab });
  }
  function setActive(id) {
    if (activeTab === id) return;
    activeTab = id;
    persistTabs();
    reconcile();
  }
  function closeTab(id) {
    const shown = shownTabIds();
    const idx = shown.indexOf(id);
    openTabs = openTabs.filter((t) => t !== id);
    if (activeTab === id) {
      const rest = shown.filter((t) => t !== id);
      activeTab = rest[Math.min(idx, rest.length - 1)] || null;
    }
    persistTabs();
    reconcile();
  }
  function openTab(id) {
    if (!openTabs.includes(id)) openTabs.push(id);
    activeTab = id;
    persistTabs();
    reconcile();
  }

  function togglePlusMenu() {
    const existing = root.querySelector(".ow-menu");
    if (existing) { existing.remove(); return; }
    const closed = [...registry.keys()].filter((id) => !isHidden(id) && (!openTabs.includes(id) || !isAvailable(id)));
    const items = closed.map((id) => {
      const def = registry.get(id);
      const locked = !isAvailable(id);
      return `<div class="ow-menu-item${locked ? " locked" : ""}" data-open="${esc(id)}"
        title="${locked ? "Log in with Discord in the Settings tab to unlock" : ""}">${esc(def.title)}${locked ? " (locked)" : ""}</div>`;
    }).join("");
    const anyLocked = closed.some((id) => !isAvailable(id));
    const menu = document.createElement("div");
    menu.className = "ow-menu";
    menu.innerHTML = (items || `<div class="ow-menu-note">All tabs are already open.</div>`) +
      (anyLocked ? `<div class="ow-menu-note">Locked tabs need a Discord login (Settings tab).</div>` : "");
    const plus = root.querySelector("[data-plus]");
    // Keep it on screen on a narrow (phone) window.
    menu.style.left = Math.max(4, Math.min(plus.offsetLeft, root.clientWidth - 214)) + "px";
    menu.style.top = (plus.offsetTop + plus.offsetHeight + 2) + "px";
    menu.addEventListener("click", (e) => {
      const item = e.target.closest("[data-open]");
      if (!item || item.classList.contains("locked")) return;
      menu.remove();
      openTab(item.getAttribute("data-open"));
    });
    root.appendChild(menu);
  }

  function renderStrip(shown) {
    root.querySelector("[data-tabs]").innerHTML = shown.map((id) => `
      <div class="ow-tab${id === activeTab ? " active" : ""}" data-tab="${esc(id)}">
        <span>${esc(registry.get(id).title)}</span>
        <span class="ow-tab-x" data-close-tab="${esc(id)}" title="Close tab (reopen with +)">&times;</span>
      </div>`).join("");
    scrollActiveTabIntoView();
  }

  function safeCall(id, fn, ...args) {
    try { return fn && fn(...args); } catch (err) { console.error(`[WarEra Ops] tab "${id}" failed`, err); }
  }

  function reconcile() {
    if (!stateLoaded) return;
    ensureRoot();
    const shown = shownTabIds();
    for (const [id, m] of [...mounted]) {
      if (shown.includes(id)) continue;
      if (m.shown) safeCall(id, registry.get(id)?.onHide);
      safeCall(id, registry.get(id)?.unmount);
      m.el.remove();
      mounted.delete(id);
    }
    const body = root.querySelector("[data-body]");
    for (const id of shown) {
      if (mounted.has(id)) continue;
      const el = document.createElement("div");
      el.className = "ow-pane";
      el.style.display = "none";
      body.appendChild(el);
      mounted.set(id, { el, shown: false });
      safeCall(id, registry.get(id).mount, el);
    }
    if (!shown.includes(activeTab)) activeTab = shown[0] || null;
    renderStrip(shown);
    let empty = body.querySelector(".ow-empty");
    if (!shown.length) {
      if (!empty) {
        empty = document.createElement("div");
        empty.className = "ow-empty";
        empty.textContent = "No tabs open — click + to open one.";
        body.appendChild(empty);
      }
    } else if (empty) empty.remove();
    for (const [id, m] of mounted) m.el.style.display = id === activeTab ? "" : "none";
    updateShown();
  }

  function updateShown() {
    for (const [id, m] of mounted) {
      const now = visible && id === activeTab;
      if (now === m.shown) continue;
      m.shown = now;
      safeCall(id, now ? registry.get(id).onShow : registry.get(id).onHide);
    }
  }

  function registerTab(def) {
    registry.set(def.id, def);
    reconcile();
  }
  const isTabShown = (id) => !!mounted.get(id)?.shown;
  const isTabMounted = (id) => mounted.has(id);
  function showTab(id) {
    if (!isAvailable(id)) return;
    openTab(id);
    if (!visible) browser.storage.local.set({ [K_VISIBLE]: true });
  }

  // ── auth (gated tabs) ───────────────────────────────────────────────────────────────────────────
  async function refreshAuth() {
    let next = false, nextFeatures = [];
    try {
      const status = await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_STATUS" });
      next = !!status?.loggedIn;
      if (next && Array.isArray(status.features)) nextFeatures = status.features;
    } catch (_) {}
    const featuresChanged = nextFeatures.join(",") !== features.join(",");
    features = nextFeatures;
    if (next !== loggedIn) {
      loggedIn = next;
      reconcile();
      for (const cb of authListeners) safeCall("auth", cb, loggedIn);
    } else if (featuresChanged) {
      reconcile();
    }
  }
  const authListeners = [];
  // cb(loggedIn) on every change, plus once right away (after the first status check) for the current state.
  function onAuthChange(cb) {
    authListeners.push(cb);
    if (stateLoaded) safeCall("auth", cb, loggedIn);
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !stateLoaded) return;
    if (K_VISIBLE in changes) {
      const next = changes[K_VISIBLE].newValue === true;
      if (next !== visible) applyVisible(next, true);
    }
    if (K_TABS in changes && Array.isArray(changes[K_TABS].newValue)) {
      const next = migrateTabs(changes[K_TABS].newValue);
      if (next.join() !== openTabs.join()) { openTabs = next.slice(); reconcile(); }
    }
    if ("wopsRefreshToken" in changes || "wopsAccessToken" in changes || "wopsFeatures" in changes) refreshAuth();
    if (K_LAUNCHER in changes) { launcherEnabled = changes[K_LAUNCHER].newValue !== false; updateLauncher(); }
  });

  browser.storage.local.get([K_VISIBLE, K_TABS, K_ACTIVE, K_RECT, K_SHEET, K_LAUNCHER, K_LAUNCHER_POS, K_ADDED]).then(async (v) => {
    if (Array.isArray(v[K_TABS])) openTabs = migrateTabs(v[K_TABS]);
    const added = ADDED_TABS.filter((id) => !(v[K_ADDED] || []).includes(id));
    if (added.length) {
      openTabs = openTabs.filter((id) => !added.includes(id));
      openTabs.splice(openTabs.indexOf("loot-sniper") + 1, 0, ...added);
      browser.storage.local.set({ [K_ADDED]: ADDED_TABS, ...(Array.isArray(v[K_TABS]) ? { [K_TABS]: openTabs } : {}) });
    }
    activeTab = TAB_ALIASES[v[K_ACTIVE]] || v[K_ACTIVE] || null;
    rect = v[K_RECT] || null;
    if (typeof v[K_SHEET] === "number") sheetFrac = Math.max(SHEET_MIN, Math.min(SHEET_MAX, v[K_SHEET]));
    launcherEnabled = v[K_LAUNCHER] !== false;
    const lp = v[K_LAUNCHER_POS];
    if (lp && typeof lp === "object" && Number.isFinite(lp.right) && Number.isFinite(lp.bottom)) launcherPos = lp;
    await refreshAuth();
    stateLoaded = true;
    reconcile();
    for (const cb of authListeners) safeCall("auth", cb, loggedIn);
    applyVisible(v[K_VISIBLE] === true, false);
  });

  // ── Settings tab: menu.html's own markup + menu.js's initSettings, inside a shadow root so the
  //    settings stylesheet and WarEra's page styles can't leak into each other. ─────────────────────
  let settingsCtl = null;
  let settingsShown = false;
  registerTab({
    id: "settings",
    title: "Settings",
    gated: false,
    async mount(el) {
      const host = document.createElement("div");
      el.appendChild(host);
      const shadow = host.attachShadow({ mode: "open" });
      const html = await (await fetch(browser.runtime.getURL("menu.html"))).text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      doc.querySelectorAll("script").forEach((s) => s.remove());
      const style = document.createElement("style");
      style.textContent = [...doc.querySelectorAll("style")].map((s) => s.textContent).join("\n");
      const wrap = document.createElement("div");
      wrap.className = "ops-embedded";
      wrap.append(...doc.body.childNodes);
      shadow.append(style, wrap);
      if (!host.isConnected || !window.WarEraOps.initSettings) return;
      settingsCtl = window.WarEraOps.initSettings(shadow);
      if (settingsShown) settingsCtl.show();
    },
    unmount() { if (settingsCtl) settingsCtl.hide(); settingsCtl = null; },
    onShow() { settingsShown = true; if (settingsCtl) settingsCtl.show(); },
    onHide() { settingsShown = false; if (settingsCtl) settingsCtl.hide(); },
  });

  window.WarEraOps = Object.assign(window.WarEraOps || {}, {
    opsWindow: {
      registerTab, isTabShown, isTabMounted, showTab, onAuthChange, isLoggedIn: () => loggedIn,
      // Phone layout (bottom sheet) active? Tabs use this to get out of the way, e.g. after jumping to
      // a battle from the loot sniper.
      isCompact: () => compact,
      minimize: () => browser.storage.local.set({ [K_VISIBLE]: false }),
    },
  });
})();
