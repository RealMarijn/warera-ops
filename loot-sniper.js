// Feature: a floating "Loot sniper" panel. Pick a gear rarity (exclusive, one at a time — no Common
// chip, since loot never actually drops at that rarity) and it lists the ongoing battles where loot
// of that rarity is snipeable right now, cheapest (least damage needed) first.
//
// It scans WarEra's OWN API directly, client-side — no backend involved — at the cost of only
// covering the ~30-ish battles battle.getGroupedActiveBattles returns for the viewer, and of being
// heavier (one battle.getById + paged ranking reads per battle). That trade-off is deliberate: full
// per-rarity loot data (which battle isn't available from a game-wide backend scan) in exchange for
// viewer-scoped coverage and more API calls.
//
// Whitelist-gated (popup toggle hidden until Discord login succeeds — see menu.js's authGatedEls),
// same as this extension's other heavier/opt-in features — not because the scan itself needs a
// WarEra login (it doesn't), but as a matter of access-control policy for this specific feature.
//
// Deliberately NOT wired through window.WarEraOps.registerFeature (see the bottom of this file) — that
// would tie it to the "Extra stats" popup switch, the extension-wide master kill switch every other
// feature cascades from. Loot sniper stays independent of that: gated only by its own FEATURE_KEY and
// Discord login, so toggling "Extra stats" off doesn't quietly take it down too.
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
  const FEATURE_KEY = "lootSniperEnabled";
  const RARITIES_KEY = "lootSniperRarities";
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
    metaCache.set(battleId, meta);
    return meta;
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

  const CSS = `
    #${PANEL_ID} .ls-table { width:100%; border-collapse:separate; border-spacing:0 5px; font-size:12.5px; }
    #${PANEL_ID} .ls-table thead th { position:sticky; top:0; z-index:1; padding:3px 8px 6px; font-weight:600;
      font-size:9px; letter-spacing:.4px; text-transform:uppercase; color:rgba(238,240,244,0.42); text-align:left;
      background:rgba(8,9,11,0.98); }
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
    #${PANEL_ID} .ls-bt { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; max-width:200px; }
    #${PANEL_ID} .ls-pool { display:inline-block; font-size:10px; font-weight:700; letter-spacing:.4px; padding:2px 6px;
      border-radius:5px; background:rgba(255,255,255,0.09); color:rgba(238,240,244,0.6); margin-right:6px; vertical-align:middle; }
    #${PANEL_ID} .ls-rar { display:inline-flex; align-items:center; gap:6px; font-size:13px; font-weight:700;
      padding:3px 10px; border-radius:999px; }
    #${PANEL_ID} .ls-need { font-weight:700; font-variant-numeric:tabular-nums; color:#f0c968; }
    #${PANEL_ID} .ls-you { font-weight:700; font-variant-numeric:tabular-nums; }
    #${PANEL_ID} .ls-check { color:${QUAL_GREEN}; font-weight:700; margin-right:3px; }
    #${PANEL_ID}::-webkit-scrollbar, #${PANEL_ID} [data-body]::-webkit-scrollbar { width:8px; }
    #${PANEL_ID} [data-body]::-webkit-scrollbar-thumb { background:rgba(255,255,255,0.12); border-radius:4px; }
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

  function makeDraggable(panel, handle) {
    let dragging = false, offX = 0, offY = 0;
    handle.addEventListener("mousedown", (e) => {
      if (e.target.closest("[data-close]") || e.target.closest("[data-rarity]") ||
          e.target.closest("[data-refresh]") || e.target.closest("[data-minimize]")) return;
      dragging = true;
      const r = panel.getBoundingClientRect();
      offX = e.clientX - r.left; offY = e.clientY - r.top;
      panel.style.right = "auto"; e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      panel.style.left = Math.max(0, Math.min(window.innerWidth - 40, e.clientX - offX)) + "px";
      panel.style.top = Math.max(0, Math.min(window.innerHeight - 40, e.clientY - offY)) + "px";
    });
    window.addEventListener("mouseup", () => { dragging = false; });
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

  let minimized = false;

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    ensureCSS();
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    Object.assign(panel.style, {
      position: "fixed", top: "80px", right: "16px", width: "580px", maxHeight: "70vh",
      display: "flex", flexDirection: "column",
      background: PS.background, border: PS.border, borderRadius: PS.radius,
      boxShadow: PS.shadow, color: "#eef0f4", font: `12px/1.4 ${PS.font}`,
      overflow: "hidden",
    });
    panel.innerHTML = `
      <div data-drag-handle style="display:flex;align-items:center;justify-content:space-between;
        padding:9px 12px;background:${PS.headerBackground};border-bottom:${PS.headerBorderBottom};cursor:move;
        font-weight:700;font-size:13px;letter-spacing:.2px;flex:0 0 auto;">
        <span>Loot sniper</span>
        <span style="display:flex;align-items:center;gap:10px;">
          <span data-countdown title="Time until the next automatic battle refresh" style="font-size:10px;opacity:0.5;font-variant-numeric:tabular-nums;white-space:nowrap;"></span>
          <span data-refresh title="Rescan now (auto-updates every ~2 min)" style="cursor:pointer;opacity:0.7;">↻</span>
          <span data-minimize title="Minimize" style="cursor:pointer;opacity:0.7;">▾</span>
          <span data-close title="Turn off (WarEra Ops popup)" style="cursor:pointer;opacity:0.7;padding:0 2px;">✕</span>
        </span>
      </div>
      <div data-content style="display:flex;flex-direction:column;flex:1 1 auto;min-height:0;">
        <div style="padding:9px 12px 5px;flex:0 0 auto;">
          <div style="font-size:9.5px;letter-spacing:.4px;text-transform:uppercase;opacity:0.5;margin-bottom:6px;">Rarities to snipe</div>
          <div data-rarities style="display:flex;flex-wrap:nowrap;gap:5px;">${rarityChipsHTML()}</div>
        </div>
        <div data-status style="padding:2px 12px 5px;font-size:10px;opacity:0.6;flex:0 0 auto;"></div>
        <div data-body style="padding:0 10px 10px;overflow-y:auto;flex:1 1 auto;min-height:0;"></div>
      </div>
    `;
    document.body.appendChild(panel);
    panel.querySelector("[data-close]").addEventListener("click", () => {
      browser.storage.local.set({ [FEATURE_KEY]: false });
    });
    panel.querySelector("[data-refresh]").addEventListener("click", () => requestScan(true));
    // Minimize just hides the content below the header — scanning keeps running in the background
    // (so results are already there the moment it's expanded again), only the display is collapsed.
    // Not persisted across reloads, same as this extension's other panel collapse toggles.
    panel.querySelector("[data-minimize]").addEventListener("click", () => {
      minimized = !minimized;
      const content = panel.querySelector("[data-content]");
      const btn = panel.querySelector("[data-minimize]");
      content.style.display = minimized ? "none" : "flex";
      btn.textContent = minimized ? "▸" : "▾";
      btn.title = minimized ? "Expand" : "Minimize";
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
    makeDraggable(panel, panel.querySelector("[data-drag-handle]"));
    if (window.WarEraOps && window.WarEraOps.registerPanel) window.WarEraOps.registerPanel(panel);
    return panel;
  }
  function removePanel() {
    const p = document.getElementById(PANEL_ID);
    if (p) {
      if (window.WarEraOps && window.WarEraOps.unregisterPanel) window.WarEraOps.unregisterPanel(p);
      p.remove();
    }
    minimized = false; // next open starts expanded, not stuck minimized from a previous session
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

  function lootBadgeHTML(code) {
    const rar = itemRarity(code);
    const name = rar ? RARITY_NAMES[rar - 1] : (code || "?");
    const color = rar ? RARITY_COLORS[rar - 1] : "#eef0f4";
    const iconUrl = equipmentIconUrl(code);
    const icon = iconUrl
      ? `<img src="${esc(iconUrl)}" alt="" onerror="this.remove()" style="width:20px;height:20px;object-fit:contain;">`
      : "";
    // The icon already conveys the gear slot — no "boots"/"pants" text needed next to it.
    return `<span class="ls-rar" style="color:${color};background:${color}22;border:1px solid ${color}66;">${icon}${esc(name)}</span>`;
  }

  // Your own damage cell + whether it already clears this row's loot. own: undefined (loading),
  // null (lookup failed), { position:-1 } (never fought), or { position, value }.
  function youCellHTML(own, need) {
    if (own === undefined) return `<span style="opacity:0.3;">…</span>`;
    if (own === null) return `<span style="opacity:0.4;" title="Couldn't look up your damage">?</span>`;
    if (own.position === -1) return `<span style="opacity:0.38;" title="You haven't fought here yet">—</span>`;
    const qual = own.value >= need;
    return `<span class="ls-you" style="color:${qual ? QUAL_GREEN : "#e2a3a3"};"
      title="Your damage · rank #${own.position}${qual ? " — already enough for this item" : " — not enough yet"}">${fmtDamage(own.value)}</span>`;
  }

  // ── your own damage per row (whether you already qualify for the loot) ───────────────────────────
  // The merged-ranking "how much have I dealt here" lookup implicitly scopes to the viewer's WarEra
  // session cookie, which only the MAIN-world page can provide — so we ask tools/dmg-lines/map.js's
  // requestOwnPosition helper over the shared postMessage channel.
  let ownByKey = {};         // "battleId:pool" -> { position, value } | null (failed) | undefined (loading)
  let latestReqByKey = {};   // key -> most recent reqId, to drop superseded answers
  let ownReqSeq = 0;
  let lastRows = [];         // the rows currently on screen, so an ownPosition reply can re-render them
  let seenHitIds = new Set(); // roundDamages.hit _id's already applied — dedupes a replayed "ownHit"
  const rowKey = (r) => r.id + ":" + r.pool;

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
  function pruneOwn(rows) {
    const live = new Set(rows.map(rowKey));
    for (const k of Object.keys(ownByKey)) if (!live.has(k)) delete ownByKey[k];
    for (const k of Object.keys(latestReqByKey)) if (!live.has(k)) delete latestReqByKey[k];
  }
  function onOwnMessage(e) {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (!d || d.__wdl !== CHANNEL) return;
    if (!eff()) return;

    if (d.kind === "ownPosition") {
      const key = d.battleId + ":" + d.pool;
      if (!(key in ownByKey)) return;                 // not a row we're tracking
      if (latestReqByKey[key] !== d.reqId) return;    // superseded by a newer request — ignore
      const prev = ownByKey[key];
      const incoming = d.position === null ? null : { position: d.position, value: d.value };
      // This endpoint is confirmed to lag up to a couple of minutes behind a real hit — never let a
      // late, still-stale read regress a value an "ownHit" below has already bumped optimistically.
      ownByKey[key] = (incoming && prev && prev.value > incoming.value)
        ? { position: Math.max(prev.position || 0, incoming.position), value: prev.value }
        : incoming;
      scheduleRender();
      return;
    }

    if (d.kind === "ownHit") {
      // Instant path: the attack/defend button's own response (see hook.js), not subject to the
      // ranking endpoint's lag at all. "round" has an authoritative total straight from the hit
      // response (userRoundDamages); "battle" (cumulative across every round) has no such total here,
      // so we accumulate this hit's own damage onto whatever we already had — see ensureOwnPositions'
      // dedupe-by-rowKey comment for why battle/round share damage-dealt tracking either way.
      if (d.hitId) { if (seenHitIds.has(d.hitId)) return; seenHitIds.add(d.hitId); }
      let changed = false;
      const battleKey = d.battleId + ":battle";
      if (battleKey in ownByKey) {
        const prevVal = (ownByKey[battleKey] && ownByKey[battleKey].value) || 0;
        ownByKey[battleKey] = { position: 1, value: prevVal + d.damages };
        changed = true;
      }
      const roundKey = d.battleId + ":round";
      if (roundKey in ownByKey && d.roundTotal != null) {
        const prevVal = (ownByKey[roundKey] && ownByKey[roundKey].value) || 0;
        ownByKey[roundKey] = { position: 1, value: Math.max(prevVal, d.roundTotal) };
        changed = true;
      }
      if (changed) scheduleRender();
    }
  }

  function renderRows(rows, scanning) {
    const panel = ensurePanel();
    const body = panel.querySelector("[data-body]");
    if (selectedRarities.size === 0) {
      body.innerHTML = `<div style="opacity:0.6;padding:8px 2px;">Pick a rarity above to start sniping.</div>`;
      return;
    }
    if (!rows.length) {
      body.innerHTML = `<div style="opacity:0.6;padding:8px 2px;">${scanning ? "Scanning…" : "No snipeable loot of the selected rarities in any ongoing battle right now."}</div>`;
      return;
    }
    const sorted = rows.slice().sort((a, b) => a.dmg - b.dmg);
    const trs = sorted.map((r) => {
      const poolLabel = r.pool === "battle" ? "BTL" : "RND";
      const poolTitle = r.pool === "battle" ? "Cumulative across the whole battle" : "Resets every round";
      const approx = r.capped ? `<span title="Deeper than we scan — the real cutoff is a bit lower">≥</span>` : "";
      const own = ownByKey[rowKey(r)];
      const qual = !!(own && own.position >= 1 && own.value >= r.dmg);
      return `
      <tr class="ls-row${qual ? " qual" : ""}" data-row data-battle-id="${esc(r.id)}">
        <td>
          <div class="ls-bt">
            ${qual ? `<span class="ls-check" title="You already have enough damage for this item">✓</span>` : ""}<span class="ls-pool" title="${poolTitle}">${poolLabel}</span>${flagImg(r.def.flag)}${esc(r.def.name)} <span style="opacity:0.45;">vs</span> ${flagImg(r.att.flag)}${esc(r.att.name)}
          </div>
        </td>
        <td class="r ls-need" title="Damage needed to take this item in the merged ranking. Snapshot — the live ranking keeps moving, so treat it as approximate.">${approx}${fmtDamage(r.dmg)}</td>
        <td>${lootBadgeHTML(r.code)}</td>
        <td class="r">${youCellHTML(own, r.dmg)}</td>
      </tr>`;
    }).join("");
    body.innerHTML = `
      <table class="ls-table">
        <thead><tr>
          <th>Battle</th>
          <th class="r" title="Damage needed to snipe this item">Need</th>
          <th>Loot</th>
          <th class="r" title="Your own damage dealt in this pool — green once it's already enough">You</th>
        </tr></thead>
        <tbody>${trs}</tbody>
      </table>`;
    body.querySelectorAll("[data-row]").forEach((row) => {
      row.addEventListener("click", () => navigate("/battle/" + row.getAttribute("data-battle-id")));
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
        const pools = [{ pool: "battle", idp: { battleId } }];
        if (meta.roundId) pools.push({ pool: "round", idp: { roundId: meta.roundId } });
        for (const p of pools) {
          if (seq !== scanSeq) return;
          const cacheKey = battleId + ":" + p.pool;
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
            rows.push({ id: battleId, pool: p.pool, rid: p.pool === "round" ? meta.roundId : undefined,
              dmg: c.value, code: c.code, capped: entry.capped && r === entry.coveredDownTo,
              att: meta.att, def: meta.def });
          }
        }
        done++;
        if (seq === scanSeq) { renderRows(rows, true); setStatus(`Scanning ${done}/${ids.length} battles…`); }
      });
      if (seq === scanSeq) {
        lastRows = rows;
        pruneOwn(rows);
        renderRows(rows, false);
        setStatus(`${rows.length} snipe${rows.length === 1 ? "" : "s"} · scanned ${ids.length} battles · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
        ensureOwnPositions(rows); // fill in the "You" column / green qualify highlighting
      }
    } catch (err) {
      console.warn("[WarEra Ops] loot sniper scan failed:", err);
      if (seq === scanSeq) setStatus("Scan failed — will retry on the next refresh.");
    } finally {
      scanning = false;
      setRefreshIcon(false);
      if (pendingScan) { pendingScan = false; const ff = pendingForceFresh; pendingForceFresh = false; scan(ff); }
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────
  let featureEnabled = false;
  let loggedIn = false; // Discord-login gate — see file-top comment
  let selectedRarities = new Set([6]); // Mythic by default — exclusive single-select, cheapest to scan
  let storageListener = null;
  let refreshTimer = null;
  let ownPollTimer = null;
  let countdownTimer = null;
  let nextRefreshAt = 0; // timestamp of the next automatic battle refresh, for the header countdown

  const eff = () => featureEnabled && loggedIn;

  async function refreshAuth() {
    try {
      const status = await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_STATUS" });
      setLoggedIn(!!status?.loggedIn);
    } catch (_) { setLoggedIn(false); }
  }

  function setLoggedIn(v) {
    if (loggedIn === v) return;
    loggedIn = v;
    schedulePolling();
  }

  function schedulePolling() {
    if (eff()) {
      ensurePanel();
      refreshChips();
      if (!refreshTimer) {
        nextRefreshAt = Date.now() + REFRESH_MS;
        refreshTimer = setInterval(() => { nextRefreshAt = Date.now() + REFRESH_MS; scan(true); }, REFRESH_MS);
      }
      if (!countdownTimer) countdownTimer = setInterval(updateCountdown, 1000);
      updateCountdown();
      if (!ownPollTimer) {
        // The frequent 20s re-check only re-asks battles you're ACTUALLY fighting in (own position
        // >= 1) — those are the only ones whose "You" damage moves. Battles you haven't entered (the
        // vast majority of the list) never change, so re-polling all ~130 rows every 20s was pure
        // wasted load; the full sweep across every row still happens once per 2-min scan cycle.
        ownPollTimer = setInterval(() => {
          if (!lastRows.length) return;
          const fought = lastRows.filter((r) => { const o = ownByKey[rowKey(r)]; return o && o.position >= 1; });
          if (fought.length) ensureOwnPositions(fought);
        }, OWN_POSITION_REFRESH_MS);
      }
      scan();
    } else {
      removePanel();
      if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
      if (ownPollTimer) { clearInterval(ownPollTimer); ownPollTimer = null; }
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
      scanSeq++; // cancel any in-flight scan
      ownByKey = {}; latestReqByKey = {}; lastRows = [];
    }
  }

  function activate() {
    window.addEventListener("message", onOwnMessage);
    storageListener = (changes, areaName) => {
      if (areaName !== "local") return;
      if (FEATURE_KEY in changes) { featureEnabled = changes[FEATURE_KEY].newValue === true; schedulePolling(); }
      if (RARITIES_KEY in changes && !document.getElementById(PANEL_ID)) {
        const v = changes[RARITIES_KEY].newValue;
        if (Array.isArray(v)) selectedRarities = new Set(v);
      }
      // Login/logout lands as token changes in storage (background.js owns these); runtime
      // broadcasts don't reach content scripts, so this is how we notice (see cheap-loot.js).
      if ("wopsRefreshToken" in changes || "wopsAccessToken" in changes) refreshAuth();
    };
    browser.storage.onChanged.addListener(storageListener);
    browser.storage.local.get([FEATURE_KEY, RARITIES_KEY]).then((v) => {
      featureEnabled = v[FEATURE_KEY] === true; // default off (opt-in, heavier scan)
      if (Array.isArray(v[RARITIES_KEY])) selectedRarities = new Set(v[RARITIES_KEY]);
      refreshAuth().then(schedulePolling);
    });
  }

  // Deliberately NOT registered via window.WarEraOps.registerFeature — that ties a feature's
  // activate()/deactivate() to the "Extra stats" popup switch (warera-ops-enabled), the extension-wide
  // master kill switch every other feature cascades from. Loot sniper is meant to be independent of
  // that: it's its own opt-in, whitelist-gated, heavier feature (see file-top comment), so it shouldn't
  // silently stop working just because someone flips the general stats switch off. It activates once,
  // unconditionally, on script load, and is gated only by its own FEATURE_KEY + Discord login.
  activate();
})();
