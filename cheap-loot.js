// Feature: a small floating panel with two tabs.
//
// "Cheap Loot" lists currently active battles where the least damage is currently needed to beat
// rank 4 of that battle's live round-damage ranking (reward is handed out by rank within a round —
// rank 1 gets the best item, descending from there — so the real "cheap loot" signal is how much
// damage it takes to rank well right now, not any battle-wide total). Reused from the LIVE Damage
// tracker's own MAIN-world helper in tools/dmg-lines/map.js (see its buildCheapLootList for the full
// mechanic and how it was confirmed), via the same postMessage channel it already uses.
//
// "My Battles" lists battles the player is CURRENTLY active in and what item they're on track to
// get, from battleLootSummary.getMyActiveRecap — a single, parameter-less call (see map.js's
// buildMyLootList), far cheaper than the scan the first tab needs.
//
// Off by default (popup toggle "Cheap Loot Finder", under Battle features) — unlike this project's
// other stats, a refresh here fans out up to 3 extra requests per scanned active battle (up to 40
// battles) for the Cheap Loot tab, a real cost on WarEra's own API that shouldn't run silently for
// everyone.
//
// No backend of ours involved — same as the damage tracker, this is WarEra's own public/credentialed
// API data, read live, no whitelist needed.
(function () {
  const CHANNEL = "warera-dmg-lines"; // same postMessage channel tools/dmg-lines already uses
  const FEATURE_KEY = "cheapLootEnabled";
  const PANEL_ID = "warera-ops-cheap-loot-panel";
  const REFRESH_MS = 120000; // heavier scan per refresh than other features — don't hammer this
  // Shown next to a "~" marker whenever an item is read off a nearby rank rather than this exact
  // one (the server doesn't seem to assign a rank's own lootItem instantly) — see map.js's
  // nearestLootItem for how that stand-in is picked.
  const APPROX_TITLE = "Estimated from a nearby rank — this exact rank's item isn't assigned yet";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function fmtDamage(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
    return String(Math.round(n));
  }

  // Same flag URL pattern tools/dmg-lines/overlay.js already uses for its own country combos.
  function flagImg(code) {
    if (!code) return "";
    return `<img src="https://media.warera.io/images/flags/${esc(code)}.svg?v=16" alt=""
      style="width:14px;height:10px;object-fit:cover;border-radius:2px;vertical-align:middle;margin-right:4px;">`;
  }

  // Item codes are a base equipment name plus a tier digit ("boots5", "helmet6"), but vehicles/
  // weapons have no tier suffix ("jet", "tank") — the local icon set (copied from the project's own
  // icons & emotes folder, not fetched from WarEra) is one PNG per base name, so strip any trailing
  // digits to find it. Missing/unmapped codes just quietly show no icon (onerror removes the <img>).
  function equipmentIconUrl(code) {
    if (!code) return null;
    const base = String(code).replace(/\d+$/, "");
    try {
      return browser.runtime.getURL(`assets/images/equipment/${base}.png`);
    } catch (_) {
      return null;
    }
  }

  // Equipment codes are a base slot name plus a tier digit 1-6 ("boots5", "helmet6"); vehicles/
  // weapons encode the same 1-6 tier through their own distinct code instead (confirmed against
  // WarEra's own rarity names and colors, see RARITY_* below): knife=1 (common) through jet=6
  // (mythic) — matches every jet/tank sighting so far always landing on rank 1-2 (mythic/legendary).
  const WEAPON_RARITY = { knife: 1, gun: 2, rifle: 3, sniper: 4, tank: 5, jet: 6 };
  const RARITY_NAMES = ["common", "uncommon", "rare", "epic", "legendary", "mythic"];
  // Read off WarEra's own "Select an item" screen (per-tier icon/price colors), left (mythic) to
  // right (common) there, reversed here to index 0=common.
  const RARITY_COLORS = ["#9aa0a6", "#3bb273", "#3f8fe0", "#a855f7", "#d4a92a", "#d3453b"];

  function itemRarity(code) {
    if (!code) return null;
    const m = String(code).match(/^([a-z]+)(\d)?$/i);
    if (!m) return null;
    if (m[2]) return Math.min(6, Math.max(1, parseInt(m[2], 10)));
    return WEAPON_RARITY[m[1]] || null;
  }

  // "[icon] Epic (288, 45)" — named/colored by rarity instead of the raw code ("jet"/"boots5"),
  // since the icon already conveys the slot. The stat line is just the rolled values, no key labels
  // (attack/criticalChance/etc. are self-evident from context to anyone who plays).
  function fmtLootItem(item) {
    if (!item) return "";
    const skills = item.skills || {};
    const valueStr = Object.values(skills).join(", ");
    const iconUrl = equipmentIconUrl(item.code);
    const icon = iconUrl
      ? `<img src="${esc(iconUrl)}" alt="" onerror="this.remove()"
          style="width:16px;height:16px;object-fit:contain;vertical-align:middle;margin-right:3px;">`
      : "";
    const rarity = itemRarity(item.code);
    const label = rarity ? RARITY_NAMES[rarity - 1] : (item.code || "?");
    const color = rarity ? RARITY_COLORS[rarity - 1] : "#eef0f4";
    const nameHtml = `<span style="color:${color};font-weight:700;">${esc(label)}</span>`;
    return icon + nameHtml + (valueStr ? ` (${esc(valueStr)})` : "");
  }

  // A plain pushState+dispatched popstate event doesn't work here (confirmed: the URL bar updates
  // but WarEra's own view doesn't). WarEra is Next.js, and its router is only reachable from the
  // page's own MAIN-world JS (window.next.router) — not from this isolated content script — so the
  // actual navigation happens over in tools/dmg-lines/map.js's MAIN-world helper; this just asks it
  // to do so, the same way everything else here goes through that same postMessage channel.
  function navigate(path) {
    if (location.pathname === path) return;
    window.postMessage({ __wdl: CHANNEL, kind: "navigateTo", path }, window.location.origin);
  }

  function makeDraggable(panel, handle) {
    let dragging = false, offX = 0, offY = 0;
    handle.addEventListener("mousedown", (e) => {
      if (e.target.closest("[data-close]")) return;
      dragging = true;
      const r = panel.getBoundingClientRect();
      offX = e.clientX - r.left;
      offY = e.clientY - r.top;
      panel.style.right = "auto";
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      panel.style.left = Math.max(0, Math.min(window.innerWidth - 40, e.clientX - offX)) + "px";
      panel.style.top = Math.max(0, Math.min(window.innerHeight - 40, e.clientY - offY)) + "px";
    });
    window.addEventListener("mouseup", () => { dragging = false; });
  }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    Object.assign(panel.style, {
      position: "fixed", top: "80px", right: "16px", width: "300px", maxHeight: "65vh",
      display: "flex", flexDirection: "column", zIndex: "2147483000",
      background: "rgba(20,22,26,0.96)", border: "1px solid rgba(255,255,255,0.12)",
      borderRadius: "10px", boxShadow: "0 4px 24px rgba(0,0,0,0.5)", color: "#eef0f4",
      font: "12px/1.4 -apple-system, system-ui, sans-serif",
    });
    panel.innerHTML = `
      <div data-drag-handle style="display:flex;align-items:center;justify-content:space-between;
        padding:8px 10px;border-bottom:1px solid rgba(255,255,255,0.1);cursor:move;
        font-weight:700;font-size:13px;flex:0 0 auto;">
        <span>Cheap Loot Finder</span>
        <span data-close title="Turn off (WarEra Ops popup)"
          style="cursor:pointer;opacity:0.7;padding:0 4px;">✕</span>
      </div>
      <div style="display:flex;gap:4px;padding:6px 8px 0;flex:0 0 auto;">
        <button data-tab="cheap" type="button" style="flex:1;cursor:pointer;border:none;
          border-radius:6px 6px 0 0;padding:5px 0;font:inherit;font-weight:600;">Cheap Loot</button>
        <button data-tab="mine" type="button" style="flex:1;cursor:pointer;border:none;
          border-radius:6px 6px 0 0;padding:5px 0;font:inherit;font-weight:600;">My Battles</button>
      </div>
      <div data-body style="padding:6px 8px;overflow-y:auto;"></div>
    `;
    document.body.appendChild(panel);
    panel.querySelector("[data-close]").addEventListener("click", () => {
      browser.storage.local.set({ [FEATURE_KEY]: false });
    });
    panel.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => setActiveTab(btn.getAttribute("data-tab")));
    });
    makeDraggable(panel, panel.querySelector("[data-drag-handle]"));
    updateTabStyles(panel);
    return panel;
  }

  function updateTabStyles(panel) {
    panel.querySelectorAll("[data-tab]").forEach((btn) => {
      const on = btn.getAttribute("data-tab") === activeTab;
      btn.style.background = on ? "rgba(255,255,255,0.1)" : "transparent";
      btn.style.color = on ? "#eef0f4" : "rgba(238,240,244,0.55)";
    });
  }

  function setActiveTab(tab) {
    if (tab === activeTab) return;
    activeTab = tab;
    updateTabStyles(ensurePanel());
    renderActiveTab();
  }

  function removePanel() {
    const p = document.getElementById(PANEL_ID);
    if (p) p.remove();
  }

  // Filled in from every "cheapLoot" response (see map.js's buildCheapLootList) — how many active
  // battles exist in total right now vs. how many this particular scan actually covered. Lets the
  // "scan more" button know whether there's anything left to find at all (e.g. if under 40 battles
  // are active server-wide, the default scan already saw everything — showing a bigger-scan button
  // in that case would do nothing except make the same set of battles take longer to re-fetch).
  let lastTotalActive = 0;
  let lastScannedCount = 0;

  // Runs the default background scan (CHEAP_LOOT_SCAN_CAP, 40 battles) on its own timer — this is a
  // one-off, user-triggered pass over EVERY currently active battle instead, so the ongoing
  // automatic cost stays low.
  function requestBigScan() {
    const panel = ensurePanel();
    const body = panel.querySelector("[data-body]");
    body.innerHTML = `<div style="opacity:0.6;padding:6px 2px;">
      Scanning all ${lastTotalActive} active battles — this takes longer than the usual refresh…</div>`;
    cheapReqId++;
    window.postMessage(
      { __wdl: CHANNEL, kind: "requestCheapLoot", scanCap: "all", reqId: cheapReqId },
      window.location.origin
    );
  }

  function scanMoreRow() {
    if (lastTotalActive === 0) return ""; // no response yet — nothing to compare against
    // Nothing more to find — the last scan (the default 40-battle one, or an earlier "scan all")
    // already covered every active battle that exists right now.
    if (lastScannedCount >= lastTotalActive) return "";
    return `<div data-scan-more style="cursor:pointer;text-align:center;padding:5px;
      margin-bottom:6px;border-radius:6px;background:rgba(255,255,255,0.06);font-size:11px;
      opacity:0.85;">Scan all ${lastTotalActive} active battles instead of just ${lastScannedCount} (slower)</div>`;
  }

  function renderCheap(battles) {
    const panel = ensurePanel();
    const body = panel.querySelector("[data-body]");
    const more = scanMoreRow();
    if (!battles || battles.length === 0) {
      body.innerHTML = more + `<div style="opacity:0.6;padding:6px 2px;">Scanning active battles…</div>`;
      const btn = body.querySelector("[data-scan-more]");
      if (btn) btn.addEventListener("click", requestBigScan);
      return;
    }
    body.innerHTML = more + battles.map((b) => {
      const ownLine = !b.own
        ? ""
        : b.own.position === -1
        ? `<div style="opacity:0.55;font-style:italic;">You haven't fought here this round</div>`
        : `<div style="color:${b.own.qualifies ? "#8fd19e" : "#e2a3a3"};">
             You: #${b.own.position}, ${fmtDamage(b.own.value)} dmg —
             ${b.own.qualifies ? "already past rank 4" : "not past rank 4 yet"}
             ${b.own.item
               ? ` (${b.own.itemExact ? "" : `<span title="${esc(APPROX_TITLE)}">~</span>`}${fmtLootItem(b.own.item)})`
               : ""}
           </div>`;
      return `
      <div data-row data-battle-id="${esc(b.battleId)}" style="cursor:pointer;
        padding:6px 6px;border-radius:6px;margin-bottom:2px;">
        <div style="display:flex;justify-content:space-between;gap:6px;font-weight:600;">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
            ${flagImg(b.defender.code)}${esc(b.defender.name)} vs ${flagImg(b.attacker.code)}${esc(b.attacker.name)}
          </span>
          <span style="color:#8fd19e;flex:0 0 auto;"
            title="Damage needed to beat rank 4 of this round's damage ranking, on the cheaper side — a fixed reference rank, comparable across battles regardless of how many are fighting">
            ${fmtDamage(b.threshold)} dmg
          </span>
        </div>
        <div style="opacity:0.65;">
          ${esc(b.regionName || "")}${b.regionName ? " · " : ""}join as ${b.thresholdSide}
          · <span title="How many players are in that side's current-round damage ranking right now">
              ${b.entrants} ranked this round
            </span>
          ${b.thresholdItem
            ? ` · would get ${b.thresholdItemExact ? "" : `<span title="${esc(APPROX_TITLE)}">~</span>`}${fmtLootItem(b.thresholdItem)}`
            : ""}
        </div>
        ${ownLine}
      </div>
    `;
    }).join("");
    wireRows(body);
    body.querySelector("[data-scan-more]").addEventListener("click", requestBigScan);
  }

  function wireRows(body) {
    body.querySelectorAll("[data-row]").forEach((row) => {
      row.addEventListener("mouseenter", () => { row.style.background = "rgba(255,255,255,0.07)"; });
      row.addEventListener("mouseleave", () => { row.style.background = "transparent"; });
      row.addEventListener("click", () => navigate("/battle/" + row.getAttribute("data-battle-id")));
    });
  }

  function renderMine(battles) {
    const panel = ensurePanel();
    const body = panel.querySelector("[data-body]");
    if (!battles || battles.length === 0) {
      body.innerHTML = `<div style="opacity:0.6;padding:6px 2px;">
        No active battles found — their damage recap only tracks battles you've recently fought in.</div>`;
      return;
    }
    body.innerHTML = battles.map((b) => {
      const rows = [];
      if (b.battleItem) {
        rows.push(`<div>Battle: #${b.battleItem.rank} → ${fmtLootItem(b.battleItem.item)}</div>`);
      }
      if (b.roundItem) {
        rows.push(`<div>Round: #${b.roundItem.rank} → ${fmtLootItem(b.roundItem.item)}</div>`);
      }
      if (rows.length === 0) {
        rows.push(`<div style="opacity:0.55;font-style:italic;">Not enough damage yet for a reward</div>`);
      }
      return `
      <div data-row data-battle-id="${esc(b.battleId)}" style="cursor:pointer;
        padding:6px 6px;border-radius:6px;margin-bottom:4px;">
        <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
          ${flagImg(b.defender.code)}${esc(b.defender.name)} vs ${flagImg(b.attacker.code)}${esc(b.attacker.name)}
        </div>
        <div style="opacity:0.65;">
          ${esc(b.regionName || "")}${b.regionName ? " · " : ""}${fmtDamage(b.totalDmg)} dmg · ${b.hits} hits
        </div>
        ${rows.join("")}
      </div>
    `;
    }).join("");
    wireRows(body);
  }

  let lastCheapBattles = [];
  let lastMineBattles = [];
  let activeTab = "cheap";

  function renderActiveTab() {
    if (activeTab === "cheap") renderCheap(lastCheapBattles);
    else renderMine(lastMineBattles);
  }

  let active = false;
  let featureEnabled = false; // popup key "cheapLootEnabled" — default OFF, see file-top comment
  let storageListener = null;
  let refreshTimer = null;

  // reqId per channel lets onMessage tell a stale response (e.g. a slow 40-battle auto-refresh that
  // was already in flight when "scan more" was clicked) apart from the response to whichever request
  // was sent most recently — otherwise an older, faster-resolving request can silently overwrite a
  // newer one's still-loading result, making a slower scan look like it finished instantly when it
  // actually just got stomped. Only the response matching the LATEST sent reqId is ever rendered.
  let cheapReqId = 0;
  let mineReqId = 0;

  function requestRefresh() {
    cheapReqId++;
    window.postMessage({ __wdl: CHANNEL, kind: "requestCheapLoot", reqId: cheapReqId }, window.location.origin);
    mineReqId++;
    window.postMessage({ __wdl: CHANNEL, kind: "requestMyLoot", reqId: mineReqId }, window.location.origin);
  }

  function onMessage(e) {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (!d || d.__wdl !== CHANNEL) return;
    if (!active || !featureEnabled) return;
    if (d.kind === "cheapLoot") {
      if (d.reqId !== cheapReqId) return; // superseded by a newer request — ignore
      lastCheapBattles = d.battles || [];
      lastTotalActive = Number(d.totalActive) || 0;
      lastScannedCount = Number(d.scannedCount) || 0;
      if (activeTab === "cheap") renderCheap(lastCheapBattles);
    } else if (d.kind === "myLoot") {
      if (d.reqId !== mineReqId) return;
      lastMineBattles = d.battles || [];
      if (activeTab === "mine") renderMine(lastMineBattles);
    }
  }

  function sync() {
    if (!active || !window.WarEraOps.isEnabled() || !featureEnabled) {
      removePanel();
      if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
      return;
    }
    ensurePanel();
    requestRefresh();
    if (!refreshTimer) refreshTimer = setInterval(requestRefresh, REFRESH_MS);
  }

  function activate() {
    active = true;
    window.addEventListener("message", onMessage);

    storageListener = (changes, area) => {
      if (area !== "local" || !(FEATURE_KEY in changes)) return;
      featureEnabled = changes[FEATURE_KEY].newValue === true;
      sync();
    };
    browser.storage.onChanged.addListener(storageListener);
    browser.storage.local.get(FEATURE_KEY).then((v) => {
      featureEnabled = v[FEATURE_KEY] === true; // default off
      sync();
    });
  }

  function deactivate() {
    active = false;
    window.removeEventListener("message", onMessage);
    if (storageListener) {
      browser.storage.onChanged.removeListener(storageListener);
      storageListener = null;
    }
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    removePanel();
  }

  window.WarEraOps.registerFeature({ name: "cheapLoot", activate, deactivate });
})();
