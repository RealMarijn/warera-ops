// Feature: fills in rankings.* stat tiles on /user/:id that WarEra's own UI doesn't render.
// Also adds a "Damage Today" tile from our whitelist-gated backend (see BACKEND_API.md's
// users/daily-dmg entry) — proprietary data WarEra's own API doesn't expose. No popup toggle for
// it: like the country page's tax/proxy tiles, it's always attempted and just doesn't appear for
// a logged-out/non-whitelisted user or a user with no damage yet today.
(function () {
  const MARKER_ATTR = "data-warera-ops-tile";
  const CARD_HEADER_TEXT = "Rankings";

  const ICONS = {
    userEliteCasesOpened: `<path d="M3 7l9-4 9 4-9 4-9-4z"></path><path d="M3 7v10l9 4 9-4V7"></path><path d="M12 11v10"></path><path d="M12 2.5l1.2 2.4 2.6.4-1.9 1.9.5 2.6-2.4-1.3-2.4 1.3.5-2.6-1.9-1.9 2.6-.4z" fill="currentColor" stroke="none"></path>`,
    userDailyDmg: `<path d="M14.5 17.5L3 6V3h3l11.5 11.5"></path><path d="M13 19l6-6"></path><path d="M16 16l4 4"></path><path d="M19 21l2-2"></path>`,
  };
  const DEFAULT_ICON = `<circle cx="12" cy="12" r="9"></circle><path d="M12 7v6l4 2"></path>`;

  // WarEra's own UI now renders these rank tiles natively, so injecting our own copies would just
  // duplicate them — skip regardless of whether the real tile happens to be on the page yet.
  // The label check in tryInject can't catch the ones WarEra renamed (Level = XP, Terrain = Ground,
  // Premium months = Supporter months, ...), so they're listed here by key.
  const EXCLUDED_RANKING_KEYS = new Set([
    "userBounty",
    "userCasesOpened",
    "userGemsPurchased",
    "userMissionsClaimed",
    "weeklyUserDamages", // "Weekly damages"
    "userDamages", // "Total damages"
    "userLevel", // "XP"
    "userTerrain", // "Ground"
    "userPremiumMonths", // "Supporter months"
    "userPremiumGifts", // "Supporter gifts"
    "userMilestoneTiers",
    "userSkinsOwned",
    "userMercenaryEarnings",
    "userWealth",
    "userReferrals",
    "userSubscribers",
  ]);

  // Full standalone icons (own viewBox + fill) rather than paths for the shared stroke-based
  // template above — these came from the user's own SVG files, colors included.
  const FULL_ICONS = {
    userHealth: `<svg viewBox="2 3 20 18.35" style="width:1em;height:1em;font-size:100%;filter:drop-shadow(black 1px 1px 0px);"><path d="M12,21.35L10.55,20.03C5.4,15.36 2,12.27 2,8.5C2,5.41 4.42,3 7.5,3C9.24,3 10.91,3.81 12,5.08C13.09,3.81 14.76,3 16.5,3C19.58,3 22,5.41 22,8.5C22,12.27 18.6,15.36 13.45,20.03L12,21.35Z" fill="currentColor"></path></svg>`,
    userHunger: `<svg viewBox="3 2 18 20" style="width:1em;height:1em;font-size:100%;filter:drop-shadow(black 1px 1px 0px);"><path d="M11,9H9V2H7V9H5V2H3V9C3,11.12 4.66,12.84 6.75,12.97V22H9.25V12.97C11.34,12.84 13,11.12 13,9V2H11V9M16,6V14H18.5V22H21V2C18.24,2 16,4.24 16,6Z" fill="currentColor"></path></svg>`,
  };

  const LABELS = {
    userEliteCasesOpened: "Elite cases opened",
    userHealth: "Health",
    userHunger: "Hunger",
    userDailyDmg: "Damage Today",
  };

  // Ranking categories that don't correspond to a real WarEra leaderboard — clicking them
  // shouldn't navigate anywhere.
  const NON_NAVIGABLE_KEYS = new Set(["userEliteCasesOpened", "userDailyDmg"]);

  // `skills.health`/`skills.hunger` are bars, not a single number — show currentBarValue/value.
  function statFromBar(bar) {
    if (!bar || typeof bar.currentBarValue !== "number" || typeof bar.value !== "number") return undefined;
    const current = bar.currentBarValue.toFixed(1);
    return { value: bar.currentBarValue, display: `${current} / ${bar.value.toLocaleString("en-US")}` };
  }

  // Extra stats pulled from `stats.*`/`skills.*` rather than `rankings.*` (no rank/tier data available).
  const EXTRA_TILES = [
    {
      key: "userEliteCasesOpened",
      getStat: () => {
        const value = state.stats?.case2?.openedCount;
        return value === undefined ? undefined : { value };
      },
    },
    {
      // Whitelist-gated backend call (see fetchDailyDmg below), not part of WarEra's own
      // rankings.* payload — no popup toggle, this is always attempted like the tax/proxy tiles
      // on the country page; it simply doesn't appear for a logged-out/non-whitelisted user.
      key: "userDailyDmg",
      getStat: () =>
        state.dailyDmg
          ? { value: state.dailyDmg.damage, tooltip: formatDailyDmgTooltip(state.dailyDmg.history) }
          : undefined,
    },
  ];

  // Hover text for the Damage Today tile: a per-game-day breakdown for the last week, same window
  // the backend's /dailydmg Discord command and this endpoint both cap history at (see
  // BACKEND_API.md's users/daily-dmg entry). Newest first, matching the order the backend already
  // returns it in.
  function formatDailyDmgTooltip(history) {
    if (!history || history.length === 0) return "Battle damage today (game day 02:00–02:00 UTC).";
    const lines = history.map((h) => `${h.date}: ${formatNumber(h.damage)}`);
    return `Battle damage by game day (02:00–02:00 UTC):\n${lines.join("\n")}`;
  }

  // Loot breakdown shown on hover for tiles backed by a `case*` stats block.
  const LOOT_SOURCE = {
    userEliteCasesOpened: { title: "Elite Case Loot", getData: () => state.stats?.case2?.byRarity },
  };
  const RARITY_ORDER = ["common", "uncommon", "rare", "epic", "legendary", "mythic"];
  // Pulled from colors WarEra's own UI already uses elsewhere, ordered common -> rarest.
  const RARITY_COLORS = {
    common: "rgb(208, 202, 200)",
    uncommon: "rgb(129, 206, 157)",
    rare: "rgb(166, 209, 242)",
    epic: "rgb(200, 183, 225)",
    legendary: "rgb(231, 185, 165)",
    mythic: "rgb(226, 149, 150)",
  };

  function humanizeKey(key) {
    return key
      .replace(/^user/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .trim();
  }

  const state = {
    userId: null,
    rankings: undefined, // undefined = not fetched yet, null = fetched but absent/failed, object once loaded
    stats: null,
    skills: null,
    fetching: false,
    // undefined = not fetched yet, null = fetched but logged out/not whitelisted/failed,
    // { date, damage, history: [{date, damage}, ...] } once loaded — see fetchDailyDmg.
    dailyDmg: undefined,
  };

  let active = false;
  let observer = null;
  let pollInterval = null;
  let lastPath = null;
  let scheduled = false;
  let tooltipEl = null;

  function createTooltip() {
    if (tooltipEl) return;

    const style = document.createElement("style");
    style.id = "warera-ops-tooltip-style";
    // Styling mirrors WarEra's own elevated surfaces (read off the live app): Saira UI font,
    // dark slate panel bg, and the game's signature layered shadow — a crisp near-black 1px ring
    // plus a soft drop shadow — rather than a custom gradient + white border + serif font, which
    // looked out of place next to the game's UI.
    style.textContent = `
      #warera-ops-tooltip {
        position: fixed;
        z-index: 2147483647;
        display: none;
        min-width: 170px;
        padding: 10px 12px;
        background: rgba(21, 26, 30, 0.96);
        border-radius: 9px;
        box-shadow: 0 0 0 1px #0b0d0f, 0 1px 0 1px #0b0d0f, 2px 2px 14px rgba(0, 0, 0, 0.55);
        font-family: "Saira", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: #d2dadf;
        pointer-events: none;
      }
      #warera-ops-tooltip .wi-tt-title {
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: #a0a7b4;
        margin-bottom: 6px;
        padding-bottom: 6px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      }
      #warera-ops-tooltip .wi-tt-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        font-size: 13px;
        padding: 2px 0;
      }
      #warera-ops-tooltip .wi-tt-rarity {
        display: flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        text-transform: capitalize;
      }
      #warera-ops-tooltip .wi-tt-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex: none;
      }
      #warera-ops-tooltip .wi-tt-count {
        font-weight: 700;
        color: #f2d9a1;
      }
    `;
    document.head.appendChild(style);

    tooltipEl = document.createElement("div");
    tooltipEl.id = "warera-ops-tooltip";
    document.body.appendChild(tooltipEl);
  }

  function destroyTooltip() {
    document.getElementById("warera-ops-tooltip-style")?.remove();
    tooltipEl?.remove();
    tooltipEl = null;
  }

  function buildTooltipHTML(byRarity, title) {
    const rows = RARITY_ORDER.filter((r) => byRarity[r] != null)
      .map(
        (r) => `
          <div class="wi-tt-row">
            <span class="wi-tt-rarity">
              <span class="wi-tt-dot" style="background:${RARITY_COLORS[r]}"></span>${r}
            </span>
            <span class="wi-tt-count">${byRarity[r].toLocaleString("en-US")}</span>
          </div>
        `
      )
      .join("");
    return `<div class="wi-tt-title">${title}</div>${rows || '<div class="wi-tt-row">No data yet</div>'}`;
  }

  function showTooltip(tile, byRarity, title) {
    if (!tooltipEl || !byRarity) return;
    tooltipEl.innerHTML = buildTooltipHTML(byRarity, title);
    tooltipEl.style.visibility = "hidden";
    tooltipEl.style.display = "block";

    const tileRect = tile.getBoundingClientRect();
    const ttRect = tooltipEl.getBoundingClientRect();
    let top = tileRect.bottom + 8;
    let left = tileRect.left;
    if (top + ttRect.height > window.innerHeight - 8) top = tileRect.top - ttRect.height - 8;
    if (left + ttRect.width > window.innerWidth - 8) left = window.innerWidth - ttRect.width - 8;
    if (left < 8) left = 8;
    if (top < 8) top = 8;

    tooltipEl.style.top = `${top}px`;
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.visibility = "visible";
  }

  function hideTooltip() {
    if (tooltipEl) tooltipEl.style.display = "none";
  }

  function extractUserId() {
    const match = location.pathname.match(/\/user\/([a-fA-F0-9]{24})/);
    return match ? match[1] : null;
  }

  function formatNumber(value) {
    if (typeof value !== "number") return "—";
    const abs = Math.abs(value);
    if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${(value / 1_000).toFixed(2).replace(/0$/, "").replace(/\.$/, "")}K`;
    return value.toLocaleString("en-US");
  }

  // WarEra changed this grid's tile markup twice now: from <a href="/rankings?rank=X"> with a
  // fixed 2-children shape (content + rank badge), to mostly plain, non-anchor <div>s with a
  // variable 1-3 children shape (a sparkline-chart div got added, present only on tiles with
  // history). href-based lookup and fixed-position child indexing are both gone for good, so
  // every tile/grid lookup below is structural: a tile's one stable substructure is a content div
  // whose own first child is the label <span> and second child is the value-wrapper <div>.
  function findContentDiv(tile) {
    for (const child of tile.children) {
      if (
        child.tagName === "DIV" &&
        child.children.length >= 2 &&
        child.children[0].tagName === "SPAN" &&
        child.children[1].tagName === "DIV"
      ) {
        return child;
      }
    }
    return null;
  }

  // The rank badge (if any) is the tile child containing a `chnava*`-classed element — that part
  // of the structure hasn't changed, just which position it sits at.
  function findBadgeOuter(tile) {
    return Array.from(tile.children).find((c) => c.querySelector?.('[class*="chnava"]')) || null;
  }

  // Whatever's left once content/badge are accounted for is the sparkline chart div, if present.
  function findSparklineDiv(tile, contentDiv, badgeOuter) {
    return Array.from(tile.children).find((c) => c !== contentDiv && c !== badgeOuter) || null;
  }

  function isTileGrid(el) {
    return el.tagName === "DIV" && el.children.length >= 3 && Array.from(el.children).every(looksLikeRealTile);
  }

  // Finds the RANKINGS card by its header text (the one thing that's stayed stable across both
  // markup changes so far) rather than any class name or href, then walks outward from there,
  // widening scope one ancestor at a time, until a descendant structurally looks like a tile
  // grid — however many layout-only wrapper divs WarEra currently nests it behind, and whether
  // the header itself is a link, a button, or a plain div.
  function findRankingsGrid() {
    const headerLabel = Array.from(document.querySelectorAll("span")).find(
      (el) => el.children.length === 0 && el.textContent.trim() === CARD_HEADER_TEXT
    );
    if (!headerLabel) return null;
    let scope = headerLabel.parentElement;
    for (let hops = 0; scope && hops < 6; hops++, scope = scope.parentElement) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode())) {
        if (node !== headerLabel && isTileGrid(node)) return node;
      }
    }
    return null;
  }

  // Clones a real rank tile (so it automatically inherits WarEra's current styling) and repoints
  // its label/icon/value/badge at the given stat instead of hardcoding CSS. Tier-based coloring
  // used to be read off real tiles via their href-encoded key — dropped rather than guessed, since
  // tiles no longer carry their ranking key anywhere in the DOM; a cloned tile just inherits
  // whatever look the reference tile already has.
  function buildTile(referenceTile, key, stat) {
    const tile = referenceTile.cloneNode(true);
    tile.setAttribute(MARKER_ATTR, key);

    try {
      const contentDiv = findContentDiv(tile);
      const badgeOuter = findBadgeOuter(tile);
      findSparklineDiv(tile, contentDiv, badgeOuter)?.remove(); // template's chart data doesn't apply here

      const labelSpan = contentDiv.children[0];
      const valueWrapperDiv = contentDiv.children[1];
      const valueSpan = valueWrapperDiv.children[0];
      const iconDiv = valueSpan.children[0];
      const numberSpan = valueSpan.children[1];

      labelSpan.textContent = LABELS[key] || humanizeKey(key);
      numberSpan.textContent = stat?.display ?? formatNumber(stat?.value ?? null);
      if (stat?.tooltip) tile.title = stat.tooltip;
      iconDiv.innerHTML =
        FULL_ICONS[key] ||
        `
        <svg viewBox="0 0 24 24" style="width:1em;height:1em;font-size:120%;filter:drop-shadow(black 1px 1px 0px);" fill="none" stroke="currentColor" stroke-width="2">
          ${ICONS[key] || DEFAULT_ICON}
        </svg>
      `;

      // The badge column also holds the reference tile's weekly change ("↓6.06k"); that number
      // belongs to the cloned tile, not this stat, so drop it.
      stripChangeIndicator(badgeOuter);

      const badgeInner = badgeOuter?.querySelector('[class*="chnava"]');
      const badgeNumber = badgeInner?.querySelector("span");
      if (stat?.rank != null && badgeInner && badgeNumber) {
        badgeNumber.textContent = String(stat.rank);
      } else if (badgeOuter) {
        badgeOuter.remove(); // no rank data available; don't show a fabricated badge
      }

      if (NON_NAVIGABLE_KEYS.has(key)) {
        tile.addEventListener("click", (e) => e.preventDefault());
      }

      const loot = LOOT_SOURCE[key];
      if (loot) {
        tile.addEventListener("mouseenter", () => showTooltip(tile, loot.getData(), loot.title));
        tile.addEventListener("mouseleave", hideTooltip);
        tile.addEventListener("focus", () => showTooltip(tile, loot.getData(), loot.title));
        tile.addEventListener("blur", hideTooltip);
      }
    } catch (err) {
      console.error("[WarEra Ops] tile structure did not match expectations", err);
    }

    return tile;
  }

  function stripChangeIndicator(badgeOuter) {
    if (!badgeOuter) return;
    const badge = badgeOuter.querySelector('[class*="chnava"]');
    for (const el of Array.from(badgeOuter.querySelectorAll("*"))) {
      if (!badgeOuter.contains(el) || (badge && (badge.contains(el) || el.contains(badge)))) continue;
      if (/^[↑↓▲▼+\-−]/.test(el.textContent.trim())) el.remove();
    }
  }

  // Colours match the game's own top bar (its health and hunger regen numbers).
  // Health and hunger go in the profile header, after "Last connection", as extra label/value
  // items cloned from the header's own items (so they pick up the game's styling). Found via the
  // "Citizen since" label, the first item of that row.
  const HEADER_ITEMS = [
    { key: "hdr-health", label: "Health", icon: "userHealth", color: "#8fdca4", getStat: () => statFromBar(state.skills?.health) },
    { key: "hdr-hunger", label: "Hunger", icon: "userHunger", color: "#dca27c", getStat: () => statFromBar(state.skills?.hunger) },
  ];

  function findHeaderRow() {
    const label = Array.from(document.querySelectorAll("span")).find(
      (el) => el.children.length === 0 && el.textContent.trim() === "Citizen since"
    );
    const item = label?.parentElement;
    return item?.parentElement ? { row: item.parentElement, template: item } : null;
  }

  function injectHeader() {
    const found = findHeaderRow();
    if (!found) return;
    const { row } = found;
    const template = Array.from(row.children).filter((c) => !c.hasAttribute(MARKER_ATTR)).pop() || found.template;
    for (const it of HEADER_ITEMS) {
      const stat = it.getStat();
      if (!stat || row.querySelector(`[${MARKER_ATTR}="${it.key}"]`)) continue;
      const el = template.cloneNode(true);
      el.setAttribute(MARKER_ATTR, it.key);
      const labelEl = el.children[0];
      const valueEl = el.children[1];
      if (!labelEl || !valueEl) continue;
      labelEl.textContent = it.label;
      valueEl.innerHTML = `<span style="display:inline-flex;align-items:center;gap:4px;white-space:nowrap;color:${it.color}">${FULL_ICONS[it.icon]}<span></span></span>`;
      valueEl.querySelector("span > span").textContent = stat.display;
      row.appendChild(el);
    }
  }

  // Today's battle damage — whitelist-gated backend call (see BACKEND_API.md's users/daily-dmg
  // entry), not something WarEra's own API exposes. "not_logged_in" (and any other failure) just
  // means no data — the tile simply doesn't appear, same as the tax tiles on the country page.
  async function fetchDailyDmg(userId) {
    try {
      const data = await browser.runtime.sendMessage({
        type: "WARERA_OPS_AUTHED_FETCH",
        path: `/api/ext/users/${userId}/daily-dmg`,
        method: "GET",
      });
      state.dailyDmg =
        data && data.damage > 0
          ? { date: data.date, damage: data.damage, history: data.history || [] }
          : null;
    } catch (err) {
      state.dailyDmg = null;
    }
  }

  async function ensureRankingsFetched(userId) {
    if (state.userId === userId && state.rankings !== undefined) return;
    if (state.fetching) return;
    state.fetching = true;
    state.userId = userId;
    state.rankings = undefined;
    state.stats = null;
    state.skills = null;
    state.dailyDmg = undefined;

    // WarEra's client-side router swaps the grid's real tiles but leaves our injected ones
    // alone (React doesn't know about them) — clear them now so stale numbers from the
    // previous profile don't linger while the new profile's data loads.
    document.querySelectorAll(`[${MARKER_ATTR}]`).forEach((el) => el.remove());
    hideTooltip();

    try {
      const [userResult] = await Promise.allSettled([
        browser.runtime.sendMessage({
          type: "WARERA_OPS_FETCH",
          endpoint: "user.getUserById",
          params: { userId },
        }),
        fetchDailyDmg(userId), // sets state.dailyDmg itself; failure here shouldn't fail the rankings fetch
      ]);
      if (userResult.status === "fulfilled") {
        // tRPC endpoints normally wrap the payload as { result: { data: ... } };
        // fall back to the raw object in case this API returns it unwrapped.
        const payload = userResult.value?.result?.data ?? userResult.value;
        state.rankings = payload?.rankings ?? null;
        state.stats = payload?.stats ?? null;
        state.skills = payload?.skills ?? null;
      } else {
        throw userResult.reason;
      }
    } catch (err) {
      console.error("[WarEra Ops] failed to fetch user data", err);
      state.rankings = null;
      state.stats = null;
      state.skills = null;
    } finally {
      state.fetching = false;
      tryInject();
    }
  }

  // A real stat tile is some element (no longer reliably an <a> — WarEra moved most of them to
  // plain <div>s) with a content div in the shape findContentDiv expects: a label <span> and a
  // value <div>. The BUTTON exclusion guards against the ranking-detail popup's "other categories"
  // quick-link list, which used to share this grid's href prefix; kept as a cheap defensive check
  // even though grid discovery is now scoped to the Rankings card itself, so that list is no
  // longer a sibling tryInject would even see.
  function looksLikeRealTile(el) {
    return el.tagName !== "BUTTON" && !!findContentDiv(el);
  }

  function tryInject() {
    if (!active || !window.WarEraOps.isEnabled()) return;

    const userId = extractUserId();
    if (!userId) return;

    if (userId !== state.userId) {
      ensureRankingsFetched(userId);
      return;
    }
    if (!state.rankings) return; // still loading, or fetch failed/empty

    injectHeader();

    const grid = findRankingsGrid();
    if (!grid) return;

    const originalTiles = Array.from(grid.children).filter(
      (el) => !el.hasAttribute(MARKER_ATTR) && looksLikeRealTile(el)
    );
    if (originalTiles.length === 0) return;

    // Our own injected clones are tracked by MARKER_ATTR regardless of tag; real WarEra tiles no
    // longer carry their ranking key anywhere in the DOM, so the only way left to tell "is this
    // ranking category already shown natively" is to match its rendered label text.
    const existingInjectedKeys = new Set(
      Array.from(grid.querySelectorAll(`[${MARKER_ATTR}]`)).map((el) => el.getAttribute(MARKER_ATTR))
    );
    const existingRealLabels = new Set(
      originalTiles
        .map((el) => findContentDiv(el)?.children[0]?.textContent?.trim().toLowerCase())
        .filter(Boolean)
    );

    const missingRankingKeys = Object.keys(state.rankings).filter(
      (key) =>
        !existingInjectedKeys.has(key) &&
        !existingRealLabels.has((LABELS[key] || humanizeKey(key)).toLowerCase()) &&
        !EXCLUDED_RANKING_KEYS.has(key)
    );
    const missingExtraKeys = EXTRA_TILES.filter(
      (extra) => extra.getStat() !== undefined && !existingInjectedKeys.has(extra.key)
    ).map((extra) => extra.key);
    if (missingRankingKeys.length === 0 && missingExtraKeys.length === 0) return;

    const reference = originalTiles.find((t) => findBadgeOuter(t)) || originalTiles[0];

    for (const key of missingRankingKeys) {
      grid.appendChild(buildTile(reference, key, state.rankings[key]));
    }
    for (const key of missingExtraKeys) {
      const extra = EXTRA_TILES.find((e) => e.key === key);
      grid.appendChild(buildTile(reference, key, extra.getStat()));
    }
  }

  function scheduleInject() {
    if (!active || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      tryInject();
    });
  }

  function activate() {
    active = true;
    state.userId = null;
    state.rankings = undefined;
    state.stats = null;
    state.skills = null;
    state.dailyDmg = undefined;
    state.fetching = false;

    createTooltip();
    window.addEventListener("scroll", hideTooltip, true);

    // WarEra re-renders this grid client-side (route changes, live data refreshes),
    // which can wipe our injected nodes since React doesn't know about them — watch and re-add.
    observer = new MutationObserver(scheduleInject);
    observer.observe(document.body, { childList: true, subtree: true });

    lastPath = location.pathname;
    pollInterval = setInterval(() => {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        state.userId = null;
        state.rankings = undefined;
        state.stats = null;
        state.skills = null;
        state.dailyDmg = undefined;
        scheduleInject();
      }
    }, 800);

    scheduleInject();
  }

  function deactivate() {
    active = false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    window.removeEventListener("scroll", hideTooltip, true);
    destroyTooltip();
    document.querySelectorAll(`[${MARKER_ATTR}]`).forEach((el) => el.remove());
    state.userId = null;
    state.rankings = undefined;
    state.stats = null;
    state.skills = null;
    state.dailyDmg = undefined;
    state.fetching = false;
  }

  window.WarEraOps.registerFeature({ name: "rankings", activate, deactivate });
})();
