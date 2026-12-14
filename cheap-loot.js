// Feature: a small floating panel listing the cheapest loot available right now, across EVERY
// currently active battle in the game (not just ones the viewer happens to be involved in).
//
// Whitelist-gated (popup toggle "Cheap Loot Finder", hidden until Discord login succeeds — see
// menu.js's authGatedEls) — backed by GET /api/ext/battles/cheap-loot (see BACKEND_API.md), which
// reuses the exact same 120s-cached, full-game scan that already powers the companion website's
// premium /loot page. This used to be a client-side-only feature (no backend, open to everyone) that
// scanned up to 40 of the battles battle.getGroupedActiveBattles returns for the viewer's own
// account — replaced because that only ever covered a small, viewer-scoped slice of the game and
// showed far less than a competing extension backed by its own server-side scan. The backend already
// runs that same full scan for its own /loot page, so this costs nothing extra on WarEra's own API.
//
// Loot is awarded from a single ranking MERGED across both sides of a battle, not a separate pool
// per side (confirmed earlier against live data — see map.js's requestOwnPosition comment) — and
// there are two separate pools per battle: one resets every round ("round" pool, has a round id),
// the other is cumulative across the whole battle ("battle" pool). The backend returns up to two
// rows per battle, one per pool, each already resolved to the single cheapest uncommon-or-better
// item available in that pool right now.
//
// Per-row "have I already dealt enough damage" / "how much have I dealt" still can't come from the
// backend — it doesn't know who's asking beyond the whitelist check — so for whichever rows this
// panel actually renders, it asks tools/dmg-lines/map.js's MAIN-world helper (the only place that can
// see the viewer's own WarEra session cookie) to look that up live, one small request per row.
(function () {
  const CHANNEL = "warera-dmg-lines"; // same postMessage channel tools/dmg-lines already uses
  const FEATURE_KEY = "cheapLootEnabled";
  const PANEL_ID = "warera-ops-cheap-loot-panel";
  const API_PATH = "/api/ext/battles/cheap-loot";
  const REFRESH_MS = 120000; // matches the backend's own cache TTL — polling faster would just waste requests
  const MAX_DAMAGE_KEY = "cheapLootMaxDamage"; // user-set ceiling, see renderCheap/visibleBattles
  // Applied only when the user hasn't set a damage ceiling of their own — the backend itself now
  // returns essentially everything (see BACKEND_API.md), so without this, leaving the field blank
  // would fan out one live WarEra own-position lookup per row for every active battle in the game,
  // every ~2 minutes, for every single user by default. Matches the row count this panel always
  // rendered before the max-damage field existed, so default behavior/API load is unchanged.
  const DEFAULT_ROW_CAP = 40;
  // Once the user DOES set an explicit damage ceiling, this is the only limit left — a sanity
  // ceiling, not something meant to actually trim what an opted-in user asked to see.
  const HARD_ROW_CAP = 500;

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

  // "[icon] Epic (288, 45) · ~1.2M" — named/colored by rarity instead of the raw code ("jet"/
  // "boots5"), since the icon already conveys the slot. The stat line is just the rolled values, no
  // key labels (attack/criticalChance/etc. are self-evident from context to anyone who plays). The
  // "~" value (when the backend knows a market price for this item/stat combo — see
  // BACKEND_API.md's "value" field) is the same market-price formula the companion website's own
  // /loot page and item builder use, not a live order-book quote, hence the estimate marker.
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
    const priceHtml = item.value == null ? "" : ` <span style="color:#c1c494;" title="Approximate market value at these rolled stats">· ~${fmtDamage(item.value)}</span>`;
    return icon + nameHtml + (valueStr ? ` (${esc(valueStr)})` : "") + priceHtml;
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

  // Matches WarEra's own in-game floating windows (chat, dialogs) instead of the more translucent,
  // heavily-rounded look this panel used to have — opaque background, tighter corners, a flat header
  // strip with a warm accent line (echoes the accent WarEra's own window headers use) rather than
  // just a thin border. Shared across this extension's panels — see common.js's PANEL_STYLE.
  const PS = (window.WarEraOps && window.WarEraOps.PANEL_STYLE) || {
    radius: "4px", background: "rgba(16,17,20,0.98)", border: "1px solid rgba(255,255,255,0.14)",
    headerBackground: "rgba(8,9,11,0.98)", headerBorderBottom: "1px solid rgba(214,140,80,0.4)",
    shadow: "0 6px 20px rgba(0,0,0,0.6)", font: "\"Saira\", system-ui, sans-serif",
  };

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    Object.assign(panel.style, {
      position: "fixed", top: "80px", right: "16px", width: "460px", maxHeight: "65vh",
      display: "flex", flexDirection: "column",
      background: PS.background, border: PS.border,
      borderRadius: PS.radius, boxShadow: PS.shadow, color: "#eef0f4",
      font: `12px/1.4 ${PS.font}`,
    });
    panel.innerHTML = `
      <div data-drag-handle style="display:flex;align-items:center;justify-content:space-between;
        padding:8px 10px;background:${PS.headerBackground};border-bottom:${PS.headerBorderBottom};
        border-top-left-radius:${PS.radius};border-top-right-radius:${PS.radius};cursor:move;
        font-weight:700;font-size:13px;flex:0 0 auto;">
        <span>Cheap Loot Finder</span>
        <span style="display:flex;align-items:center;gap:10px;">
          <span data-refresh title="Refresh now (auto-updates every ~2 min on its own)"
            style="cursor:pointer;opacity:0.7;">↻</span>
          <span data-close title="Turn off (WarEra Ops popup)"
            style="cursor:pointer;opacity:0.7;padding:0 4px;">✕</span>
        </span>
      </div>
      <div data-max-dmg-row style="display:flex;align-items:center;gap:6px;padding:6px 8px 0;
        font-size:10.5px;opacity:0.85;flex:0 0 auto;">
        <span>Show up to</span>
        <input data-max-dmg type="text" inputmode="numeric" placeholder="no limit"
          style="width:76px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.18);
          border-radius:3px;color:#eef0f4;padding:2px 4px;font:inherit;">
        <span>damage (blank = show all)</span>
      </div>
      <div data-body style="padding:6px 8px 8px;overflow-y:auto;flex:1 1 auto;min-height:0;"></div>
    `;
    document.body.appendChild(panel);
    panel.querySelector("[data-close]").addEventListener("click", () => {
      browser.storage.local.set({ [FEATURE_KEY]: false });
    });
    panel.querySelector("[data-refresh]").addEventListener("click", () => refresh());
    makeDraggable(panel, panel.querySelector("[data-drag-handle]"));
    wireMaxDamageInput(panel);
    if (window.WarEraOps && window.WarEraOps.registerPanel) window.WarEraOps.registerPanel(panel);
    return panel;
  }

  // Persisted ceiling on which rows to show, by damage required — not a row count. Defaults to no
  // limit (show everything the backend returns, up to HARD_ROW_CAP) since the old behavior was an
  // arbitrary by-product of a fixed row count (always stopping wherever the 40th-cheapest row
  // happened to land) rather than something the player actually chose.
  let maxDamage = null;

  function wireMaxDamageInput(panel) {
    const input = panel.querySelector("[data-max-dmg]");
    input.value = maxDamage == null ? "" : String(maxDamage);
    const commit = () => {
      const raw = input.value.trim().replace(/[,_]/g, "");
      const parsed = raw === "" ? null : Number(raw);
      maxDamage = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      input.value = maxDamage == null ? "" : String(maxDamage);
      browser.storage.local.set({ [MAX_DAMAGE_KEY]: maxDamage });
      renderCheap(lastBattles);
      ensureOwnPositions(visibleBattles(lastBattles));
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
    input.addEventListener("blur", commit);
  }

  // Backend's own rows, cheapest first. With no damage ceiling set, this stays at the same
  // DEFAULT_ROW_CAP (40) rows/API load this panel always used — nobody gets more own-position lookups
  // than before just because the backend is now capable of returning more. Only once the user sets an
  // explicit ceiling does it filter by damage FIRST and THEN cap (to HARD_ROW_CAP) — filtering has to
  // come before any cap, not after: capping first would always keep just the globally cheapest rows,
  // silently discarding everything a *raised* ceiling was meant to reveal (this was the actual bug
  // behind "raising it to 1M still shows nothing new" — the higher-damage rows were being sliced off
  // before the filter ever saw them). Kept as its own step (not baked into renderCheap) so both
  // rendering and own-position fan-out agree on exactly which rows are "currently visible".
  function visibleBattles(battles) {
    const all = battles || [];
    if (maxDamage == null) return all.slice(0, DEFAULT_ROW_CAP);
    return all.filter((b) => b.dmg <= maxDamage).slice(0, HARD_ROW_CAP);
  }

  function removePanel() {
    const p = document.getElementById(PANEL_ID);
    if (p) {
      if (window.WarEraOps && window.WarEraOps.unregisterPanel) window.WarEraOps.unregisterPanel(p);
      p.remove();
    }
  }

  // When the backend's snapshot was last refreshed (its own fetched_at, NOT "when we last polled
  // it" — the 120s cache means several polls in a row can return the exact same timestamp) — shown
  // so the damage figures below are clearly marked as a snapshot: the live ranking keeps moving as
  // players deal damage in the meantime, so the real cutoff can already be higher by the time you look.
  let lastFetchedAt = 0;

  function scanAgeRow() {
    if (!lastFetchedAt) return "";
    const time = new Date(lastFetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    return `<div style="opacity:0.5;font-size:10.5px;padding:0 2px 4px;">
      Snapshot from ${esc(time)} — auto-updates every ~2 min, or click ↻ above. Rankings move live as
      players hit in between, so treat this as approximate.</div>`;
  }

  // Three visually distinct row states (a faint tint alone read as "every row looks a bit green"
  // against this panel's own dark background, and only coloring the left edge read as "barely
  // colored at all" — both reported directly): green FULL row once the viewer's own damage already
  // clears the threshold; grey FULL row for "haven't even fought here this pool yet" (own.position
  // === -1), kept visually distinct from "fought, but not enough yet" (own.position >= 1, under
  // threshold), which stays neutral/transparent since that's the one state where the row's own red
  // "You" damage figure already carries the signal on its own.
  const QUALIFIES_BG = "rgba(34,197,94,0.45)";
  const QUALIFIES_BORDER = "3px solid #22c55e";
  const NOT_FOUGHT_BG = "rgba(148,155,168,0.22)";

  function rowKey(b) {
    return b.id + ":" + b.pool;
  }

  // keyed by rowKey() -> { position, value } | { position: -1, value: 0 } (haven't fought) | null
  // (lookup itself failed — unknown). Absence of a key at all means "not asked yet".
  let ownByKey = {};

  function renderCheap(allBattles) {
    const panel = ensurePanel();
    const body = panel.querySelector("[data-body]");
    const more = scanAgeRow();
    const battles = visibleBattles(allBattles);
    if (!battles || battles.length === 0) {
      const reason = allBattles && allBattles.length > 0
        ? "No battles at or under your damage limit right now — try raising it above."
        : "No cheap loot found right now.";
      body.innerHTML = more + `<div style="opacity:0.6;padding:6px 2px;">${reason}</div>`;
      return;
    }
    const rows = battles.map((b) => {
      const isBattlePool = b.pool === "battle";
      const scope = isBattlePool ? "battle" : "round";
      const poolBadge = isBattlePool
        ? `<span style="opacity:0.6;font-weight:400;font-size:10px;" title="Cumulative across the whole battle, not reset each round — tends to move less between scans than the round pool">[battle]</span>`
        : `<span style="opacity:0.6;font-weight:400;font-size:10px;" title="Resets every round — can shift a lot between scans in a busy battle">[round]</span>`;

      const own = ownByKey[rowKey(b)];
      const qualifies = !!(own && own.position >= 1 && own.value >= b.dmg);
      const notFoughtYet = !!(own && own.position === -1);
      const rowBg = qualifies ? QUALIFIES_BG : notFoughtYet ? NOT_FOUGHT_BG : "transparent";
      const borderLeft = qualifies ? QUALIFIES_BORDER : "3px solid transparent";

      let youCell;
      if (own === undefined) {
        youCell = `<span style="opacity:0.35;">…</span>`;
      } else if (own === null) {
        youCell = `<span style="opacity:0.4;">?</span>`;
      } else if (own.position === -1) {
        youCell = `<span style="opacity:0.45;" title="You haven't fought here this ${scope}">—</span>`;
      } else {
        youCell = `<span style="color:${qualifies ? "#8fd19e" : "#e2a3a3"};font-weight:700;"
          title="Your rank #${own.position} this ${scope}${qualifies ? " — already enough for this item" : " — not enough yet"}">
          ${fmtDamage(own.value)}
        </span>`;
      }

      // Background is set on every <td>, not just the <tr> — a border-collapse table's row
      // background alone rendered unreliably in testing (only the left accent border was visibly
      // showing), while per-cell backgrounds paint consistently regardless.
      return `
      <tr data-row data-battle-id="${esc(b.id)}" style="cursor:pointer;">
        <td style="padding:5px 4px 5px 8px;max-width:210px;border-left:${borderLeft};background:${rowBg};">
          <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;">
            ${qualifies ? `<span style="color:#22c55e;" title="You already have enough damage for this item">✓</span> ` : ""}${poolBadge} ${flagImg(b.def.flag)}${esc(b.def.name)} vs ${flagImg(b.att.flag)}${esc(b.att.name)}
          </div>
          <div style="opacity:0.55;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
            ${b.rank ? `rank #${b.rank} this ${scope}` : ""}
          </div>
        </td>
        <td style="padding:5px 4px;text-align:right;white-space:nowrap;color:#8fd19e;vertical-align:top;background:${rowBg};"
          title="Damage needed for this item in this ${scope}'s damage ranking, merged across both sides. This was true at the last scan; the live ranking keeps shifting as players deal damage, so treat it as approximate.">
          ${fmtDamage(b.dmg)}
        </td>
        <td style="padding:5px 4px;vertical-align:top;background:${rowBg};">${fmtLootItem(b.item)}</td>
        <td style="padding:5px 4px;text-align:right;white-space:nowrap;vertical-align:top;background:${rowBg};">${youCell}</td>
      </tr>
    `;
    }).join("");
    body.innerHTML = more + `
      <table style="width:100%;border-collapse:collapse;font-size:11px;">
        <thead>
          <tr style="opacity:0.5;font-size:10px;text-align:left;">
            <th style="padding:2px 4px;font-weight:600;">Battle</th>
            <th style="padding:2px 4px;font-weight:600;text-align:right;" title="Damage needed for this item — see the column's own cells for the full explanation">Need</th>
            <th style="padding:2px 4px;font-weight:600;text-align:left;">Loot</th>
            <th style="padding:2px 4px;font-weight:600;text-align:right;" title="Your own damage dealt this scope, if you've fought here. This is asked fresh from WarEra every refresh, with no caching on our side — but WarEra's own ranking can take a couple of minutes to reflect a hit you just dealt, so a row may briefly show '—' right after fighting even on manual refresh.">You</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
    wireRows(body);
  }

  // A brightness filter on hover (rather than swapping to some fixed hover color) works regardless
  // of which of the three row-state backgrounds (green/grey/transparent, see QUALIFIES_BG et al.) is
  // already set — it only ever brightens whatever's already there, so it can't accidentally flash a
  // green row grey or vice versa.
  function wireRows(body) {
    body.querySelectorAll("[data-row]").forEach((row) => {
      row.addEventListener("mouseenter", () => { row.style.filter = "brightness(1.35)"; });
      row.addEventListener("mouseleave", () => { row.style.filter = ""; });
      row.addEventListener("click", () => navigate("/battle/" + row.getAttribute("data-battle-id")));
    });
  }

  let lastBattles = [];
  let ownReqSeq = 0;
  // key -> reqId of the most recently *sent* request for that row — lets onMessage tell a fresh
  // answer apart from a slower, superseded one that happens to land after it (see onMessage).
  let latestReqByKey = {};

  // One small MAIN-world round trip per CURRENTLY VISIBLE row, every refresh — including rows that
  // already have an answer. This used to skip any row already in ownByKey, on the theory that a row
  // surviving across refreshes didn't need asking again — but that meant a row's "have I fought /
  // how much damage" answer was fetched exactly once and then frozen forever, so fighting in a
  // battle and hitting refresh never actually updated its row (reported directly). Re-asking is cheap
  // (one lightweight ranking lookup per row, already paid once per refresh regardless) and is the
  // only way this can ever reflect damage dealt after the first lookup.
  function ensureOwnPositions(battles) {
    for (const b of battles) {
      const key = rowKey(b);
      if (!(key in ownByKey)) ownByKey[key] = undefined; // first time seen — render as loading until resolved
      ownReqSeq++;
      latestReqByKey[key] = ownReqSeq;
      window.postMessage(
        { __wdl: CHANNEL, kind: "requestOwnPosition", battleId: b.id, roundId: b.rid, pool: b.pool, reqId: ownReqSeq },
        window.location.origin
      );
    }
  }

  function pruneOwnByKey(battles) {
    const live = new Set(battles.map(rowKey));
    for (const key of Object.keys(ownByKey)) if (!live.has(key)) delete ownByKey[key];
    for (const key of Object.keys(latestReqByKey)) if (!live.has(key)) delete latestReqByKey[key];
  }

  let active = false;
  let featureEnabled = false; // popup key "cheapLootEnabled" — default OFF, see file-top comment
  let loggedIn = false;
  let storageListener = null;
  let refreshTimer = null;
  let refreshing = false;

  const eff = () => active && featureEnabled && loggedIn;

  const isLoggedOut = (err) =>
    err && (err.code === "not_logged_in" || /not_logged_in/.test(String(err.message || err)));

  async function fetchCheapLoot() {
    return browser.runtime.sendMessage({ type: "WARERA_OPS_AUTHED_FETCH", path: API_PATH, method: "GET" });
  }

  function setRefreshIcon(spinning) {
    const icon = document.getElementById(PANEL_ID)?.querySelector("[data-refresh]");
    if (icon) icon.style.opacity = spinning ? "0.3" : "0.7";
  }

  async function refresh() {
    if (refreshing || !eff()) return;
    refreshing = true;
    setRefreshIcon(true);
    try {
      const data = await fetchCheapLoot();
      // Kept unsliced here (not by HARD_ROW_CAP) — that cap is applied in visibleBattles(), AFTER
      // the user's own damage filter, so a raised filter can actually reveal rows beyond whatever
      // happens to be cheapest overall. See visibleBattles()'s own comment for the bug this avoids.
      const battles = Array.isArray(data?.battles) ? data.battles : [];
      lastFetchedAt = typeof data?.fetched_at === "number" ? data.fetched_at * 1000 : Date.now();
      lastBattles = battles;
      pruneOwnByKey(battles);
      renderCheap(lastBattles);
      ensureOwnPositions(visibleBattles(lastBattles));
    } catch (err) {
      if (isLoggedOut(err)) { setLoggedIn(false); return; }
      console.warn("[WarEra Ops] cheap loot fetch failed:", err); // network/non-2xx → skip this cycle
    } finally {
      refreshing = false;
      setRefreshIcon(false);
    }
  }

  function onMessage(e) {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (!d || d.__wdl !== CHANNEL) return;
    if (!eff()) return;
    if (d.kind !== "ownPosition") return;
    const key = d.battleId + ":" + d.pool;
    if (!(key in ownByKey)) return; // not a row we're tracking at all — ignore
    if (latestReqByKey[key] !== d.reqId) return; // superseded by a newer request for this row — ignore
    ownByKey[key] = d.position === null ? null : { position: d.position, value: d.value };
    renderCheap(lastBattles);
  }

  function schedulePolling() {
    if (eff()) {
      ensurePanel();
      if (!refreshTimer) refreshTimer = setInterval(refresh, REFRESH_MS);
      refresh(); // fetch immediately so a fresh login/toggle doesn't wait up to REFRESH_MS
    } else {
      removePanel();
      if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
      lastBattles = [];
      ownByKey = {};
      lastFetchedAt = 0;
    }
  }

  function setLoggedIn(v) {
    if (loggedIn === v) return;
    loggedIn = v;
    schedulePolling();
  }

  async function refreshAuth() {
    try {
      const status = await browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_STATUS" });
      setLoggedIn(!!status?.loggedIn);
    } catch (_) { setLoggedIn(false); }
  }

  function activate() {
    active = true;
    window.addEventListener("message", onMessage);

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

    browser.storage.local.get([FEATURE_KEY, MAX_DAMAGE_KEY]).then((v) => {
      featureEnabled = v[FEATURE_KEY] === true; // default off
      maxDamage = typeof v[MAX_DAMAGE_KEY] === "number" ? v[MAX_DAMAGE_KEY] : null;
      refreshAuth().then(schedulePolling);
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
    lastBattles = [];
    ownByKey = {};
    lastFetchedAt = 0;
    removePanel();
  }

  window.WarEraOps.registerFeature({ name: "cheapLoot", activate, deactivate });
})();
