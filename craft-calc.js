// "Craft advisor" window tab (file name kept from when it was called "Craft calc") — works without
// login; logged-in (Discord-whitelisted) users get per-roll market prices from our backend.
//
// For each rarity it shows whether crafting one item is worth it right now, straight from the live
// market. One craft yields one item: the tier's weapon (30%) or one of the 5 gear pieces (14% each)
// — matches 20,000 measured real crafts (weapon 29.6%).
//
//   expected value = 0.30·value(weapon) + 0.14·Σ value(5 gear pieces)
//   cost           = scraps·scrapPrice + steel·steelPrice      (recipe is fixed per rarity)
//   expected profit = expected value − cost        ROI = expected profit / cost
//
// Data:
//   • item value, logged in = our backend's /api/ext/craft-advisor items[].price: the website
//     builder's per-roll market price averaged over every roll the item can come out with (crafted
//     rolls are uniform per stat — see BACKEND_API.md). Cached server-side 5 min.
//   • item value, otherwise (or if the backend fails) = gameStat.getEquipmentAvgByCode({itemCode}),
//     WarEra's own per-code average (≈ the game's "current value" tooltip). Public tRPC, one batched
//     request for all 36 codes, host fallback api2…api6.
//   • scrap/steel = tradingOrder.getTopOrdersPerItemCode({itemCodes:["scraps","steel"]}) → cheapest
//     open sell order (what you'd actually pay to buy the resources). Market sell fee not included.
//
// "Plan a craft run" (below the table): pick a rarity and a gold budget; your scrap/steel stock,
// gold and market tax are filled in from the game (all editable). It works out how many items you
// can craft, what to buy, and — by simulating the run — the likely profit, a likely range and the
// chance of ending in profit:
//   • stock + gold = inventory.getById({}) (your own inventory, cookie-auth) → items.basics.scraps/steel, money
//   • market tax   = your country's taxes.market (user.getUserLite → country.getCountryById). In WarEra the
//     BUYER pays it on top of the seller's price ("Every price here is what you pay, tax included"),
//     so it's added to what you buy, and selling the crafted items brings in their full price.
//   • order depth  = tradingOrder.getTopOrders({itemCode}) — warns when you'd buy more than is listed
//     at that price.
//   • spread       = logged in: 21 roll-price quantiles per item from /api/ext/craft-advisor (every roll is
//     equally likely); logged out: only which item you get varies (each priced at its average).
//
// Also renders inside the in-game "Profit" page (profit-tracker.js) via window.WarEraOps.renderCraftAdvisor.
(function () {
  const opsWindow = window.WarEraOps.opsWindow;
  const API_HOSTS = ["api2", "api3", "api4", "api5", "api6"];
  const REFRESH_MS = 120000; // live market → re-pull every 2 min while the tab is on screen

  // Rarity tier (1-6) → recipe [scraps, steel]. Read off the in-game CRAFT panel.
  const RECIPE = { 1: [6, 1], 2: [18, 2], 3: [54, 4], 4: [162, 8], 5: [486, 16], 6: [1458, 32] };
  // Cases as a scrap source (planner option). A plain Case (case1) drops one item of these rarities
  // (the game's case tooltip, "Drop chances"); scrapping an item gives its craft scrap cost (RECIPE).
  // Only common, uncommon and rare drops count — people sell epic, legendary and mythic ones rather
  // than scrap them — so the average is a bit below the full 0.62×6 + 0.30×18 + 0.071×54 + ….
  const CASE_DROP = { 1: 0.62, 2: 0.30, 3: 0.071, 4: 0.0085, 5: 0.0004, 6: 0.0001 };
  const CASE_SCRAP_MAX_TIER = 3;
  const SCRAPS_PER_CASE = [1, 2, 3].filter((t) => t <= CASE_SCRAP_MAX_TIER)
    .reduce((a, t) => a + CASE_DROP[t] * RECIPE[t][0], 0); // ≈ 12.95
  const CASE_SOLD_CHANCE = CASE_DROP[4] + CASE_DROP[5] + CASE_DROP[6]; // ≈ 0.9%: the epic+ drops left out
  const RARITIES = [
    { tier: 6, name: "Mythic", color: "#d3453b" },
    { tier: 5, name: "Legendary", color: "#d4a92a" },
    { tier: 4, name: "Epic", color: "#a855f7" },
    { tier: 3, name: "Rare", color: "#3f8fe0" },
    { tier: 2, name: "Uncommon", color: "#3bb273" },
    { tier: 1, name: "Common", color: "#9aa0a6" },
  ];
  const WEAPON_BY_TIER = { 1: "knife", 2: "gun", 3: "rifle", 4: "sniper", 5: "tank", 6: "jet" };
  const GEAR_SLOTS = ["helmet", "chest", "gloves", "pants", "boots"];
  const P_WEAPON = 0.30, P_GEAR = 0.14;
  const LABELS = {
    knife: "Knife", gun: "Gun", rifle: "Rifle", sniper: "Sniper", tank: "Tank", jet: "Jet",
    helmet: "Helmet", chest: "Chest", gloves: "Gloves", pants: "Pants", boots: "Boots",
  };

  const weaponCode = (t) => WEAPON_BY_TIER[t];
  const gearCodes = (t) => GEAR_SLOTS.map((s) => s + t);

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }
  function money(v) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    const a = Math.abs(v), s = v < 0 ? "-" : "";
    if (a >= 1e6) return `${s}${(a / 1e6).toFixed(2).replace(/\.?0+$/, "")}M`;
    if (a >= 1e3) return `${s}${(a / 1e3).toFixed(2).replace(/\.?0+$/, "")}k`;
    return `${s}${Math.round(a * 100) / 100}`;
  }
  const signCls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "");

  // ── data ──────────────────────────────────────────────────────────────────
  async function batchEquipmentAvg(codes) {
    const procs = codes.map(() => "gameStat.getEquipmentAvgByCode").join(",");
    const body = {};
    codes.forEach((c, i) => { body[i] = { itemCode: c }; });
    let lastErr;
    for (const host of API_HOSTS) {
      try {
        const res = await fetch(`https://${host}.warera.io/trpc/${procs}?batch=1`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const arr = await res.json();
        if (!Array.isArray(arr)) throw new Error("bad response");
        const map = {};
        codes.forEach((c, i) => { const d = arr[i] && arr[i].result ? arr[i].result.data : null; map[c] = typeof d === "number" ? d : 0; });
        return map;
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error("all hosts failed");
  }

  async function resourcePrices() {
    const input = encodeURIComponent(JSON.stringify({ 0: { itemCodes: ["scraps", "steel", "case1"] } }));
    let lastErr;
    for (const host of API_HOSTS) {
      try {
        const res = await fetch(`https://${host}.warera.io/trpc/tradingOrder.getTopOrdersPerItemCode?batch=1&input=${input}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const d = (await res.json())[0].result.data;
        const cheapest = (e) => {
          const so = e && e.sellOrders;
          if (!Array.isArray(so) || !so.length) return null;
          return Math.min(...so.map((o) => o.price).filter((p) => typeof p === "number"));
        };
        const scrap = cheapest(d.scraps), steel = cheapest(d.steel);
        if (scrap == null || steel == null) throw new Error("no resource sell orders");
        return { scrap, steel, casePrice: cheapest(d.case1) }; // casePrice may be null (no listings)
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error("all hosts failed");
  }

  // code → roll-price quantiles (0%..100%), filled by serverPrices() when the backend sends them.
  let quantilesByCode = {};
  // code → per-roll-averaged price from our backend, or null when logged out / unavailable.
  async function serverPrices() {
    quantilesByCode = {};
    if (!opsWindow.isLoggedIn()) return null;
    try {
      const data = await browser.runtime.sendMessage({
        type: "WARERA_OPS_AUTHED_FETCH", path: "/api/ext/craft-advisor", method: "GET",
      });
      const map = {};
      for (const r of (data && data.rarities) || []) {
        for (const it of r.items || []) {
          if (typeof it.price !== "number") continue;
          map[it.code] = it.price;
          if (Array.isArray(it.quantiles) && it.quantiles.length >= 2) quantilesByCode[it.code] = it.quantiles;
        }
      }
      return Object.keys(map).length ? map : null;
    } catch (e) {
      return null;
    }
  }

  async function compute() {
    const codes = [];
    for (const r of RARITIES) { codes.push(weaponCode(r.tier)); gearCodes(r.tier).forEach((c) => codes.push(c)); }
    const [avg, res, server] = await Promise.all([batchEquipmentAvg(codes), resourcePrices(), serverPrices()]);
    const priceOf = (c) => (server && typeof server[c] === "number" ? server[c] : avg[c] || 0);
    const rows = RARITIES.map((r) => {
      const wCode = weaponCode(r.tier);
      const wVal = priceOf(wCode);
      const gear = gearCodes(r.tier).map((c) => ({ code: c, value: priceOf(c) }));
      const gearSum = gear.reduce((a, g) => a + g.value, 0);
      const [scraps, steel] = RECIPE[r.tier];
      const cost = scraps * res.scrap + steel * res.steel;
      const expectedValue = P_WEAPON * wVal + P_GEAR * gearSum;
      const expectedProfit = expectedValue - cost;
      const roi = cost > 0 ? expectedProfit / cost : 0;
      const items = [{ code: wCode, value: wVal, chance: P_WEAPON }, ...gear.map((g) => ({ ...g, chance: P_GEAR }))];
      return { ...r, scraps, steel, cost, expectedValue, expectedProfit, roi, items };
    });
    return { rows, res, perRoll: !!server, quantiles: quantilesByCode };
  }

  // ── craft-run planner: your own numbers ───────────────────────────────────
  // Cookie-auth tRPC straight from the content script (like expected-loot-value.js), host fallback.
  async function wareraAuthed(proc, input) {
    let lastErr;
    for (const host of API_HOSTS) {
      try {
        const res = await fetch(`https://${host}.warera.io/trpc/${proc}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
          body: JSON.stringify(input),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        return j?.result?.data ?? j;
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error("all hosts failed");
  }
  async function publicApi(endpoint, params) {
    const raw = await browser.runtime.sendMessage({ type: "WARERA_OPS_FETCH", endpoint, params });
    return raw && raw.result ? raw.result.data : raw;
  }
  // How many of an item code the inventory holds. Basic resources sit in items.basics as
  // { code: count }; other stackables may be grouped differently, so this looks for the code as a key
  // with a count, or as { code, quantity } entries, anywhere under items (a few levels deep).
  function countInInventory(items, code) {
    let found = 0;
    const walk = (o, depth) => {
      if (!o || typeof o !== "object" || depth > 4) return;
      if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
      if (o.code === code && typeof o.quantity === "number") { found += o.quantity; return; }
      for (const [k, v] of Object.entries(o)) {
        if (k === code && typeof v === "number") found += v;
        else if (k === code && v && typeof v.quantity === "number") found += v.quantity;
        else if (v && typeof v === "object") walk(v, depth + 1);
      }
    };
    walk(items, 0);
    return found;
  }
  // { scraps, steel, cases, gold } of the logged-in player, or null (not logged in to WarEra / failed).
  async function myStock() {
    try {
      const inv = await wareraAuthed("inventory.getById", {});
      const basics = (inv && inv.items && inv.items.basics) || {};
      if (!inv || typeof inv !== "object") return null;
      return { scraps: Number(basics.scraps) || 0, steel: Number(basics.steel) || 0,
        cases: countInInventory(inv.items, "case1"), gold: Number(inv.money) || 0 };
    } catch (_) { return null; }
  }
  // Your country's market tax in percent, or null when unknown.
  async function myMarketTax() {
    try {
      const id = (await browser.storage.local.get("warEraOwnUserId")).warEraOwnUserId;
      if (!id) return null;
      const user = await publicApi("user.getUserLite", { userId: id });
      const countryId = user && user.country;
      if (!countryId) return null;
      const country = await publicApi("country.getCountryById", { countryId });
      const t = country && country.taxes && country.taxes.market;
      return typeof t === "number" ? t : null;
    } catch (_) { return null; }
  }
  // Cheapest sell orders [{ price, quantity }] (up to 10), cheapest first.
  async function sellOrders(itemCode) {
    try {
      const d = await publicApi("tradingOrder.getTopOrders", { itemCode });
      return ((d && d.sellOrders) || [])
        .filter((o) => typeof o.price === "number" && typeof o.quantity === "number")
        .sort((a, b) => a.price - b.price);
    } catch (_) { return []; }
  }

  // ── craft-run planner: maths ──────────────────────────────────────────────
  // Small seeded RNG so the simulated numbers don't jitter every time you change an input.
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // Value of one item at a random roll: interpolate its quantile function at u ∈ [0, 1).
  function sampleValue(it, quantiles, u) {
    const q = quantiles[it.code];
    if (!q) return it.value;
    const pos = u * (q.length - 1), lo = Math.floor(pos), hi = Math.min(lo + 1, q.length - 1);
    return q[lo] + (q[hi] - q[lo]) * (pos - lo);
  }
  // Mean and variance of ONE craft's sale value (item type × roll), for the large-run shortcut.
  function craftMoments(row, quantiles) {
    let m1 = 0, m2 = 0;
    const STEPS = 200;
    for (const it of row.items) {
      for (let k = 0; k < STEPS; k++) {
        const v = sampleValue(it, quantiles, (k + 0.5) / STEPS);
        m1 += it.chance * v / STEPS;
        m2 += it.chance * v * v / STEPS;
      }
    }
    return { mean: m1, sd: Math.sqrt(Math.max(0, m2 - m1 * m1)) };
  }
  // Inverse standard normal CDF (Acklam) and CDF, for the large-run normal approximation.
  function normInv(p) {
    const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
    const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
    const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
    const q = p < 0.5 ? p : 1 - p;
    let x;
    if (q < 0.02425) {
      const r = Math.sqrt(-2 * Math.log(q));
      x = (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
      x = -x;
    } else {
      const r = q - 0.5, t = r * r;
      x = (((((a[0] * t + a[1]) * t + a[2]) * t + a[3]) * t + a[4]) * t + a[5]) * r / (((((b[0] * t + b[1]) * t + b[2]) * t + b[3]) * t + b[4]) * t + 1);
    }
    return p < 0.5 ? x : -x;
  }
  function normCdf(z) { // Abramowitz–Stegun 7.1.26
    const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
    return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
  }

  const SIM_TRIALS = 4000, SIM_MAX_CRAFTS = 300; // above that, a normal approximation is exact enough
  // inp: { row, budget, scrapPrice, steelPrice, haveScraps, haveSteel, taxPct, cases, useCases }
  // With useCases, every case counts as SCRAPS_PER_CASE more scraps (on average), used after the
  // scraps you already have and before buying any.
  function planRun(inp, quantiles) {
    const { row } = inp;
    const tax = 1 + Math.max(0, inp.taxPct || 0) / 100;
    const caseScraps = inp.useCases ? Math.max(0, inp.cases || 0) * SCRAPS_PER_CASE : 0;
    const haveAll = inp.haveScraps + caseScraps;
    const buyCost = (n) =>
      Math.max(0, n * row.scraps - haveAll) * inp.scrapPrice * tax +
      Math.max(0, n * row.steel - inp.haveSteel) * inp.steelPrice * tax;
    // Most crafts the budget allows (cost is non-decreasing in n → binary search).
    let lo = 0, hi = 1;
    while (buyCost(hi) <= inp.budget + 1e-9 && hi < 1e7) hi *= 2;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (buyCost(mid) <= inp.budget + 1e-9) lo = mid; else hi = mid; }
    const n = lo;
    const needScraps = n * row.scraps, needSteel = n * row.steel;
    const buyScraps = Math.max(0, Math.ceil(needScraps - haveAll - 1e-9)), buySteel = Math.max(0, needSteel - inp.haveSteel);
    const fromOwn = Math.min(needScraps, inp.haveScraps);
    const fromCases = Math.min(needScraps - fromOwn, caseScraps);
    const casesUsed = fromCases > 0 ? Math.min(inp.cases, Math.ceil(fromCases / SCRAPS_PER_CASE - 1e-9)) : 0;
    const cost = buyCost(n);
    // Materials at what they're worth: bought ones at what you pay (incl. tax), your own at market
    // price — scraps from cases too (that's what they'd cost to buy).
    const ownUsedValue = (fromOwn + fromCases) * inp.scrapPrice + Math.min(needSteel, inp.haveSteel) * inp.steelPrice;
    const materials = cost + ownUsedValue;
    const out = { n, needScraps, needSteel, buyScraps, buySteel, cost, left: inp.budget - cost, materials, casesUsed, caseScrapsUsed: fromCases };
    if (!n) return out;

    let p10, p50, p90, pProfit, saleMedian;
    if (n <= SIM_MAX_CRAFTS) {
      const rand = rng(n * 7919 + row.tier * 104729);
      const cum = []; let acc = 0;
      for (const it of row.items) { acc += it.chance; cum.push(acc); }
      const sales = new Float64Array(SIM_TRIALS);
      for (let t = 0; t < SIM_TRIALS; t++) {
        let sum = 0;
        for (let k = 0; k < n; k++) {
          const r = rand() * acc;
          let i = 0; while (i < cum.length - 1 && r > cum[i]) i++;
          sum += sampleValue(row.items[i], quantiles, rand());
        }
        sales[t] = sum;
      }
      sales.sort();
      const at = (p) => sales[Math.min(SIM_TRIALS - 1, Math.floor(p * SIM_TRIALS))];
      saleMedian = at(0.5);
      p10 = at(0.1) - materials; p50 = saleMedian - materials; p90 = at(0.9) - materials;
      let wins = 0; for (let t = 0; t < SIM_TRIALS; t++) if (sales[t] > materials) wins++;
      pProfit = wins / SIM_TRIALS;
    } else {
      const { mean, sd } = craftMoments(row, quantiles);
      const mu = n * mean, sigma = Math.sqrt(n) * sd;
      saleMedian = mu;
      p10 = mu + normInv(0.1) * sigma - materials; p50 = mu - materials; p90 = mu + normInv(0.9) * sigma - materials;
      pProfit = sigma > 0 ? 1 - normCdf((materials - mu) / sigma) : (mu > materials ? 1 : 0);
    }
    return { ...out, sale: saleMedian, p10, p50, p90, pProfit };
  }

  // ── view ──────────────────────────────────────────────────────────────────
  const fmtPct = (v) => (v >= 0 ? "+" : "") + (v * 100).toFixed(1) + "%";

  // The "how is this number made" block — swaps between the EV and ROI definition,
  // and plugs in the real figures of the top-ranked rarity so it reads as a worked example.
  function formulaHTML(best, metric, perRoll) {
    if (!best) return "";
    const weapon = best.items[0].value;
    const gearSum = best.items.slice(1).reduce((a, it) => a + it.value, 0);
    if (metric === "roi") {
      return `<div class="cc-formula">
        <div class="cc-formula-head">ROI = expected profit ÷ craft cost</div>
        <div class="cc-formula-sub">How much profit per $ of scrap + steel you sink in. A cheap rarity with a small $ profit can still out-ROI an expensive one.</div>
        <div class="cc-formula-ex"><span class="cc-dot" style="background:${best.color}"></span><b>${esc(best.name)}</b>: ${money(best.expectedProfit)} ÷ ${money(best.cost)} = <b class="${signCls(best.roi)}">${fmtPct(best.roi)}</b></div>
      </div>`;
    }
    return `<div class="cc-formula">
      <div class="cc-formula-head">Expected profit (EV) = expected value − craft cost</div>
      <div class="cc-formula-sub">Expected value = 30% × weapon price + 14% × each of the 5 gear prices (${perRoll ? "each averaged over every roll it can come out with" : "per-code market average"}). Cost = scraps × scrap price + steel × steel price.</div>
      <div class="cc-formula-ex"><span class="cc-dot" style="background:${best.color}"></span><b>${esc(best.name)}</b>: 0.30×${money(weapon)} + 0.14×${money(gearSum)} − ${money(best.cost)} = <b class="${signCls(best.expectedProfit)}">${money(best.expectedProfit)}</b></div>
    </div>`;
  }

  function resultHTML(data, metric) {
    const key = metric === "roi" ? "roi" : "expectedProfit";
    const sorted = data.rows.slice().sort((a, b) => b[key] - a[key]);
    const bestName = sorted.length ? sorted[0].name : null;
    const profA = metric === "roi" ? "" : " cc-active";
    const roiA = metric === "roi" ? " cc-active" : "";
    const body = sorted.map((r) => {
      const isBest = r.name === bestName;
      const sub = r.items.map((it) => `<tr class="cc-sub" data-sub="${esc(r.name)}" style="display:none;">
          <td style="padding-left:20px;">${esc(LABELS[it.code.replace(/\d+$/, "")] || it.code)}</td>
          <td class="r cc-muted">${Math.round(it.chance * 100)}%</td>
          <td class="r">${money(it.value)}</td>
          <td class="r cc-muted" colspan="2">contributes ${money(it.chance * it.value)}</td>
        </tr>`).join("");
      return `<tr class="cc-click${isBest ? " cc-best" : ""}" data-rarity="${esc(r.name)}" title="Click for the item breakdown">
          <td><span class="cc-dot" style="background:${r.color}"></span>${esc(r.name)}${isBest ? '<span class="cc-badge">BEST</span>' : ""}</td>
          <td class="r">${money(r.cost)}<div class="cc-muted" style="font-size:10px;">${r.scraps} scrap · ${r.steel} steel</div></td>
          <td class="r">${money(r.expectedValue)}</td>
          <td class="r ${signCls(r.expectedProfit)}${profA}" style="font-weight:700;">${money(r.expectedProfit)}</td>
          <td class="r ${signCls(r.roi)}${roiA}">${fmtPct(r.roi)}</td>
        </tr>${sub}`;
    }).join("");
    return `${formulaHTML(sorted[0], metric, data.perRoll)}
      <table class="cc-table">
        <thead><tr><th>Rarity</th><th class="r">Cost</th><th class="r">Exp. value</th><th class="r${profA}">Exp. profit</th><th class="r${roiA}">ROI</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
      <div class="cc-note">
        ${data.perRoll
          ? "Values = each item's price averaged over every roll it can come out with (rolls are equally likely), from the same per-roll market prices as the WarEra Ops website builder (recent sales, high end)."
          : "Values = WarEra's current market average per item code." + (opsWindow.isLoggedIn() ? "" : " Log in with Discord in the Settings tab for prices per roll.")}
        Resource cost = cheapest sell order
        (scrap ${money(data.res.scrap)}, steel ${money(data.res.steel)}). Market sell fee not included.
        Sorted by ${metric === "roi" ? "ROI" : "expected profit"}.
      </div>`;
  }

  let stylesInjected = false;
  function ensureStyles() {
    if (stylesInjected) return;
    // Always (re)write the text: after an extension update the previous version's <style> is still in
    // the page until it reloads, and skipping it left new rules (e.g. the cases checkbox) unstyled.
    const st = document.getElementById("wops-cc-styles") || document.createElement("style");
    st.id = "wops-cc-styles";
    st.textContent = `
      .wops-cc{font-family:Saira,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:#e7e7ea;}
      .wops-cc .cc-title{font-weight:600;font-size:14px;margin:0 0 2px;}
      .wops-cc .cc-hint{color:#9aa0a6;font-size:11.5px;margin:0 0 10px;line-height:1.4;}
      .wops-cc .cc-controls{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;}
      .wops-cc .cc-controls label{font-size:11.5px;color:#9aa0a6;}
      .wops-cc select,.wops-cc .cc-btn{background:rgba(255,255,255,.06);color:#e7e7ea;border:1px solid rgba(255,255,255,.14);border-radius:7px;padding:5px 9px;font-size:12px;font-family:inherit;cursor:pointer;}
      .wops-cc .cc-btn:hover{background:rgba(255,255,255,.12);}
      .wops-cc .cc-btn:disabled{opacity:.5;cursor:default;}
      .wops-cc .cc-spacer{flex:1;}
      .wops-cc .cc-asof{font-size:10.5px;color:#6b6f7a;}
      .wops-cc .cc-table{width:100%;border-collapse:collapse;font-size:12.5px;}
      .wops-cc .cc-table th{text-align:left;color:#9aa0a6;font-weight:500;font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;padding:0 8px 6px;border-bottom:1px solid rgba(255,255,255,.1);}
      .wops-cc .cc-table td{padding:7px 8px;border-bottom:1px solid rgba(255,255,255,.05);}
      .wops-cc .cc-table td.r,.wops-cc .cc-table th.r{text-align:right;font-variant-numeric:tabular-nums;}
      .wops-cc .cc-table th.cc-active{color:#e7e7ea;}
      .wops-cc .cc-table td.cc-active{background:rgba(255,255,255,.045);}
      .wops-cc .cc-formula{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:9px;padding:10px 12px;margin-bottom:11px;}
      .wops-cc .cc-formula-head{font-size:12.5px;font-weight:600;}
      .wops-cc .cc-formula-sub{font-size:11px;color:#9aa0a6;margin-top:3px;line-height:1.45;}
      .wops-cc .cc-formula-ex{font-size:11.5px;color:#c7c9cf;margin-top:7px;font-variant-numeric:tabular-nums;}
      .wops-cc .cc-formula-ex .cc-dot{width:7px;height:7px;}
      .wops-cc .cc-click{cursor:pointer;}
      .wops-cc .cc-click:hover{background:rgba(255,255,255,.04);}
      .wops-cc .cc-best td{background:rgba(70,201,139,.08);}
      .wops-cc .cc-sub td{background:rgba(0,0,0,.18);font-size:11.5px;color:#c7c9cf;border-bottom:1px solid rgba(255,255,255,.04);}
      .wops-cc .cc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;vertical-align:middle;}
      .wops-cc .cc-badge{margin-left:7px;font-size:9px;font-weight:700;letter-spacing:.06em;color:#0c0f0d;background:#46c98b;border-radius:4px;padding:1px 5px;vertical-align:middle;}
      .wops-cc .pos{color:#46c98b;} .wops-cc .neg{color:#e5695f;}
      .wops-cc .cc-muted{color:#9aa0a6;}
      .wops-cc .cc-note{margin-top:10px;color:#6b6f7a;font-size:10.5px;line-height:1.5;}
      .wops-cc .cc-error{color:#e5695f;font-size:12px;}
      .wops-cc .cc-plan{margin-top:16px;padding-top:12px;border-top:1px solid rgba(255,255,255,.1);}
      .wops-cc .cc-plan-head{font-weight:600;font-size:14px;margin:0 0 2px;}
      .wops-cc .cc-fields{display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:8px 10px;margin:8px 0 6px;}
      .wops-cc .cc-fields label{display:flex;flex-direction:column;gap:3px;font-size:11px;color:#9aa0a6;}
      .wops-cc .cc-fields input,.wops-cc .cc-fields select{width:100%;box-sizing:border-box;background:rgba(255,255,255,.06);color:#e7e7ea;border:1px solid rgba(255,255,255,.14);border-radius:7px;padding:6px 8px;font-size:13px;font-family:inherit;font-variant-numeric:tabular-nums;}
      .wops-cc .cc-fields input.cc-auto{border-color:rgba(70,201,139,.35);}
      .wops-cc .cc-fields small{font-size:10px;color:#6b6f7a;min-height:12px;}
      .wops-cc .cc-fields small a{color:#8fb4ff;cursor:pointer;text-decoration:none;}
      .wops-cc .cc-fields .cc-field{display:flex;flex-direction:column;gap:3px;font-size:11px;color:#9aa0a6;}
      .wops-cc .cc-fields label.cc-check{flex-direction:row;align-items:center;gap:5px;font-size:10.5px;color:#c9ccd3;cursor:pointer;min-height:12px;}
      .wops-cc .cc-fields label.cc-check input{width:auto;margin:0;padding:0;flex:none;accent-color:#46c98b;}
      .wops-cc .cc-plan-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:10.5px;color:#6b6f7a;margin-bottom:8px;}
      .wops-cc .cc-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:9px;padding:10px 12px;}
      .wops-cc .cc-tile-k{font-size:10px;letter-spacing:.05em;text-transform:uppercase;color:#9aa0a6;}
      .wops-cc .cc-tile-v{font-size:17px;font-weight:700;font-variant-numeric:tabular-nums;margin:2px 0 1px;}
      .wops-cc .cc-tile-s{font-size:10.5px;color:#9aa0a6;font-variant-numeric:tabular-nums;}
      .wops-cc .cc-plan-sum{font-size:11.5px;color:#c7c9cf;margin-top:8px;line-height:1.45;}
      .wops-cc .cc-warn{color:#f0c968;}`;
    if (!st.isConnected) document.head.appendChild(st);
    stylesInjected = true;
  }

  function render(container) {
    ensureStyles();
    const root = document.createElement("div");
    root.className = "wops-cc";
    root.innerHTML = `
      <div class="cc-title">Which rarity should I craft?</div>
      <div class="cc-hint">Expected profit of crafting one item, per rarity, from the live market. Click a rarity for the per-item breakdown.</div>
      <div class="cc-controls">
        <label for="cc-metric">Rank by</label>
        <select id="cc-metric">
          <option value="profit">Expected profit (EV)</option>
          <option value="roi">ROI (profit per $)</option>
        </select>
        <span class="cc-spacer"></span>
        <span class="cc-asof" data-asof></span>
        <button type="button" class="cc-btn" data-refresh>Refresh</button>
      </div>
      <div class="cc-result" data-result></div>
      <div class="cc-plan">
        <div class="cc-plan-head">Plan a craft run</div>
        <div class="cc-hint">Pick a rarity and how much gold you want to spend. Your scraps, steel, gold and market tax
          are filled in from the game (green border) — change any of them to try other numbers.</div>
        <div class="cc-fields">
          <label>Rarity<select data-f="rarity">${RARITIES.map((r) => `<option value="${r.tier}">${esc(r.name)}</option>`).join("")}</select><small></small></label>
          <label>Budget (gold)<input data-f="budget" inputmode="decimal" placeholder="0"><small data-gold></small></label>
          <label>Scrap price<input data-f="scrapPrice" inputmode="decimal"><small>cheapest sell order</small></label>
          <label>Steel price<input data-f="steelPrice" inputmode="decimal"><small>cheapest sell order</small></label>
          <label>Scraps you have<input data-f="haveScraps" inputmode="numeric"><small></small></label>
          <label>Steel you have<input data-f="haveSteel" inputmode="numeric"><small></small></label>
          <label>Market tax %<input data-f="taxPct" inputmode="decimal"><small>you pay it when buying</small></label>
          <div class="cc-field"><label for="cc-cases">Cases you have</label><input id="cc-cases" data-f="haveCases" inputmode="numeric">
            <label class="cc-check" title="Counts each plain Case as ≈${SCRAPS_PER_CASE.toFixed(2)} scraps: the average of its common, uncommon and rare drops scrapped (6 / 18 / 54 scraps each). Epic, legendary and mythic drops (${(CASE_SOLD_CHANCE * 100).toFixed(1)}% of cases) are left out — you'd sell those. Only a calculation: nothing is opened for you.">
              <input type="checkbox" data-f="useCases">count as scraps</label>
            <small>≈${Math.round(SCRAPS_PER_CASE)} each · epic+ not counted</small></div>
        </div>
        <div class="cc-plan-bar"><button type="button" class="cc-btn" data-plan-reset>Use game values</button><span data-plan-status></span></div>
        <div data-plan-out></div>
      </div>`;
    container.appendChild(root);
    const resultEl = root.querySelector("[data-result]");
    const metricEl = root.querySelector("#cc-metric");
    const btn = root.querySelector("[data-refresh]");
    const asofEl = root.querySelector("[data-asof]");

    let lastData = null, busy = false, timer = null;

    // ── planner state ──
    const PLAN_KEY = "craftPlan"; // { budget, rarity }
    const AUTO_FIELDS = ["scrapPrice", "steelPrice", "haveScraps", "haveSteel", "taxPct", "haveCases"];
    const field = (k) => root.querySelector(`[data-f="${k}"]`);
    const planOut = root.querySelector("[data-plan-out]");
    const planStatus = root.querySelector("[data-plan-status]");
    const goldHint = root.querySelector("[data-gold]");
    const edited = new Set();      // auto-filled fields the user has typed over (kept across refreshes)
    let game = { stock: null, tax: null, orders: { scraps: [], steel: [] }, loaded: false };
    let planTimer = null;
    const num = (k) => { const v = parseFloat(String(field(k).value).replace(",", ".")); return isFinite(v) && v >= 0 ? v : 0; };
    const int = (n) => Math.round(n).toLocaleString();

    function setAuto(k, v) {
      if (edited.has(k) || v == null) return;
      field(k).value = String(Math.round(v * 1000) / 1000);
      field(k).classList.add("cc-auto");
    }
    function fillAuto() {
      if (lastData) { setAuto("scrapPrice", lastData.res.scrap); setAuto("steelPrice", lastData.res.steel); }
      if (game.stock) { setAuto("haveScraps", game.stock.scraps); setAuto("haveSteel", game.stock.steel); setAuto("haveCases", game.stock.cases); }
      setAuto("taxPct", game.tax == null ? (game.loaded ? 0 : null) : game.tax);
      goldHint.innerHTML = game.stock ? `you have ${money(game.stock.gold)} · <a data-max>use all</a>` : "";
    }
    async function loadGame() {
      planStatus.textContent = "reading your inventory…";
      const [stock, tax, scr, stl] = await Promise.all([myStock(), myMarketTax(), sellOrders("scraps"), sellOrders("steel")]);
      game = { stock, tax, orders: { scraps: scr, steel: stl }, loaded: true };
      planStatus.textContent = (stock ? "" : "Couldn't read your inventory (logged in to WarEra?) — fill in what you have. ") +
        (tax == null ? "Market tax unknown — assumed 0%." : "");
      fillAuto();
      schedulePlan();
    }
    function schedulePlan() { clearTimeout(planTimer); planTimer = setTimeout(drawPlan, 120); }

    function listedAtOrBelow(orders, price) {
      return orders.filter((o) => o.price <= price + 1e-9).reduce((a, o) => a + o.quantity, 0);
    }
    function drawPlan() {
      if (!lastData) { planOut.innerHTML = ""; return; }
      const tier = Number(field("rarity").value);
      const row = lastData.rows.find((r) => r.tier === tier);
      if (!row) return;
      const inp = {
        row, budget: num("budget"), scrapPrice: num("scrapPrice"), steelPrice: num("steelPrice"),
        haveScraps: num("haveScraps"), haveSteel: num("haveSteel"), taxPct: num("taxPct"),
        cases: Math.floor(num("haveCases")), useCases: field("useCases").checked,
      };
      const q = lastData.quantiles || {};
      const plan = planRun(inp, q);
      const rarityName = row.name.toLowerCase();
      const caseScrapsAll = inp.useCases ? inp.cases * SCRAPS_PER_CASE : 0;
      if (!plan.n) {
        const need1 = Math.max(0, row.scraps - inp.haveScraps - caseScrapsAll) * inp.scrapPrice * (1 + inp.taxPct / 100) +
          Math.max(0, row.steel - inp.haveSteel) * inp.steelPrice * (1 + inp.taxPct / 100);
        planOut.innerHTML = `<div class="cc-tiles"><div><div class="cc-tile-k">You can craft</div><div class="cc-tile-v">0</div>
          <div class="cc-tile-s">one ${esc(rarityName)} needs ${row.scraps} scraps + ${row.steel} steel — ${money(need1)} gold with what you have</div></div></div>`;
        return;
      }
      const rolls = Object.keys(q).length > 0;
      const warn = [];
      const scrapListed = listedAtOrBelow(game.orders.scraps, inp.scrapPrice);
      const steelListed = listedAtOrBelow(game.orders.steel, inp.steelPrice);
      if (plan.buyScraps > 0 && game.orders.scraps.length && plan.buyScraps > scrapListed)
        warn.push(`Only ${int(scrapListed)} scraps are listed at ${money(inp.scrapPrice)} or less right now — the rest will cost more.`);
      if (plan.buySteel > 0 && game.orders.steel.length && plan.buySteel > steelListed)
        warn.push(`Only ${int(steelListed)} steel is listed at ${money(inp.steelPrice)} or less right now — the rest will cost more.`);
      const buyTxt = plan.buyScraps || plan.buySteel
        ? `${int(plan.buyScraps)} scraps · ${int(plan.buySteel)} steel` : "nothing";
      // Opening cases: how many, what that's worth in scraps vs. just selling them.
      let caseNote = "";
      if (inp.useCases && plan.casesUsed > 0) {
        const casePrice = lastData.res && lastData.res.casePrice;
        const scrapWorth = SCRAPS_PER_CASE * inp.scrapPrice;
        caseNote = `<div class="cc-note">Counts ${int(plan.casesUsed)} of your ${int(inp.cases)} cases as about ${int(plan.caseScrapsUsed)} scraps — you'd open
          and scrap them yourself in the game (an average — the real number varies). One case ≈ ${SCRAPS_PER_CASE.toFixed(2)} scraps ≈ ${money(scrapWorth)} at the scrap price${
          typeof casePrice === "number" ? `; a case sells for ${money(casePrice)}${casePrice > scrapWorth ? " — selling them and buying scraps would get you more" : ""}` : ""}.
          Epic, legendary and mythic drops (${(CASE_SOLD_CHANCE * 100).toFixed(1)}% of cases) aren't counted: sell those.</div>`;
      } else if (inp.useCases && inp.cases > 0) {
        caseNote = `<div class="cc-note">Your own scraps are enough — your cases aren't needed.</div>`;
      }
      planOut.innerHTML = `
        <div class="cc-tiles">
          <div><div class="cc-tile-k">You can craft</div><div class="cc-tile-v">${int(plan.n)}</div><div class="cc-tile-s">random ${esc(rarityName)}</div></div>
          <div><div class="cc-tile-k">Buy</div><div class="cc-tile-v">${buyTxt}</div>
            <div class="cc-tile-s">costs ${money(plan.cost)}${inp.taxPct ? ` (incl. ${inp.taxPct}% tax)` : ""}, ${money(plan.left)} gold left</div></div>
          <div><div class="cc-tile-k">Likely profit</div><div class="cc-tile-v ${signCls(plan.p50)}">${plan.p50 > 0 ? "+" : ""}${money(plan.p50)}</div>
            <div class="cc-tile-s">most likely between ${money(plan.p10)} and ${plan.p90 > 0 ? "+" : ""}${money(plan.p90)}</div></div>
          <div><div class="cc-tile-k">Chance of profit</div><div class="cc-tile-v">${Math.round(plan.pProfit * 100)} %</div>
            <div class="cc-tile-s">${plan.n <= SIM_MAX_CRAFTS ? `of ${SIM_TRIALS.toLocaleString()} simulated runs` : "normal approximation"}</div></div>
        </div>
        <div class="cc-plan-sum">Selling all ${int(plan.n)} brings in about ${money(plan.sale)} (buyers pay the market tax on top, you get the full price);
          the materials are worth ${money(plan.materials)} (yours included, at market price).</div>
        ${caseNote}
        ${warn.length ? `<div class="cc-note cc-warn">${warn.map(esc).join("<br>")}</div>` : ""}
        <div class="cc-note">Likely profit = the middle outcome; the range is the middle 80% of outcomes.
          ${rolls ? "Both which item you get and its roll are simulated, with the same per-roll market prices as the table."
                  : "Only which item you get is simulated (each at its average price), so real results spread wider."
                    + (opsWindow.isLoggedIn() ? "" : " Log in with Discord in the Settings tab to include the rolls.")}
          Market price changes from selling this many items aren't included.</div>`;
    }

    // inputs
    root.querySelector(".cc-fields").addEventListener("input", (e) => {
      const k = e.target.getAttribute("data-f");
      if (!k) return;
      if (AUTO_FIELDS.includes(k)) { edited.add(k); e.target.classList.remove("cc-auto"); }
      if (k === "budget" || k === "rarity" || k === "useCases") savePlan();
      schedulePlan();
    });
    goldHint.addEventListener("click", (e) => {
      if (!e.target.closest("[data-max]") || !game.stock) return;
      field("budget").value = String(Math.floor(game.stock.gold * 100) / 100);
      savePlan();
      schedulePlan();
    });
    function savePlan() {
      browser.storage.local.set({ [PLAN_KEY]: { budget: field("budget").value, rarity: field("rarity").value, useCases: field("useCases").checked } });
    }
    root.querySelector("[data-plan-reset]").addEventListener("click", () => { edited.clear(); loadGame(); });
    browser.storage.local.get(PLAN_KEY).then((v) => {
      const st = v[PLAN_KEY] || {};
      if (st.budget != null) field("budget").value = st.budget;
      field("useCases").checked = st.useCases === true; // off unless you turned it on
      if (st.rarity && RARITIES.some((r) => String(r.tier) === String(st.rarity))) field("rarity").value = String(st.rarity);
      else field("rarity").value = "4"; // Epic
      schedulePlan();
    });

    function draw() {
      if (lastData) resultEl.innerHTML = resultHTML(lastData, metricEl.value);
    }
    async function load() {
      if (busy) return;
      busy = true; btn.disabled = true;
      if (!lastData) resultEl.innerHTML = `<span class="cc-muted">Loading market…</span>`;
      try {
        const [data] = await Promise.all([compute(), loadGame().catch(() => {})]);
        lastData = data;
        draw();
        fillAuto();
        schedulePlan();
        asofEl.textContent = "updated " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      } catch (e) {
        console.warn("[WarEra Ops] craft-calc failed", e);
        if (!lastData) resultEl.innerHTML = `<span class="cc-error">Couldn't load market data. Try Refresh.</span>`;
      } finally {
        busy = false; btn.disabled = false;
      }
    }

    metricEl.addEventListener("change", draw);
    btn.addEventListener("click", load);
    resultEl.addEventListener("click", (e) => {
      const row = e.target.closest("tr[data-rarity]");
      if (!row) return;
      const rarity = row.getAttribute("data-rarity");
      resultEl.querySelectorAll(`tr[data-sub="${CSS.escape(rarity)}"]`).forEach((tr) => {
        tr.style.display = tr.style.display === "none" ? "" : "none";
      });
    });

    return {
      loadOnce() { if (!lastData && !busy) load(); },
      reload() { if (lastData && !busy) load(); }, // e.g. after login/logout: switch pricing source
      startAuto() { if (!timer) timer = setInterval(() => { if (!busy) load(); }, REFRESH_MS); },
      stopAuto() { if (timer) { clearInterval(timer); timer = null; } },
    };
  }

  let ctl = null;
  opsWindow.registerTab({
    id: "craft-advisor", // replaced the old backend-only "Craft advisor" tab; same id keeps users' tab layout
    title: "Craft advisor",
    gated: false, // works without login (WarEra's averages); logged-in users get per-roll prices
    mount(el) { ctl = render(el); },
    unmount() { if (ctl) ctl.stopAuto(); ctl = null; },
    onShow() { if (ctl) { ctl.loadOnce(); ctl.startAuto(); } },
    onHide() { if (ctl) ctl.stopAuto(); },
  });
  opsWindow.onAuthChange(() => { if (ctl) ctl.reload(); });

  // For the in-game "Profit" page (profit-tracker.js).
  window.WarEraOps.renderCraftAdvisor = render;
})();
