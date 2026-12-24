// Feature: employee ("workforce") advice. Two parts:
//   1. A "Workforce" tab in the WarEra Ops window: warnings, tool advice, better arrangements (checked
//      with the game's own simulator), who to replace, the best training card of a dealt hand, and
//      the best of the 3 hiring candidates.
//   2. On the Companies page: a small badge row under every employee (days until retirement and the
//      most important warning) and a summary bar that opens the tab.
// Advice only — nothing here moves, fires, hires or trains anyone; the player does that in the game.
//
// Data (all cookie-auth, read-only — the same calls the game itself makes on the Companies page):
//   company.getCompanies({ userId, perPage }) → { items: [companyId] }
//   employee.getCompanyRosters({ companyIds ≤ 12 }) → [{ companyId, employees: [...], hourly: {...} }]
//   tool.getMine() → { free: [tool], equipped: [...] }
//   employee.simulateWorkforce({ moves: [{ employeeId, companyId }] }) → { before, after, maxed, ... }
//   employee.previewTraining({ employeeId, drawnAt }) → the dealt training hand
//   employee.getCandidates({ companyId }) → the current hiring candidates
// Public: gameStat.getPpMoneyValue / getPpMoneyValueByItem (PP value per item), company.getById (names).
// The maths lives in workforce-core.js.
(function () {
  const WO = window.WarEraOps;
  if (!WO || !WO.opsWindow || !WO.workforceCore) return;
  const W = WO.workforceCore;
  const opsWindow = WO.opsWindow;

  const API_HOSTS = ["api2", "api3", "api4", "api5", "api6"];
  const TAB_ID = "workforce";
  const INLINE_KEY = "workforceInlineEnabled"; // Settings toggle, default on
  const DATA_TTL_MS = 60 * 1000;
  const SIM_LIMIT = 10;      // simulator calls per "Check moves"
  const ROSTER_BATCH = 12;   // the game's own rosterBatchMax

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n, d = 2) => (typeof n === "number" && Number.isFinite(n) ? n.toFixed(d) : "–");
  const signed = (n, d = 2) => (typeof n === "number" && Number.isFinite(n) ? (n >= 0 ? "+" : "−") + Math.abs(n).toFixed(d) : "–");
  const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── network ───────────────────────────────────────────────────────────────────────────────────
  async function authed(proc, input) {
    let lastErr;
    for (const host of API_HOSTS) {
      try {
        const res = await fetch(`https://${host}.warera.io/trpc/${proc}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
          body: input === undefined ? undefined : JSON.stringify(input),
        });
        if (res.status === 401) throw Object.assign(new Error("not logged in to WarEra"), { auth: true });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        return j && j.result ? j.result.data : j;
      } catch (e) {
        lastErr = e;
        if (e.auth) break;
      }
    }
    throw lastErr || new Error("all hosts failed");
  }
  async function publicApi(endpoint, params) {
    const raw = await browser.runtime.sendMessage({ type: "WARERA_OPS_FETCH", endpoint, params });
    return raw && raw.result ? raw.result.data : raw;
  }

  // ── data ──────────────────────────────────────────────────────────────────────────────────────
  // state.data = { at, companies: [{ id, name, itemCode, cap, disabled, hourly, employees }], pp, freeTools, managementLevel }
  const state = { data: null, loading: null, error: null, sims: null, simBusy: false };
  const listeners = new Set();
  const notify = () => listeners.forEach((fn) => { try { fn(); } catch (_) {} });
  const nameCache = new Map();

  async function ownUserId() {
    try { return (await browser.storage.local.get("warEraOwnUserId")).warEraOwnUserId || null; } catch (_) { return null; }
  }
  async function loadPp() {
    const [global, byItem] = await Promise.all([
      publicApi("gameStat.getPpMoneyValue", {}).catch(() => null),
      publicApi("gameStat.getPpMoneyValueByItem", {}).catch(() => null),
    ]);
    return { global: typeof global === "number" ? global : W.C.ppFallback, byItem: byItem && typeof byItem === "object" ? byItem : {} };
  }
  // country id → flag code, for the flags in front of employee names.
  let countriesPromise = null;
  function loadCountries() {
    if (!countriesPromise) {
      countriesPromise = publicApi("country.getAllCountries", {}).then((list) => {
        const arr = Array.isArray(list) ? list : Object.values(list || {});
        const map = {};
        for (const c of arr) if (c && c._id && c.code) map[c._id] = { code: c.code, name: c.name || "" };
        return map;
      }).catch(() => { countriesPromise = null; return {}; });
    }
    return countriesPromise;
  }
  // Name + automated-engine level (activeUpgradeLevels.automatedEngine) from company.getById. Only the
  // name is cached for good — the engine can be upgraded, so it's re-read with every data load.
  async function companyInfo(id) {
    let name = nameCache.get(id) || null, engineLevel = null;
    try {
      const c = await publicApi("company.getById", { companyId: id });
      if (c && c.name) { name = c.name; nameCache.set(id, name); }
      const lvl = c && c.activeUpgradeLevels && c.activeUpgradeLevels.automatedEngine;
      if (typeof lvl === "number") engineLevel = lvl;
    } catch (_) {}
    return { name, engineLevel };
  }
  // The company production bonus the game applies to the engine (company.getProductionBonus → total).
  // Only needed where Talks to Machines can matter, so only fetched when someone has that trait.
  async function companyBonus(id) {
    try { const b = await publicApi("company.getProductionBonus", { companyId: id }); return b && typeof b.total === "number" ? b.total : null; }
    catch (_) { return null; }
  }
  async function fetchData() {
    const userId = await ownUserId();
    if (!userId) throw new Error("Your WarEra account isn't known yet — reload the game page once.");
    const list = await authed("company.getCompanies", { userId, perPage: 100 });
    const ids = ((list && list.items) || []).map((x) => (typeof x === "string" ? x : x && x._id)).filter(Boolean);
    const rosters = [];
    for (let i = 0; i < ids.length; i += ROSTER_BATCH) {
      const chunk = ids.slice(i, i + ROSTER_BATCH);
      const r = await authed("employee.getCompanyRosters", { companyIds: chunk });
      if (Array.isArray(r)) rosters.push(...r);
    }
    const machines = rosters.some((r) => (r.employees || []).some((e) => W.hasTrait(e, "talksToMachines")));
    const [pp, tools, infos, countries, bonuses] = await Promise.all([
      loadPp(),
      authed("tool.getMine").catch(() => null),
      Promise.all(ids.map(companyInfo)),
      loadCountries(),
      machines ? Promise.all(ids.map(companyBonus)) : Promise.resolve([]),
    ]);
    const byId = new Map(rosters.map((r) => [String(r.companyId), r]));
    const companies = ids.map((id, i) => {
      const r = byId.get(id) || { employees: [], hourly: {} };
      const h = r.hourly || {};
      return { id, name: infos[i].name || `Company ${i + 1}`, itemCode: h.itemCode || null, cap: typeof h.cap === "number" ? h.cap : 3,
        disabled: !!h.ifEnabled || (r.employees || []).some((e) => e.companyDisabled), hourly: h, employees: r.employees || [],
        engineLevel: infos[i].engineLevel, engineBonus: typeof bonuses[i] === "number" ? bonuses[i] : undefined };
    });
    // Management level, from the "management" production bonus (2% per level).
    let mgmtPct = 0;
    for (const c of companies) for (const e of c.employees) {
      const m = ((e.productionBonus && e.productionBonus.contributions) || []).find((x) => x.source === "management");
      if (m) { mgmtPct = Math.max(mgmtPct, m.percent || 0); }
    }
    return { at: Date.now(), companies, pp, countries, freeTools: (tools && tools.free) || [], managementLevel: Math.round(mgmtPct / 2) };
  }
  function load(force) {
    if (state.loading) return state.loading;
    if (!force && state.data && Date.now() - state.data.at < DATA_TTL_MS) return Promise.resolve(state.data);
    state.loading = fetchData().then((d) => {
      state.data = d; state.error = null; state.sims = null;
      return d;
    }).catch((e) => {
      state.error = e && e.auth ? "Log in to WarEra in this browser to see employee advice." : String((e && e.message) || e);
      return state.data;
    }).finally(() => { state.loading = null; notify(); });
    notify();
    return state.loading;
  }

  // ── analysis on the loaded data ───────────────────────────────────────────────────────────────
  function analyze(d) {
    const now = new Date();
    const rows = [];
    for (const c of d.companies) for (const e of c.employees) {
      const coworkers = c.employees.filter((x) => x !== e);
      rows.push({ e, c, profit: W.employeeProfit(e, c, d.pp), warnings: W.employeeWarnings(e, { company: c, coworkers, pp: d.pp, now }) });
    }
    const tools = W.toolAdvice(d.companies, d.freeTools, d.pp);
    const fire = W.fireAdvice(d.companies, d.pp, d.managementLevel);
    return { rows, tools, fire };
  }
  const LEVEL_ORDER = { bad: 0, warn: 1, good: 2, info: 3 };
  // Things the game already points out on its own — no badge for these.
  const GAME_SHOWS = new Set(["train", "hand"]);

  // ── simulator: better arrangements ────────────────────────────────────────────────────────────
  async function runSims() {
    const d = state.data;
    if (!d || state.simBusy) return;
    state.simBusy = true; state.sims = { list: [], combined: null, error: null, done: 0, total: 0 };
    notify();
    try {
      const cands = W.moveCandidates(d.companies, d.pp, SIM_LIMIT);
      state.sims.total = cands.length;
      notify();
      for (const cand of cands) {
        try {
          const sim = await authed("employee.simulateWorkforce", { moves: cand.moves });
          const s = withEngine(W.simSummary(sim, d.pp), d, cand.moves);
          if (s) state.sims.list.push({ cand, ...s });
        } catch (e) {
          if (e && e.auth) throw e;
        }
        state.sims.done++;
        notify();
        await sleep(250);
      }
      state.sims.list.sort((a, b) => score(b) - score(a));
      // Combine the non-overlapping winners into one plan and check that too.
      // Also respect free spots: a single move fills one; a swap keeps headcounts as they are.
      const used = new Set(), plan = [];
      const freeLeft = new Map(d.companies.map((c) => [c.id, (Number(c.cap) || 3) - c.employees.length]));
      for (const s of state.sims.list) {
        if (score(s) <= 0.05) continue;
        const ids = s.cand.moves.map((m) => m.employeeId);
        if (ids.some((id) => used.has(id))) continue;
        // Net headcount change per company (a swap nets to 0; moving coworkers out fills spots elsewhere).
        const net = new Map();
        for (const p of s.cand.people) {
          net.set(p.to.id, (net.get(p.to.id) || 0) + 1);
          net.set(p.from.id, (net.get(p.from.id) || 0) - 1);
        }
        if ([...net].some(([id, n]) => n > 0 && !(freeLeft.get(id) >= n))) continue;
        for (const [id, n] of net) freeLeft.set(id, (freeLeft.get(id) || 0) - n);
        ids.forEach((id) => used.add(id));
        plan.push(s);
      }
      if (plan.length > 1) {
        try {
          const moves = plan.flatMap((s) => s.cand.moves);
          const sim = await authed("employee.simulateWorkforce", { moves });
          const s = withEngine(W.simSummary(sim, d.pp), d, moves);
          if (s) state.sims.combined = { plan, ...s };
        } catch (_) {}
      }
    } catch (e) {
      state.sims.error = e && e.auth ? "Log in to WarEra to use the simulator." : "The simulator didn't answer — try again later.";
    } finally {
      state.simBusy = false;
      notify();
    }
  }
  const score = (s) => (s.maxed ? s.maxed.diff : s.nowDay);
  // The simulator's production leaves the automated engine out, so a move that makes (or stops) a
  // Talks to Machines employee working alone gets the engine's change added here.
  function withEngine(s, d, moves) {
    if (!s) return s;
    const engineDay = W.engineDeltaDay(d.companies, moves, d.pp);
    if (!engineDay) return s;
    return { ...s, engineDay, nowDay: s.nowDay + engineDay, maxed: s.maxed ? { ...s.maxed, diff: s.maxed.diff + engineDay } : null };
  }

  const INLINE_CSS = `
    /* A fixed-width column at the end of the row, so the game's own trait/tool icons stay aligned
       no matter how many badges a row has. */
    .wops-wf-badges { display:flex; flex-direction:column; align-items:flex-end; justify-content:center; gap:2px;
      flex:0 0 76px; width:76px; min-width:76px; box-sizing:border-box; margin-left:6px; align-self:center;
      font-size:10.5px; line-height:1.3; }
    .wops-wf-badges span { max-width:100%; overflow:hidden; text-overflow:ellipsis; box-sizing:border-box;
      padding:1px 6px; border-radius:999px; background:rgba(255,255,255,.07); color:#c9ccd3; white-space:nowrap; }
    .wops-wf-badges span.bad { background:rgba(229,83,75,.18); color:#f08a84; }
    .wops-wf-badges span.warn { background:rgba(224,163,58,.18); color:#f0c06a; }
    .wops-wf-badges span.good { background:rgba(59,178,115,.18); color:#6fd19c; }
    .wops-wf-bar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin:8px 0; padding:6px 10px; border-radius:6px;
      background:rgba(214,140,80,.10); border:1px solid rgba(214,140,80,.35); font-size:12px; color:#e7e7ea; cursor:pointer; }
    .wops-wf-bar b { font-weight:700; }
  `;

  // ── advice inside the game's Train and Recruit dialogs ────────────────────────────────────────
  // Both dialogs are read straight from the page (role="dialog", titled "Train" / "Recruit"): every
  // card / candidate is a div[type="button"]. The game already prints its own profit-per-day figure
  // on them (traits and coworker effects included); what it leaves out is HOW LONG that lasts —
  // employees age a year a day and retire at 65 — and what training potential is worth. So each card
  // gets "≈ total over their working life", and the best one a ★.
  const DIALOG_CSS = `
    .wops-wf-pick { margin-top:5px; padding:3px 6px; border-radius:5px; font-size:11px; line-height:1.25; text-align:center;
      background:rgba(255,255,255,.07); color:#c9ccd3; font-variant-numeric:tabular-nums; }
    .wops-wf-pick.best { background:rgba(59,178,115,.22); color:#8fe0b4; font-weight:700; outline:1px solid rgba(59,178,115,.5); }
    .wops-wf-pick small { display:block; font-weight:400; opacity:.8; font-size:10px; }
  `;
  const CARD_CODES = {
    "drill": "drill", "intensive drill": "drill", "cram": "cram", "double down": "doubleDown", "long shot": "longShot",
    "health kick": "healthKick", "retrain": "retrain", "negotiation": "negotiation", "reroll": "reroll",
    "cut corners": "cutCorners", "study buddy": "studyBuddy", "long contract": "longContract", "rehab": "rehab",
    "wild card": "wildCard", "second wind": "secondWind", "new habit": "habit", "two new habits": "habit", "clean slate": "rehabAll",
  };
  // The game calls the responsibility stat "Happiness" on these cards.
  const STAT_WORDS = { production: "production", luck: "luck", happiness: "responsibility", responsibility: "responsibility" };
  const parseNum = (t) => { const m = String(t || "").replace(/−/g, "-").match(/-?\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : null; };
  const gamePerDay = (el) => {
    const m = el.textContent.replace(/\s+/g, "").replace(/−/g, "-").match(/([+-]?\d+(?:\.\d+)?)\/day/g);
    return m ? parseFloat(m[m.length - 1]) : null;
  };
  function dialogTitle(dlg) {
    const id = dlg.getAttribute("aria-labelledby");
    const el = id && document.getElementById(id);
    return el ? el.textContent.trim() : "";
  }
  function putPick(card, html, best, title) {
    let box = card.querySelector(":scope > .wops-wf-pick");
    if (!box) { box = document.createElement("div"); box.className = "wops-wf-pick"; card.appendChild(box); }
    box.classList.toggle("best", !!best);
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
    box.title = title || "";
  }

  // Recruit: rarity, name, age, Production/Luck/Happiness/Potential/Daily wage/Expects, trait, +X/day.
  function readCandidate(card) {
    const out = { traits: [] };
    for (const span of card.querySelectorAll("span")) {
      const label = span.textContent.trim().toLowerCase();
      const next = span.nextElementSibling;
      if (!next || span.children.length) continue;
      if (["production", "luck", "happiness", "potential", "daily wage", "expects"].includes(label)) out[label] = parseNum(next.textContent);
    }
    const ageSpan = Array.from(card.querySelectorAll("span")).find((s) => s.querySelector("svg") && /^\s*\d{1,3}\s*$/.test(s.textContent));
    out.age = ageSpan ? parseInt(ageSpan.textContent, 10) : null;
    const flag = card.querySelector('img[alt$=" flag"]');
    let el = flag;
    for (let i = 0; el && i < 6; i++, el = el.parentElement) {
      if (el.nextElementSibling && el.nextElementSibling.tagName === "SPAN") { out.name = el.nextElementSibling.textContent.trim(); break; }
    }
    out.traits = Array.from(card.querySelectorAll('[role="img"][aria-label]')).map((x) => x.getAttribute("aria-label"));
    out.rarity = (card.querySelector("span") || {}).textContent || "";
    out.perDay = gamePerDay(card);
    return out;
  }
  function annotateRecruit(dlg) {
    const cards = Array.from(dlg.querySelectorAll('div[type="button"]'));
    if (!cards.length) return;
    const pp = (state.data && state.data.pp) || { global: W.C.ppFallback, byItem: {} };
    const scored = cards.map((card) => {
      const c = readCandidate(card);
      if (c.perDay == null || c.age == null) return { card, c, total: null };
      const days = Math.max(0, W.C.retirementAge - c.age);
      // Training potential: ~+1.3 production per session, one session a day, each paying off for the
      // rest of their working life. Value of a production point ≈ what it adds minus the wage it adds.
      const perPoint = (24 / W.C.outputDivisor) * (pp.global * 1.25 - (c.expects || 1) * pp.global);
      const S = Math.min(c.potential || 0, days);
      const train = 1.3 * perPoint * (S * days - (S * (S + 1)) / 2);
      // Luck → toolboxes (0.1%/hour per point); worth little in coins, counted lightly.
      const luck = (c.luck || 0) * W.C.toolboxChancePerLuck * 24 * 2 * days;
      return { card, c, days, train, total: c.perDay * days + train + luck };
    });
    const valid = scored.filter((s) => s.total != null);
    if (!valid.length) return;
    const best = valid.reduce((a, b) => (b.total > a.total ? b : a));
    const topRarity = valid.reduce((a, b) => (rarityRank(b.c.rarity) > rarityRank(a.c.rarity) ? b : a));
    for (const s of valid) {
      const isBest = s === best;
      const note = isBest && topRarity !== best && rarityRank(topRarity.c.rarity) > rarityRank(best.c.rarity)
        ? `<small>Higher rarity isn't more profit: ${esc(topRarity.c.name || topRarity.c.rarity)}'s points went into stats that earn less.</small>` : "";
      putPick(s.card, `${isBest ? "★ Best pick · " : ""}≈${signed(s.total, 0)}<small>over ${s.days} working days</small>${note}`, isBest,
        `${signed(s.c.perDay)}/day (the game's figure) × ${s.days} days until retirement at 65` +
        (s.train ? `, plus about ${signed(s.train, 0)} from ${s.c.potential} training sessions` : "") + ". Estimate.");
    }
  }
  const rarityRank = (r) => ["common", "uncommon", "rare", "epic", "legendary", "mythic"].indexOf(String(r || "").trim().toLowerCase());

  // Train: the employee (flag + full name + age, company link in "Coworkers"), and the hand.
  function readTrainEmployee(dlg) {
    const flag = dlg.querySelector('img[alt$=" flag"]');
    let name = null, age = null;
    for (let el = flag && flag.parentElement, i = 0; el && i < 8; i++, el = el.parentElement) {
      const tn = Array.from(el.childNodes).find((n) => n.nodeType === 3 && n.textContent.trim());
      if (tn) {
        name = tn.textContent.trim();
        const a = Array.from(el.children).find((c) => /^\s*\d{1,3}\s*$/.test(c.textContent));
        age = a ? parseInt(a.textContent, 10) : null;
        break;
      }
    }
    const link = dlg.querySelector('a[href^="/company/"]');
    const companyId = link ? (link.getAttribute("href").match(/[a-f0-9]{24}/i) || [])[0] : null;
    let e = null, c = null;
    if (state.data && name) {
      for (const co of state.data.companies) for (const emp of co.employees) {
        if (emp.name === name && (!companyId || co.id === companyId)) { e = emp; c = co; }
      }
    }
    return { name, age, e, c };
  }
  function readCard(card) {
    const spans = Array.from(card.querySelectorAll("span"));
    const name = (spans[0] && spans[0].textContent.trim()) || "";
    const deltaSpan = spans.find((s) => /^\s*[+\-−]\s*\d+(?:\.\d+)?\s*$/.test(s.textContent));
    const delta = deltaSpan ? Math.abs(parseNum(deltaSpan.textContent)) : null;
    // The stat line is a direct-child span, e.g. "Production", "Age", "Luck to Happiness".
    const statLine = Array.from(card.children).find((x) => x.tagName === "SPAN");
    const statText = statLine ? statLine.textContent.trim() : "";
    const code = CARD_CODES[name.toLowerCase()] || null;
    const card2 = { card: code, delta: delta != null ? delta : undefined };
    // The card's own odds, e.g. Long shot's "34% chance" — read it rather than guess it.
    const chanceM = card.textContent.replace(/\s+/g, " ").match(/(\d+(?:\.\d+)?)\s*%\s*chance/i);
    if (chanceM) card2.chance = parseFloat(chanceM[1]) / 100;
    const words = statText.toLowerCase().replace(/\d+(?:\.\d+)?\s*%\s*chance/, "").trim().split(/\s+to\s+/);
    if (words.length === 2) { card2.from = STAT_WORDS[words[0]]; card2.to = STAT_WORDS[words[1]]; card2.stat = card2.to; }
    else if (STAT_WORDS[words[0]]) card2.stat = STAT_WORDS[words[0]];
    else if (STAT_WORDS[words[0].split(/\s+/)[0]]) card2.stat = STAT_WORDS[words[0].split(/\s+/)[0]];
    if (code === "negotiation" && delta != null) card2.drop = delta < 1 ? delta : delta / 100;
    if (name.toLowerCase() === "two new habits") card2.pair = true;
    const traitEl = card.querySelector('[role="img"][aria-label]');
    if (traitEl) card2.trait = Object.keys(W.TRAIT_NAMES).find((k) => W.TRAIT_NAMES[k] === traitEl.getAttribute("aria-label")) || null;
    return { name, statText, card: card2, perDay: gamePerDay(card) };
  }
  function annotateTrain(dlg) {
    const cards = Array.from(dlg.querySelectorAll('div[type="button"]'));
    if (!cards.length) return;
    const emp = readTrainEmployee(dlg);
    if (!emp.e && !state.loading) load(false); // data not there (yet) — fetch, we'll be called again
    const days = emp.e ? W.workingDaysLeft(emp.e) : emp.age != null ? Math.max(0, W.C.retirementAge - emp.age) : null;
    if (days == null) return;
    const pp = state.data && state.data.pp;
    const scored = cards.map((el) => {
      const r = readCard(el);
      let total = null, why = "";
      if (r.perDay != null) {
        // The game's own per-day figure for this card (traits included) × days until retirement.
        total = r.perDay * days;
        why = `${signed(r.perDay)}/day (the game's figure) × ${days} days`;
        if (r.card.card === "longShot" && (r.card.chance != null || emp.e)) {
          const chance = r.card.chance != null ? r.card.chance : Math.min(0.4, 0.3 + 0.01 * ((emp.e.base && emp.e.base.luck) || 0));
          total *= chance; why += ` × ${Math.round(chance * 100)}% chance`;
        }
        if (r.card.card === "cram" && emp.e && pp) {
          const cost = 1.3 * W.valuePerProdPointDay(emp.e, emp.c, pp) * Math.max(0, days - 1) * 0.5;
          total -= cost; why += `, minus ≈${fmt(cost, 0)} for the training session it uses up`;
        }
      } else if (emp.e && pp && r.card.card) {
        const v = W.cardValue(r.card, emp.e, emp.c, pp);
        if (typeof v.value === "number") { total = v.value; why = v.why; }
      }
      return { el, r, total, why };
    });
    const known = scored.filter((s) => s.total != null);
    if (!known.length) return;
    // Reroll: about as good as an average hand.
    for (const s of scored) if (s.total == null && s.r.card.card === "reroll") { s.total = known.reduce((a, b) => a + b.total, 0) / known.length * 0.9; s.why = "a new random hand — about an average card"; }
    const best = scored.filter((s) => s.total != null).reduce((a, b) => (b.total > a.total ? b : a));
    for (const s of scored) {
      if (s.total == null) { putPick(s.el, `?<small>can't value this card</small>`, false, ""); continue; }
      putPick(s.el, `${s === best ? "★ Best · " : ""}≈${signed(s.total, 1)}<small>over ${days} working days</small>`, s === best,
        `${s.why}. Estimated extra coins until they retire at 65.`);
    }
  }

  let dialogObserver = null, dialogTimer = null;
  function scanDialogs() {
    dialogTimer = null;
    for (const dlg of document.querySelectorAll('[role="dialog"]')) {
      const t = dialogTitle(dlg);
      try {
        if (t === "Recruit") annotateRecruit(dlg);
        else if (t === "Train") annotateTrain(dlg);
      } catch (err) { console.warn("[WarEra Ops] workforce dialog advice failed:", err); }
    }
  }
  function startDialogs() {
    if (dialogObserver) return;
    ensureStyles();
    dialogObserver = new MutationObserver((muts) => {
      if (muts.every((m) => m.target.closest && m.target.closest(".wops-wf-pick"))) return;
      if (!dialogTimer && document.querySelector('[role="dialog"]')) dialogTimer = setTimeout(scanDialogs, 200);
    });
    dialogObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    scanDialogs();
  }
  function stopDialogs() {
    if (dialogObserver) { dialogObserver.disconnect(); dialogObserver = null; }
    document.querySelectorAll(".wops-wf-pick").forEach((b) => b.remove());
  }
  listeners.add(() => { if (dialogObserver && !dialogTimer) dialogTimer = setTimeout(scanDialogs, 50); });


  // ── the Workforce tab ─────────────────────────────────────────────────────────────────────────
  const CSS = `
    .wops-wf { font-size:12.5px; line-height:1.4; }
    .wops-wf .wf-top { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px; }
    .wops-wf .wf-title { font-weight:600; font-size:14px; }
    .wops-wf .wf-muted { color:#9aa0a6; font-size:11.5px; }
    .wops-wf .wf-spacer { flex:1; }
    .wops-wf .wf-btn { background:rgba(255,255,255,.06); color:#e7e7ea; border:1px solid rgba(255,255,255,.14); border-radius:7px;
      padding:4px 9px; font-size:12px; font-family:inherit; cursor:pointer; }
    .wops-wf .wf-btn:hover { background:rgba(255,255,255,.12); }
    .wops-wf .wf-btn:disabled { opacity:.5; cursor:default; }
    .wops-wf .wf-sec { margin:12px 0 4px; font-size:10px; letter-spacing:.4px; text-transform:uppercase; color:rgba(238,240,244,.5); font-weight:600; }
    .wops-wf .wf-card { background:rgba(255,255,255,.04); border:1px solid rgba(255,255,255,.07); border-radius:6px; padding:7px 9px; margin:4px 0; }
    .wops-wf .wf-line { display:flex; gap:8px; align-items:baseline; flex-wrap:wrap; }
    .wops-wf .wf-name { font-weight:600; }
    .wops-wf .wf-co { color:#9aa0a6; font-size:11.5px; }
    .wops-wf .wf-pos { color:#3bb273; font-weight:700; font-variant-numeric:tabular-nums; }
    .wops-wf .wf-neg { color:#e5534b; font-weight:700; font-variant-numeric:tabular-nums; }
    .wops-wf .wf-num { font-variant-numeric:tabular-nums; }
    .wops-wf .wf-dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px; vertical-align:middle; }
    .wops-wf ul { margin:3px 0 0; padding-left:16px; }
    .wops-wf li { margin:1px 0; }
    .wops-wf table { width:100%; border-collapse:collapse; }
    .wops-wf td, .wops-wf th { padding:3px 6px; text-align:left; white-space:nowrap; }
    .wops-wf th { font-size:9.5px; text-transform:uppercase; letter-spacing:.4px; color:rgba(238,240,244,.45); font-weight:600; }
    .wops-wf td.r, .wops-wf th.r { text-align:right; }
    .wops-wf tr.best td { background:rgba(59,178,115,.13); }
    .wops-wf .wf-stats { display:flex; gap:14px; flex-wrap:wrap; margin:2px 0 6px; }
    .wops-wf .wf-stats b { font-size:15px; display:block; font-variant-numeric:tabular-nums; }
    .wops-wf .wf-flag { width:16px; height:12px; object-fit:cover; border-radius:2px; vertical-align:-1px; margin-right:5px; }
    .wops-wf .wf-tool { display:inline-block; padding:0 6px; border:1px solid; border-radius:999px; font-weight:700; font-size:11.5px; font-variant-numeric:tabular-nums; }
    .wops-wf a.wf-co-link { color:#c9a27a; text-decoration:none; border-bottom:1px dotted rgba(201,162,122,.5); }
    .wops-wf a.wf-co-link:hover { color:#e3bf96; }
  `;
  function ensureStyles() {
    if (document.getElementById("wops-wf-css")) return;
    const s = document.createElement("style");
    s.id = "wops-wf-css";
    s.textContent = CSS + INLINE_CSS + DIALOG_CSS;
    document.head.appendChild(s);
  }

  // Tool rarity, as the game rolls it: the tool code's digit (hammer1 … hammer6) or else the bonus
  // range — common 3–6%, uncommon 7–12%, rare 13–20%, epic 21–30%, legendary 31–45%, mythic 46–65%.
  const RARITY_COLORS = ["#9aa0a6", "#3bb273", "#3f8fe0", "#a855f7", "#d4a92a", "#d3453b"];
  const RARITY_LABELS = ["Common", "Uncommon", "Rare", "Epic", "Legendary", "Mythic"];
  function toolTier(tool, pct) {
    const m = tool && typeof tool.code === "string" && tool.code.match(/(\d)$/);
    if (m) return Math.min(6, Math.max(1, parseInt(m[1], 10)));
    return pct >= 46 ? 6 : pct >= 31 ? 5 : pct >= 21 ? 4 : pct >= 13 ? 3 : pct >= 7 ? 2 : 1;
  }
  function toolPill(tool, pct) {
    const t = toolTier(tool, pct), col = RARITY_COLORS[t - 1];
    return `<span class="wf-tool" style="color:${col};border-color:${col}66;background:${col}1f" title="${RARITY_LABELS[t - 1]} tool">+${esc(pct)}%</span>`;
  }
  function flagImg(e) {
    const c = state.data && state.data.countries && state.data.countries[e && e.nationality];
    return c ? `<img class="wf-flag" src="https://media.warera.io/images/flags/${esc(c.code)}.svg?v=20" alt="" title="${esc(c.name)}">` : "";
  }
  const who = (e) => `${flagImg(e)}<span class="wf-name">${esc(e.name)}</span>`;
  const coLink = (c) => `<a class="wf-co-link" href="/company/${esc(c.id)}" data-nav="/company/${esc(c.id)}">${esc(c.name)}</a>${c.disabled ? ` <span class="wf-muted" title="This company is switched off">(off)</span>` : ""}`;

  function renderTab(root) {
    const d = state.data;
    const parts = [];
    parts.push(`<div class="wf-top"><span class="wf-title">Employee advice</span><span class="wf-spacer"></span>
      <span class="wf-muted">${state.loading ? "loading…" : d ? "updated " + new Date(d.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}</span>
      <button type="button" class="wf-btn" data-act="refresh"${state.loading ? " disabled" : ""}>Refresh</button></div>`);
    if (state.error) parts.push(`<div class="wf-card" style="border-color:rgba(229,83,75,.4)">${esc(state.error)}</div>`);
    if (!d) { root.innerHTML = parts.join("") + (state.loading ? `<div class="wf-muted">Loading your companies…</div>` : ""); return; }
    const a = analyze(d);
    const employees = a.rows.length;
    if (!employees) {
      root.innerHTML = parts.join("") + `<div class="wf-muted">No employees yet. Hire some on the Companies page and come back.</div>`;
      return;
    }
    const totalProfit = a.rows.reduce((s, r) => s + r.profit.profitDay, 0);
    const idle = a.rows.filter((r) => r.profit.idle).length;
    parts.push(`<div class="wf-stats">
      <div><span class="wf-muted">Employees</span><b>${employees}</b></div>
      <div><span class="wf-muted">Profit / day</span><b class="${totalProfit >= 0 ? "wf-pos" : "wf-neg"}">${signed(totalProfit)}</b></div>
      ${idle ? `<div><span class="wf-muted">In switched-off companies</span><b>${idle}</b></div>` : ""}
    </div>`);

    // Tools
    parts.push(`<div class="wf-sec">Tools</div>`);
    if (!a.tools.advice.length && !a.tools.spare.length) parts.push(`<div class="wf-muted">Every tool is with the employee who earns most with it — no swap or free tool would add anything.</div>`);
    else if (a.tools.advice.length) parts.push(`<div class="wf-muted">Checks every tool, free and equipped, for who earns most with it. Taking a tool off an employee puts it back in your inventory, then equip it on the other.</div>`);
    for (const plan of a.tools.advice) parts.push(toolPlanHTML(plan));
    if (a.tools.spare.length) {
      parts.push(`<div class="wf-muted">Free tools nobody gains from right now: ${a.tools.spare.map((t) => toolPill(t, t.skills && t.skills.production)).join(" ")} — keep them for new hires, or scrap them for tool scraps.</div>`);
    }

    // Moves
    parts.push(`<div class="wf-sec">Better arrangement</div>`);
    const sims = state.sims;
    parts.push(`<div class="wf-line"><button type="button" class="wf-btn" data-act="sims"${state.simBusy ? " disabled" : ""}>${state.simBusy ? `Checking… ${sims ? sims.done + "/" + sims.total : ""}` : sims ? "Check again" : "Check moves"}</button>
      <span class="wf-muted">Tries the most promising moves and swaps in the game's own simulator (which includes every coworker trait). Moving costs −10 happiness for 7 days.</span></div>`);
    if (sims && !state.simBusy) {
      if (sims.error) parts.push(`<div class="wf-muted">${esc(sims.error)}</div>`);
      const good = sims.list.filter((s) => score(s) > 0.05);
      if (!sims.error && !good.length) parts.push(`<div class="wf-muted">No move found that earns more — your employees are well placed${sims.total ? ` (${sims.total} options checked)` : ""}.</div>`);
      for (const s of good.slice(0, 6)) parts.push(moveCardHTML(s));
      if (sims.combined && sims.combined.plan.length > 1) {
        const cs = sims.combined;
        parts.push(`<div class="wf-card" style="border-color:rgba(59,178,115,.4)"><div class="wf-line"><span class="wf-name">All ${cs.plan.length} together</span><span class="wf-spacer"></span>
          <span class="${cs.nowDay >= 0 ? "wf-pos" : "wf-neg"}">${signed(cs.nowDay)}/day now</span>${cs.maxed ? `<span class="wf-pos">${signed(cs.maxed.diff)}/day after ${cs.maxed.days} days</span>` : ""}</div></div>`);
      }
      if (good.length) parts.push(`<div class="wf-muted">Drag the employees to their new company on the Companies page; the game shows the same numbers before you save.</div>`);
    }

    // Replace
    parts.push(`<div class="wf-sec">Replace?</div>`);
    if (!a.fire.length) parts.push(`<div class="wf-muted">Everyone earns at least about as much as a typical new hire would.</div>`);
    for (const f of a.fire) {
      parts.push(`<div class="wf-card"><div class="wf-line">${who(f.employee)}<span class="wf-co">${coLink(f.company)} · ${f.days} days left</span><span class="wf-spacer"></span>
        <span class="${f.profitDay >= 0 ? "wf-pos" : "wf-neg"}">${signed(f.profitDay)}/day</span></div>
        <div class="wf-muted">${f.verdict === "fire" ? "Loses money every day and can't be trained any more." : "Earns well below a typical new hire here"} — an average best-of-3 hire would make about ${fmt(f.benchDay)}/day over their working life (training included). Hiring costs 10 energy and you can't hire for 12 hours after firing.${f.support.length ? ` Note: ${f.support.map(W.traitName).join(", ")} helps their coworkers.` : ""}</div></div>`);
    }

    parts.push(`<div class="wf-sec">Training &amp; hiring</div>
      <div class="wf-muted">Open the Train or Recruit dialog in the game: WarEra Ops marks the best card or candidate right there, with what it's worth over the employee's working life.</div>`);
    root.innerHTML = parts.join("");
  }
  // One card per chain of tools changing hands: a free tool to someone, a swap, A's tool to B, ….
  function toolPlanHTML(plan) {
    const lines = [];
    const sameId = (x, y) => x && y && String(x._id) === String(y._id);
    for (const s of plan.steps) {
      const e = s.employee;
      const passedOn = s.fromTool && plan.steps.some((o) => o.source && o.source !== "inventory" && sameId(o.source.employee, e));
      const instead = s.fromTool ? ` instead of their ${toolPill(s.fromTool, s.fromPct)} one${passedOn ? "" : ` <span class="wf-muted">(it goes back to your inventory)</span>`}` : "";
      const handy = !s.fromTool && s.toTool && W.hasTrait(e, "handy") ? ` <span class="wf-muted">(Handy: +40% extra)</span>` : "";
      let what;
      if (s.source === "inventory") what = `Give ${who(e)} your free ${toolPill(s.toTool, s.toPct)} tool${instead}${handy}`;
      else if (s.source) {
        const off = s.source.company && s.source.company.disabled ? ` <span class="wf-muted">(their company is switched off)</span>` : "";
        what = `Give ${who(e)} the ${toolPill(s.toTool, s.toPct)} tool from ${who(s.source.employee)}${off}${instead}${handy}`;
      } else if (W.hasTrait(e, "improviser")) what = `Take the ${toolPill(s.fromTool, s.fromPct)} tool off ${who(e)} <span class="wf-muted">(Improviser: +${W.C.improviserPercent}% without one)</span>`;
      else if (s.gainDay < -0.005) what = `${who(e)} goes without a tool`;
      else continue; // gives away a tool they earn nothing with (switched-off company) — said on the receiver's line
      const g = plan.steps.length > 1 ? `<span class="wf-muted wf-num">${signed(s.gainDay)}</span>` : "";
      lines.push(`<div class="wf-line"><span>${what}</span><span class="wf-co">${coLink(s.company)}</span><span class="wf-spacer"></span>${g}</div>`);
    }
    const head = plan.steps.length > 1
      ? `<div class="wf-line"><span class="wf-name">${plan.steps.length === 2 && plan.steps.every((s) => s.source && s.source !== "inventory") ? "Swap tools" : "Pass tools on"}</span><span class="wf-spacer"></span><span class="wf-pos">${signed(plan.gainDay)}/day together</span></div>`
      : "";
    if (plan.steps.length === 1 && lines.length) lines[0] = lines[0].replace(/<\/div>$/, `<span class="wf-pos">${signed(plan.gainDay)}/day</span></div>`);
    return `<div class="wf-card">${head}${lines.join("")}</div>`;
  }
  function moveCardHTML(s) {
    const desc = s.cand.people.map((p) => `${who(p.e)} <span class="wf-muted">${coLink(p.from)} →</span> ${coLink(p.to)}`).join(" <span class='wf-muted'>and</span> ");
    const kind = s.cand.kind || (s.cand.moves.length > 1 ? "Swap" : "Move");
    return `<div class="wf-card"><div class="wf-line"><span>${kind} ${desc}</span><span class="wf-spacer"></span>
      <span class="${s.nowDay >= 0 ? "wf-pos" : "wf-neg"}">${signed(s.nowDay)}/day now</span>
      ${s.maxed ? `<span class="${s.maxed.diff >= 0 ? "wf-pos" : "wf-neg"}">${signed(s.maxed.diff)}/day after ${s.maxed.days} days</span>` : ""}</div>
      ${s.cand.reason ? `<div class="wf-muted">${esc(s.cand.reason)}</div>` : ""}</div>`;
  }

  // In-app navigation (no page reload) through the MAIN-world helper the damage tracker installs —
  // same channel the loot sniper uses. On a phone the window gets out of the way afterwards.
  function navigate(path) {
    if (location.pathname !== path) window.postMessage({ __wdl: "warera-dmg-lines", kind: "navigateTo", path }, window.location.origin);
    if (opsWindow.isCompact && opsWindow.isCompact() && opsWindow.minimize) opsWindow.minimize();
  }

  let tabRoot = null;
  function mountTab(el) {
    ensureStyles();
    tabRoot = document.createElement("div");
    tabRoot.className = "wops-wf";
    el.appendChild(tabRoot);
    tabRoot.addEventListener("click", (ev) => {
      const link = ev.target.closest("a[data-nav]");
      if (link) {
        if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button !== 0) return; // let the browser open a new tab
        ev.preventDefault();
        navigate(link.dataset.nav);
        return;
      }
      const b = ev.target.closest("[data-act]");
      if (!b) return;
      const act = b.dataset.act;
      if (act === "refresh") { load(true); return; }
      if (state.data && act === "sims") runSims();
    });
    renderTab(tabRoot);
  }
  listeners.add(() => { if (tabRoot && tabRoot.isConnected) renderTab(tabRoot); });
  // Run the arrangement check once by itself, the first time the tab is open with data loaded
  // (~11 simulator calls, a quarter second apart). "Check again" repeats it on demand.
  let autoSimsDone = false;
  function maybeAutoSims() {
    if (autoSimsDone || !state.data || state.simBusy || state.sims) return;
    if (!tabRoot || !tabRoot.isConnected || !opsWindow.isTabShown(TAB_ID)) return;
    autoSimsDone = true;
    setTimeout(runSims, 0);
  }
  listeners.add(maybeAutoSims);

  opsWindow.registerTab({
    id: TAB_ID,
    title: "Employee",
    gated: false, // needs only a WarEra login (the game's own cookie), not the Discord login
    mount(el) { mountTab(el); },
    unmount() { tabRoot = null; },
    onShow() { load(false); maybeAutoSims(); },
    onHide() {},
  });

  // ── Companies page: badges + summary bar ──────────────────────────────────────────────────────
  let inlineEnabled = true, featureActive = false, observer = null, pathTimer = null, applyTimer = null, refreshTimer = null;
  const onCompaniesPage = () => location.pathname === "/companies";

  // The employee rows: each <li> sits inside its company card, which links to /company/<id>; the row
  // shows the first name (after the flag) and the age.
  function companyIdOf(li) {
    let el = li.parentElement;
    for (let i = 0; el && i < 14; i++, el = el.parentElement) {
      const a = el.querySelector('a[href^="/company/"]');
      if (a) { const m = a.getAttribute("href").match(/^\/company\/([a-f0-9]{24})/i); return m ? m[1] : null; }
    }
    return null;
  }
  function rowIdentity(li) {
    const flag = li.querySelector('img[alt$=" flag"]');
    if (!flag) return null;
    let el = flag.parentElement;
    for (let i = 0; el && el !== li && i < 8; i++, el = el.parentElement) {
      const textNode = Array.from(el.childNodes).find((n) => n.nodeType === 3 && n.textContent.trim());
      if (textNode) {
        const ageEl = Array.from(el.children).find((c) => /^\s*\d{1,3}\s*$/.test(c.textContent));
        return { first: textNode.textContent.trim(), age: ageEl ? parseInt(ageEl.textContent, 10) : null };
      }
    }
    return null;
  }
  function applyInline() {
    if (!featureActive || !inlineEnabled || !onCompaniesPage() || !state.data) { removeInline(); return; }
    const a = analyze(state.data);
    const byCompany = new Map();
    for (const r of a.rows) (byCompany.get(r.c.id) || byCompany.set(r.c.id, []).get(r.c.id)).push(r);
    const toolFor = new Map();
    for (const plan of a.tools.advice) for (const s of plan.steps) toolFor.set(String(s.employee._id), { step: s, plan });
    const seen = new Set();
    for (const li of document.querySelectorAll("li")) {
      if (li.closest("#warera-ops-window")) continue;
      const cid = companyIdOf(li);
      const rows = cid && byCompany.get(cid);
      if (!rows) continue;
      const who = rowIdentity(li);
      if (!who) continue;
      const matches = rows.filter((r) => firstName(r.e.name) === who.first && (who.age == null || r.e.age === who.age));
      const r = matches.length === 1 ? matches[0] : rows.find((x) => firstName(x.e.name) === who.first);
      if (!r) continue;
      seen.add(li);
      const html = badgesHTML(r, toolFor.get(String(r.e._id)));
      let box = li.querySelector(":scope > .wops-wf-badges");
      if (!box) { box = document.createElement("div"); box.className = "wops-wf-badges"; li.appendChild(box); }
      if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
    }
    for (const box of document.querySelectorAll(".wops-wf-badges")) if (!seen.has(box.parentElement)) box.remove();
    applyBar(a);
  }
  function badgesHTML(r, tool) {
    const out = [];
    const days = W.workingDaysLeft(r.e);
    out.push(`<span class="${days <= 3 ? "warn" : ""}" title="Days until retirement (age 65; employees age 1 year per day)">${days}d left</span>`);
    const ws = r.warnings.filter((w) => w.level !== "info" && !GAME_SHOWS.has(w.code)).sort((x, y) => LEVEL_ORDER[x.level] - LEVEL_ORDER[y.level]);
    const top = ws.filter((w) => w.code !== "retire").slice(0, 2);
    const short = { loss: "Loses money", quit: "May quit", "quit-soon": "Unhappy", "tool-broken": "Tool broken", "tool-worn": "Tool worn",
      "improviser-tool": "Remove tool", loner: "Work alone", machines: "Work alone", sociable: "Lonely", anchor: "Unhappy" };
    for (const w of top) out.push(`<span class="${w.level}" title="${esc(w.text)}">${esc(short[w.code] || w.code)}</span>`);
    if (tool) {
      const s = tool.step, together = tool.plan.steps.length > 1 ? ` — ${signed(tool.plan.gainDay)}/day for the whole swap` : "";
      if (s.toTool && s.gainDay > 0) {
        const from = s.source && s.source !== "inventory" ? `the +${s.toPct}% tool from ${s.source.employee.name}` : `your free +${s.toPct}% tool`;
        out.push(`<span class="good" title="${esc(`Give them ${from} (${signed(s.gainDay)}/day)${together}. See the Employee tab.`)}">Tool ${signed(s.gainDay)}</span>`);
      } else if (!s.toTool && W.hasTrait(r.e, "improviser")) {
        if (top.some((w) => w.code === "improviser-tool")) return out.join(""); // already says "Remove tool"
        out.push(`<span class="good" title="${esc(`Improviser: take their tool off (${signed(s.gainDay)}/day)`)}">Remove tool</span>`);
      } else {
        const to = tool.plan.steps.find((o) => o.source && o.source !== "inventory" && String(o.source.employee._id) === String(r.e._id));
        if (to) out.push(`<span title="${esc(`Their +${s.fromPct}% tool earns more with ${to.employee.name}${together}. See the Employee tab.`)}">Tool → ${esc(firstName(to.employee.name))}</span>`);
      }
    }
    return out.join("");
  }
  function applyBar(a) {
    const anchor = document.getElementById("produce-all-button");
    let bar = document.getElementById("wops-wf-bar");
    if (!anchor) { if (bar) bar.remove(); return; }
    const counts = { bad: 0, warn: 0 };
    for (const r of a.rows) for (const w of r.warnings) if (w.level in counts) counts[w.level]++;
    const bits = [];
    if (counts.bad) bits.push(`<b style="color:#f08a84">${counts.bad} problem${counts.bad === 1 ? "" : "s"}</b>`);
    if (counts.warn) bits.push(`<b style="color:#f0c06a">${counts.warn} warning${counts.warn === 1 ? "" : "s"}</b>`);
    if (a.tools.advice.length) {
      const g = a.tools.advice.reduce((s, p) => s + p.gainDay, 0);
      bits.push(`<b style="color:#6fd19c">${a.tools.advice.length} tool tip${a.tools.advice.length === 1 ? "" : "s"} (${signed(g)}/day)</b>`);
    }
    if (a.fire.length) bits.push(`${a.fire.length} to replace`);
    const html = `<span>WarEra Ops employee advice:</span> ${bits.length ? bits.join(" · ") : "all good"} <span style="opacity:.7">— open</span>`;
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "wops-wf-bar";
      bar.className = "wops-wf-bar";
      bar.addEventListener("click", () => opsWindow.showTab(TAB_ID));
    }
    const host = anchor.parentElement && anchor.parentElement.parentElement;
    if (host && bar.parentElement !== host.parentElement) host.insertAdjacentElement("afterend", bar);
    if (bar.dataset.html !== html) { bar.innerHTML = html; bar.dataset.html = html; }
  }
  function removeInline() {
    document.querySelectorAll(".wops-wf-badges").forEach((b) => b.remove());
    const bar = document.getElementById("wops-wf-bar");
    if (bar) bar.remove();
  }
  function scheduleApply() {
    if (applyTimer) return;
    applyTimer = setTimeout(() => { applyTimer = null; applyInline(); }, 250);
  }
  function startPage() {
    ensureStyles();
    load(false).then(scheduleApply);
    if (!observer) {
      observer = new MutationObserver((muts) => {
        // Ignore our own badge/bar changes, react to the game's.
        if (muts.every((m) => m.target.closest && (m.target.closest(".wops-wf-badges") || m.target.closest("#wops-wf-bar")))) return;
        scheduleApply();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    if (!refreshTimer) refreshTimer = setInterval(() => { if (!document.hidden) load(true); }, 2 * 60 * 1000);
  }
  function stopPage() {
    if (observer) { observer.disconnect(); observer = null; }
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    removeInline();
  }
  let lastPath = null;
  function checkPath() {
    if (featureActive && inlineEnabled) startDialogs(); else stopDialogs();
    const on = featureActive && inlineEnabled && onCompaniesPage();
    if (location.pathname !== lastPath || (on !== !!observer)) {
      lastPath = location.pathname;
      if (on) startPage(); else stopPage();
    }
  }
  listeners.add(() => { if (observer) scheduleApply(); });

  browser.storage.local.get(INLINE_KEY).then((v) => { inlineEnabled = v[INLINE_KEY] !== false; checkPath(); });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && INLINE_KEY in changes) { inlineEnabled = changes[INLINE_KEY].newValue !== false; checkPath(); }
  });
  WO.registerFeature({
    name: "workforceInline",
    activate() { featureActive = true; if (!pathTimer) pathTimer = setInterval(checkPath, 1000); checkPath(); },
    deactivate() { featureActive = false; if (pathTimer) { clearInterval(pathTimer); pathTimer = null; } stopPage(); lastPath = null; },
  });
})();
