// Feature: on a battle page, injects one line right under the game's own "your damage this battle"
// summary showing, PER gear rarity, the minimum damage needed to still snipe loot of that rarity in
// this battle — as a coloured star per rarity + the damage, e.g. "★ 13k · ★ 212k · ★ 4.5M".
//
// Why: the game only lets you eyeball loot thresholds by scrolling the ranking and mashing "load
// more"; a competing tool showed only red/gold. This computes every rarity's cutoff for you at a
// glance, so you can see exactly how much more to deal to grab e.g. some extra epic.
//
// How (confirmed live — see memory warera-loot-ranking-api): the battle's MERGED damage ranking
// (both sides, value-descending) pre-assigns a loot item to every rank; rarity decreases with depth,
// so the cheapest snipe for a rarity is the DEEPEST rank still holding it (= lowest `value`). We page
// the battle-pool ranking (battleId, side:"merged") down, keeping the lowest value seen per rarity,
// until the loot table ends. Scoped to the BATTLE pool because that's what the number we sit under is
// (the game's summary shows battle-cumulative merged damage — confirmed it equals
// battleRanking.getUserRankingPosition{battleId,side:merged}.value).
//
// Cost: reaching the low rarities (blue/green) means paging deep (their cutoffs sit hundreds–thousands
// of ranks down), so this is opt-in (default OFF), cached per battle, and renders progressively
// (red/gold/purple resolve in the first pages, blue/green fill in as it goes). Game API only — no login.
(function () {
  const FEATURE_KEY = "lootThresholdsEnabled";
  const MARKER = "data-warera-ops-loot-thresholds";
  const MAX_PAGES = 40;        // safety cap (×100 ranks) — loot tables in huge battles run very deep
  const CACHE_TTL_MS = 300000; // re-scan a battle at most this often; thresholds drift slowly

  // Stable WarEra SVG glyph prefixes used to anchor on the player's own battle-summary row (hits +
  // damage + money together) rather than any hashed class — see CLAUDE.md's anchoring note.
  const DMG_GLYPH = "M6.23316 8.59556";   // flame = damage
  const MONEY_GLYPH = "M12 5C7.031 5";    // coin = money
  const HITS_GLYPH = "M10.76,8.69";       // the hit-count icon

  const WEAPON_RARITY = { knife: 1, gun: 2, rifle: 3, sniper: 4, tank: 5, jet: 6 };
  const RARITY_NAMES = ["Common", "Uncommon", "Rare", "Epic", "Legendary", "Mythic"];
  const RARITY_COLORS = ["#9aa0a6", "#3bb273", "#3f8fe0", "#a855f7", "#d4a92a", "#d3453b"];
  function itemRarity(code) {
    const m = String(code || "").match(/^([a-z]+)(\d)?$/i);
    if (!m) return null;
    if (m[2]) return Math.min(6, Math.max(1, parseInt(m[2], 10)));
    return WEAPON_RARITY[m[1]] || null;
  }
  function fmtDamage(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, "") + "k";
    return String(Math.round(n));
  }
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function api(endpoint, params) {
    const raw = await browser.runtime.sendMessage({ type: "WARERA_OPS_FETCH", endpoint, params });
    return raw && raw.result ? raw.result.data : raw;
  }

  function extractBattleId() {
    const m = location.pathname.match(/\/battle\/([a-fA-F0-9]{24})/);
    return m ? m[1] : null;
  }

  // ── anchor: the player's own battle-summary row (the one with hits + damage + money clusters) ────
  function findSummaryRow() {
    const flames = Array.from(document.querySelectorAll("svg path"))
      .filter((p) => (p.getAttribute("d") || "").startsWith(DMG_GLYPH));
    for (const flame of flames) {
      let el = flame.parentElement;
      for (let i = 0; i < 6 && el; i++, el = el.parentElement) {
        const hasMoney = el.querySelector("svg path[d^='M12 5C7.031 5']");
        const hasHits = el.querySelector("svg path[d^='M10.76,8.69']");
        if (hasMoney && hasHits) return el; // tightest ancestor holding all three = the summary row
      }
    }
    return null;
  }

  // ── scan: lowest (deepest) loot value per rarity in the battle pool ──────────────────────────────
  async function scanThresholds(battleId, onProgress) {
    const cheapest = {}; // rarity -> { value, code }
    let cursor, pages = 0;
    while (pages < MAX_PAGES) {
      pages++;
      if (battleId !== state.battleId) return cheapest; // navigated away — bail
      const input = { battleId, side: "merged", type: "user", dataType: "damage", limit: 100 };
      if (cursor) input.cursor = cursor;
      let d;
      try { d = await api("battleRanking.getRanking", input); } catch (_) { break; }
      const items = (d && d.items) || [];
      if (!items.length) break;
      let anyLoot = false;
      for (const it of items) {
        if (!it.lootItem) continue;
        anyLoot = true;
        const r = itemRarity(it.lootItem.code);
        if (r) cheapest[r] = { value: it.value, code: it.lootItem.code }; // descending → keep overwriting
      }
      if (onProgress) onProgress(cheapest, false);
      if (!anyLoot) break;                 // past the end of the loot table
      cursor = d && d.nextCursor;
      if (!cursor) break;
    }
    return cheapest;
  }

  // ── render ───────────────────────────────────────────────────────────────────────────────────────
  function starsHTML(cheapest, scanning) {
    const parts = [];
    for (let r = 2; r <= 6; r++) { // Uncommon(green) .. Mythic(red); common is never worth showing
      const c = cheapest[r];
      if (!c) continue;
      const col = RARITY_COLORS[r - 1];
      parts.push(
        `<span title="${esc(RARITY_NAMES[r - 1])}${c.code ? " · " + esc(String(c.code).replace(/\d+$/, "")) : ""}" style="display:inline-flex;align-items:center;gap:3px;white-space:nowrap;">` +
        `<span style="color:${col};font-size:13px;line-height:1;">★</span>` +
        `<span style="font-weight:700;">${esc(fmtDamage(c.value))}</span>` +
        `<span style="opacity:0.45;font-size:9.5px;">DMG</span></span>`
      );
    }
    const label = `<span style="opacity:0.45;font-size:9px;letter-spacing:.4px;text-transform:uppercase;">Loot${scanning ? " …" : ""}</span>`;
    if (!parts.length) return label + `<span style="opacity:0.4;">${scanning ? "scanning…" : "no loot data"}</span>`;
    return label + parts.join("");
  }

  function ensureRow() {
    let row = document.querySelector(`[${MARKER}]`);
    if (row && row.isConnected) return row;
    const summary = findSummaryRow();
    if (!summary) return null;
    row = document.createElement("div");
    row.setAttribute(MARKER, "1");
    Object.assign(row.style, {
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: "11px",
      padding: "3px 2px 4px", margin: "2px 0 0", fontFamily: "Saira, system-ui, sans-serif",
      fontSize: "12px", color: "#eef0f4",
    });
    // Insert between the summary block and whatever follows it (the loadout) so it reads as sitting
    // directly under the damage number. Fall back to right after the summary row itself.
    const wrapper = summary.parentElement;
    const stack = wrapper && wrapper.parentElement;
    if (stack && wrapper) stack.insertBefore(row, wrapper.nextSibling);
    else summary.parentElement.insertBefore(row, summary.nextSibling);
    return row;
  }

  function paint(cheapest, scanning) {
    const row = ensureRow();
    if (row) row.innerHTML = starsHTML(cheapest, scanning);
  }

  // ── state + lifecycle ────────────────────────────────────────────────────────────────────────────
  const state = { battleId: null, cheapest: null, scannedAt: 0, scanning: false };
  let active = false, featureEnabled = false, storageListener = null;
  let observer = null, pollInterval = null, lastPath = null, scheduled = false;

  async function run(battleId) {
    if (state.scanning) return;
    const fresh = state.battleId === battleId && state.cheapest && (Date.now() - state.scannedAt < CACHE_TTL_MS);
    if (fresh) { paint(state.cheapest, false); return; }
    state.battleId = battleId;
    state.cheapest = {};
    state.scanning = true;
    paint(state.cheapest, true);
    try {
      const cheapest = await scanThresholds(battleId, (c) => { if (battleId === state.battleId) paint(c, true); });
      if (battleId !== state.battleId) return; // navigated away mid-scan
      state.cheapest = cheapest;
      state.scannedAt = Date.now();
      paint(cheapest, false);
    } catch (err) {
      console.warn("[WarEra Ops] loot thresholds scan failed:", err);
    } finally {
      state.scanning = false;
    }
  }

  function tryInject() {
    if (!active || !window.WarEraOps.isEnabled() || !featureEnabled) {
      document.querySelectorAll(`[${MARKER}]`).forEach((el) => el.remove());
      return;
    }
    const battleId = extractBattleId();
    if (!battleId) {
      document.querySelectorAll(`[${MARKER}]`).forEach((el) => el.remove());
      if (state.battleId) { state.battleId = null; state.cheapest = null; }
      return;
    }
    if (battleId !== state.battleId) { run(battleId); return; }
    // same battle: React may have wiped our node — re-paint whatever we have (cached or scanning)
    if (state.cheapest) paint(state.cheapest, state.scanning);
  }

  function scheduleInject() {
    if (!active || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; tryInject(); });
  }

  function activate() {
    active = true;
    state.battleId = null; state.cheapest = null; state.scannedAt = 0; state.scanning = false;

    storageListener = (changes, areaName) => {
      if (areaName !== "local" || !(FEATURE_KEY in changes)) return;
      featureEnabled = changes[FEATURE_KEY].newValue === true;
      scheduleInject();
    };
    browser.storage.onChanged.addListener(storageListener);
    browser.storage.local.get(FEATURE_KEY).then((v) => {
      featureEnabled = v[FEATURE_KEY] === true; // default off (opt-in, heavy)
      scheduleInject();
    });

    observer = new MutationObserver(scheduleInject);
    observer.observe(document.body, { childList: true, subtree: true });

    lastPath = location.pathname;
    pollInterval = setInterval(() => {
      if (location.pathname !== lastPath) { lastPath = location.pathname; scheduleInject(); }
    }, 800);

    scheduleInject();
  }

  function deactivate() {
    active = false;
    if (storageListener) { browser.storage.onChanged.removeListener(storageListener); storageListener = null; }
    if (observer) { observer.disconnect(); observer = null; }
    if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
    document.querySelectorAll(`[${MARKER}]`).forEach((el) => el.remove());
    state.battleId = null; state.cheapest = null; state.scanning = false;
  }

  window.WarEraOps.registerFeature({ name: "lootThresholds", activate, deactivate });
})();
