// Feature: desktop-style toast notifications for a whitelist-only third-party "intel" feed —
// attack vectors, border activity, alliance changes, resistance spikes, etc. gathered by an
// external WarEra-watching service. That feed is IP-allowlisted by its provider to our backend
// server specifically, so this never fetches it directly — it polls our own whitelist-gated
// /api/ext/intel/feed endpoint (see BACKEND_API.md), which just relays whatever
// rijksoverheid_web/app/services/intel_feed.py has already polled and stored server-side
// (roughly every 2 min).
//
// Whitelist-gated like every /api/ext/... feature: a logged-out or non-whitelisted user's fetch
// just fails ("not_logged_in", or an HTTP 401 for "logged in but not whitelisted"), which we
// treat as "feature off" and show nothing — same convention as tools/base-map/base-overlay.js.
(function () {
  "use strict";

  const FEATURE_KEY = "intelFeedEnabled";
  const CURSOR_KEY = "intelFeedCursor";
  const PATH = "/api/ext/intel/feed";
  // Backend only refreshes the feed every ~2 min itself (see intel_feed.py) — polling much
  // faster than that would just waste requests — but this reads as "live notifications" to the
  // user, so still noticeably tighter than the 10-min bases/bunkers cadence.
  const POLL_MS = 90 * 1000;
  // A client that's been off long enough to have a big backlog (or whose very first real poll
  // just landed on a busy stretch) gets one summarized toast instead of flooding the screen.
  const MAX_INDIVIDUAL_TOASTS = 8;
  // event_id is a shared global counter across all item types (not per-client), so "latest - N"
  // is a decent proxy for "the last N-ish items" — used only to give a brand-new install
  // something to show immediately (see loadCursor()) instead of silently bootstrapping to "now"
  // and staying quiet until the next live item happens to arrive.
  const INITIAL_BACKLOG = 8;

  const CATEGORY_META = {
    attack_vector:    { emoji: "🎯", color: "#ef4444" },
    resistance_maxed: { emoji: "🎯", color: "#ef4444" },
    sworn_enemy:      { emoji: "⚔️", color: "#ef4444" },
    border_activity:  { emoji: "⚠️", color: "#f59e0b" },
    resistance_spike: { emoji: "📈", color: "#f59e0b" },
    proxy_takeover:   { emoji: "🔁", color: "#f59e0b" },
    region_upgrade:   { emoji: "🏗️", color: "#38bdf8" },
    alliance_change:  { emoji: "🤝", color: "#a78bfa" },
    nap_pact:         { emoji: "🤝", color: "#a78bfa" },
    new_article:      { emoji: "📰", color: "#94a3b8" },
  };
  const DEFAULT_META = { emoji: "📡", color: "#94a3b8" };
  const metaFor = (category) => CATEGORY_META[category] || DEFAULT_META;

  let active = false;         // WarEraOps master switch + this feature registered
  let featureEnabled = false; // popup toggle ("intelFeedEnabled")
  let loggedIn = false;
  let storageListener = null;
  let pollTimer = null;
  let polling = false;
  let cursor = 0;        // 0 = "bootstrap to now" (backend's own convention, see extension_intel.py)
  let cursorLoaded = false;

  const eff = () => active && featureEnabled && loggedIn;

  const esc = (s) => String(s == null ? "" : s).replace(/[<>&"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));

  // The feed's own description text uses **bold** for emphasis (see BACKEND_API.md) — escape
  // first, then reintroduce just that one bit of markup, so this can never grow into a full/
  // unsafe markdown renderer.
  const formatDescription = (s) =>
    esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");

  const isLoggedOut = (err) =>
    err && (err.code === "not_logged_in" || /not_logged_in/.test(String(err.message || err)));

  // ---- toast UI (Shadow DOM, glass, manual dismiss) ----------------------
  // Bottom-LEFT (base-map's own bases/bunkers toasts already own bottom-right, see
  // tools/base-map/base-overlay.js) so the two stacks never overlap if both are showing at once.
  const CSS = `
    :host { all: initial; }
    .stack {
      position: fixed; left: 18px; bottom: 18px; z-index: 2147483646;
      display: flex; flex-direction: column; gap: 10px; max-width: 320px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", system-ui, sans-serif;
    }
    .card {
      display: flex; align-items: flex-start; gap: 10px; width: 320px; box-sizing: border-box;
      padding: 11px 12px; border-radius: 13px; color: #eef0f4;
      background: rgba(20, 23, 30, 0.72);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-left: 3px solid var(--accent, #94a3b8);
      backdrop-filter: blur(18px) saturate(150%); -webkit-backdrop-filter: blur(18px) saturate(150%);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
      animation: wifIn 0.28s cubic-bezier(0.2, 0.9, 0.3, 1) both;
    }
    @keyframes wifIn { from { opacity: 0; transform: translateY(12px) scale(0.98); } to { opacity: 1; transform: none; } }
    .card.out { animation: wifOut 0.2s ease forwards; }
    @keyframes wifOut { to { opacity: 0; transform: translateX(-16px); } }
    .ico {
      width: 22px; height: 22px; border-radius: 7px; flex: none; margin-top: 1px;
      background: var(--accent, #94a3b8);
      display: flex; align-items: center; justify-content: center; font-size: 12px;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
    }
    .body { flex: 1; min-width: 0; }
    .ttl { font-size: 12.5px; font-weight: 600; letter-spacing: 0.1px; }
    .ttl a { color: inherit; text-decoration: none; }
    .ttl a:hover { text-decoration: underline; }
    .sub { font-size: 11px; margin-top: 3px; color: rgba(238, 240, 244, 0.72); line-height: 1.4; }
    .sub strong { color: #eef0f4; }
    .x {
      all: unset; cursor: pointer; flex: none; margin: -2px -2px 0 0;
      width: 20px; height: 20px; border-radius: 6px; color: rgba(238, 240, 244, 0.5);
      display: flex; align-items: center; justify-content: center; font-size: 15px; line-height: 1;
    }
    .x:hover { background: rgba(255, 255, 255, 0.08); color: #eef0f4; }
    .clear {
      all: unset; cursor: pointer; align-self: flex-start; font-size: 10.5px; font-weight: 600;
      color: rgba(238, 240, 244, 0.6); padding: 4px 10px; border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(20, 23, 30, 0.72);
      backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
    }
    .clear:hover { color: #eef0f4; border-color: rgba(255, 255, 255, 0.22); }
    .clear[hidden] { display: none; }
  `;

  let host, root, stack, clearBtn;
  const shown = new Set(); // dedup keys currently on screen

  const ensureHost = () => {
    if (host) return;
    host = document.createElement("div");
    host.id = "warera-ops-intel-toasts";
    root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;
    stack = document.createElement("div");
    stack.className = "stack";
    clearBtn = document.createElement("button");
    clearBtn.className = "clear";
    clearBtn.hidden = true;
    clearBtn.textContent = "Dismiss all";
    clearBtn.addEventListener("click", () => { for (const c of [...stack.querySelectorAll(".card")]) removeCard(c); });
    stack.appendChild(clearBtn);
    root.append(style, stack);
    document.documentElement.appendChild(host);
  };

  const teardownHost = () => {
    if (host) { host.remove(); host = null; root = null; stack = null; clearBtn = null; }
    shown.clear();
  };

  const updateClearBtn = () => {
    if (clearBtn) clearBtn.hidden = stack.querySelectorAll(".card").length < 2;
  };

  const removeCard = (card) => {
    if (!card || card.classList.contains("out")) return;
    const key = card.dataset.key;
    card.classList.add("out");
    setTimeout(() => { card.remove(); shown.delete(key); updateClearBtn(); }, 200);
  };

  const makeCard = (key, meta, titleHtml, bodyHtml) => {
    if (shown.has(key)) return;
    shown.add(key);
    ensureHost();
    const card = document.createElement("div");
    card.className = "card";
    card.dataset.key = key;
    card.style.setProperty("--accent", meta.color);
    card.innerHTML = `
      <span class="ico">${meta.emoji}</span>
      <span class="body">
        <div class="ttl">${titleHtml}</div>
        <div class="sub">${bodyHtml}</div>
      </span>
      <button class="x" title="Dismiss">&times;</button>`;
    card.querySelector(".x").addEventListener("click", () => removeCard(card));
    stack.insertBefore(card, clearBtn);
    updateClearBtn();
  };

  const itemTitleHtml = (item) =>
    item.link ? `<a href="${esc(item.link)}" target="_blank" rel="noopener">${esc(item.title)}</a>` : esc(item.title);

  const addItemToast = (item) => {
    makeCard("item:" + item.id, metaFor(item.category), itemTitleHtml(item), formatDescription(item.description || ""));
  };

  const addSummaryToast = (items) => {
    const latest = items[items.length - 1];
    addItemToast(latest);
    const rest = items.length - 1;
    if (rest > 0) {
      makeCard(
        "summary:" + latest.id,
        DEFAULT_META,
        `+${rest} earlier intel update${rest === 1 ? "" : "s"}`,
        "Older updates — showing only the latest.",
      );
    }
  };

  function clearAllToasts() {
    if (stack) for (const c of [...stack.querySelectorAll(".card")]) removeCard(c);
  }

  // ---- backend polling ----------------------------------------------------
  async function fetchFeed(since) {
    return browser.runtime.sendMessage({
      type: "WARERA_OPS_AUTHED_FETCH", path: `${PATH}?since=${since}`, method: "GET",
    });
  }

  async function loadCursor() {
    const v = await browser.storage.local.get(CURSOR_KEY);
    if (typeof v[CURSOR_KEY] === "number") {
      cursor = v[CURSOR_KEY];
    } else {
      // First-ever activation for this browser profile — bootstrapping straight to "now" (since=0)
      // shows nothing and stays quiet until the next live item happens to arrive, which reads as
      // "notifications are broken". Look back far enough from the current latest id to surface a
      // handful of recent items on this first poll instead.
      const bootstrap = await fetchFeed(0);
      const latest = typeof bootstrap?.cursor === "number" ? bootstrap.cursor : 0;
      cursor = Math.max(0, latest - INITIAL_BACKLOG);
    }
    cursorLoaded = true;
  }

  async function poll() {
    if (polling || !eff()) return;
    polling = true;
    try {
      if (!cursorLoaded) await loadCursor();
      const data = await fetchFeed(cursor);
      const items = data?.items || [];
      if (items.length) {
        if (items.length > MAX_INDIVIDUAL_TOASTS) addSummaryToast(items);
        else for (const item of items) addItemToast(item);
      }
      if (typeof data?.cursor === "number" && data.cursor !== cursor) {
        cursor = data.cursor;
        await browser.storage.local.set({ [CURSOR_KEY]: cursor });
      }
    } catch (err) {
      if (isLoggedOut(err)) { setLoggedIn(false); return; }
      console.warn("[WarEra Ops] intel feed fetch failed:", err); // network/non-2xx → skip this cycle
    } finally {
      polling = false;
    }
  }

  function schedulePolling() {
    if (eff()) {
      if (!pollTimer) pollTimer = setInterval(poll, POLL_MS);
      poll(); // fetch immediately so a fresh login/toggle doesn't wait up to POLL_MS
    } else if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function setLoggedIn(v) {
    if (loggedIn === v) return;
    loggedIn = v;
    if (!v) clearAllToasts(); // approval lost → nothing intel-related stays on screen
    schedulePolling();
  }

  async function refreshAuth() {
    try {
      const status = await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_STATUS" });
      setLoggedIn(!!status?.loggedIn);
    } catch (_) { setLoggedIn(false); }
  }

  // ---- WarEraOps feature lifecycle ---------------------------------------
  function activate() {
    active = true;

    storageListener = (changes, area) => {
      if (area !== "local") return;
      if (FEATURE_KEY in changes) {
        featureEnabled = changes[FEATURE_KEY].newValue === true;
        schedulePolling();
      }
      // Login/logout lands as token changes in storage (background.js owns these); runtime
      // broadcasts don't reach content scripts, so this is how we notice.
      if ("wopsRefreshToken" in changes || "wopsAccessToken" in changes) refreshAuth();
    };
    browser.storage.onChanged.addListener(storageListener);

    browser.storage.local.get(FEATURE_KEY).then((v) => {
      featureEnabled = v[FEATURE_KEY] === true; // default off (whitelist-gated feature)
      refreshAuth().then(schedulePolling);
    });
  }

  function deactivate() {
    active = false;
    if (storageListener) {
      browser.storage.onChanged.removeListener(storageListener);
      storageListener = null;
    }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    cursorLoaded = false;
    clearAllToasts();
    teardownHost();
  }

  window.WarEraOps.registerFeature({ name: "intelFeed", activate, deactivate });
})();
