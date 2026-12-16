// Feature: on a battle page, injects one line right under the game's own ATTACK/DEFEND button
// showing, PER gear rarity, the minimum damage needed to still snipe loot of that rarity in this
// battle — as a coloured star per rarity + the damage, e.g. "★ 13k · ★ 212k · ★ 4.5M".
//
// Why: the game only lets you eyeball loot thresholds by scrolling the ranking and mashing "load
// more"; a competing tool showed only red/gold. This computes every rarity's cutoff for you at a
// glance, so you can see exactly how much more to deal to grab e.g. some extra epic.
//
// Anchored on the ATTACK/DEFEND button rather than the player's own damage-stats row (which is what
// this used to anchor on) — that row simply doesn't exist until the player's first hit, so the whole
// feature silently never showed up for anyone who hadn't dealt damage yet in that battle. The button
// is always present regardless.
//
// How (confirmed live): the battle's MERGED damage ranking (both sides, value-descending) pre-assigns
// a loot item to every rank; rarity decreases with depth, so the cheapest snipe for a rarity is the
// DEEPEST rank still holding it (= lowest `value`). We page the battle-pool ranking (battleId,
// side:"merged") down, keeping the lowest value seen per rarity, until the loot table ends. Scoped to
// the BATTLE pool because that's what the number we sit under is (the game's own summary shows
// battle-cumulative merged damage — confirmed it equals
// battleRanking.getUserRankingPosition{battleId,side:merged}.value).
//
// Cost: reaching the low rarities (blue/green) means paging deep (their cutoffs sit hundreds–thousands
// of ranks down), so this is opt-in (default OFF), cached per battle, and renders progressively
// (red/gold/purple resolve in the first pages, blue/green fill in as it goes). Game API only — no login.
//
// Pagination (confirmed live against the real API, see scanThresholds/forgeCursor below):
//   - `limit` is hard-capped server-side at 100 ("Number must be less than or equal to 100") — a
//     bigger page size isn't possible, so 100/page (same as this site's own backend scan) is already
//     the best available.
//   - The ranking's own `nextCursor` is a self-describing, FORGEABLE token: decoding one shows it's
//     just `[{"t":"num","v":<rank>},{"t":"str","v":"<last _id>"}]`, base64url-encoded. Handing the API
//     a cursor with a RANK WE PICK OURSELVES (not one echoed back from a previous page) plus an
//     all-zero dummy _id still returns the correct page starting at that rank — an all-zero ObjectId
//     sorts before every real one, so the ranking's own tie-break logic ends up including the real
//     document at that rank anyway. That means every page past the first can be fetched directly,
//     in parallel, instead of walked one at a time — the first page's own `itemCount` field already
//     tells us the ranking's total size, so every remaining page's starting rank is known upfront.
(function () {
  const FEATURE_KEY = "lootThresholdsEnabled";
  const MARKER = "data-warera-ops-loot-thresholds";
  const MAX_PAGES = 100;       // safety cap (×100 ranks) — matches the backend's own loot.py scan depth
  const PAGE_CONCURRENCY = 6;  // parallel ranking-page fetches once we know how many pages exist
  const CACHE_TTL_MS = 300000; // re-scan a battle at most this often; thresholds drift slowly

  // Anchor: the game's own literal `id="attacker-hit-button"` / `id="defender-hit-button"` — the big
  // ATTACK/DEFEND button, a real (non-hashed) DOM id, confirmed present on a battle page the viewer
  // can act in. Replaces the old anchor (the player's own damage-stats row, found via its SVG glyphs)
  // which simply doesn't exist until the player's first hit — exactly the reported bug ("works fine
  // once you've dealt damage, never shows up before that").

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

  // ── anchor: the game's own ATTACK/DEFEND button (id="attacker-hit-button" / "defender-hit-button")
  function findAnchor() {
    const btn = document.getElementById("attacker-hit-button") || document.getElementById("defender-hit-button");
    if (!btn) return null;
    // One level up — the button's own immediate wrapper, not the page's broader battle layout. Our
    // row is inserted as a sibling of this wrapper and forced onto its own line (flexBasis/width:
    // 100%, see ensureRow) so it doesn't depend on exactly what flex row the button happens to sit in.
    return btn.parentElement;
  }

  // A forged ranking-page cursor for a rank we pick ourselves — see the file-top comment for why this
  // is safe (confirmed live): the real cursor shape is just [{"t":"num","v":rank},{"t":"str","v":id}],
  // base64url-encoded with a "v2." prefix, and an all-zero dummy id still resolves to the real
  // document at that rank. Lets every page past the first be requested directly, in parallel, rather
  // than walked one at a time.
  function forgeCursor(rank) {
    const json = JSON.stringify([{ t: "num", v: rank }, { t: "str", v: "000000000000000000000000" }]);
    const b64 = btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return "v2." + b64;
  }

  function mergeCheapest(cheapest, items) {
    for (const it of items) {
      if (!it.lootItem) continue;
      const r = itemRarity(it.lootItem.code);
      if (r) cheapest[r] = { value: it.value, code: it.lootItem.code }; // descending → deepest wins
    }
  }

  // Bounded-concurrency map — same small throttle pattern used elsewhere in this project (e.g.
  // loot-sniper.js's forEachThrottled) for fanning out several requests without hammering the API.
  async function forEachLimit(items, limit, worker) {
    let i = 0;
    const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
      while (i < items.length) {
        const idx = i++;
        try { await worker(items[idx]); } catch (_) {}
      }
    });
    await Promise.all(runners);
  }

  // ── scan: lowest (deepest) loot value per rarity in the battle pool ──────────────────────────────
  // Page 1 is fetched alone (no cursor) since it's the only way to learn the ranking's total size
  // (`itemCount`) — every remaining page's starting rank is then already known, so they're all fetched
  // AT ONCE via forged cursors (bounded by PAGE_CONCURRENCY) instead of one round trip at a time. This
  // also reads to the ranking's true end rather than stopping at the first loot-free page — a tier
  // isn't guaranteed to be one neat contiguous band of ranks, so an early stop risked missing a
  // cheaper instance of a rarity that reappeared deeper down.
  async function scanThresholds(battleId, onProgress) {
    const cheapest = {}; // rarity -> { value, code }
    let first;
    try { first = await api("battleRanking.getRanking", { battleId, side: "merged", type: "user", dataType: "damage", limit: 100 }); }
    catch (_) { return cheapest; }
    if (battleId !== state.battleId) return cheapest; // navigated away — bail
    const firstItems = (first && first.items) || [];
    mergeCheapest(cheapest, firstItems);
    if (onProgress) onProgress(cheapest, false);

    const itemCount = (first && first.itemCount) || firstItems.length;
    if (itemCount <= firstItems.length) return cheapest; // everything fit on page 1

    const totalPages = Math.min(MAX_PAGES, Math.ceil(itemCount / 100));
    const pageStarts = [];
    for (let p = 1; p < totalPages; p++) pageStarts.push(p * 100);

    await forEachLimit(pageStarts, PAGE_CONCURRENCY, async (startRank) => {
      if (battleId !== state.battleId) return; // navigated away mid-scan
      const input = { battleId, side: "merged", type: "user", dataType: "damage", limit: 100, cursor: forgeCursor(startRank) };
      let page;
      try { page = await api("battleRanking.getRanking", input); } catch (_) { return; }
      if (battleId !== state.battleId) return;
      mergeCheapest(cheapest, (page && page.items) || []);
      if (onProgress) onProgress(cheapest, true);
    });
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
    const anchor = findAnchor();
    if (!anchor || !anchor.parentElement) return null;
    row = document.createElement("div");
    row.setAttribute(MARKER, "1");
    Object.assign(row.style, {
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: "11px",
      flexBasis: "100%", width: "100%", // forces its own line regardless of the anchor's own flex row
      padding: "3px 2px 4px", margin: "2px 0 0", fontFamily: "Saira, system-ui, sans-serif",
      fontSize: "12px", color: "#eef0f4",
    });
    anchor.parentElement.insertBefore(row, anchor.nextSibling);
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
