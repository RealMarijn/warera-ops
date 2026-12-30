// "Battle loot" window tab: the equipment you really got from battles, per day, with its market value.
//
// Where it comes from:
//   * The game's own transaction list (transaction.getPaginatedTransactions, type "battleLoot"): one
//     entry per item, written when the game hands it over, with the item's rolled stats. Equipment
//     only: cases and money from battles aren't in there. It needs a WarEra login, so it's fetched from here with the game's cookie, like the game's Transactions page.
//   * Prices: logged in with Discord, each item at its exact roll (our backend's equipment-prices, see
//     BACKEND_API.md). Otherwise, or if that has no price, WarEra's average for that item type.
//
// Easy on the API: nothing happens until the tab is on screen, and opening it is one request for the
// newest 100 items. Older days only load when you ask for them.
(function () {
  const OWN_ID_STORAGE_KEY = "warEraOwnUserId";
  const API_HOSTS = ["api2", "api3", "api4", "api5"];
  const PAGE_SIZE = 100;
  const STALE_MS = 60000;            // reopening the tab sooner than this doesn't fetch again
  const PRICE_MAX_AGE_MS = 30 * 60000;
  const ROLL_PRICES_PER_REQUEST = 400; // the backend takes at most 500
  const DAY_MS = 86400000;
  const GEAR_RARITY = { 1: "Common", 2: "Uncommon", 3: "Rare", 4: "Epic", 5: "Legendary", 6: "Mythic" };
  const WEAPON_RARITY = { knife: "Common", gun: "Uncommon", rifle: "Rare", sniper: "Epic", tank: "Legendary", jet: "Mythic" };

  const opsWindow = window.WarEraOps.opsWindow;
  const { esc, formatMoney, itemLabel, statsLabel, ensureStyles, RARITY_ORDER, RARITY_COLORS } = window.WarEraOps.itemView;

  function rarityOf(code) {
    const m = String(code).match(/^(?:helmet|chest|pants|boots|gloves)([1-6])$/);
    return m ? GEAR_RARITY[m[1]] : WEAPON_RARITY[code] || "Unknown";
  }

  // ── data ──────────────────────────────────────────────────────────────────
  let userId = null;
  let items = [];          // newest first: { id, at, code, skills, quantity }
  let olderCursor = null;  // where the next, older page starts; null = everything is loaded
  let loadedAt = 0;
  const prices = new Map(); // priceKey -> { value, exact, at }

  const priceKey = (it) => it.code + JSON.stringify(it.skills);

  async function callGame(path, body, credentials) {
    let lastErr;
    for (const host of API_HOSTS) {
      let res;
      try {
        res = await fetch(`https://${host}.warera.io/trpc/${path}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, credentials, body: JSON.stringify(body),
        });
      } catch (err) { lastErr = err; continue; } // host unreachable: try the next one
      if (res.ok) return res.json();
      lastErr = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      if (res.status < 500) break; // not logged in or rate limited: another host won't help
    }
    throw lastErr;
  }

  async function fetchPage(cursor) {
    const answer = await callGame("transaction.getPaginatedTransactions",
      { userId, limit: PAGE_SIZE, transactionType: "battleLoot", ...(cursor ? { cursor } : {}) }, "include");
    const data = answer && answer.result && answer.result.data;
    if (!data || !Array.isArray(data.items)) throw new Error("unexpected answer");
    return {
      cursor: data.nextCursor || null,
      items: data.items.map((t) => ({
        id: t._id, at: Date.parse(t.createdAt), code: t.itemCode || (t.item && t.item.code),
        skills: (t.item && t.item.skills) || {}, quantity: t.quantity || 1,
      })).filter((it) => it.code && it.at),
    };
  }

  async function loadNewest() {
    const { [OWN_ID_STORAGE_KEY]: ownId } = await browser.storage.local.get(OWN_ID_STORAGE_KEY);
    if (!ownId) throw Object.assign(new Error("no own id"), { status: 401 });
    if (ownId !== userId) { userId = ownId; items = []; olderCursor = null; }
    const page = await fetchPage(null);
    const known = new Set(items.map((it) => it.id));
    const fresh = page.items.filter((it) => !known.has(it.id));
    if (items.length && fresh.length < page.items.length) {
      items = fresh.concat(items); // joins up with what was loaded before
    } else {
      items = page.items; // first load, or more than a page came in since
      olderCursor = page.cursor;
    }
    loadedAt = Date.now();
  }

  async function loadOlder() {
    const page = await fetchPage(olderCursor);
    const known = new Set(items.map((it) => it.id));
    items = items.concat(page.items.filter((it) => !known.has(it.id)));
    olderCursor = page.cursor;
  }

  // Look up what isn't priced yet. Never rejects: an item without a price shows "—".
  async function loadPrices() {
    const now = Date.now();
    const wanted = new Map();
    for (const it of items) {
      const have = prices.get(priceKey(it));
      // An average is looked up again once you're logged in and an exact price may be available.
      if (!have || now - have.at > PRICE_MAX_AGE_MS || (!have.exact && !have.triedExact && opsWindow.isLoggedIn())) wanted.set(priceKey(it), it);
    }
    let missing = [...wanted];
    const triedExact = new Set(); // what our backend answered about
    if (opsWindow.isLoggedIn()) {
      const left = [];
      for (let i = 0; i < missing.length; i += ROLL_PRICES_PER_REQUEST) {
        const chunk = missing.slice(i, i + ROLL_PRICES_PER_REQUEST);
        let found = [];
        try {
          const answer = await browser.runtime.sendMessage({
            type: "WARERA_OPS_AUTHED_FETCH", path: "/api/ext/equipment-prices", method: "POST",
            body: { items: chunk.map(([, it]) => ({ code: it.code, skills: it.skills })) },
          });
          found = (answer && answer.prices) || [];
          chunk.forEach(([key]) => triedExact.add(key));
        } catch (err) { console.warn("[WarEra Ops] no exact loot prices:", err); }
        chunk.forEach((entry, n) => {
          const p = found[n];
          if (p && p.source === "roll" && typeof p.value === "number") prices.set(entry[0], { value: p.value, exact: true, at: now });
          else left.push(entry);
        });
      }
      missing = left;
    }
    const codes = [...new Set(missing.map(([, it]) => it.code))];
    if (!codes.length) return;
    try {
      const answers = await callGame(codes.map(() => "gameStat.getEquipmentAvgByCode").join(",") + "?batch=1",
        Object.fromEntries(codes.map((itemCode, i) => [i, { itemCode }])), "omit");
      const average = new Map(codes.map((code, i) => [code, answers[i] && answers[i].result && answers[i].result.data]));
      for (const [key, it] of missing) {
        const value = average.get(it.code);
        if (typeof value === "number") prices.set(key, { value, exact: false, triedExact: triedExact.has(key), at: now });
      }
    } catch (err) { console.warn("[WarEra Ops] no average loot prices:", err); }
  }

  // ── per day ───────────────────────────────────────────────────────────────
  const dayOf = (ms) => Math.floor(ms / DAY_MS); // WarEra's day: it starts at 00:00 UTC

  function summarize(list) {
    let value = 0, count = 0, unpriced = 0, average = 0;
    const rarities = {};
    for (const it of list) {
      const p = prices.get(priceKey(it));
      count += it.quantity;
      rarities[rarityOf(it.code)] = (rarities[rarityOf(it.code)] || 0) + it.quantity;
      if (!p) { unpriced += it.quantity; continue; }
      value += p.value * it.quantity;
      if (!p.exact) average += it.quantity;
    }
    return { value, count, unpriced, average, rarities };
  }

  function groupByDay() {
    const days = new Map();
    for (const it of items) {
      const day = dayOf(it.at);
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(it);
    }
    const oldest = items.length ? dayOf(items[items.length - 1].at) : null;
    return [...days].map(([day, list]) => ({ day, list, partial: !!olderCursor && day === oldest, ...summarize(list) }));
  }

  // ── view ──────────────────────────────────────────────────────────────────
  const STYLES = `
    .wops-bl .bl-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 10px; }
    .wops-bl .bl-day { margin-top: 4px; }
    .wops-bl .bl-day > button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 10px; text-align: left;
      font: inherit; color: inherit; background: rgba(255,255,255,0.06); border: 0; border-radius: 4px; cursor: pointer; }
    .wops-bl .bl-day > button:hover { background: rgba(255,255,255,0.1); }
    .wops-bl .bl-arrow { width: 8px; opacity: .6; }
    .wops-bl .bl-name { font-weight: 700; min-width: 86px; }
    .wops-bl .bl-rarities { display: flex; flex-wrap: wrap; gap: 2px 8px; flex: 1 1 auto; font-weight: 700; font-variant-numeric: tabular-nums; }
    .wops-bl .bl-count { opacity: .6; white-space: nowrap; }
    .wops-bl .bl-value { min-width: 56px; text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
    .wops-bl .bl-value, .wops-bl td.r, .wops-bl .pt-stat .n { color: #f2cf5b; }
    .wops-bl .bl-day .pt-table { margin: 0 0 8px; }
    .wops-bl .bl-older { margin-top: 10px; }
  `;

  let root = null;
  let shown = false;
  let busy = false;
  let error = "";
  const openDays = new Set([dayOf(Date.now())]);

  const plural = (n) => `${n} item${n === 1 ? "" : "s"}`;
  function dayName(day) {
    const today = dayOf(Date.now());
    if (day === today) return "Today";
    if (day === today - 1) return "Yesterday";
    return new Date(day * DAY_MS).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  }
  const clock = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const stat = (value, label) => `<div class="pt-stat"><span class="n">${esc(value)}</span><span class="l">${esc(label)}</span></div>`;

  function dayHTML(d) {
    const open = openDays.has(d.day);
    const rarities = RARITY_ORDER.filter((r) => d.rarities[r])
      .map((r) => `<span style="color:${RARITY_COLORS[r]}" title="${d.rarities[r]} ${r}">${d.rarities[r]}</span>`).join("");
    const rows = !open ? "" : `<table class="pt-table">
      <thead><tr><th>Time</th><th>Item</th><th>Stats</th><th class="r">Value</th></tr></thead>
      <tbody>${d.list.map((it) => {
        const p = prices.get(priceKey(it));
        return `<tr><td class="pt-muted">${clock(it.at)}</td>
          <td>${itemLabel(it.code, rarityOf(it.code))}${it.quantity > 1 ? ` ×${it.quantity}` : ""}</td>
          <td class="pt-stats">${statsLabel(it.skills)}</td>
          <td class="r"${p && !p.exact ? ' title="WarEra\'s average for this item type"' : ""}>${p ? formatMoney(p.value * it.quantity) : "—"}</td></tr>`;
      }).join("")}</tbody></table>`;
    return `<div class="bl-day"><button type="button" data-day="${d.day}" aria-expanded="${open}">
      <span class="bl-arrow">${open ? "▾" : "▸"}</span><span class="bl-name">${esc(dayName(d.day))}</span>
      <span class="bl-rarities">${rarities}</span>
      <span class="bl-count"${d.partial ? ' title="The rest of this day isn\'t loaded yet"' : ""}>${plural(d.count)}${d.partial ? "+" : ""}</span>
      <span class="bl-value">${formatMoney(d.value)}${d.partial ? "+" : ""}</span></button>${rows}</div>`;
  }

  function render() {
    if (!root) return;
    const today = dayOf(Date.now());
    const days = groupByDay();
    const now = days.find((d) => d.day === today) || { count: 0, value: 0 };
    // Average over whole days only, counting days without loot too.
    const full = days.filter((d) => d.day !== today && !d.partial);
    const span = full.length ? today - full[full.length - 1].day : 0;
    const all = summarize(items);
    const notes = [];
    if (all.average) {
      const allAverage = all.average === all.count - all.unpriced;
      notes.push(!allAverage ? `${plural(all.average)} had no price for the exact stats and count${all.average === 1 ? "s" : ""} at WarEra's average for the item type.`
        : "Values are WarEra's average per item type" + (opsWindow.isLoggedIn() ? ", because the prices for exact stats couldn't be loaded."
          : ". Log in with Discord in the Settings tab for prices at each item's exact stats."));
    }
    if (all.unpriced) notes.push(`${plural(all.unpriced)} had no price and count as 0.`);
    if (loadedAt) notes.push("Equipment only: the game keeps no record like this for cases and money from battles.");
    if (items.length) notes.push(`Values are today's market prices. A day starts at ${clock(today * DAY_MS)}, like in the game.`);
    root.innerHTML = `
      <div class="bl-top">
        <div class="pt-summary">
          ${loadedAt ? stat(formatMoney(now.value), `today · ${plural(now.count)}`) : ""}
          ${span ? stat(formatMoney(full.reduce((sum, d) => sum + d.value, 0) / span), `average per day · last ${span} day${span === 1 ? "" : "s"}`) : ""}
        </div>
        <button type="button" class="pt-btn" data-refresh${busy ? " disabled" : ""}>${busy ? "Loading…" : "Refresh"}</button>
      </div>
      ${error ? `<div class="error">${esc(error)}</div>` : ""}
      ${loadedAt && !items.length ? `<div class="pt-muted">No battle loot yet. Items show up here once the game has handed them to you.</div>` : ""}
      ${days.map(dayHTML).join("")}
      ${olderCursor ? `<button type="button" class="pt-btn bl-older" data-older${busy ? " disabled" : ""}>Load older days</button>` : ""}
      ${notes.map((n) => `<div class="pt-note">${esc(n)}</div>`).join("")}`;
  }

  async function run(load) {
    if (busy) return;
    busy = true;
    error = "";
    render();
    try {
      await load();
      await loadPrices();
    } catch (err) {
      console.warn("[WarEra Ops] could not load battle loot:", err);
      error = err && err.status === 401 ? "Couldn't read your loot. Log in to WarEra and reload the page."
        : err && err.status === 429 ? "WarEra's request limit is reached. Try again in a minute."
          : "Couldn't load your battle loot. Try again.";
    } finally {
      busy = false;
      render();
    }
  }

  function onClick(e) {
    const day = e.target.closest("[data-day]");
    if (day) {
      const n = Number(day.dataset.day);
      if (!openDays.delete(n)) openDays.add(n);
      render();
    } else if (e.target.closest("[data-refresh]")) run(loadNewest);
    else if (e.target.closest("[data-older]")) run(loadOlder);
  }

  opsWindow.registerTab({
    id: "battle-loot",
    title: "Battle loot",
    gated: false, // needs only a WarEra login; a Discord login adds exact prices
    mount(el) {
      ensureStyles();
      const style = document.createElement("style");
      style.textContent = STYLES;
      root = document.createElement("div");
      root.className = "wops-pt wops-bl";
      root.addEventListener("click", onClick);
      el.append(style, root);
      render();
    },
    unmount() { root = null; shown = false; },
    onShow() {
      shown = true;
      if (Date.now() - loadedAt > STALE_MS) run(loadNewest); else render();
    },
    onHide() { shown = false; },
  });
  opsWindow.onAuthChange((loggedIn) => { if (loggedIn && shown && items.length) run(async () => {}); });
})();
