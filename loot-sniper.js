// Feature: the "Loot sniper" tab of the WarEra Ops window (ops-window.js). Pick a gear rarity
// (exclusive, one at a time — no Common chip, since loot never actually drops at that rarity) and it
// lists the ongoing battles where loot of that rarity is snipeable right now, cheapest (least damage
// needed) first, with each battle's live round progress (round number, rounds won, ground points).
//
// Optional auto-switch (off by default, toggled in the tab): while you're on a battle page from the
// list, once your damage there reaches the chosen % (100-200) of the item you're going for, it goes
// for the listed item that needs the least EXTRA damage (counting what you've already dealt) — which
// can be another item in the battle you're on, in which case it stays. Scanning normally only runs while the
// tab is on screen; with auto-switch on it keeps running while the window is minimized too.
//
// It scans WarEra's OWN API directly, client-side — no backend involved — at the cost of only
// covering the ~30-ish battles battle.getGroupedActiveBattles returns for the viewer, and of being
// heavier (one battle.getById + paged ranking reads per battle). That trade-off is deliberate: full
// per-rarity loot data (which battle isn't available from a game-wide backend scan) in exchange for
// viewer-scoped coverage and more API calls.
//
// Whitelist-gated (a "gated" window tab, only available after Discord login) AND feature-gated: the
// backend only grants "loot-sniper" to members of one specific Discord server (GET /api/ext/features);
// for everyone else the tab is hidden entirely. Not because the scan itself needs a WarEra login (it
// doesn't), but as a matter of access-control policy.
//
// Deliberately NOT wired through window.WarEraOps.registerFeature — that would tie it to the "Extra
// stats" master switch every other feature cascades from. It's driven purely by its window tab.
//
// How loot/sniping works (confirmed live): each battle has a merged damage ranking (both sides in one
// list, value-descending). Every rank is pre-assigned a loot item (the ranking entry's `lootItem`),
// with that rank's current damage `value` as the bar to clear to take it. Better items sit at the top
// (more damage); rarity decreases monotonically with depth. So the CHEAPEST snipe for a rarity is the
// DEEPEST rank still holding that rarity — i.e. the lowest `value` among entries of that rarity. There
// are two pools per battle: "battle" (cumulative, query by battleId) and "round" (resets each round,
// query by roundId) — both scanned, shown with a [battle]/[round] badge.
//
// Cost control: the ranking API caps `limit` at 100/page, so we page top-down and STOP as soon as we
// drop below the lowest selected rarity (its band is a contiguous block up top) or hit MAX_PAGES —
// selecting only high rarities is cheap (1-2 pages), low rarities (and "All") are marked approximate
// (≥) once capped. MAX_PAGES itself needs to be genuinely deep, though: a rarity's band can be far
// longer than it looks — confirmed live on a real battle where Uncommon alone spanned ranks ~300 to
// ~640, the very end of a 640-entry ranking — so a cap of only 500 ranks (the old MAX_PAGES=5) still
// correctly marked its result "≥" approximate, but that approximation was 20x off the real value,
// which isn't a useful "close enough". 100 pages (10,000 ranks) matches loot-thresholds.js and the
// backend's own loot.py scan depth.
// battle.getById results are cached (country + round change slowly). Scans are throttled and render
// progressively. Nothing runs unless the panel is open AND at least one rarity is selected.
(function () {
  const CHANNEL = "warera-dmg-lines"; // reuse dmg-lines' MAIN-world helper for in-app navigation
  const TAB_ID = "loot-sniper";
  const RARITIES_KEY = "lootSniperRarities";
  const AUTO_KEY = "lootSniperAutoSwitch";        // default off
  const AUTO_PCT_KEY = "lootSniperAutoSwitchPct"; // 100 | 125 | 150 | 175 | 200
  const HIDE_QUAL_KEY = "lootSniperHideQualified"; // default off — hide rows you already have enough damage for
  const AUTO_COOLDOWN_MS = 8000;             // how long a switch gets to load before we'd try again
  // Don't auto-switch straight back into a battle we just left: its numbers can be ~2 min stale.
  // Kept short on purpose — round thresholds rise, so a battle you left may soon need more damage
  // again, and when it's then the cheapest top-up it should be allowed back (a 10-min block made it
  // skip those and pick a far more expensive battle instead).
  const AUTO_REVISIT_BLOCK_MS = 2 * 60000;
  const POINTS_TO_WIN_ROUND = 300;           // WarEra's pointsToWinRound (from its frontend bundle)
  const DEF_COLOR = "#5b9bff", ATT_COLOR = "#ff8a4c";
  const PANEL_ID = "warera-ops-loot-sniper-panel";
  const REFRESH_MS = 120000;   // auto-refresh cadence while open (every 2 min; manual ↻ always available)
  // How deep the periodic forced refresh pre-scans every battle, regardless of which rarity is
  // selected right now. Uncommon (2) is the deepest chip there is, so pre-scanning to it means EVERY
  // rarity switch (Uncommon…Mythic, and "All") is served entirely from poolCache with ZERO new
  // requests. It makes each periodic scan page deep, but that's once per 2 min and fully batched.
  const COVER_DOWN_TO = 2;
  // How often the "do I already qualify" own-damage column re-checks, independent of the much
  // heavier full rescan above — a plain re-ask for rows already on screen (no battle re-discovery,
  // no ranking paging), so this can run far more often and still feel properly live while you fight.
  const OWN_POSITION_REFRESH_MS = 20000;
  const META_TTL_MS = 600000;  // how long a battle's getById (country/round) stays cached
  const POOL_CACHE_TTL_MS = REFRESH_MS; // how long a per-battle/pool ranking scan stays reusable across filter clicks
  const MAX_PAGES = 100;       // ranking pages (×100 ranks) per pool per battle — depth cap, see file-top comment
  const CONCURRENCY = 25;      // battles scanned in parallel — high on purpose so their same-page ranking
                               // reads line up and get coalesced into one batched request (see batchedGet)
  const BATCH_SIZE = 25;       // max tRPC procedures per batched HTTP request

  // ── rarity model (WarEra's own rarity names/colors; equipment code = base slot + tier digit 1-6,
  //    weapons/vehicles encode the same 1-6 tier through their own distinct code) ──────────────────
  const WEAPON_RARITY = { knife: 1, gun: 2, rifle: 3, sniper: 4, tank: 5, jet: 6 };
  const RARITY_NAMES = ["Common", "Uncommon", "Rare", "Epic", "Legendary", "Mythic"];
  const RARITY_SHORT = ["Com", "Unc", "Rare", "Epic", "Leg", "Myth"]; // narrow (phone) layout
  const RARITY_COLORS = ["#9aa0a6", "#3bb273", "#3f8fe0", "#a855f7", "#d4a92a", "#d3453b"];
  function itemRarity(code) {
    if (!code) return null;
    const m = String(code).match(/^([a-z]+)(\d)?$/i);
    if (!m) return null;
    if (m[2]) return Math.min(6, Math.max(1, parseInt(m[2], 10)));
    return WEAPON_RARITY[m[1]] || null;
  }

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
  // Country name, plus its short code for the narrow layout (shown instead of the name there).
  function sideName(side) {
    const code = side && side.flag ? String(side.flag).toUpperCase() : "";
    const name = esc((side && side.name) || code || "?");
    return code ? `<span class="ls-long">${name}</span><span class="ls-short">${esc(code)}</span>` : name;
  }
  function flagImg(code) {
    if (!code) return "";
    return `<img src="https://media.warera.io/images/flags/${esc(code)}.svg?v=16" alt=""
      style="width:14px;height:10px;object-fit:cover;border-radius:2px;vertical-align:middle;margin-right:4px;">`;
  }
  // One PNG per base slot name in the local icon set (assets/images/equipment/) — strip the tier digit.
  function equipmentIconUrl(code) {
    if (!code) return null;
    const base = String(code).replace(/\d+$/, "");
    try { return browser.runtime.getURL(`assets/images/equipment/${base}.png`); } catch (_) { return null; }
  }

  // ── WarEra game API through background.js (host fallback api2→api6), tRPC-unwrapped ─────────────
  async function api(endpoint, params) {
    const raw = await browser.runtime.sendMessage({ type: "WARERA_OPS_FETCH", endpoint, params });
    return raw && raw.result ? raw.result.data : raw;
  }

  // Request coalescer: every getRanking/getById call made within a tick is collected and sent as ONE
  // batched tRPC request (background.js's WARERA_OPS_FETCH_BATCH), instead of one HTTP request each.
  // With CONCURRENCY battles paging in lockstep this turns hundreds of per-page/per-battle requests
  // into a handful of batched ones — the whole point of this rewrite (no more 429s). Each caller still
  // just `await`s its own result like a normal single call.
  function makeBatcher(maxBatch, flushMs) {
    let queue = [];
    let timer = null;
    async function flush() {
      const batch = queue; queue = []; if (timer) { clearTimeout(timer); timer = null; }
      for (let i = 0; i < batch.length; i += maxBatch) {
        const chunk = batch.slice(i, i + maxBatch);
        let arr;
        try {
          arr = await browser.runtime.sendMessage({
            type: "WARERA_OPS_FETCH_BATCH",
            calls: chunk.map((c) => ({ endpoint: c.endpoint, params: c.params })),
          });
        } catch (err) { chunk.forEach((c) => c.reject(err)); continue; }
        chunk.forEach((c, j) => {
          const r = arr && arr[j];
          if (r && r.result) c.resolve(r.result.data);
          else if (r && r.error) c.reject(new Error((r.error && r.error.message) || "tRPC error"));
          else c.resolve(null);
        });
      }
    }
    return (endpoint, params) => new Promise((resolve, reject) => {
      queue.push({ endpoint, params, resolve, reject });
      if (queue.length >= maxBatch) flush();
      else if (!timer) timer = setTimeout(flush, flushMs);
    });
  }
  const batchedGet = makeBatcher(BATCH_SIZE, 15);

  function navigate(path) {
    if (location.pathname === path) return;
    window.postMessage({ __wdl: CHANNEL, kind: "navigateTo", path }, window.location.origin);
  }

  // ── country id -> { name, code }, fetched once ─────────────────────────────
  let countryById = null;
  async function ensureCountries() {
    if (countryById) return;
    try {
      const list = await api("country.getAllCountries", {});
      const arr = Array.isArray(list) ? list : Object.values(list || {});
      const map = {};
      for (const c of arr) if (c && c._id) map[c._id] = { name: c.name || "?", code: c.code || "" };
      countryById = map;
    } catch (_) { countryById = {}; }
  }
  const countryMeta = (id) => (countryById && countryById[id]) || { name: "?", code: "" };

  // ── battle meta (country + current round) cache ────────────────────────────
  const metaCache = new Map(); // battleId -> { at, roundId, att:{name,flag}, def:{name,flag} }

  // "battleId:pool" -> { at, cheapest, capped, coveredDownTo }. coveredDownTo is the lowest rarity
  // tier that scan was confirmed to resolve correctly (the minSel a past scanPool call used) — reused
  // without re-paging as long as the NEW selection's rarity is >= coveredDownTo (same depth or
  // shallower) and the entry isn't older than POOL_CACHE_TTL_MS. Switching to a rarity BELOW what's
  // cached still needs a real (re)scan, since the old pass stopped before reaching that depth.
  const poolCache = new Map();

  // The active-battle-id list itself (battle.getGroupedActiveBattles) — one network round trip that
  // used to happen on every single scan, including filter-click ones. Once per-battle ranking reads
  // started being served from poolCache (see below), this one remaining uncached fetch became the
  // entire ~2s delay a filter click felt, even though every battle it then looped over resolved
  // instantly from cache. New battles appearing is rare enough second-to-second that a short TTL here
  // costs nothing real — the periodic forced auto-refresh (REFRESH_MS) still re-fetches it for real.
  const ACTIVE_BATTLES_TTL_MS = 20000;
  let activeBattlesCache = { at: 0, ids: [] };
  async function getBattleMeta(battleId) {
    const hit = metaCache.get(battleId);
    if (hit && Date.now() - hit.at < META_TTL_MS) return hit;
    const b = await batchedGet("battle.getById", { battleId });
    const att = countryMeta(b && b.attacker && b.attacker.country);
    const def = countryMeta(b && b.defender && b.defender.country);
    const meta = {
      at: Date.now(),
      roundId: b && b.currentRound,
      // Tournament battles (b.type === "tournament") are fought between the two tournament's own
      // pre-assigned teams only — you can't join one just by belonging to a country, the way you can
      // any regular war battle, so a loot snipe shown there is one the viewer can never actually act
      // on unless it happens to be their own tournament. Confirmed live: battle.getById on one has no
      // attacker/defender.country at all (sides are tournamentTeam/mu instead — hence the "? vs ?"
      // rows). Flagged here so scan() can skip them outright.
      tournament: !!(b && b.type === "tournament"),
      att: { name: att.name, flag: att.code },
      def: { name: def.name, flag: def.code },
    };
    if (hit && hit.roundId && pastRounds.has(meta.roundId)) meta.roundId = hit.roundId; // lagging answer
    metaCache.set(battleId, meta);
    return meta;
  }

  // A battle moved on to a new round (seen in the live data or in your own hit). The old round's loot
  // can't be won any more: drop its rows and cached scan. Returns true if this really is a new round.
  const pastRounds = new Set(); // rounds already superseded, so a lagging answer can't bring one back
  function setRound(battleId, roundId) {
    const meta = metaCache.get(battleId);
    if (!meta || !roundId || meta.roundId === roundId || pastRounds.has(roundId)) return false;
    if (meta.roundId) {
      pastRounds.add(meta.roundId);
      poolCache.delete(rowKey({ id: battleId, pool: "round", rid: meta.roundId }));
    }
    meta.roundId = roundId;
    lastRows = lastRows.filter((r) => r.id !== battleId || r.pool !== "round" || r.rid === roundId);
    return true;
  }
  // Fetch the new round's loot. Not a forced scan: everything else still comes from the cache.
  // Auto-switch waits for it, or it would judge the battle without its round loot.
  let awaitingNewRound = false;
  function rescanForNewRound() {
    if (!eff()) return; // the scan that runs when the tab is shown again picks it up
    awaitingNewRound = true;
    requestScan(false);
  }

  // ── live round progress (battle.getLiveBattleData) ─────────────────────────
  // Confirmed live: { battle: { roundIds, roundHistory: [{ wonBy: "attacker"|"defender", ... }] },
  //   round: { roundId, attackerPoints, defenderPoints, ... } } — current round number is roundIds.length.
  // Returns true if the battle turned out to be in a newer round than we knew.
  const liveByBattle = new Map(); // battleId -> { round, attWon, defWon, attPts, defPts }
  async function fetchLive(battleId) {
    try {
      const d = await batchedGet("battle.getLiveBattleData", { battleId });
      if (!d || !d.battle) return false;
      const hist = d.battle.roundHistory || [];
      liveByBattle.set(battleId, {
        round: (d.battle.roundIds || []).length || hist.length + 1,
        attWon: hist.filter((h) => h.wonBy === "attacker").length,
        defWon: hist.filter((h) => h.wonBy === "defender").length,
        attPts: (d.round && d.round.attackerPoints) || 0,
        defPts: (d.round && d.round.defenderPoints) || 0,
      });
      return setRound(battleId, d.round && d.round.roundId);
    } catch (_) { return false; }
  }
  async function refreshLive(rows) {
    const ids = [...new Set(rows.map((r) => r.id))];
    const newRound = await Promise.all(ids.map(fetchLive));
    scheduleRender();
    if (newRound.some(Boolean)) rescanForNewRound();
  }

  // ── scan one pool of one battle: cheapest (min value) entry per selected rarity ─────────────────
  // Returns { [rarity]: { value, code, rank } } plus `capped` (true if we hit MAX_PAGES before
  // dropping below the lowest selected rarity, so its figure is an approximate floor).
  // Always records every rarity it passes through (not just the one currently selected) — this is what
  // lets scan() cache a pool's result and reuse it across filter clicks instead of re-paging the whole
  // battle every time: a scan run for a shallow rarity (e.g. Mythic) still fully resolves every rarity
  // ABOVE where it stopped, so switching the filter to any of those costs nothing extra later.
  async function scanPool(rankIdParam, minSel) {
    const cheapest = {};
    let cursor, pages = 0, capped = false;
    while (pages < MAX_PAGES) {
      pages++;
      const input = Object.assign({ side: "merged", type: "user", dataType: "damage", limit: 100 }, rankIdParam);
      if (cursor) input.cursor = cursor;
      let d;
      try { d = await batchedGet("battleRanking.getRanking", input); } catch (_) { break; }
      const items = (d && d.items) || [];
      if (!items.length) break;
      let lastRar = null, anyLoot = false;
      for (const it of items) {
        if (!it.lootItem) continue;
        anyLoot = true;
        const rar = itemRarity(it.lootItem.code);
        if (!rar) continue;
        lastRar = rar;
        // value-descending, so a later entry of the same rarity is always cheaper — keep overwriting
        cheapest[rar] = { value: it.value, code: it.lootItem.code, rank: it.rank };
      }
      if (!anyLoot) break;                       // past the end of the loot table
      if (lastRar != null && lastRar < minSel) break; // whole tail now below our lowest pick — done
      cursor = d && d.nextCursor;
      if (!cursor) break;
      if (pages >= MAX_PAGES && lastRar != null && lastRar >= minSel) capped = true;
    }
    return { cheapest, capped };
  }

  // ── small throttled map over battles ───────────────────────────────────────
  async function forEachThrottled(items, worker) {
    let i = 0;
    const runners = new Array(Math.min(CONCURRENCY, items.length)).fill(0).map(async () => {
      while (i < items.length) {
        const idx = i++;
        try { await worker(items[idx]); } catch (_) {}
      }
    });
    await Promise.all(runners);
  }

  // ── panel ──────────────────────────────────────────────────────────────────
  // Shared opaque "in-game window" look (see common.js's PANEL_STYLE) — same as cheap-loot.js's old
  // panel, the damage tracker, and sr-overlay.js use, for consistency across every panel this
  // extension draws. This used to have its own bespoke translucent/blurred "frosted glass" look;
  // dropped in favor of matching WarEra's own floating windows (less rounded, opaque, not see-through).
  const PS = (window.WarEraOps && window.WarEraOps.PANEL_STYLE) || {
    radius: "4px", background: "rgba(16,17,20,0.98)", border: "1px solid rgba(255,255,255,0.14)",
    headerBackground: "rgba(8,9,11,0.98)", headerBorderBottom: "1px solid rgba(214,140,80,0.4)",
    shadow: "0 6px 20px rgba(0,0,0,0.6)", font: "\"Saira\", system-ui, sans-serif",
  };
  const QUAL_GREEN = "#3bb273"; // WarEra's own loot/uncommon green — "you already qualify here"
  const GOING_ORANGE = "#ec9a4e"; // enough for the item, but not yet at the higher % you chose

  const CSS = `
    #${PANEL_ID} .ls-table { width:100%; border-collapse:separate; border-spacing:0 5px; font-size:12.5px; }
    /* Filters + auto-switch stay on screen while the list scrolls. The window pane has 10px top
       padding, so the bar sticks 10px higher and fills that strip itself (otherwise rows peek through). */
    #${PANEL_ID} .ls-head { position:sticky; top:-10px; z-index:2; margin-top:-10px; padding-top:10px; background:rgb(12,18,20); }
    #${PANEL_ID} .ls-row.target > td { box-shadow:inset 0 1px 0 #f0c968, inset 0 -1px 0 #f0c968; }
    #${PANEL_ID} .ls-row.target > td:first-child { box-shadow:inset 1px 1px 0 #f0c968, inset 0 -1px 0 #f0c968; }
    #${PANEL_ID} .ls-row.target > td:last-child { box-shadow:inset -1px 1px 0 #f0c968, inset 0 -1px 0 #f0c968; }
    #${PANEL_ID} .ls-table thead th { position:sticky; top:calc(var(--ls-head-h, 0px) - 10px); z-index:1; padding:3px 8px 6px; font-weight:600;
      font-size:9px; letter-spacing:.4px; text-transform:uppercase; color:rgba(238,240,244,0.42); text-align:left;
      background:rgb(12,18,20); }
    #${PANEL_ID} .ls-table th.r, #${PANEL_ID} .ls-table td.r { text-align:right; }
    #${PANEL_ID} .ls-row { cursor:pointer; }
    #${PANEL_ID} .ls-row > td { background:rgba(255,255,255,0.045); border-top:1px solid rgba(255,255,255,0.06);
      border-bottom:1px solid rgba(255,255,255,0.06); padding:8px 9px; vertical-align:middle; white-space:nowrap; }
    #${PANEL_ID} .ls-row > td:first-child { border-left:1px solid rgba(255,255,255,0.06);
      border-top-left-radius:4px; border-bottom-left-radius:4px; padding-left:9px; white-space:normal; }
    #${PANEL_ID} .ls-row > td:last-child { border-right:1px solid rgba(255,255,255,0.06);
      border-top-right-radius:4px; border-bottom-right-radius:4px; }
    #${PANEL_ID} .ls-row:hover > td { background:rgba(255,255,255,0.09); }
    #${PANEL_ID} .ls-row.qual > td { background:rgba(59,178,115,0.15); border-color:rgba(59,178,115,0.28); }
    #${PANEL_ID} .ls-row.qual:hover > td { background:rgba(59,178,115,0.24); }
    #${PANEL_ID} .ls-row.qual > td:first-child { border-left:3px solid ${QUAL_GREEN}; padding-left:7px; }
    #${PANEL_ID} .ls-row.going > td { background:rgba(236,154,78,0.13); border-color:rgba(236,154,78,0.28); }
    #${PANEL_ID} .ls-row.going:hover > td { background:rgba(236,154,78,0.22); }
    #${PANEL_ID} .ls-row.going > td:first-child { border-left-color:${GOING_ORANGE}; }
    #${PANEL_ID} .ls-row.going .ls-check { color:${GOING_ORANGE}; }
    #${PANEL_ID} .ls-bt { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; max-width:170px; }
    #${PANEL_ID} .ls-pool { display:inline-block; font-size:10px; font-weight:700; letter-spacing:.4px; padding:2px 6px;
      border-radius:5px; background:rgba(255,255,255,0.09); color:rgba(238,240,244,0.6); margin-right:6px; vertical-align:middle; }
    #${PANEL_ID} .ls-rar { display:inline-flex; align-items:center; gap:6px; font-size:13px; font-weight:700;
      padding:3px 10px; border-radius:999px; }
    #${PANEL_ID} .ls-need { font-weight:700; font-variant-numeric:tabular-nums; color:#f0c968; }
    #${PANEL_ID} .ls-you { font-weight:700; font-variant-numeric:tabular-nums; }
    #${PANEL_ID} .ls-check { color:${QUAL_GREEN}; font-weight:700; margin-right:3px; }
    #${PANEL_ID} .ls-round { font-size:11px; font-variant-numeric:tabular-nums; }
    #${PANEL_ID} .ls-round-top { opacity:.75; }
    #${PANEL_ID} .ls-round-bar { position:relative; width:72px; height:5px; margin:3px 0 2px; border-radius:3px;
      background:rgba(255,255,255,0.08); overflow:hidden; }
    #${PANEL_ID} .ls-round-bar > span { position:absolute; top:0; bottom:0; }
    #${PANEL_ID} .ls-round-bar::after { content:""; position:absolute; left:50%; top:0; bottom:0; width:1px; background:rgba(0,0,0,0.6); }
    #${PANEL_ID} .ls-toolbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:11px; }
    #${PANEL_ID} .ls-toolbar select { color-scheme:dark; font:inherit; font-size:11px; padding:2px 4px; border-radius:4px;
      border:1px solid rgba(255,255,255,0.16); background:rgba(255,255,255,0.06); color:#eef0f4; }
    #${PANEL_ID} .ls-toolbar label { display:inline-flex; align-items:center; gap:5px; cursor:pointer; }
    #${PANEL_ID} .ls-icon-btn { cursor:pointer; opacity:.7; font-size:13px; }
    #${PANEL_ID} .ls-icon-btn:hover { opacity:1; }
    #${PANEL_ID} .ls-short { display:none; }

    /* Narrow window (phones, or a desktop window resized small): country codes instead of names, short
       rarity names, tighter cells — so a row fits without scrolling sideways. */
    #${PANEL_ID} [data-body] { container-type:inline-size; }
    @container (max-width: 560px) {
      #${PANEL_ID} .ls-long { display:none; }
      #${PANEL_ID} .ls-short { display:inline; }
      #${PANEL_ID} .ls-table { font-size:12px; border-spacing:0 4px; }
      #${PANEL_ID} .ls-table thead th { padding:2px 4px 4px; }
      #${PANEL_ID} .ls-row > td { padding:6px 4px; }
      #${PANEL_ID} .ls-row > td:first-child { padding-left:6px; }
      #${PANEL_ID} .ls-row.qual > td:first-child { padding-left:4px; }
      #${PANEL_ID} .ls-row > td:last-child { padding-right:6px; }
      #${PANEL_ID} .ls-bt { max-width:none; }
      #${PANEL_ID} .ls-pool { font-size:9px; padding:1px 4px; margin-right:4px; }
      #${PANEL_ID} .ls-vs { display:none; }
      #${PANEL_ID} .ls-side { display:block; line-height:1.35; }
      #${PANEL_ID} .ls-round { font-size:10px; }
      #${PANEL_ID} .ls-round-bar { width:44px; margin:2px 0 1px; }
      #${PANEL_ID} .ls-rar { font-size:11.5px; padding:2px 6px; gap:3px; }
      #${PANEL_ID} .ls-rar img { width:16px !important; height:16px !important; }
    }
  `;
  let cssInjected = false;
  function ensureCSS() {
    if (cssInjected) return;
    const style = document.createElement("style");
    style.id = PANEL_ID + "-css";
    style.textContent = CSS;
    document.head.appendChild(style);
    cssInjected = true;
  }

  // Common (r=1) is never offered — loot never drops at that rarity in practice, so filtering for it
  // is pointless. Otherwise exclusive single-select (see the click handler below): clicking a chip
  // shows ONLY that rarity (or, for "All", every rarity at once), replacing whatever was selected
  // before, rather than toggling things into a multi-select set.
  const ALL_RARITIES = [2, 3, 4, 5, 6];
  const isAllSelected = () => ALL_RARITIES.every((r) => selectedRarities.has(r)) && selectedRarities.size === ALL_RARITIES.length;

  function rarityChipsHTML() {
    const out = [];
    const allOn = isAllSelected();
    out.push(`<span data-rarity="all" role="button" title="Show every rarity (heaviest scan — pages all the way down)"
      style="cursor:pointer;user-select:none;font-size:12.5px;font-weight:700;padding:4px 11px;border-radius:999px;
      border:1px solid #eef0f4;color:${allOn ? "#0b0d0f" : "#eef0f4"};background:${allOn ? "#eef0f4" : "transparent"};
      opacity:${allOn ? "1" : "0.75"};transition:all .1s;">All</span>`);
    for (let r = 2; r <= 6; r++) {
      const name = RARITY_NAMES[r - 1];
      const on = !allOn && selectedRarities.has(r);
      const col = RARITY_COLORS[r - 1];
      out.push(`<span data-rarity="${r}" role="button" title="Show only ${esc(name)}"
        style="cursor:pointer;user-select:none;font-size:12.5px;font-weight:700;padding:4px 11px;border-radius:999px;
        border:1px solid ${col};color:${on ? "#0b0d0f" : col};background:${on ? col : "transparent"};
        opacity:${on ? "1" : "0.75"};transition:all .1s;">${esc(name)}</span>`);
    }
    return out.join("");
  }

  const AUTO_PCTS = [100, 125, 150, 175, 200];
  function autoPctOptionsHTML() {
    return AUTO_PCTS.map((p) => `<option value="${p}"${p === autoPct ? " selected" : ""}>${p}%</option>`).join("");
  }

  // The panel now lives inside the WarEra Ops window's "Loot sniper" tab (ops-window.js) rather than
  // its own floating box — mountEl is that tab's pane while the tab is open, null otherwise.
  let mountEl = null;

  function ensurePanel() {
    if (!mountEl) return null;
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    ensureCSS();
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="ls-head" data-head>
      <div style="margin-bottom:8px;">
        <div style="font-size:9.5px;letter-spacing:.4px;text-transform:uppercase;opacity:0.5;margin-bottom:6px;">Rarities to snipe</div>
        <div data-rarities style="display:flex;flex-wrap:wrap;gap:5px;">${rarityChipsHTML()}</div>
      </div>
      <div class="ls-toolbar" style="margin-bottom:4px;">
        <label title="When you've dealt enough damage for the item you're going for (the row you clicked — outlined in gold — or, if you came another way, every item listed for that battle), go for the listed item that needs the least extra damage — counting what you've already dealt, and including other items in the battle you're on (then it stays). Keeps running while the window is minimized.">
          <input type="checkbox" data-auto ${autoSwitch ? "checked" : ""}> Auto-switch to next battle at
        </label>
        <select data-auto-pct title="100% = exactly the damage needed for the item. Shooting a bit more guards against others overtaking you.">${autoPctOptionsHTML()}</select>
        <label title="Hide an item once you've dealt the chosen % of the damage it needs (the 100–200% setting next to auto-switch, also when auto-switch is off)">
          <input type="checkbox" data-hide-qual ${hideQualified ? "checked" : ""}> Hide loot I already get
        </label>
        <span style="flex:1 1 auto;"></span>
        <span data-countdown title="Time until the next automatic battle refresh" style="opacity:0.5;white-space:nowrap;"></span>
        <span class="ls-icon-btn" data-refresh title="Rescan now (auto-updates every ~2 min)">&#8635;</span>
      </div>
      <div data-auto-note style="font-size:10.5px;color:#f0c968;min-height:0;"></div>
      <div data-status style="padding:2px 0 4px;font-size:10px;opacity:0.6;"></div>
      </div>
      <div data-body></div>
    `;
    mountEl.appendChild(panel);
    // The column headers stick right under the (sticky) filter bar: keep its height in a CSS variable.
    const head = panel.querySelector("[data-head]");
    const syncHead = () => panel.style.setProperty("--ls-head-h", head.offsetHeight + "px");
    syncHead();
    if (typeof ResizeObserver === "function") new ResizeObserver(syncHead).observe(head);
    panel.querySelector("[data-refresh]").addEventListener("click", () => requestScan(true));
    panel.querySelector("[data-auto]").addEventListener("change", (e) => {
      browser.storage.local.set({ [AUTO_KEY]: e.target.checked });
    });
    panel.querySelector("[data-hide-qual]").addEventListener("change", (e) => {
      browser.storage.local.set({ [HIDE_QUAL_KEY]: e.target.checked });
    });
    panel.querySelector("[data-auto-pct]").addEventListener("change", (e) => {
      browser.storage.local.set({ [AUTO_PCT_KEY]: parseInt(e.target.value, 10) });
    });
    panel.querySelector("[data-rarities]").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-rarity]");
      if (!chip) return;
      const raw = chip.getAttribute("data-rarity");
      selectedRarities = raw === "all" ? new Set(ALL_RARITIES) : new Set([parseInt(raw, 10)]); // exclusive — replaces the selection, doesn't add to it
      browser.storage.local.set({ [RARITIES_KEY]: [...selectedRarities] });
      refreshChips();
      requestScan();
    });
    return panel;
  }
  function removePanel() {
    const p = document.getElementById(PANEL_ID);
    if (p) p.remove();
  }
  function refreshChips() {
    const host = document.getElementById(PANEL_ID)?.querySelector("[data-rarities]");
    if (host) host.innerHTML = rarityChipsHTML();
  }
  function setStatus(text) {
    const el = document.getElementById(PANEL_ID)?.querySelector("[data-status]");
    if (el) el.textContent = text || "";
  }
  function setRefreshIcon(spinning) {
    const el = document.getElementById(PANEL_ID)?.querySelector("[data-refresh]");
    if (el) el.style.opacity = spinning ? "0.3" : "0.7";
    updateCountdown(); // reflect "refreshing…" / countdown immediately on scan start/end
  }
  // Countdown to the next automatic battle refresh (nextRefreshAt), ticked once a second. While any
  // scan is actually running it shows "refreshing…" instead of a time.
  function updateCountdown() {
    const el = document.getElementById(PANEL_ID)?.querySelector("[data-countdown]");
    if (!el) return;
    if (scanning) { el.textContent = "refreshing…"; return; }
    const ms = nextRefreshAt - Date.now();
    if (ms <= 0) { el.textContent = "refreshing…"; return; }
    const s = Math.ceil(ms / 1000);
    el.textContent = `next in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  // Hide an item icon that fails to load. Done with one listener rather than an inline
  // onerror="..." attribute: WarEra's Content-Security-Policy blocks inline handlers, so every
  // re-render logged a CSP error (and sent the site a violation report) for each icon.
  document.addEventListener("error", (e) => {
    const t = e.target;
    if (t && t.tagName === "IMG" && t.classList && t.classList.contains("wops-ico")) t.remove();
  }, true);
  function lootBadgeHTML(code) {
    const rar = itemRarity(code);
    const name = rar ? RARITY_NAMES[rar - 1] : (code || "?");
    const color = rar ? RARITY_COLORS[rar - 1] : "#eef0f4";
    const iconUrl = equipmentIconUrl(code);
    const icon = iconUrl
      ? `<img class="wops-ico" src="${esc(iconUrl)}" alt="" style="width:20px;height:20px;object-fit:contain;">`
      : "";
    // The icon already conveys the gear slot — no "boots"/"pants" text needed next to it.
    const short = rar ? RARITY_SHORT[rar - 1] : (code || "?");
    return `<span class="ls-rar" style="color:${color};background:${color}22;border:1px solid ${color}66;">${icon}` +
      `<span class="ls-long">${esc(name)}</span><span class="ls-short">${esc(short)}</span></span>`;
  }

  // Defender listed first, same order as the Battle column ("def vs att"). The bar is two halves
  // meeting in the middle: defender's points fill from the left, attacker's from the right, each
  // as a share of the 300 points that win the round.
  function roundCellHTML(live) {
    if (!live) return `<span style="opacity:0.3;">…</span>`;
    const pct = (p) => Math.min(50, (p / POINTS_TO_WIN_ROUND) * 50);
    const title = `Round ${live.round} · rounds won: defender ${live.defWon} – attacker ${live.attWon}` +
      ` · ground points: defender ${live.defPts} – attacker ${live.attPts} (${POINTS_TO_WIN_ROUND} wins the round)`;
    return `<div class="ls-round" title="${esc(title)}">
      <div class="ls-round-top">R${live.round} · ${live.defWon}–${live.attWon}</div>
      <div class="ls-round-bar">
        <span style="left:0;width:${pct(live.defPts)}%;background:${DEF_COLOR};"></span>
        <span style="right:0;width:${pct(live.attPts)}%;background:${ATT_COLOR};"></span>
      </div>
      <div><span style="color:${DEF_COLOR};">${live.defPts}</span> – <span style="color:${ATT_COLOR};">${live.attPts}</span></div>
    </div>`;
  }

  // Your own damage cell + whether it already clears this row's loot. own: undefined (loading),
  // null (lookup failed), { position:-1 } (never fought), or { position, value }.
  function youCellHTML(own, need) {
    if (own === undefined) return `<span style="opacity:0.3;">…</span>`;
    if (own === null) return `<span style="opacity:0.4;" title="Couldn't look up your damage">?</span>`;
    if (own.position === -1) return `<span style="opacity:0.38;" title="You haven't fought here yet">—</span>`;
    const qual = own.value >= need;
    const pct = Math.floor((own.value / need) * 100);
    // Enough for the item, but not yet at the higher % you chose: show how far along you are.
    const going = qual && own.value < need * (autoPct / 100);
    const progress = going
      ? `<div style="font-size:9.5px;opacity:0.65;" title="You have enough for this item right now, but chose to go on until ${autoPct}%">${pct}% of ${autoPct}%</div>` : "";
    const source = own.live ? "counted from your own hits"
      : `rank #${own.position} · from WarEra's ranking, which can be a minute or two behind`;
    return `<span class="ls-you" style="color:${going ? GOING_ORANGE : qual ? QUAL_GREEN : "#e2a3a3"};"
      title="Your damage · ${source}${qual ? " — already enough for this item" : " — not enough yet"}">${own.live ? "" : "~"}${fmtDamage(own.value)}</span>${progress}`;
  }

  // ── your own damage per row (whether you already qualify for the loot) ───────────────────────────
  // The merged-ranking "how much have I dealt here" lookup implicitly scopes to the viewer's WarEra
  // session cookie, which only the MAIN-world page can provide — so we ask tools/dmg-lines/map.js's
  // requestOwnPosition helper over the shared postMessage channel.
  // rowKey -> { position, value, live, unsureUntil } | null (failed) | undefined (loading).
  // live = counted from your own hits, so not subject to the ranking's lag.
  let ownByKey = {};
  const RANKING_LAG_MS = 3 * 60000; // after this, the ranking should include a hit
  let latestReqByKey = {};   // key -> most recent reqId, to drop superseded answers
  let ownReqSeq = 0;
  let lastRows = [];         // the rows currently on screen, so an ownPosition reply can re-render them
  let seenHitIds = new Set(); // roundDamages.hit _id's already applied — dedupes a replayed "ownHit"
  // Round damage starts from zero every round, so the round is part of the key.
  const rowKey = (r) => r.id + ":" + r.pool + (r.pool === "round" ? ":" + r.rid : "");

  function ensureOwnPositions(rows) {
    // "All" can now put several rarity rows on the same (battleId, pool) — own damage dealt doesn't
    // vary by rarity, so dedupe by rowKey instead of firing one redundant request per rarity row.
    const seen = new Set();
    const list = [];
    for (const r of rows) {
      const key = rowKey(r);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!(key in ownByKey)) ownByKey[key] = undefined; // first sight — render as loading until it resolves
      ownReqSeq++;
      latestReqByKey[key] = ownReqSeq;
      list.push({ battleId: r.id, roundId: r.rid, pool: r.pool, reqId: ownReqSeq });
    }
    // One message for the whole sweep — map.js's requestOwnPositionBatch coalesces these into batched
    // getUserRankingPosition requests (chunked), instead of one HTTP request per row, then posts each
    // answer back as a normal "ownPosition" message (handled below, unchanged).
    if (list.length) {
      window.postMessage({ __wdl: CHANNEL, kind: "requestOwnPositionBatch", list }, window.location.origin);
    }
  }

  // The batched own-damage answers land as a burst (one postMessage per row); coalesce their re-renders
  // into one per frame so a ~130-row sweep doesn't rebuild the table 130 times in a row.
  let renderScheduled = false;
  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => { renderScheduled = false; renderRows(lastRows, false); });
  }
  // Damage never goes down, so known amounts stay useful after a filter change or closing the tab.
  function pruneOwn(rows) {
    const live = new Set(rows.map(rowKey));
    for (const k of Object.keys(ownByKey)) if (!live.has(k) && !(ownByKey[k] && ownByKey[k].position >= 1)) delete ownByKey[k];
    for (const k of Object.keys(latestReqByKey)) if (!live.has(k)) delete latestReqByKey[k];
  }
  // Runs whether or not the tab is on screen: on a phone the window is minimized while you fight, and
  // hits missed then can only be read back from the lagging ranking.
  function onOwnMessage(e) {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (!d || d.__wdl !== CHANNEL) return;
    if (d.kind === "ownPosition") onOwnPosition(d);
    else if (d.kind === "ownHit") onOwnHit(d);
  }

  function onOwnPosition(d) {
    // The most recent request for a row; superseded (or someone else's) answers match nothing.
    const key = Object.keys(latestReqByKey).find((k) => latestReqByKey[k] === d.reqId);
    if (!key || !key.startsWith(d.battleId + ":" + d.pool)) return;
    const prev = ownByKey[key];
    const incoming = d.position === null ? null : { position: d.position, value: d.value };
    if (prev && prev.position >= 1) {
      // This endpoint is confirmed to lag up to a couple of minutes behind a real hit — never let a
      // failed or still-stale read replace an amount we already know. (+1: rounding differences.)
      if (!incoming || incoming.position < 1) return;
      ownByKey[key] = incoming.value > prev.value + 1
        ? Object.assign(incoming, { unsureUntil: prev.unsureUntil })
        : Object.assign({}, prev, { position: incoming.position });
    } else {
      ownByKey[key] = incoming;
    }
    scheduleRender();
    checkAutoSwitch();
  }

  // Instant path: the attack/defend button's own response (see hook.js), not subject to the ranking
  // endpoint's lag at all. The round total in it is authoritative. There's no such total for the
  // battle (cumulative across every round), so each hit is added to what we already had.
  function onOwnHit(d) {
    if (d.hitId) { if (seenHitIds.has(d.hitId)) return; seenHitIds.add(d.hitId); }
    const newRound = setRound(d.battleId, d.roundId);
    const known = (k) => (ownByKey[k] && ownByKey[k].position >= 1 ? ownByKey[k] : null);

    const rid = d.roundId || (metaCache.get(d.battleId) || {}).roundId;
    const roundPrefix = d.battleId + ":round:";
    if (rid && d.roundTotal != null) {
      const prev = known(roundPrefix + rid);
      ownByKey[roundPrefix + rid] = { position: prev ? prev.position : 1, live: true,
        value: Math.max(prev ? prev.value : 0, d.roundTotal) };
    }

    const battleKey = d.battleId + ":battle";
    const now = Date.now();
    const before = ownByKey[battleKey];
    const prev = known(battleKey);
    // Without a starting amount (the sniper never looked this battle up) the sum is only a minimum;
    // it stays marked as unsure until the ranking has had time to catch up.
    const sure = !!before && !(before.unsureUntil > now);
    let roundsSum = 0;
    for (const k of Object.keys(ownByKey)) if (k.startsWith(roundPrefix) && known(k)) roundsSum += ownByKey[k].value;
    ownByKey[battleKey] = { position: prev ? prev.position : 1, live: sure,
      unsureUntil: sure ? 0 : now + RANKING_LAG_MS,
      value: Math.max((prev ? prev.value : 0) + d.damages, roundsSum) };

    scheduleRender();
    if (newRound) rescanForNewRound();
    checkAutoSwitch();
  }

  function renderRows(rows, scanning) {
    const panel = ensurePanel();
    if (!panel) return;
    const body = panel.querySelector("[data-body]");
    if (selectedRarities.size === 0) {
      body.innerHTML = `<div style="opacity:0.6;padding:8px 2px;">Pick a rarity above to start sniping.</div>`;
      body._lsHtml = null;
      return;
    }
    if (!rows.length) {
      body.innerHTML = `<div style="opacity:0.6;padding:8px 2px;">${scanning ? "Scanning…" : "No snipeable loot of the selected rarities in any ongoing battle right now."}</div>`;
      body._lsHtml = null;
      return;
    }
    const isQual = (r) => { const o = ownByKey[rowKey(r)]; return !!(o && o.position >= 1 && o.value >= r.dmg); };
    // Hidden only at the chosen %, not at 100%: with 175% you want to keep shooting at it until then.
    const sorted = rows.filter((r) => !(hideQualified && isDone(r))).sort((a, b) => a.dmg - b.dmg);
    if (!sorted.length) {
      body.innerHTML = `<div style="opacity:0.6;padding:8px 2px;">You've reached ${autoPct}% of the damage needed for every listed item${scanning ? " so far — still scanning…" : "."} Untick "Hide loot I already get" to see them.</div>`;
      body._lsHtml = null;
      return;
    }
    const trs = sorted.map((r) => {
      const poolLabel = r.pool === "battle" ? "BTL" : "RND";
      const poolTitle = r.pool === "battle" ? "Cumulative across the whole battle" : "Resets every round";
      const approx = r.capped ? `<span title="Deeper than we scan — the real cutoff is a bit lower">≥</span>` : "";
      const own = ownByKey[rowKey(r)];
      const qual = isQual(r);
      const going = qual && !isDone(r); // orange instead of green: keep shooting until your %
      const aimed = !!(target && target.key === targetKey(r));
      return `
      <tr class="ls-row${qual ? " qual" : ""}${going ? " going" : ""}${aimed ? " target" : ""}" data-row data-battle-id="${esc(r.id)}" data-target-key="${esc(targetKey(r))}"${aimed ? ` title="Auto-switch waits until you have enough damage for this item"` : ""}>
        <td>
          <div class="ls-bt">
            ${qual ? `<span class="ls-check" title="You already have enough damage for this item${going ? `, but not yet the ${autoPct}% you chose` : ""}">✓</span>` : ""}<span class="ls-pool" title="${poolTitle}">${poolLabel}</span><span class="ls-side" title="${esc(r.def.name)}">${flagImg(r.def.flag)}${sideName(r.def)}</span><span class="ls-vs" style="opacity:0.45;"> vs </span><span class="ls-side" title="${esc(r.att.name)}">${flagImg(r.att.flag)}${sideName(r.att)}</span>
          </div>
        </td>
        <td>${roundCellHTML(liveByBattle.get(r.id))}</td>
        <td class="r ls-need" title="Damage needed to take this item in the merged ranking. Snapshot — the live ranking keeps moving, so treat it as approximate.">${approx}${fmtDamage(r.dmg)}</td>
        <td>${lootBadgeHTML(r.code)}</td>
        <td class="r">${youCellHTML(own, r.dmg)}</td>
      </tr>`;
    }).join("");
    // Rebuilt on every scan step and every own-damage reply: skip the DOM rewrite (and the re-layout
    // it costs) when nothing in the table actually changed.
    const html = `
      <table class="ls-table">
        <thead><tr>
          <th>Battle</th>
          <th title="Round number · rounds won (defender–attacker) · ground points this round (first to ${POINTS_TO_WIN_ROUND})"><span class="ls-long">Round</span><span class="ls-short">Rnd</span></th>
          <th class="r" title="Damage needed to snipe this item">Need</th>
          <th>Loot</th>
          <th class="r" title="Your own damage dealt in this pool — orange once it's enough for the item, green once you've reached the % you chose">You</th>
        </tr></thead>
        <tbody>${trs}</tbody>
      </table>`;
    if (body._lsHtml === html) return;
    body._lsHtml = html;
    body.innerHTML = html;
    body.querySelectorAll("[data-row]").forEach((row) => {
      row.addEventListener("click", () => {
        // Remember WHICH item you went for — a battle can list a cheap Uncommon and a pricier Rare in
        // the same pool, and auto-switch must wait for the one you picked.
        target = { key: row.getAttribute("data-target-key"), battleId: row.getAttribute("data-battle-id") };
        scheduleRender();
        navigate("/battle/" + row.getAttribute("data-battle-id"));
        // On a phone the sheet covers the battle — get out of the way so you can fight right away.
        const ow = window.WarEraOps.opsWindow;
        if (ow && ow.isCompact && ow.isCompact()) ow.minimize();
      });
    });
  }

  // ── scan orchestration ──────────────────────────────────────────────────────
  let scanning = false;
  let scanSeq = 0;
  let pendingScan = false;
  let pendingForceFresh = false;

  // Cancel whatever pass is running (via the seq check) and start fresh — used when the rarity
  // selection changes or the user hits ↻ mid-scan, so a stale pass never finishes over a new one.
  // forceFresh=false (the common case — just switching the filter) lets scan() reuse poolCache instead
  // of re-paging every battle; forceFresh=true (manual ↻, the periodic auto-refresh) always re-fetches.
  function requestScan(forceFresh) {
    scanSeq++;
    if (scanning) { pendingScan = true; pendingForceFresh = pendingForceFresh || !!forceFresh; return; }
    scan(!!forceFresh);
  }

  async function scan(forceFresh) {
    if (!eff()) return;
    if (selectedRarities.size === 0) { renderRows([], false); setStatus(""); return; }
    if (scanning) return;
    scanning = true;
    const seq = ++scanSeq;
    setRefreshIcon(true);
    const selected = new Set(selectedRarities);
    // The periodic/forced refresh pre-scans down to at least Epic (COVER_DOWN_TO) no matter what's
    // selected, so later filter switches between the deep rarities are pure poolCache hits (no fetch);
    // a plain filter-click scan only goes as deep as the current pick needs.
    const minSel = forceFresh ? Math.min(COVER_DOWN_TO, Math.min(...selected)) : Math.min(...selected);
    const rows = [];
    try {
      await ensureCountries();
      let ids;
      if (!forceFresh && Date.now() - activeBattlesCache.at < ACTIVE_BATTLES_TTL_MS) {
        ids = activeBattlesCache.ids;
      } else {
        const groups = await api("battle.getGroupedActiveBattles", {});
        ids = [];
        for (const k in groups) if (Array.isArray(groups[k])) ids.push(...groups[k]);
        ids = [...new Set(ids)];
        activeBattlesCache = { at: Date.now(), ids };
      }
      let done = 0;
      renderRows(rows, true);
      setStatus(`Scanning 0/${ids.length} battles…`);
      await forEachThrottled(ids, async (battleId) => {
        if (seq !== scanSeq) return; // selection changed / rescan started — abandon this pass
        let meta;
        try { meta = await getBattleMeta(battleId); } catch (_) { done++; return; }
        if (meta.tournament) { done++; return; } // no country to belong to — never snipeable, skip entirely
        // Round progress column, and the current round id (meta is cached for minutes, so its round can
        // be over already) — hence before the ranking reads.
        await fetchLive(battleId);
        if (seq !== scanSeq) return;
        const pools = [{ pool: "battle", idp: { battleId } }];
        if (meta.roundId) pools.push({ pool: "round", idp: { roundId: meta.roundId } });
        for (const p of pools) {
          if (seq !== scanSeq) return;
          const cacheKey = rowKey({ id: battleId, pool: p.pool, rid: p.idp.roundId });
          let entry = poolCache.get(cacheKey);
          const canReuse = entry && !forceFresh && entry.coveredDownTo <= minSel &&
            (Date.now() - entry.at < POOL_CACHE_TTL_MS);
          if (!canReuse) {
            const { cheapest, capped } = await scanPool(p.idp, minSel);
            if (seq !== scanSeq) return;
            entry = { at: Date.now(), cheapest, capped, coveredDownTo: minSel };
            poolCache.set(cacheKey, entry);
          }
          // One row per rarity actually found among the selected ones (not just the single cheapest) —
          // with "All" selected, lower rarities are always cheaper (rarity decreases with depth), so
          // collapsing to "the" cheapest would always just show Uncommon and hide every other rarity's
          // opportunity entirely. `capped` only ever applies to the deepest tier a given scan reached
          // (entry.coveredDownTo) — rarities above that were already fully resolved before the scan
          // stopped, so tagging every row from a capped pool as approximate would be misleading.
          for (const r of selected) {
            const c = entry.cheapest[r];
            if (!c) continue;
            rows.push({ id: battleId, pool: p.pool, rid: p.idp.roundId, rar: r,
              dmg: c.value, code: c.code, capped: entry.capped && r === entry.coveredDownTo,
              att: meta.att, def: meta.def });
          }
        }
        done++;
        if (seq === scanSeq) { renderRows(rows, true); setStatus(`Scanning ${done}/${ids.length} battles…`); }
      });
      if (seq === scanSeq) {
        lastRows = rows;
        awaitingNewRound = false;
        pruneOwn(rows);
        renderRows(rows, false);
        setStatus(`${rows.length} snipe${rows.length === 1 ? "" : "s"} · scanned ${ids.length} battles · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
        ensureOwnPositions(rows); // fill in the "You" column / green qualify highlighting
        checkAutoSwitch();
      }
    } catch (err) {
      console.warn("[WarEra Ops] loot sniper scan failed:", err);
      if (seq === scanSeq) awaitingNewRound = false;
      if (seq === scanSeq) setStatus("Scan failed — will retry on the next refresh.");
    } finally {
      scanning = false;
      setRefreshIcon(false);
      if (pendingScan) { pendingScan = false; const ff = pendingForceFresh; pendingForceFresh = false; scan(ff); }
    }
  }

  // ── auto-switch to the next battle ───────────────────────────────────────────
  // "Done" for a row = your damage in that row's pool is at least autoPct% of what the item needs.
  // Which row counts on the battle you're on: the item you're going for — the row you clicked in this
  // list, or the row auto-switch brought you to (a battle can list a cheap Uncommon AND a pricier Rare
  // in the same pool; reaching the Uncommon must not make it leave while you're after the Rare).
  // Arrived some other way (or that item is no longer listed)? Then the battle is done once EVERY row
  // listed for it is done. Then we pick, among every row that isn't done, the one needing the least
  // EXTRA damage (autoPct% of its need minus what you've already dealt in that pool) — that can be
  // another row in this same battle (e.g. the battle-pool Rare 10k away after the round Rare), and
  // then we stay and aim for it instead of leaving. `need` is the last scan's snapshot (refreshed
  // every 2 min) — hence the >100% options, to absorb others overtaking you.
  const recentlyLeft = new Map(); // battleId -> when we auto-switched away from it
  let target = null; // { key, battleId } — the item you're going for
  const targetKey = (r) => r.id + ":" + r.pool + ":" + r.rar;

  function currentBattleId() {
    const m = location.pathname.match(/^\/battle\/([a-f0-9]{24})/i);
    return m ? m[1] : null;
  }
  function isDone(r) {
    const o = ownByKey[rowKey(r)];
    return !!(o && o.position >= 1 && o.value >= r.dmg * (autoPct / 100));
  }
  // Extra damage still needed for a row at the chosen %. Unknown own damage counts as none.
  function remaining(r) {
    const o = ownByKey[rowKey(r)];
    const have = o && o.position >= 1 ? o.value : 0;
    return Math.max(0, r.dmg * (autoPct / 100) - have);
  }
  function setAutoNote(text) {
    const el = document.getElementById(PANEL_ID)?.querySelector("[data-auto-note]");
    if (el) el.textContent = text || "";
  }
  function checkAutoSwitch() {
    if (!autoSwitch || !mountEl || awaitingNewRound) return;
    const cur = currentBattleId();
    if (!cur) return;
    const here = lastRows.filter((r) => r.id === cur);
    if (!here.length) return;
    const aimed = target && target.battleId === cur ? here.find((r) => targetKey(r) === target.key) : null;
    const goal = aimed || here.reduce((a, b) => (a.dmg >= b.dmg ? a : b)); // else: every listed row here
    if (!isDone(goal)) return;
    const now = Date.now();
    // Still on the battle we just switched away from: the page is loading, don't switch again. Once
    // you're in the new battle there's nothing to wait for — it may only need one or two hits.
    if (now - (recentlyLeft.get(cur) || 0) < AUTO_COOLDOWN_MS) return;
    const next = lastRows
      .filter((r) => !isDone(r) && (r.id === cur || !(now - (recentlyLeft.get(r.id) || 0) < AUTO_REVISIT_BLOCK_MS)))
      .sort((a, b) => remaining(a) - remaining(b) || a.dmg - b.dmg)[0];
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const what = (r) => `${RARITY_NAMES[(r.rar || itemRarity(r.code) || 1) - 1]} in ${r.def.name} vs ${r.att.name}`;
    const pool = (r) => (r.pool === "battle" ? "battle" : "round");
    if (!next) {
      setAutoNote(`${time} · ${autoPct}% reached for the ${what(goal)}, but there's no other battle left to snipe.`);
      return;
    }
    target = { key: targetKey(next), battleId: next.id };
    if (next.id === cur) { // no navigation, so no cooldown: the new target isn't done, so this can't loop
      setAutoNote(`${time} · ${autoPct}% reached for the ${what(goal)} — staying for the ${pool(next)} ${what(next)}: only ${fmtDamage(remaining(next))} more damage.`);
      scheduleRender();
      return;
    }
    recentlyLeft.set(cur, now);
    setAutoNote(`${time} · ${autoPct}% reached for the ${what(goal)} — switched to the ${pool(next)} ${what(next)} (${fmtDamage(remaining(next))} more damage).`);
    scheduleRender();
    navigate("/battle/" + next.id);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────
  // Mounted = the window's Loot sniper tab is open. Running (scans + timers) = mounted AND (the tab is
  // on screen OR auto-switch is on) — auto-switch has to keep watching while you fight with the
  // window minimized; without it, there's no point scanning what nobody is looking at.
  let tabShown = false;
  let autoSwitch = false;
  let autoPct = 100;
  let hideQualified = false;
  let selectedRarities = new Set(ALL_RARITIES); // "All" by default (heaviest scan, but what most people want to see first)
  let refreshTimer = null;
  let ownPollTimer = null;
  let countdownTimer = null;
  let nextRefreshAt = 0; // timestamp of the next automatic battle refresh, for the toolbar countdown

  const eff = () => !!mountEl && (tabShown || autoSwitch);

  function stopTimers() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (ownPollTimer) { clearInterval(ownPollTimer); ownPollTimer = null; }
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    scanSeq++; // cancel any in-flight scan
  }

  function schedulePolling() {
    if (!eff()) { stopTimers(); return; }
    if (refreshTimer) return; // already running
    ensurePanel();
    refreshChips();
    nextRefreshAt = Date.now() + REFRESH_MS;
    refreshTimer = setInterval(() => {
      nextRefreshAt = Date.now() + REFRESH_MS;
      if (worthPolling()) scan(true); else staleSince = staleSince || Date.now();
    }, REFRESH_MS);
    countdownTimer = setInterval(updateCountdown, 1000);
    updateCountdown();
    // The frequent 20s re-check only re-asks battles you're ACTUALLY fighting in (own position
    // >= 1) — those are the only ones whose "You" damage moves. The full sweep across every row
    // still happens once per 2-min scan cycle. Round progress for the listed battles refreshes here too.
    // With the window closed (auto-switch only), all that matters is the battle you're on.
    ownPollTimer = setInterval(() => {
      if (!lastRows.length || !worthPolling()) return;
      const cur = tabShown ? null : currentBattleId();
      const fought = lastRows.filter((r) => { const o = ownByKey[rowKey(r)]; return o && o.position >= 1 && (!cur || r.id === cur); });
      if (fought.length) ensureOwnPositions(fought);
      if (tabShown) refreshLive(lastRows);
    }, OWN_POSITION_REFRESH_MS);
    scan();
  }

  // Every request here also uses the game's own rate-limit budget (100/min, shared with the game),
  // so only poll when someone can use the result: the tab is on screen, or auto-switch is on AND
  // you're on a battle page (the only place it can act) — and never while the browser tab itself is
  // in the background. Coming back after a pause triggers one catch-up scan.
  let staleSince = 0;
  function worthPolling() {
    if (document.hidden) return false;
    return tabShown || (autoSwitch && !!currentBattleId());
  }
  function catchUp() {
    if (!staleSince || !eff() || !worthPolling()) return;
    staleSince = 0;
    nextRefreshAt = Date.now() + REFRESH_MS;
    scan(true);
  }
  document.addEventListener("visibilitychange", catchUp);
  let lastPathSeen = location.pathname;
  setInterval(() => { if (location.pathname !== lastPathSeen) { lastPathSeen = location.pathname; catchUp(); } }, 1000);

  window.addEventListener("message", onOwnMessage);
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (RARITIES_KEY in changes && !document.getElementById(PANEL_ID)) {
      const v = changes[RARITIES_KEY].newValue;
      if (Array.isArray(v)) selectedRarities = new Set(v);
    }
    if (AUTO_KEY in changes) {
      autoSwitch = changes[AUTO_KEY].newValue === true;
      const box = document.getElementById(PANEL_ID)?.querySelector("[data-auto]");
      if (box) box.checked = autoSwitch;
      if (!autoSwitch) setAutoNote("");
      schedulePolling();
      checkAutoSwitch();
    }
    if (HIDE_QUAL_KEY in changes) {
      hideQualified = changes[HIDE_QUAL_KEY].newValue === true;
      const box = document.getElementById(PANEL_ID)?.querySelector("[data-hide-qual]");
      if (box) box.checked = hideQualified;
      scheduleRender();
    }
    if (AUTO_PCT_KEY in changes) {
      autoPct = AUTO_PCTS.includes(changes[AUTO_PCT_KEY].newValue) ? changes[AUTO_PCT_KEY].newValue : 100;
      const sel = document.getElementById(PANEL_ID)?.querySelector("[data-auto-pct]");
      if (sel) sel.value = String(autoPct);
      scheduleRender(); // the % also decides when a row is hidden
      checkAutoSwitch();
    }
  });

  const settingsLoaded = browser.storage.local.get([RARITIES_KEY, AUTO_KEY, AUTO_PCT_KEY, HIDE_QUAL_KEY]).then((v) => {
    if (Array.isArray(v[RARITIES_KEY])) selectedRarities = new Set(v[RARITIES_KEY]);
    hideQualified = v[HIDE_QUAL_KEY] === true;
    autoSwitch = v[AUTO_KEY] === true;
    autoPct = AUTO_PCTS.includes(v[AUTO_PCT_KEY]) ? v[AUTO_PCT_KEY] : 100;
  });

  window.WarEraOps.opsWindow.registerTab({
    id: TAB_ID,
    title: "Loot sniper",
    gated: true,
    feature: "loot-sniper", // only for members of one Discord server — hidden for everyone else
    mount(el) {
      settingsLoaded.then(() => {
        if (mountEl || !el.isConnected) return; // already mounted, or closed again before settings loaded
        mountEl = el;
        ensurePanel();
        renderRows(lastRows, false);
        schedulePolling();
      });
    },
    unmount() {
      stopTimers();
      removePanel();
      mountEl = null;
      tabShown = false;
      lastRows = [];
      awaitingNewRound = false;
      pruneOwn([]);
    },
    onShow() { tabShown = true; schedulePolling(); catchUp(); if (lastRows.length) refreshLive(lastRows); },
    onHide() { tabShown = false; schedulePolling(); },
  });
})();
