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
// Also renders inside the in-game "Profit" page (profit-tracker.js) via window.WarEraOps.renderCraftAdvisor.
(function () {
  const opsWindow = window.WarEraOps.opsWindow;
  const API_HOSTS = ["api2", "api3", "api4", "api5", "api6"];
  const REFRESH_MS = 120000; // live market → re-pull every 2 min while the tab is on screen

  // Rarity tier (1-6) → recipe [scraps, steel]. Read off the in-game CRAFT panel.
  const RECIPE = { 1: [6, 1], 2: [18, 2], 3: [54, 4], 4: [162, 8], 5: [486, 16], 6: [1458, 32] };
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
    const input = encodeURIComponent(JSON.stringify({ 0: { itemCodes: ["scraps", "steel"] } }));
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
        return { scrap, steel };
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error("all hosts failed");
  }

  // code → per-roll-averaged price from our backend, or null when logged out / unavailable.
  async function serverPrices() {
    if (!opsWindow.isLoggedIn()) return null;
    try {
      const data = await browser.runtime.sendMessage({
        type: "WARERA_OPS_AUTHED_FETCH", path: "/api/ext/craft-advisor", method: "GET",
      });
      const map = {};
      for (const r of (data && data.rarities) || []) {
        for (const it of r.items || []) if (typeof it.price === "number") map[it.code] = it.price;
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
    return { rows, res, perRoll: !!server };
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
    if (stylesInjected || document.getElementById("wops-cc-styles")) { stylesInjected = true; return; }
    const st = document.createElement("style");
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
      .wops-cc .cc-error{color:#e5695f;font-size:12px;}`;
    document.head.appendChild(st);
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
      <div class="cc-result" data-result></div>`;
    container.appendChild(root);
    const resultEl = root.querySelector("[data-result]");
    const metricEl = root.querySelector("#cc-metric");
    const btn = root.querySelector("[data-refresh]");
    const asofEl = root.querySelector("[data-asof]");

    let lastData = null, busy = false, timer = null;

    function draw() {
      if (lastData) resultEl.innerHTML = resultHTML(lastData, metricEl.value);
    }
    async function load() {
      if (busy) return;
      busy = true; btn.disabled = true;
      if (!lastData) resultEl.innerHTML = `<span class="cc-muted">Loading market…</span>`;
      try {
        lastData = await compute();
        draw();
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
