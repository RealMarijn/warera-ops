// Settings UI (markup in menu.html). There is no browser-action popup anymore: ops-window.js renders
// menu.html's markup into the floating window's "Settings" tab (inside a shadow root) and calls
// initSettings(shadowRoot) — see the bottom of this file. Opening menu.html directly still works.
// Each toggle drives one storage key that a content-script subsystem watches:

//   warera-ops-enabled    -> the extra-stats features (common.js framework)
//   wdlEnabled            -> the damage-lines overlay (tools/dmg-lines)
//   wdlCountryEnabled     -> the "Country damage" card (tools/dmg-lines), independent of wdlEnabled
//   coreColorsEnabled     -> the core-country-colors map mode (tools/dmg-lines/map.js)
//   regionStatusEnabled   -> the capitals/unlinked-regions overlay (tools/dmg-lines/map.js) —
//                            mutually exclusive with coreColorsEnabled, see MUTUALLY_EXCLUSIVE below
//   warPriorityEnabled    -> the war-priority arrow overlay (tools/dmg-lines/map.js)
//   showProxyEnabled      -> the proxy-country overlay (tools/dmg-lines), whitelist-gated
//   battleBonusEnabled    -> the per-side damage-bonus breakdown on battle pages (battle-bonus.js)
//   inventoryExportEnabled       -> the "Export JSON" button on the inventory page (inventory-export.js)
//   accountInventoryValueEnabled -> total inventory value on country/MU account pages (account-inventory-value.js)
//   intelFeedEnabled      -> third-party intel feed notifications (intel-feed.js), whitelist-gated
//   spendableRegenEnabled -> HP/Hunger "safe to spend before debuff ends" HUD label (hud-regen.js)
//   lootThresholdsEnabled -> in-battle per-rarity loot-threshold row (loot-thresholds.js)
// Loot sniper / profit tracking / craft advisor have no toggle here — they're tabs in the window.
//
// Returns { show, hide } so the embedding tab can pause the server-connection poll while hidden.
function initSettings(root) {
  // The heading's version is hidden in the floating window's Settings tab; the footer one shows there.
  try {
    const v = browser.runtime.getManifest().version;
    const versionEl = root.getElementById("ops-version");
    if (versionEl) versionEl.textContent = "v" + v;
    const footEl = root.getElementById("ops-version-foot");
    if (footEl) footEl.textContent = "WarEra Ops v" + v;
  } catch (_) {}
  const toggles = [
    { el: root.getElementById("toggle-stats"), key: "warera-ops-enabled", defaultOn: true },
    { el: root.getElementById("toggle-dmg"), key: "wdlEnabled", defaultOn: false },
    { el: root.getElementById("toggle-country-dmg"), key: "wdlCountryEnabled", defaultOn: false },
    { el: root.getElementById("toggle-spendable-regen"), key: "spendableRegenEnabled", defaultOn: true },
    { el: root.getElementById("toggle-launcher"), key: "opsLauncherEnabled", defaultOn: true },
    // Badges + summary bar on the Companies page (workforce.js). The Workforce tab itself is always there.
    { el: root.getElementById("toggle-workforce-inline"), key: "workforceInlineEnabled", defaultOn: true },
    // Off by default — a bigger visual change to the map than the others, opt-in.
    { el: root.getElementById("toggle-core-colors"), key: "coreColorsEnabled", defaultOn: false },
    // Off by default, same reasoning — also mutually exclusive with coreColorsEnabled above (see
    // MUTUALLY_EXCLUSIVE below), so only one of the two region-fill overlays is ever on at once.
    { el: root.getElementById("toggle-region-status"), key: "regionStatusEnabled", defaultOn: false },
    // Off by default — scanning every country's war list is the heaviest of these toggles, opt-in.
    { el: root.getElementById("toggle-war-priority"), key: "warPriorityEnabled", defaultOn: false },
    { el: root.getElementById("toggle-sr"), key: "srMapEnabled", defaultOn: false },
    { el: root.getElementById("toggle-bases"), key: "showBasesEnabled", defaultOn: false },
    { el: root.getElementById("toggle-bunkers"), key: "showBunkersEnabled", defaultOn: false },
    { el: root.getElementById("toggle-resistance"), key: "showResistanceEnabled", defaultOn: false },
    { el: root.getElementById("toggle-proxy"), key: "showProxyEnabled", defaultOn: true },
    // Battle-view stat features (watched by their own feature scripts, e.g. battle-contracts.js).
    { el: root.getElementById("toggle-open-contracts"), key: "openContractsEnabled", defaultOn: true },
    { el: root.getElementById("toggle-battle-bonus"), key: "battleBonusEnabled", defaultOn: true },
    // Off by default, opt-in — pages the battle ranking per rarity (no login), NOT auth-gated.
    { el: root.getElementById("toggle-loot-thresholds"), key: "lootThresholdsEnabled", defaultOn: false },
    // Sums item "current value" in the Ongoing-battles Expected-loot modal (expected-loot-value.js). No login.
    { el: root.getElementById("toggle-expected-loot-value"), key: "expectedLootValueEnabled", defaultOn: true },
    // Inventory/account page features (watched by their own feature scripts).
    { el: root.getElementById("toggle-inventory-export"), key: "inventoryExportEnabled", defaultOn: true },
    { el: root.getElementById("toggle-account-value"), key: "accountInventoryValueEnabled", defaultOn: true },
    { el: root.getElementById("toggle-intel"), key: "intelFeedEnabled", defaultOn: false },
  ];

  const keys = toggles.map((t) => t.key);
  browser.storage.local.get(keys).then((v) => {
    for (const t of toggles) {
      t.el.checked = t.key in v ? v[t.key] === true : t.defaultOn;
    }
    updateMapCount();
    updateBattleCount();
    updateInventoryCount();
  });

  // Core country colors and capitals/unlinked regions both recolor the map's regions — having both
  // on at once would be visually confusing, so checking one here turns the other off (map.js also
  // enforces this independently, but doing it here too keeps the popup's checkboxes/storage honest).
  const MUTUALLY_EXCLUSIVE = { coreColorsEnabled: "regionStatusEnabled", regionStatusEnabled: "coreColorsEnabled" };

  for (const t of toggles) {
    t.el.addEventListener("change", () => {
      const updates = { [t.key]: t.el.checked };
      const partnerKey = MUTUALLY_EXCLUSIVE[t.key];
      if (t.el.checked && partnerKey) {
        const partner = toggles.find((x) => x.key === partnerKey);
        if (partner && partner.el.checked) {
          partner.el.checked = false;
          updates[partnerKey] = false;
          // Setting .checked in JS doesn't fire the partner's own "change" listener (which is what
          // normally keeps the "N on" map-features badge in sync) — refresh it here instead.
          updateMapCount();
        }
      }
      browser.storage.local.set(updates);
    });
  }

  // ── "Map features" collapsible group ──────────────────────────────────────
  // Strategic resources, core-country-colors, bases and bunkers all live under
  // a single expandable section. The header shows how many of them are on so
  // the state is visible while the group is collapsed (its default).
  const mapFeatureKeys = [
    "srMapEnabled", "coreColorsEnabled", "regionStatusEnabled", "warPriorityEnabled", "showBasesEnabled",
    "showBunkersEnabled", "showResistanceEnabled", "showProxyEnabled",
  ];
  const mapFeatureEls = mapFeatureKeys
    .map((key) => toggles.find((t) => t.key === key)?.el)
    .filter(Boolean);
  const mapBtn = root.getElementById("map-features-btn");
  const mapSubmenu = root.getElementById("map-submenu");
  const mapCountEl = root.getElementById("map-count");

  // Bases/bunkers/resistance/proxy/damage-bonuses all pull from the whitelist-gated backend
  // (every /api/ext/... endpoint requires it, no exceptions — see BACKEND_API.md). Their menu rows
  // only exist for logged-in (approved) users — hidden until auth resolves, and not counted in the
  // "N on" pill while hidden.
  const authGatedEls = new Set(
    ["showBasesEnabled", "showBunkersEnabled", "showResistanceEnabled", "showProxyEnabled", "battleBonusEnabled", "intelFeedEnabled"]
      .map((k) => toggles.find((t) => t.key === k)?.el).filter(Boolean),
  );
  const authGatedRows = [
    root.getElementById("row-bases"),
    root.getElementById("row-bunkers"),
    root.getElementById("row-resistance"),
    root.getElementById("row-proxy"),
    root.getElementById("row-battle-bonus"),
    root.getElementById("row-intel"),
  ].filter(Boolean);
  let authGated = true; // assume not-approved until WARERA_OPS_AUTH_STATUS says otherwise

  function applyAuthGate(loggedIn) {
    authGated = !loggedIn;
    for (const row of authGatedRows) row.hidden = authGated;
    updateMapCount();
    updateBattleCount();
    // Rows just appeared/disappeared — if either group happens to already be open, its pinned
    // max-height (set from scrollHeight when it was opened) is now stale.
    refreshOpenSubmenuHeight(mapSubmenu);
    refreshOpenSubmenuHeight(battleSubmenu);
  }

  function updateMapCount() {
    if (!mapCountEl) return;
    const n = mapFeatureEls.filter((el) => el.checked && !(authGated && authGatedEls.has(el))).length;
    mapCountEl.textContent = `${n} on`;
    mapCountEl.hidden = n === 0;
  }

  // Sets the submenu's max-height from its real content height (scrollHeight) rather than a fixed
  // CSS number — the fixed 520px this used to be pinned to quietly clipped mid-row once enough
  // toggles (war priority, capitals/unlinked regions, ...) pushed the map group past it. Also called
  // whenever a row's hidden state changes (see applyAuthGate) so an already-open group doesn't stay
  // sized for however many rows happened to be visible when it was opened.
  function setSubmenuOpen(btn, submenu, open) {
    submenu.classList.toggle("open", open);
    submenu.style.maxHeight = open ? `${submenu.scrollHeight}px` : "0";
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }
  function refreshOpenSubmenuHeight(submenu) {
    if (submenu && submenu.classList.contains("open")) {
      submenu.style.maxHeight = `${submenu.scrollHeight}px`;
    }
  }

  if (mapBtn && mapSubmenu) {
    mapBtn.addEventListener("click", () => {
      setSubmenuOpen(mapBtn, mapSubmenu, !mapSubmenu.classList.contains("open"));
    });
  }
  for (const el of mapFeatureEls) el.addEventListener("change", updateMapCount);

  // ── "Battle features" collapsible group ───────────────────────────────────
  // Same accordion pattern as the map group, for stat features injected into the
  // battle view (currently just Open contracts).
  const battleFeatureKeys = ["openContractsEnabled", "battleBonusEnabled", "lootThresholdsEnabled", "expectedLootValueEnabled"];
  const battleFeatureEls = battleFeatureKeys
    .map((key) => toggles.find((t) => t.key === key)?.el)
    .filter(Boolean);
  const battleBtn = root.getElementById("battle-features-btn");
  const battleSubmenu = root.getElementById("battle-submenu");
  const battleCountEl = root.getElementById("battle-count");

  function updateBattleCount() {
    if (!battleCountEl) return;
    const n = battleFeatureEls.filter((el) => el.checked && !(authGated && authGatedEls.has(el))).length;
    battleCountEl.textContent = `${n} on`;
    battleCountEl.hidden = n === 0;
  }

  if (battleBtn && battleSubmenu) {
    battleBtn.addEventListener("click", () => {
      setSubmenuOpen(battleBtn, battleSubmenu, !battleSubmenu.classList.contains("open"));
    });
  }
  for (const el of battleFeatureEls) el.addEventListener("change", updateBattleCount);

  // ── "Inventory" collapsible group ──────────────────────────────────────────
  // Same accordion pattern as the map/battle groups, for stat features on
  // inventory/account pages.
  const inventoryFeatureKeys = ["inventoryExportEnabled", "accountInventoryValueEnabled"];
  const inventoryFeatureEls = inventoryFeatureKeys
    .map((key) => toggles.find((t) => t.key === key)?.el)
    .filter(Boolean);
  const inventoryBtn = root.getElementById("inventory-features-btn");
  const inventorySubmenu = root.getElementById("inventory-submenu");
  const inventoryCountEl = root.getElementById("inventory-count");

  function updateInventoryCount() {
    if (!inventoryCountEl) return;
    const n = inventoryFeatureEls.filter((el) => el.checked).length;
    inventoryCountEl.textContent = `${n} on`;
    inventoryCountEl.hidden = n === 0;
  }

  if (inventoryBtn && inventorySubmenu) {
    inventoryBtn.addEventListener("click", () => {
      setSubmenuOpen(inventoryBtn, inventorySubmenu, !inventorySubmenu.classList.contains("open"));
    });
  }
  for (const el of inventoryFeatureEls) el.addEventListener("change", updateInventoryCount);

  // ── Discord login (whitelist-gated access to our backend) ─────────────────
  // All the actual auth logic (pairing, token storage, refresh) lives in
  // background.js — this is just a thin status display + two buttons.
  const authStatusEl = root.getElementById("auth-status");
  const authNameEl = root.getElementById("auth-name");
  const authBtn = root.getElementById("auth-btn");
  const authNoteEl = root.getElementById("auth-note");

  let authBusy = false;

  function renderAuth(status) {
    authStatusEl.classList.toggle("on", !!status.loggedIn);
    if (status.loggedIn) {
      authNameEl.textContent = status.username ? `Logged in as ${status.username}` : "Logged in";
      authBtn.textContent = "Logout";
      authBtn.dataset.act = "logout";
    } else {
      authNameEl.textContent = "Not logged in";
      authBtn.textContent = "Login with Discord";
      authBtn.dataset.act = "login";
    }
    authBtn.disabled = authBusy;
    applyAuthGate(!!status.loggedIn); // hide bases/bunkers rows unless approved
  }

  function setNote(text, isError) {
    authNoteEl.textContent = text || "";
    authNoteEl.classList.toggle("error", !!isError);
  }

  async function refreshAuthUI() {
    const status = await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_STATUS" });
    renderAuth(status || { loggedIn: false });
    connRowEl.hidden = !status?.loggedIn;
    if (status?.loggedIn) checkConnection();
  }

  // ── Server connection check ────────────────────────────────────────────────
  // Being logged in only proves we once had a valid token — it says nothing
  // about whether the backend is actually reachable *right now*, or whether a
  // since-revoked/de-whitelisted token would still be accepted. /api/ext/whoami
  // is cheap and requires a live, whitelist-checked bearer token, so a
  // successful call is real evidence of a working connection, not just cached
  // local state. Only shown (and only polled) while logged in — a non-
  // whitelisted user can never reach this state in the first place.
  const connRowEl = root.getElementById("conn-row");
  const connStatusEl = root.getElementById("conn-status");
  const connNameEl = root.getElementById("conn-name");

  let connCheckBusy = false;

  async function checkConnection() {
    if (connCheckBusy) return;
    connCheckBusy = true;
    try {
      await browser.runtime.sendMessage({
        type: "WARERA_OPS_AUTHED_FETCH",
        path: "/api/ext/whoami",
        method: "GET",
      });
      connStatusEl.classList.add("on");
      connNameEl.textContent = "Connected to server";
    } catch (err) {
      connStatusEl.classList.remove("on");
      connNameEl.textContent = "Can't reach server";
    } finally {
      connCheckBusy = false;
    }
  }

  // Only polls while the settings view is actually on screen (see show/hide below) — embedded in the
  // window, this script lives as long as the WarEra tab, so an unconditional interval would ping the
  // backend every 4s for every open tab.
  let connTimer = null;
  function show() {
    if (connTimer) return;
    if (!connRowEl.hidden) checkConnection();
    refreshApiUse();
    connTimer = setInterval(() => {
      if (!connRowEl.hidden) checkConnection();
      refreshApiUse();
    }, 4000);
  }

  // How much of WarEra's API rate limit (100 requests/min, shared with the game itself) WarEra Ops
  // used in the last minute — from background.js's counter. Helps tell whether the extension is the
  // reason the game feels slow (it isn't, while this stays well below the limit).
  const apiUseEl = root.getElementById("api-use");
  async function refreshApiUse() {
    if (!apiUseEl) return;
    let s = null;
    try { s = await browser.runtime.sendMessage({ type: "WARERA_OPS_API_STATS" }); } catch (_) {}
    if (!s) { apiUseEl.textContent = ""; return; }
    const limit = s.limit || 100;
    let text = `Game API: ${s.lastMinute} request${s.lastMinute === 1 ? "" : "s"} by WarEra Ops in the last minute (the game allows ${limit}/min, shared with the game itself)`;
    if (typeof s.remaining === "number") text += ` · ${s.remaining} left right now`;
    if (s.blockedFor > 0) text += ` · rate limited, paused for ${s.blockedFor}s`;
    else if (s.last429Ago !== null && s.last429Ago < 600) text += ` · last rate limit ${Math.round(s.last429Ago / 60)} min ago`;
    apiUseEl.textContent = text + ".";
    apiUseEl.title = (s.top && s.top.length ? "Most requests: " + s.top.map(([k, n]) => `${k} (${n})`).join(", ") + ". " : "") +
      "Counts what goes through the extension's background — all the heavy features (loot sniper, loot thresholds, money totals, rankings). A few small direct calls aren't counted.";
    apiUseEl.classList.toggle("warn", s.blockedFor > 0 || s.lastMinute >= limit * 0.5);
  }
  function hide() {
    if (connTimer) { clearInterval(connTimer); connTimer = null; }
  }

  const DENY_REASONS = {
    not_whitelisted: "That Discord account isn't on the WarEra Ops whitelist. To request access, message RealMarijn on Discord or in-game.",
    expired: "Login link expired — try again.",
    timeout: "Login timed out — try again.",
    start_failed: "Couldn't reach the backend — try again.",
    tab_open_failed: "Couldn't open the Discord login tab — try again.",
    error: "Something went wrong — try again.",
  };

  authBtn.addEventListener("click", async () => {
    const act = authBtn.dataset.act;
    authBusy = true;
    authBtn.disabled = true;
    setNote("");

    try {
      if (act === "logout") {
        await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_LOGOUT" });
        return;
      }

      authNameEl.textContent = "Opening Discord login…";
      setNote("A tab should open in a moment — complete the login there.");
      const result = await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_LOGIN" });
      if (!result?.ok) {
        setNote(DENY_REASONS[result?.reason] || "Login failed — try again.", true);
      } else {
        setNote("");
      }
    } catch (err) {
      // e.g. the message channel died (service worker got killed mid-request) —
      // without this, the button would stay stuck on "Waiting..." forever with
      // no feedback at all.
      console.error("[WarEra Ops] auth action failed:", err);
      setNote("Something went wrong — try again.", true);
    } finally {
      authBusy = false;
      await refreshAuthUI();
    }
  });

  // Live-update during login. background.js broadcasts WARERA_OPS_AUTH_CHANGED, but runtime broadcasts
  // only reach extension pages, not content scripts — so the embedded copy also watches the token keys
  // background.js writes (same signal loot-sniper.js uses).
  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "WARERA_OPS_AUTH_CHANGED") refreshAuthUI();
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && ("wopsRefreshToken" in changes || "wopsAccessToken" in changes)) refreshAuthUI();
  });

  refreshAuthUI();
  return { show, hide };
}

if (document.getElementById("toggle-stats")) {
  initSettings(document).show(); // menu.html opened directly as an extension page
} else if (window.WarEraOps) {
  window.WarEraOps.initSettings = initSettings; // content-script copy, used by ops-window.js
}
