// Feature: on a battle page, injects two lines right under the game's own ATTACK/DEFEND button
// showing, PER gear rarity, the minimum damage needed to still snipe loot of that rarity — one line
// for the whole battle (cumulative), one for the current round — as a coloured dot per rarity + the
// damage, e.g. "● 13k ● 212k ● 4.5M".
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
// How (confirmed live): a battle has TWO INDEPENDENT loot rolls, not one filtered two ways — querying
// battleRanking.getRanking with {battleId,...} (cumulative across the whole battle) vs {roundId,...}
// (resets every round, roundId = battle.getById(battleId).currentRound) returns a DIFFERENT lootItem
// for the same rank/value, deterministically (same lootItem._id on repeat calls) — e.g. rank 1 of one
// battle held "boots6" (battle pool) and "jet" (round pool) at the exact same damage value. Each
// MERGED damage ranking (both sides, value-descending) pre-assigns a loot item to every rank; rarity
// decreases with depth, so the cheapest snipe for a rarity in a given pool is the DEEPEST rank still
// holding it (= lowest `value`) in THAT pool. We page each pool's ranking down independently, keeping
// the lowest value seen per rarity, until its loot table ends.
//
// Cost: reaching the low rarities (blue/green) means paging deep (their cutoffs sit hundreds–thousands
// of ranks down), so this is opt-in (default OFF), cached per (battle, round), and renders
// progressively (red/gold/purple resolve in the first pages, blue/green fill in as it goes) for both
// pools in parallel. Game API only — no login.
//
// Pagination (confirmed live against the real API, see scanPool/forgeCursor below):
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
  const PAGES_PER_BATCH = 20;  // ranking pages per batched tRPC request (counts as 1 against the rate limit)
  const BATCH_CONCURRENCY = 2; // batched requests in flight at once, per pool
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
  // Usually only one of the two ids exists (you only get an action button for your own side), but in
  // a battle without orders BOTH do: your side's wide ATTACK/DEFEND button and the other side's small
  // locked box (lock + flag + switch icon). Reported: fighting for the defender, the attacker's locked
  // box was found first and the lines got squeezed (and clipped) under it. So take the one that isn't
  // disabled and is widest — the real action button is always much wider than the locked box.
  function pickHitButton() {
    const btns = ["attacker-hit-button", "defender-hit-button"]
      .map((id) => document.getElementById(id)).filter(Boolean);
    if (btns.length < 2) return btns[0] || null;
    const score = (b) => {
      const off = b.disabled || b.getAttribute("aria-disabled") === "true";
      return (off ? 0 : 1e6) + (b.getBoundingClientRect().width || 0);
    };
    return btns.sort((a, b) => score(b) - score(a))[0];
  }

  function findAnchor() {
    const btn = pickHitButton();
    if (!btn) return null;
    // Normally only one hit button exists for a given viewer (see pickHitButton), so
    // btn.parentElement alone is a narrow single-side column —
    // reported directly, it made the row sit off to whichever side that button happened to be on
    // instead of centered under the whole DEFEND/RESIST action row. Climb from there to the widest
    // nearby ancestor that's still part of that row (not the whole page), using width as the signal:
    // the shared row containing both action columns is noticeably wider than a single column.
    let el = btn.parentElement;
    if (!el) return null;
    const baseWidth = el.getBoundingClientRect().width || 0;
    let best = el;
    let cur = el.parentElement;
    for (let hops = 0; cur && hops < 4; hops++, cur = cur.parentElement) {
      const w = cur.getBoundingClientRect().width || 0;
      if (w > window.innerWidth * 0.92) break; // that's the page, not the action row — stop climbing
      if (baseWidth > 0 && w >= baseWidth * 1.6) { best = cur; break; }
    }
    return best;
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

  // "descending → deepest wins" is only true WITHIN a single page's own item order (shallow to deep).
  // Pages are fetched in PARALLEL (forged cursors, in batches — see scanPool below)
  // and merged in whatever order they happen to resolve, not rank order — a shallower page completing
  // AFTER a deeper one used to silently overwrite the correct (cheaper) deep value with a more
  // expensive shallow one. Confirmed live: a battle whose true cheapest Uncommon was ~84 damage (near
  // the very end of a 640-entry ranking) was reported as 7.1k — a mid-ranking value from a page that
  // simply finished resolving last. Comparing against whatever's already recorded, instead of blindly
  // overwriting, makes the result correct regardless of completion order.
  function mergeCheapest(cheapest, items) {
    for (const it of items) {
      if (!it.lootItem) continue;
      const r = itemRarity(it.lootItem.code);
      if (!r) continue;
      const existing = cheapest[r];
      if (!existing || it.value < existing.value) cheapest[r] = { value: it.value, code: it.lootItem.code };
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

  // ── battle meta (current round) ─────────────────────────────────────────────────────────────────
  // A battle has TWO independent loot rolls, confirmed live: querying battleRanking.getRanking with
  // {battleId,...} (cumulative across the whole battle) vs {roundId,...} (resets each round) returns
  // a DIFFERENT lootItem for the same rank/value, deterministically (same _id on repeat calls) — these
  // are not the same assignment filtered differently, they're two separate loot tables. So thresholds
  // are scanned for both pools and shown separately. currentRound comes from battle.getById.
  const META_TTL_MS = 30000;
  const metaCache = new Map(); // battleId -> { at, roundId }
  async function getBattleMeta(battleId) {
    const hit = metaCache.get(battleId);
    if (hit && Date.now() - hit.at < META_TTL_MS) return hit;
    let roundId = null;
    try { const b = await api("battle.getById", { battleId }); roundId = (b && b.currentRound) || null; } catch (_) {}
    const meta = { at: Date.now(), roundId };
    metaCache.set(battleId, meta);
    return meta;
  }

  // ── scan: lowest (deepest) loot value per rarity in one pool (battle-cumulative or current-round) ─
  // Page 1 is fetched alone (no cursor) since it's the only way to learn the ranking's total size
  // (`itemCount`) — every remaining page's starting rank is then already known, so they're all fetched
  // AT ONCE via forged cursors (batched, see below) instead of one round trip at a time. This
  // also reads to the ranking's true end rather than stopping at the first loot-free page — a tier
  // isn't guaranteed to be one neat contiguous band of ranks, so an early stop risked missing a
  // cheaper instance of a rarity that reappeared deeper down.
  async function scanPool(rankIdParam, battleId, onProgress) {
    const cheapest = {}; // rarity -> { value, code }
    let first;
    try { first = await api("battleRanking.getRanking", Object.assign({ side: "merged", type: "user", dataType: "damage", limit: 100 }, rankIdParam)); }
    catch (_) { return cheapest; }
    if (battleId !== state.battleId) return cheapest; // navigated away — bail
    const firstItems = (first && first.items) || [];
    mergeCheapest(cheapest, firstItems);
    if (onProgress) onProgress(cheapest);

    const itemCount = (first && first.itemCount) || firstItems.length;
    if (itemCount <= firstItems.length) return cheapest; // everything fit on page 1

    const totalPages = Math.min(MAX_PAGES, Math.ceil(itemCount / 100));
    const pageStarts = [];
    for (let p = 1; p < totalPages; p++) pageStarts.push(p * 100);

    // The remaining pages go out as tRPC batches of PAGES_PER_BATCH — one HTTP request each, and the
    // API's rate limit (100 requests/min, shared with the game itself) counts a batch as ONE request.
    // A big battle used to cost up to ~200 separate requests per visit (both pools), enough to use up
    // the whole minute's budget and make the game's own hits and page loads wait; now it's ~10.
    const batches = [];
    for (let i = 0; i < pageStarts.length; i += PAGES_PER_BATCH) batches.push(pageStarts.slice(i, i + PAGES_PER_BATCH));
    await forEachLimit(batches, BATCH_CONCURRENCY, async (starts) => {
      if (battleId !== state.battleId) return; // navigated away mid-scan
      const calls = starts.map((startRank) => ({
        endpoint: "battleRanking.getRanking",
        params: Object.assign({ side: "merged", type: "user", dataType: "damage", limit: 100, cursor: forgeCursor(startRank) }, rankIdParam),
      }));
      let arr;
      try { arr = await browser.runtime.sendMessage({ type: "WARERA_OPS_FETCH_BATCH", calls }); } catch (_) { return; }
      if (battleId !== state.battleId) return;
      for (const r of Array.isArray(arr) ? arr : []) {
        const page = r && r.result ? r.result.data : null;
        mergeCheapest(cheapest, (page && page.items) || []);
      }
      if (onProgress) onProgress(cheapest);
    });
    return cheapest;
  }

  // ── render ───────────────────────────────────────────────────────────────────────────────────────
  // Compact by design: this sits wherever findAnchor() lands it, which is often a narrow column
  // (reported directly — the first version wrapped each rarity onto its own line with a lot of
  // breathing room around it, visibly bulky). A small coloured circle (not a star — also requested)
  // plus just the number, no repeated "DMG" label (that's in the tooltip instead), tight line-height.
  // One line per pool (battle-cumulative / current-round), each itself a single line.
  // Laid out as a small table — one column per rarity, one row per pool — so the battle and round
  // values for the same rarity sit right above each other, in one dark panel that reads as a single
  // block under the button instead of two loose lines.
  function cellHTML(r, c, poolName, scanning) {
    if (!c) {
      return `<span style="opacity:.28;text-align:center;">${scanning ? "…" : "–"}</span>`;
    }
    const kind = c.code ? " · " + String(c.code).replace(/\d+$/, "") : "";
    const tip = `${RARITY_NAMES[r - 1]}${kind} (${poolName}): deal at least ${fmtDamage(c.value)} damage`;
    return `<span title="${esc(tip)}" style="display:flex;align-items:center;gap:5px;white-space:nowrap;">` +
      `<span style="width:7px;height:7px;min-width:7px;border-radius:50%;background:${RARITY_COLORS[r - 1]};box-shadow:0 0 5px ${RARITY_COLORS[r - 1]}88;"></span>` +
      `<span style="font-weight:700;">${esc(fmtDamage(c.value))}</span></span>`;
  }

  function tableHTML(pools, scanning) {
    const rars = [];
    for (let r = 2; r <= 6; r++) { // Uncommon(green) .. Mythic(red); common is never worth showing
      if (pools.some((p) => p.cheapest[r])) rars.push(r);
    }
    const panel = "display:inline-block;max-width:100%;overflow-x:auto;scrollbar-width:none;box-sizing:border-box;" +
      "padding:4px 12px;border-radius:9px;background:rgba(8,12,16,.55);border:1px solid rgba(255,255,255,.07);";
    if (!rars.length) {
      return `<div style="${panel}"><span style="opacity:.55;">${scanning ? "Scanning loot thresholds…" : "No loot in this battle"}</span></div>`;
    }
    const label = (p) => `<span title="${esc(p.title)}" style="opacity:.5;font-size:9px;font-weight:600;letter-spacing:.6px;text-transform:uppercase;">${esc(p.label)}</span>`;
    let cells = "";
    for (const p of pools) {
      cells += label(p) + rars.map((r) => cellHTML(r, p.cheapest[r], p.label.toLowerCase(), scanning)).join("");
    }
    const grid = `display:grid;grid-template-columns:auto repeat(${rars.length},auto);align-items:center;column-gap:14px;row-gap:2px;`;
    const status = scanning
      ? `<div style="opacity:.4;font-size:9px;text-align:center;margin-top:1px;">scanning deeper ranks…</div>` : "";
    return `<div style="${panel}"><div style="${grid}">${cells}</div>${status}</div>`;
  }

  function ensureRow() {
    const anchor = findAnchor();
    let row = document.querySelector(`[${MARKER}]`);
    if (row && row.isConnected && (!anchor || row.previousElementSibling === anchor)) return row;
    if (!anchor || !anchor.parentElement) return row && row.isConnected ? row : null;
    if (!row) {
      row = document.createElement("div");
      row.setAttribute(MARKER, "1");
      Object.assign(row.style, {
        display: "flex", flexDirection: "column", alignItems: "center",
        flexBasis: "100%", width: "100%", // own line below the anchor, centered under the action row
        padding: "2px", margin: "16px 0 0", boxSizing: "border-box", // clear of the game's health bar under the button
        fontFamily: "Saira, system-ui, sans-serif", fontSize: "11px", lineHeight: "1.4",
        color: "#eef0f4", fontVariantNumeric: "tabular-nums",
      });
    }
    // (Re)place it right after the anchor — also moves it when the anchor changed, e.g. after
    // switching sides in a battle without orders.
    anchor.parentElement.insertBefore(row, anchor.nextSibling);
    return row;
  }

  function paint() {
    const row = ensureRow();
    if (!row) return;
    const pools = [{ label: "Battle", title: "Cumulative across the whole battle", cheapest: state.cheapestBattle || {} }];
    if (state.roundId) pools.push({ label: "Round", title: "Resets every round", cheapest: state.cheapestRound || {} });
    const html = tableHTML(pools, state.scanning);
    if (row._html !== html) { row.innerHTML = html; row._html = html; }
  }

  // ── state + lifecycle ────────────────────────────────────────────────────────────────────────────
  const state = {
    battleId: null, roundId: null,
    cheapestBattle: null, cheapestRound: null,
    scannedAt: 0, scanning: false,
  };
  let active = false, featureEnabled = false, storageListener = null;
  let observer = null, pollInterval = null, lastPath = null, scheduled = false;

  async function run(battleId) {
    if (state.scanning) return;
    const meta = await getBattleMeta(battleId);
    if (battleId !== extractBattleId()) return; // navigated away while fetching meta
    const roundId = meta.roundId;
    const fresh = state.battleId === battleId && state.roundId === roundId &&
      state.cheapestBattle && (Date.now() - state.scannedAt < CACHE_TTL_MS);
    if (fresh) { paint(); return; }
    state.battleId = battleId;
    state.roundId = roundId;
    state.cheapestBattle = {};
    state.cheapestRound = {};
    state.scanning = true;
    paint();
    try {
      const jobs = [
        scanPool({ battleId }, battleId, (c) => { if (battleId === state.battleId) { state.cheapestBattle = c; paint(); } }),
      ];
      if (roundId) {
        jobs.push(scanPool({ roundId }, battleId, (c) => { if (battleId === state.battleId) { state.cheapestRound = c; paint(); } }));
      }
      const results = await Promise.all(jobs);
      if (battleId !== state.battleId) return; // navigated away mid-scan
      state.cheapestBattle = results[0];
      state.cheapestRound = roundId ? results[1] : {};
      state.scannedAt = Date.now();
    } catch (err) {
      console.warn("[WarEra Ops] loot thresholds scan failed:", err);
    } finally {
      state.scanning = false;
      paint();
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
      if (state.battleId) { state.battleId = null; state.roundId = null; state.cheapestBattle = null; state.cheapestRound = null; }
      return;
    }
    if (battleId !== state.battleId) { run(battleId); return; }
    // same battle: React may have wiped our node — re-paint whatever we have (cached or scanning)
    if (state.cheapestBattle) paint();
  }

  function scheduleInject() {
    if (!active || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; tryInject(); });
  }

  function activate() {
    active = true;
    state.battleId = null; state.roundId = null;
    state.cheapestBattle = null; state.cheapestRound = null;
    state.scannedAt = 0; state.scanning = false;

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
    state.battleId = null; state.roundId = null;
    state.cheapestBattle = null; state.cheapestRound = null; state.scanning = false;
  }

  window.WarEraOps.registerFeature({ name: "lootThresholds", activate, deactivate });
})();
