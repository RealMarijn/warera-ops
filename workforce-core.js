// Employee ("workforce") advice: the maths, kept free of DOM/network code so it can be tested on its
// own. workforce.js fetches the data and draws the UI; everything here works on plain API objects.
//
// Formulas, checked against WarEra's own numbers (46 employees from employee.getCompanyRosters):
//   output / hour = production points / 4 × (1 + production bonus % / 100)
//     production points = breakdown.production.total (own stat + flat trait bonuses like Specialist +3)
//   wage / hour   = wageExpectation × (Greedy 1.2 | Modest 0.85 | 1) × base.production / 4 × global PP value
//     (flat trait bonuses raise output but NOT the wage; trained production points raise both)
//   profit / day  = output/hour × 24 × PP value of the company's item − wage/hour × 24
// The game constants below are copied from WarEra's client code (employee config) — they can change
// with a game update, so anything the server reports directly (estimate, retireInDays, quitChance,
// breakdowns) is preferred over recomputing it.
(function (root) {
  const WO = (root.WarEraOps = root.WarEraOps || {});

  const C = {
    outputDivisor: 4,
    ppFallback: 0.1,
    retirementAge: 65,
    specMaxPercent: 20,
    moveHappinessPenalty: 10, // happiness, for movePenaltyDays after a move (1 happiness = 1% production)
    movePenaltyDays: 7,
    happinessNeutral: 50,
    quitThreshold: 30,
    flightRiskQuit: 50,
    responsibilityHappiness: 3, // happiness per responsibility point
    handyPercent: 40,
    improviserPercent: 25,
    toolWarnState: 15, // tool state (of 100) below which we warn it's nearly worn out
    toolboxChancePerLuck: 0.001, // per hour, per luck point
    hireLockHours: 12,
    candidateWeights: { 1: 55, 2: 25, 3: 13, 4: 5, 5: 2 }, // common … legendary
    candidateStatPoints: { 1: [5, 6], 2: [7, 8], 3: [10, 11], 4: [13, 14], 5: [16, 17] },
    candidatePotential: { 1: [5, 8], 2: [5, 9], 3: [5, 9], 4: [6, 9], 5: [6, 10] },
    managementWeightShift: { 2: 1, 3: 0.6, 4: 0.3, 5: 0.1 }, // per management level, taken from common
    startAge: [18, 45],
    wageExpectation: [0.7, 1.3],
  };

  // Company-level bonus sources (same for everyone in a company) vs. employee-level ones.
  const COMPANY_BONUS_SOURCES = new Set(["management", "manager", "coreRegion", "region", "hq", "headquarters", "engine"]);
  // Traits that help coworkers — never suggest firing these on profit alone.
  const SUPPORT_TRAITS = new Set(["comic", "mentor", "foreman", "trainer", "luckyCharm", "recruiter"]);
  // Traits whose effect depends on who else works in the company — the local move estimate can't see
  // these, so moves involving them are always double-checked with the game's simulator.
  const SOCIAL_TRAITS = new Set(["loner", "sociable", "comic", "mentor", "foreman", "nationalist", "cosmopolitan",
    "rival", "primaDonna", "oldFriends", "sweethearts", "girlPower", "bandOfBrothers", "xenophobe", "bully",
    "envious", "nemesis", "manHater", "misandrist", "misogynist", "talksToMachines", "luckyCharm", "jinx", "trainer"]);

  const TRAIT_NAMES = {
    handy: "Handy", improviser: "Improviser", comic: "Comic", mentor: "Mentor", foreman: "Foreman",
    nationalist: "Nationalist", cosmopolitan: "Cosmopolitan", loner: "Loner", sociable: "Sociable", rival: "Rival",
    primaDonna: "Prima Donna", oldFriends: "Old Friends", sweethearts: "Sweethearts", girlPower: "Girl Power",
    bandOfBrothers: "Band of Brothers", xenophobe: "Xenophobe", bully: "Bully", envious: "Envious", nemesis: "Nemesis",
    manHater: "Misandrist", misandrist: "Misandrist", misogynist: "Misogynist", quickStudy: "Quick Study",
    stockpiler: "Stockpiler", talksToMachines: "Talks to Machines", specialist: "Specialist", craftsman: "Craftsman",
    laborer: "Laborer", claustrophobe: "Claustrophobe", veteran: "Veteran", diamondInTheRough: "Diamond in the Rough",
    lateBloomer: "Late Bloomer", earlyBloomer: "Early Bloomer", creatureOfHabit: "Creature of Habit", burnout: "Burnout",
    wornOut: "Worn Out", patriot: "Patriot", expat: "Expat", homesick: "Homesick", statist: "Statist", taxShy: "Tax-shy",
    modest: "Modest", greedy: "Greedy", climber: "Climber", loyal: "Loyal", anchor: "Anchor", flightRisk: "Flight Risk",
    salvager: "Salvager", luckyCharm: "Lucky Charm", scavenger: "Scavenger", gambler: "Gambler", jinx: "Jinx",
    recruiter: "Recruiter", trainer: "Trainer",
  };
  const traitName = (code) => TRAIT_NAMES[code] || code;
  // Rough production cost of a bad trait, in "% of output" — only used to weigh "Cut corners" and
  // "Rehab" training cards. Effects that depend on coworkers use a typical 2-coworker company.
  const BAD_TRAIT_PERCENT = {
    xenophobe: 8, bully: 6, envious: 7, nemesis: 15, manHater: 15, misandrist: 15, misogynist: 15,
    claustrophobe: 10, creatureOfHabit: 2, burnout: 8, wornOut: 6, homesick: 8, taxShy: 12, greedy: 10,
    climber: 5, flightRisk: 5, jinx: 3,
  };

  const RARITY_NAMES = ["", "Common", "Uncommon", "Rare", "Epic", "Legendary"];
  const RARITY_BY_NAME = { common: 1, uncommon: 2, rare: 3, epic: 4, legendary: 5 };

  // ── small helpers ─────────────────────────────────────────────────────────────────────────────
  const num = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const hasTrait = (e, code) => Array.isArray(e && e.traits) && e.traits.some((t) => t && t.code === code);
  const traitCodes = (e) => (Array.isArray(e && e.traits) ? e.traits.map((t) => t && t.code).filter(Boolean) : []);
  const idOf = (x) => (x == null ? "" : String(x._id != null ? x._id : x));
  function ppFor(pp, item) {
    const v = pp && pp.byItem && pp.byItem[item];
    return typeof v === "number" ? v : num(pp && pp.global, C.ppFallback);
  }
  function seededRng(seed) {
    let s = seed >>> 0 || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }
  const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

  // ── per-employee numbers ──────────────────────────────────────────────────────────────────────
  function prodPoints(e) {
    const t = e && e.breakdown && e.breakdown.production && e.breakdown.production.total;
    return num(t, num(e && e.base && e.base.production));
  }
  function bonusPercent(e) { return num(e && e.productionBonus && e.productionBonus.total); }
  function wageMarkup(e) { return hasTrait(e, "greedy") ? 1.2 : hasTrait(e, "modest") ? 0.85 : 1; }
  function itemOf(e, company) {
    return (e && e.estimate && e.estimate.itemCode) || (company && company.hourly && company.hourly.itemCode) || null;
  }
  function trainingsLeft(e) { return Math.max(0, num(e && e.potentialMax) - num(e && e.potential)); }
  function sameUtcDay(iso, now) {
    if (!iso) return false;
    const d = new Date(iso);
    return d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth() && d.getUTCDate() === now.getUTCDate();
  }
  function trainingsLeftToday(e, now) {
    const perDay = num(e && e.trainingsPerDay, 1);
    const today = sameUtcDay(e && e.lastTrainedAt, now) ? num(e && e.trainingsToday) : 0;
    return Math.max(0, perDay - today);
  }
  function workingDaysLeft(e) {
    if (typeof (e && e.retireInDays) === "number") return Math.max(0, e.retireInDays);
    return Math.max(0, C.retirementAge - num(e && e.age, C.retirementAge));
  }
  // Profit of one employee as things stand: { outDay (PP), valueDay, wageDay, profitDay, idle }.
  function employeeProfit(e, company, pp) {
    const item = itemOf(e, company);
    const disabled = !!(e && e.companyDisabled) || !!(company && company.disabled);
    const outH = num(e && e.estimate && e.estimate.production);
    const wageH = num(e && e.estimate && e.estimate.wage, num(e && e.wage));
    const valueDay = outH * 24 * ppFor(pp, item);
    // A disabled company produces nothing and (per its hourly.wageCost of 0) pays nothing either.
    const wageDay = disabled ? 0 : wageH * 24;
    return { item, outDay: outH * 24, valueDay, wageDay, profitDay: valueDay - wageDay, idle: disabled };
  }
  // Extra coins per day from one more production point (output AND wage go up; flat trait points
  // aside, training a production point raises the wage too).
  function valuePerProdPointDay(e, company, pp) {
    const item = itemOf(e, company);
    const out = (24 / C.outputDivisor) * ppFor(pp, item) * (1 + bonusPercent(e) / 100);
    const wage = (24 / C.outputDivisor) * num(e && e.wageExpectation, 1) * wageMarkup(e) * num(pp && pp.global, C.ppFallback);
    return out - wage;
  }

  // ── warnings for one employee ─────────────────────────────────────────────────────────────────
  // ctx: { company, coworkers (other employees in the same company), pp, now }
  // → [{ level: "bad"|"warn"|"info"|"good", code, text }]
  function employeeWarnings(e, ctx) {
    const out = [];
    const add = (level, code, text) => out.push({ level, code, text });
    const now = ctx.now || new Date();
    const coworkers = ctx.coworkers || [];
    const p = employeeProfit(e, ctx.company, ctx.pp);
    const days = workingDaysLeft(e);
    const hb = e.happinessBreakdown || {};
    const happiness = num(hb.value, NaN);
    const quitAt = hasTrait(e, "flightRisk") ? C.flightRiskQuit : C.quitThreshold;

    if (p.idle) add("info", "idle", "Company is switched off — no production and no wages.");
    else if (p.profitDay < 0) add("bad", "loss", `Loses ${(-p.profitDay).toFixed(2)} per day (wage is higher than what they produce).`);

    if (num(hb.quitChance) > 0) add("bad", "quit", `May quit: happiness ${happiness.toFixed(0)} is below ${quitAt}.`);
    else if (!hasTrait(e, "anchor") && Number.isFinite(happiness) && happiness < quitAt + 8)
      add("warn", "quit-soon", `Happiness ${happiness.toFixed(0)} is close to ${quitAt}, where they may quit.`);
    if (hasTrait(e, "anchor") && Number.isFinite(happiness) && happiness < C.quitThreshold)
      add("warn", "anchor", "Anchor below 30 happiness: production −50%.");

    if (days <= 3) add("warn", "retire", days === 0 ? "Retires any day now." : `Retires in ${days} day${days === 1 ? "" : "s"}.`);

    const ts = e.toolStatus, tool = e.toolItem;
    if (e.tool && ts && (ts.isBroken || ts.isUsable === false)) add("bad", "tool-broken", "Tool is broken — it gives no bonus. Give them another one.");
    else if (tool && typeof tool.state === "number" && tool.state < C.toolWarnState)
      add("warn", "tool-worn", `Tool almost worn out (${tool.state.toFixed(0)}/${num(tool.maxState, 100)}).`);
    if (!e.tool && hasTrait(e, "handy")) add("info", "handy-no-tool", "Handy: +40% production as soon as they hold any tool.");
    if (e.tool && hasTrait(e, "improviser") && num(ts && ts.bonusPercent) < C.improviserPercent)
      add("warn", "improviser-tool", `Improviser gets +25% without a tool; this tool only gives +${num(ts && ts.bonusPercent)}%. Take it off.`);

    const left = trainingsLeft(e);
    if (e.pendingTraining) add("good", "hand", "A training hand is waiting — see the Workforce tab for the best card.");
    else if (left > 0 && trainingsLeftToday(e, now) > 0) add("good", "train", `Can be trained today (${left} session${left === 1 ? "" : "s"} left).`);

    const alone = coworkers.length === 0;
    if (!alone && hasTrait(e, "loner")) add("warn", "loner", "Loner: +100% production and +5 happiness when working alone.");
    if (!alone && hasTrait(e, "talksToMachines")) {
      const x = engineExtraDay(ctx.company, ctx.pp);
      if (x >= 0.5) add("warn", "machines", `Talks to Machines: if they worked here alone, the automated engine (level ${num(ctx.company.engineLevel)}) would make double — about +${x.toFixed(2)}/day. See the Employee tab for a move.`);
      else add("info", "machines", "Talks to Machines doubles the company's automated engine, but only when they work alone.");
    }
    if (alone && hasTrait(e, "sociable")) add("warn", "sociable", "Sociable: −10 happiness while working alone, +25% per coworker.");
    if (alone && hasTrait(e, "luckyCharm")) add("info", "charm", "Lucky Charm only helps coworkers — they work alone.");
    if (alone && hasTrait(e, "trainer")) add("info", "trainer", "Trainer gives coworkers extra training sessions — they work alone.");
    const age = num(e.age, 0);
    if (hasTrait(e, "earlyBloomer") && age < 40 && 40 - age <= 5) add("info", "early", `Early Bloomer bonus starts dropping in ${40 - age} days (age 40).`);
    if (hasTrait(e, "wornOut") && age >= 45) {
      const next = Math.max(50, Math.ceil((age + 1) / 10) * 10);
      if (next <= 70 && next - age <= 5) add("info", "worn", `Worn Out: −2 production at age ${next} (in ${next - age} days).`);
    }
    if (hasTrait(e, "climber")) add("info", "climber", "Climber: their pay multiplier rises by 0.02 every week.");
    return out;
  }

  // ── company context helpers ───────────────────────────────────────────────────────────────────
  // companies: [{ id, name, disabled, cap, itemCode, employees: [...] }]
  function companyBonusOf(company, fallbackEmployee) {
    const src = (company.employees && company.employees[0]) || fallbackEmployee;
    if (!src || !src.productionBonus || !Array.isArray(src.productionBonus.contributions)) return 0;
    return src.productionBonus.contributions
      .filter((c) => COMPANY_BONUS_SOURCES.has(c.source))
      .reduce((s, c) => s + num(c.percent), 0);
  }
  const specPercent = (e, item) => Math.min(C.specMaxPercent, num(e && e.specializations && e.specializations[item]));
  function itemOfEmployee(e) { return e && e.estimate && e.estimate.itemCode; }

  // ── tools ─────────────────────────────────────────────────────────────────────────────────────
  // Every usable tool — the free ones in the inventory AND the ones employees hold — is re-assigned
  // to whoever earns most with it (an exact max-weight assignment, Hungarian method). Each change of
  // tool (every take-off and every equip) costs a penalty, so small gains don't turn into long
  // reshuffles and near-ties change nothing. The result is
  // grouped into plans: one per chain of tools changing hands (a swap; A's tool to B and B's to C;
  // or simply a free tool to someone), with the net gain of the whole chain.
  // freeTools: tool.getMine().free → [{ _id, code, skills: { production }, state, maxState }]
  // → { advice: [{ steps: [{ employee, company, fromTool, fromPct, toTool, toPct, source, gainDay }], gainDay }], spare }
  //   step.source: null (tool taken off, back to the inventory), "inventory", or { employee, company } it comes from.
  const TOOL_ACTION_PENALTY = 0.12; // per take-off or equip, in coins/day of gain it must at least bring
  function hungarianMax(w) {
    // w: square weight matrix; returns col index per row, maximising the total.
    const n = w.length, INF = 1e18;
    const u = new Array(n + 1).fill(0), v = new Array(n + 1).fill(0), p = new Array(n + 1).fill(0), way = new Array(n + 1).fill(0);
    for (let i = 1; i <= n; i++) {
      p[0] = i;
      let j0 = 0;
      const minv = new Array(n + 1).fill(INF), used = new Array(n + 1).fill(false);
      do {
        used[j0] = true;
        const i0 = p[j0];
        let delta = INF, j1 = 0;
        for (let j = 1; j <= n; j++) {
          if (used[j]) continue;
          const cur = -w[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (let j = 0; j <= n; j++) {
          if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
    }
    const ans = new Array(n);
    for (let j = 1; j <= n; j++) if (p[j]) ans[p[j] - 1] = j - 1;
    return ans;
  }
  const usableTool = (t) => t && t.skills && num(t.skills.production) > 0 && !(typeof t.state === "number" && t.state <= 0);
  function toolAdvice(companies, freeTools, pp) {
    const tools = []; // { tool, pct, holder: person|null }
    for (const t of freeTools || []) if (usableTool(t)) tools.push({ tool: t, pct: num(t.skills.production), holder: null });
    const people = [];
    for (const c of companies) {
      for (const e of c.employees) {
        // coins/day per production-bonus percent; 0 in a switched-off company (so their tool is free to take)
        const p = { e, c, cur: null, perPct: c.disabled ? 0 : (prodPoints(e) / C.outputDivisor) / 100 * 24 * ppFor(pp, itemOfEmployee(e) || c.itemCode) };
        const ok = e.tool && !(e.toolStatus && (e.toolStatus.isBroken || e.toolStatus.isUsable === false));
        if (ok) {
          const pct = num(e.toolItem && e.toolItem.skills && e.toolItem.skills.production, num(e.toolStatus && e.toolStatus.bonusPercent));
          if (pct > 0) { p.cur = { tool: e.toolItem || { _id: e.tool }, pct, holder: p }; tools.push(p.cur); }
        }
        people.push(p);
      }
    }
    if (!people.length) return { advice: [], spare: tools.map((t) => t.tool) };
    const eff = (p, pct) => (pct > 0 ? pct + (hasTrait(p.e, "handy") ? C.handyPercent : 0) : hasTrait(p.e, "improviser") ? C.improviserPercent : 0);
    const valueOf = (p, t) => p.perPct * eff(p, t ? t.pct : 0);
    // Square matrix: rows = people + one dummy row per tool ("stays in / goes to the inventory");
    // cols = tools + one "no tool" column per person.
    const nP = people.length, nT = tools.length, N = nP + nT;
    const w = [];
    for (let i = 0; i < N; i++) {
      const row = new Array(N).fill(0);
      if (i < nP) {
        const p = people[i];
        for (let j = 0; j < N; j++) {
          const t = j < nT ? tools[j] : null;
          // Clicks it takes: taking their own tool off, and equipping another one.
          const keep = t ? p.cur === t : !p.cur;
          const actions = keep ? 0 : (p.cur ? 1 : 0) + (t ? 1 : 0);
          row[j] = valueOf(p, t) - actions * TOOL_ACTION_PENALTY;
        }
      }
      w.push(row);
    }
    const asg = hungarianMax(w);
    const newTool = new Map(), newHolder = new Map();
    people.forEach((p, i) => { const j = asg[i]; const t = j < nT ? tools[j] : null; newTool.set(p, t); if (t) newHolder.set(t, p); });
    const changed = people.filter((p) => newTool.get(p) !== p.cur);
    // Chains: a person is linked to whoever held the tool they get.
    const parent = new Map(changed.map((p) => [p, p]));
    const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
    for (const p of changed) {
      const t = newTool.get(p);
      if (t && t.holder && parent.has(t.holder)) parent.set(find(p), find(t.holder));
    }
    const groups = new Map();
    for (const p of changed) {
      const t = newTool.get(p);
      const step = { employee: p.e, company: p.c, fromTool: p.cur ? p.cur.tool : null, fromPct: p.cur ? p.cur.pct : 0,
        toTool: t ? t.tool : null, toPct: t ? t.pct : 0,
        source: !t ? null : t.holder ? { employee: t.holder.e, company: t.holder.c } : "inventory",
        gainDay: valueOf(p, t) - valueOf(p, p.cur) };
      const k = find(p);
      (groups.get(k) || groups.set(k, []).get(k)).push(step);
    }
    const advice = [];
    for (const steps of groups.values()) {
      const gainDay = steps.reduce((s, x) => s + x.gainDay, 0);
      if (gainDay < 0.01) continue;
      // Receivers first (biggest gain first); people who only give their tool away last.
      steps.sort((a, b) => (b.toTool ? 1 : 0) - (a.toTool ? 1 : 0) || b.gainDay - a.gainDay);
      advice.push({ steps, gainDay });
    }
    advice.sort((a, b) => b.gainDay - a.gainDay);
    const spare = tools.filter((t) => !t.holder && !newHolder.has(t)).map((t) => t.tool);
    return { advice, spare };
  }

  // ── moves: local estimate, verified later with employee.simulateWorkforce ──────────────────────
  // Steady-state gain per day of moving employee e (company `from`) into company `to`, ignoring
  // coworker traits (the simulator covers those). Also returns the one-off cost of the move
  // (happiness penalty for movePenaltyDays, Creature of Habit −30% for 3 days).
  function moveEstimate(e, from, to, pp) {
    const fromItem = itemOfEmployee(e) || from.itemCode, toItem = to.itemCode;
    const cbFrom = companyBonusOf(from, e), cbTo = companyBonusOf(to, e);
    const personal = bonusPercent(e) - cbFrom - specPercent(e, fromItem);
    const pts = prodPoints(e) / C.outputDivisor;
    const nowValue = from.disabled ? 0 : pts * (1 + bonusPercent(e) / 100) * 24 * ppFor(pp, fromItem);
    const newBonus = personal + cbTo + specPercent(e, toItem);
    const newValue = pts * (1 + newBonus / 100) * 24 * ppFor(pp, toItem);
    const wageDay = num(e.wage) * 24;
    // A switched-off company produces nothing and pays no wages.
    const nowProfit = from.disabled ? 0 : nowValue - wageDay;
    const newProfit = to.disabled ? 0 : newValue - wageDay;
    let oneOff = to.disabled ? 0 : pts * (C.moveHappinessPenalty / 100) * 24 * ppFor(pp, toItem) * C.movePenaltyDays;
    if (hasTrait(e, "creatureOfHabit") && !to.disabled) oneOff += pts * 0.3 * 24 * ppFor(pp, toItem) * 3;
    return { gainDay: newProfit - nowProfit, oneOff, specFrom: specPercent(e, fromItem), specTo: specPercent(e, toItem) };
  }
  // ── Talks to Machines: the automated engine ───────────────────────────────────────────────────
  // Game rules (from its own code): a company's automated engine makes level × 24 production points a
  // day (levels 1–7), times the company's engineMultiplier, plus the company's production bonus
  // (company.getProductionBonus → total), and nothing while the company is switched off.
  // engineMultiplier is 2 when the company's ONLY employee has Talks to Machines, else 1. The roster's
  // and the simulator's production leave the engine out (employee output adds up to the company's
  // total exactly), so the engine's change is added on top of both here.
  // company.engineLevel / company.engineBonus are filled in by workforce.js (company.getById's
  // activeUpgradeLevels.automatedEngine, company.getProductionBonus).
  // Extra value per day the doubling is worth in this company (= one more copy of the engine).
  function engineExtraDay(company, pp) {
    if (!company || company.disabled) return 0;
    const lvl = num(company.engineLevel);
    if (!lvl) return 0;
    const bonus = typeof company.engineBonus === "number" ? company.engineBonus : companyBonusOf(company);
    return lvl * 24 * (1 + bonus / 100) * ppFor(pp, company.itemCode);
  }
  const machinesOn = (list) => list.length === 1 && hasTrait(list[0], "talksToMachines");
  const machinesReason = (e, company, day) =>
    `${String((e && e.name) || "They").split(" ")[0]} ends up working alone in ${company.name || "that company"}, so Talks to Machines doubles its automated engine (level ${num(company.engineLevel)}): about +${day.toFixed(2)}/day.`;
  // Change in engine value per day if these moves ([{ employeeId, companyId }]) were all made.
  function engineDeltaDay(companies, moves, pp) {
    const home = new Map(), lists = new Map();
    for (const c of companies) {
      lists.set(String(c.id), c.employees.slice());
      for (const e of c.employees) home.set(idOf(e), String(c.id));
    }
    for (const m of moves) {
      const id = String(m.employeeId), from = lists.get(home.get(id)), to = lists.get(String(m.companyId));
      if (!from || !to) continue;
      const i = from.findIndex((e) => idOf(e) === id);
      if (i < 0) continue;
      to.push(from.splice(i, 1)[0]);
    }
    let d = 0;
    for (const c of companies) {
      const was = machinesOn(c.employees), now = machinesOn(lists.get(String(c.id)));
      if (was !== now) d += (now ? 1 : -1) * engineExtraDay(c, pp);
    }
    return d;
  }

  const isSocial = (e) => traitCodes(e).some((t) => SOCIAL_TRAITS.has(t));
  const firstName = (n) => String(n || "").split(" ")[0];
  // Candidate moves worth checking with the simulator, best first. Each: { moves: [{employeeId, companyId}],
  // label parts, estGainDay, estOneOff, reason }.
  function moveCandidates(companies, pp, limit = 10) {
    const enabled = companies.filter((c) => !c.disabled);
    const cands = [];
    const free = (c) => num(c.cap, 3) - c.employees.length;
    for (const from of companies) {
      for (const e of from.employees) {
        for (const to of enabled) {
          if (to === from) continue;
          if (free(to) > 0) {
            const est = moveEstimate(e, from, to, pp);
            const moves = [{ employeeId: idOf(e), companyId: to.id }];
            const engineDay = engineDeltaDay(companies, moves, pp);
            let reason = null;
            if (hasTrait(e, "loner") && from.employees.length > 1 && to.employees.length === 0) reason = "Loner works alone there";
            if (hasTrait(e, "sociable") && from.employees.length === 1 && to.employees.length > 0) reason = "Sociable gets coworkers";
            const traitDriven = !!reason;
            const left = from.employees.filter((x) => x !== e);
            if (engineDay > 0 && machinesOn([e]) && to.employees.length === 0) reason = machinesReason(e, to, engineDay);
            else if (engineDay > 0 && machinesOn(left)) reason = machinesReason(left[0], from, engineDay);
            if (from.disabled) reason = "Their company is switched off — here they'd produce (and get paid).";
            cands.push({ moves, people: [{ e, from, to }], estGainDay: est.gainDay + engineDay, estOneOff: est.oneOff, engineDay,
              reason, traitDriven, social: isSocial(e) || to.employees.some(isSocial) || from.employees.some((x) => x !== e && isSocial(x)) });
          }
        }
      }
    }
    // Swaps between two companies (both full or not — a swap never changes headcounts). One of the two
    // may be switched off: then an idle employee comes in to work and the other one waits there
    // (no wage while the company is off) — worth it when the idle one earns more.
    for (let i = 0; i < companies.length; i++) {
      for (let j = i + 1; j < companies.length; j++) {
        const A = companies[i], B = companies[j];
        if (A.disabled && B.disabled) continue;
        const idleSide = A.disabled ? A : B.disabled ? B : null;
        for (const a of A.employees) for (const b of B.employees) {
          const ea = moveEstimate(a, A, B, pp), eb = moveEstimate(b, B, A, pp);
          const idle = idleSide === A ? a : idleSide === B ? b : null, parked = idleSide === A ? b : idleSide === B ? a : null;
          const moves = [{ employeeId: idOf(a), companyId: B.id }, { employeeId: idOf(b), companyId: A.id }];
          const engineDay = engineDeltaDay(companies, moves, pp);
          // A swap keeps headcounts, so the engine only changes when a sole employee is swapped
          // for one with (or without) Talks to Machines.
          const solo = engineDay > 0 ? [[b, A], [a, B]].find(([x, c]) => c.employees.length === 1 && hasTrait(x, "talksToMachines")) : null;
          cands.push({ moves,
            people: [{ e: a, from: A, to: B }, { e: b, from: B, to: A }], estGainDay: ea.gainDay + eb.gainDay + engineDay, estOneOff: ea.oneOff + eb.oneOff, engineDay,
            reason: [idle ? `${firstName(idle.name)} is idle in a switched-off company and earns more than ${firstName(parked.name)}, who waits there instead (no wage while it's off).` : "",
              solo ? machinesReason(solo[0], solo[1], engineDay) : ""].filter(Boolean).join(" ") || null,
            traitDriven: false, social: isSocial(a) || isSocial(b) || A.employees.some(isSocial) || B.employees.some(isSocial) });
        }
      }
    }
    // Talks to Machines with 2+ coworkers: a single move never leaves them alone, so also try moving
    // ALL their coworkers out at once, each to the free spot where they earn most.
    for (const F of enabled) {
      const t = F.employees.find((x) => hasTrait(x, "talksToMachines"));
      const others = t ? F.employees.filter((x) => x !== t) : [];
      if (others.length < 2 || !(engineExtraDay(F, pp) > 0)) continue;
      const room = new Map(enabled.map((c) => [c, free(c)]));
      const people = [];
      let est = 0, oneOff = 0;
      for (const e of others) {
        let best = null;
        for (const to of enabled) {
          if (to === F || !(room.get(to) > 0)) continue;
          const m = moveEstimate(e, F, to, pp);
          if (!best || m.gainDay > best.m.gainDay) best = { to, m };
        }
        if (!best) break;
        room.set(best.to, room.get(best.to) - 1);
        people.push({ e, from: F, to: best.to });
        est += best.m.gainDay; oneOff += best.m.oneOff;
      }
      if (people.length !== others.length) continue;
      const moves = people.map((p) => ({ employeeId: idOf(p.e), companyId: p.to.id }));
      const engineDay = engineDeltaDay(companies, moves, pp);
      cands.push({ moves, people, kind: "Move", estGainDay: est + engineDay, estOneOff: oneOff, engineDay,
        reason: machinesReason(t, F, engineDay), traitDriven: false,
        social: people.some((p) => isSocial(p.e) || p.to.employees.some(isSocial)) || isSocial(t) });
    }
    // Keep: anything with a clear local gain, plus trait-driven moves (only the simulator can value those).
    const picked = cands
      .filter((c) => c.traitDriven || c.estGainDay > 0.05 || (c.social && c.estGainDay > -0.3))
      .sort((a, b) => (b.traitDriven ? 1 : 0) - (a.traitDriven ? 1 : 0) || b.estGainDay - a.estGainDay);
    // Don't spend simulator calls on near-duplicates: at most 2 candidates per employee.
    // Likewise at most 2 single moves into the same company — they compete for the same free spot.
    const perEmp = new Map(), perSlot = new Map(), out = [];
    for (const c of picked) {
      const ids = c.moves.map((m) => m.employeeId);
      if (ids.some((id) => (perEmp.get(id) || 0) >= 2)) continue;
      const slot = c.moves.length === 1 ? c.moves[0].companyId : null;
      if (slot && (perSlot.get(slot) || 0) >= 2) continue;
      if (slot) perSlot.set(slot, (perSlot.get(slot) || 0) + 1);
      ids.forEach((id) => perEmp.set(id, (perEmp.get(id) || 0) + 1));
      out.push(c);
      if (out.length >= limit) break;
    }
    return out;
  }
  // Profit per day from a simulateWorkforce before/after block: Σ production × PP − wages − manager cost.
  function simProfitDay(block, pp) {
    if (!block) return 0;
    let value = 0;
    const by = block.productionByItem;
    if (by && typeof by === "object" && Object.keys(by).length) for (const [item, q] of Object.entries(by)) value += num(q) * ppFor(pp, item);
    else value = num(block.production) * ppFor(pp, block.itemCode);
    return (value - num(block.wageCost) - num(block.managerCost)) * 24;
  }
  function simSummary(sim, pp) {
    if (!sim || !sim.before || !sim.after) return null;
    const now = simProfitDay(sim.after, pp) - simProfitDay(sim.before, pp);
    const maxed = sim.maxed && sim.maxed.before && sim.maxed.after
      ? { diff: simProfitDay(sim.maxed.after, pp) - simProfitDay(sim.maxed.before, pp), days: num(sim.maxed.days) } : null;
    return { nowDay: now, maxed };
  }

  // ── "average new hire" benchmark (best of 3 candidates) ────────────────────────────────────────
  // Monte Carlo over WarEra's candidate rules. companyBonus = the company's management/manager/region
  // bonus; specialization starts at 0 and grows 1%/day, so the first 20 days average +10%.
  function candidateWeights(managementLevel) {
    const w = Object.assign({}, C.candidateWeights);
    let taken = 0;
    for (const [r, shift] of Object.entries(C.managementWeightShift)) { w[r] += shift * managementLevel; taken += shift * managementLevel; }
    w[1] = Math.max(0, w[1] - taken);
    return w;
  }
  function pickWeighted(rng, w) {
    const total = Object.values(w).reduce((s, x) => s + x, 0);
    let r = rng() * total;
    for (const [k, v] of Object.entries(w)) { r -= v; if (r <= 0) return Number(k); }
    return 1;
  }
  function candidateValue(c, company, pp) {
    // c: { production, responsibility, age, wageExpectation, potentialLeft }
    const item = company.itemCode;
    const days = Math.max(0, num(c.workingDays, C.retirementAge - num(c.age, 40)));
    const happinessBonus = Math.min(50, num(c.responsibility) * C.responsibilityHappiness);
    const avgSpec = days > 0 ? Math.min(C.specMaxPercent, days) * (1 - Math.min(C.specMaxPercent, days) / (2 * Math.max(days, 1))) : 0;
    const bonus = num(company.companyBonus) + happinessBonus + avgSpec;
    const pts = num(c.production) / C.outputDivisor;
    const valueDay = pts * (1 + bonus / 100) * 24 * ppFor(pp, item);
    const wageDay = c.wageDay != null ? c.wageDay : num(c.wageExpectation, 1) * pts * num(pp && pp.global, C.ppFallback) * 24;
    const profitDay = valueDay - wageDay;
    // Each training session ≈ +1.3 production on average (drills dominate the deck). One session a
    // day, so session k pays off for the (days − k) days after it.
    const perPoint = (24 / C.outputDivisor) * (ppFor(pp, item) * (1 + bonus / 100) - num(c.wageExpectation, 1) * num(pp && pp.global, C.ppFallback));
    const S = Math.min(num(c.potentialLeft), days);
    const trainGainTotal = 1.3 * perPoint * (S * days - (S * (S + 1)) / 2);
    const total = profitDay * days + trainGainTotal;
    return { profitDay, days, total, avgDay: days > 0 ? total / days : 0 };
  }
  function replacementBenchmark(company, pp, managementLevel = 0, trials = 3000) {
    const rng = seededRng(12345 + String(company.id || "").length);
    const w = candidateWeights(managementLevel);
    let sumDay = 0;
    for (let t = 0; t < trials; t++) {
      let best = null;
      for (let k = 0; k < 3; k++) {
        const tier = pickWeighted(rng, w);
        const [lo, hi] = C.candidateStatPoints[tier];
        const pts = randInt(rng, lo, hi);
        // Split the points over production / luck / responsibility, at least 1 each.
        let p = 1, l = 1, r = 1;
        for (let i = 3; i < pts; i++) { const x = rng(); if (x < 1 / 3) p++; else if (x < 2 / 3) l++; else r++; }
        const [plo, phi] = C.candidatePotential[tier];
        const cand = { production: p, responsibility: r, age: randInt(rng, C.startAge[0], C.startAge[1]),
          wageExpectation: C.wageExpectation[0] + rng() * (C.wageExpectation[1] - C.wageExpectation[0]), potentialLeft: randInt(rng, plo, phi) };
        const v = candidateValue(cand, company, pp);
        if (!best || v.total > best.total) best = v;
      }
      sumDay += best.avgDay;
    }
    // Average profit per day over the hire's working life, training included.
    return { profitDay: sumDay / trials };
  }
  // "Consider replacing" advice: employees earning clearly less than an average best-of-3 new hire.
  function fireAdvice(companies, pp, managementLevel = 0) {
    const out = [];
    for (const c of companies) {
      if (!c.employees.length) continue;
      const bench = replacementBenchmark({ id: c.id, itemCode: c.itemCode, companyBonus: companyBonusOf(c) }, pp, managementLevel);
      for (const e of c.employees) {
        const p = employeeProfit(e, c, pp);
        if (p.idle) continue;
        // Working alone with Talks to Machines: they also keep the automated engine doubled, which a
        // replacement (most likely without the trait) wouldn't.
        const profitDay = p.profitDay + (machinesOn(c.employees) ? engineExtraDay(c, pp) : 0);
        const days = workingDaysLeft(e);
        const support = traitCodes(e).filter((t) => SUPPORT_TRAITS.has(t));
        const left = trainingsLeft(e);
        let verdict = null;
        if (profitDay < 0 && left === 0) verdict = "fire";
        else if (days > 3 && profitDay < bench.profitDay * 0.6 && left === 0) verdict = "replace";
        if (!verdict) continue;
        out.push({ employee: e, company: c, profitDay, benchDay: bench.profitDay, days, support, verdict });
      }
    }
    return out.sort((a, b) => (a.profitDay - a.benchDay) - (b.profitDay - b.benchDay));
  }

  // ── hiring: rank the candidates of employee.getCandidates ──────────────────────────────────────
  // The response shape isn't documented — accept any array of candidate-like objects.
  function extractCandidates(resp) {
    const looks = (o) => o && typeof o === "object" && (o.base || o.age != null || o.stats);
    if (Array.isArray(resp)) return resp.filter(looks);
    if (resp && typeof resp === "object") {
      for (const k of ["candidates", "items", "hand", "offers"]) if (Array.isArray(resp[k])) return resp[k].filter(looks);
      for (const v of Object.values(resp)) if (Array.isArray(v) && v.some(looks)) return v.filter(looks);
    }
    return [];
  }
  function rankCandidates(cands, company, pp) {
    return cands.map((c) => {
      const base = c.base || c.stats || {};
      const production = num(base.production, num(c.production));
      const responsibility = num(base.responsibility, num(c.responsibility));
      const luck = num(base.luck, num(c.luck));
      const potentialLeft = c.potentialMax != null ? num(c.potentialMax) - num(c.potential) : 0;
      const wageDay = c.estimate && typeof c.estimate.wage === "number" ? c.estimate.wage * 24
        : typeof c.wage === "number" ? c.wage * 24 : null;
      const v = candidateValue({ production, responsibility, age: c.age, workingDays: c.retireInDays,
        wageExpectation: num(c.wageExpectation, 1) * wageMarkup(c), potentialLeft, wageDay }, company, pp);
      return { candidate: c, production, responsibility, luck, potentialLeft, ...v };
    }).sort((a, b) => b.total - a.total);
  }

  // ── training: value each card of a dealt hand ─────────────────────────────────────────────────
  // hand: array of { card, rarity, stat?, delta?, trait?/traitCode?, ... } (from employee.previewTraining).
  function extractHand(resp) {
    const looks = (o) => o && typeof o === "object" && typeof o.card === "string";
    if (Array.isArray(resp)) return resp.filter(looks);
    if (resp && typeof resp === "object") {
      for (const k of ["hand", "cards", "offered", "options"]) if (Array.isArray(resp[k])) return resp[k].filter(looks);
      for (const v of Object.values(resp)) {
        if (Array.isArray(v) && v.some(looks)) return v.filter(looks);
        if (v && typeof v === "object") { const inner = extractHand(v); if (inner.length) return inner; }
      }
    }
    return [];
  }
  function statValueDay(e, company, pp, stat) {
    if (stat === "production") return valuePerProdPointDay(e, company, pp);
    if (stat === "responsibility") {
      const happiness = num(e.happinessBreakdown && e.happinessBreakdown.value, 50);
      if (happiness >= 100) return 0;
      return prodPoints(e) / C.outputDivisor * (C.responsibilityHappiness / 100) * 24 * ppFor(pp, itemOfEmployee(e) || company.itemCode);
    }
    // Luck: +0.1%/hour toolbox chance per point. A toolbox is worth roughly one tool's bonus on a
    // typical employee for a few weeks — call it ~2 coins — so luck is a weak stat money-wise.
    if (stat === "luck") return C.toolboxChancePerLuck * 24 * 2;
    return 0;
  }
  function cardValue(card, e, company, pp) {
    const days = workingDaysLeft(e);
    const left = trainingsLeft(e);
    const stat = card.stat || (card.outcome && Object.keys(card.outcome)[0]);
    const delta = num(card.delta, num(card.gain, 1));
    const perProd = valuePerProdPointDay(e, company, pp);
    const sessionValue = 1.3 * perProd * Math.max(0, days - 1) * 0.5; // one future session, on average
    const statTotal = (s, d) => statValueDay(e, company, pp, s || "production") * d * days;
    const trait = card.trait || card.traitCode || (card.outcome && card.outcome.trait);
    const badPct = (code) => num(BAD_TRAIT_PERCENT[code], 4);
    const pctValue = (pct) => prodPoints(e) / C.outputDivisor * (pct / 100) * 24 * ppFor(pp, itemOfEmployee(e) || company.itemCode) * days;
    const wageCut = (drop) => drop * wageMarkup(e) * num(e.base && e.base.production) / C.outputDivisor * num(pp && pp.global, C.ppFallback) * 24 * days;
    switch (card.card) {
      case "drill": return { value: statTotal(stat, delta), why: `+${delta} ${stat || "stat"}` };
      case "cram": return { value: statTotal(stat, 3) - sessionValue, why: `+3 ${stat || "stat"}, costs one future session` };
      case "longShot": {
        // The card prints its own odds (read by workforce.js); otherwise ~30% + 1% per luck point, max 40%.
        const chance = typeof card.chance === "number" ? card.chance : Math.min(0.4, 0.3 + 0.01 * num(e.base && e.base.luck));
        const gain = card.delta != null ? delta : 3;
        return { value: chance * statTotal(stat, gain), why: `${Math.round(chance * 100)}% chance of +${gain} ${stat || "stat"}` };
      }
      case "healthKick": return { value: Math.max(0, employeeProfit(e, company, pp).profitDay), why: "1 more working day before retirement" };
      case "retrain": {
        const from = card.from || card.fromStat, to = card.to || card.toStat || stat;
        const v = to && from ? statTotal(to, 2) - statTotal(from, 2) : statTotal("production", 2) - statTotal("luck", 2);
        return { value: v, why: `moves 2 points${from && to ? ` from ${from} to ${to}` : ""}` };
      }
      case "negotiation": return { value: wageCut(num(card.drop, delta < 1 ? delta : 0.05)), why: "lower pay multiplier" };
      case "longContract": return { value: wageCut(0.15), why: "−0.15 pay multiplier (can't move/fire for 10 days)" };
      case "secondWind": {
        const usable = Math.max(0, Math.min(delta, days - left - 1));
        return { value: usable * sessionValue, why: `+${delta} training sessions${usable < delta ? ` (only ${usable} usable before retirement)` : ""}` };
      }
      case "cutCorners": return { value: statTotal(stat, 3) - pctValue(badPct(trait)), why: `+3 ${stat || "stat"} but gains ${trait ? traitName(trait) : "a bad trait"}` };
      case "studyBuddy": return { value: statTotal(stat, 1) * 2, why: `+1 ${stat || "stat"} for them and a coworker` };
      case "rehab": return { value: pctValue(badPct(trait)), why: `removes ${trait ? traitName(trait) : "a bad trait"}` };
      case "rehabAll": {
        const bad = traitCodes(e).filter((t) => BAD_TRAIT_PERCENT[t] != null);
        return { value: bad.reduce((s, t) => s + pctValue(badPct(t)), 0), why: "clears every bad trait" };
      }
      case "habit": return { value: pctValue(card.pair ? 12 : 6), why: card.pair ? "two new good traits" : "a new good trait" };
      case "wildCard": return { value: statTotal("production", 2 / 3) + pctValue(1), why: "+2 to a random stat and a random trait" };
      case "reroll": return { value: null, why: "deals a new hand" };
      case "doubleDown": return { value: null, why: "next paid hand is Uncommon or better" };
      default: return { value: null, why: card.card };
    }
  }
  function rankHand(hand, e, company, pp) {
    const scored = hand.map((card) => ({ card, ...cardValue(card, e, company, pp) }));
    const known = scored.filter((s) => typeof s.value === "number");
    const avg = known.length ? known.reduce((s, x) => s + x.value, 0) / known.length : 0;
    for (const s of scored) if (s.value == null && s.card.card === "reroll") s.value = avg * 0.9;
    return scored.sort((a, b) => num(b.value, -1e9) - num(a.value, -1e9));
  }

  WO.workforceCore = {
    C, TRAIT_NAMES, traitName, RARITY_NAMES, RARITY_BY_NAME, hasTrait, traitCodes, idOf, ppFor,
    prodPoints, bonusPercent, trainingsLeft, trainingsLeftToday, workingDaysLeft, employeeProfit, valuePerProdPointDay,
    employeeWarnings, companyBonusOf, toolAdvice, moveEstimate, engineExtraDay, engineDeltaDay, moveCandidates, simProfitDay, simSummary,
    replacementBenchmark, fireAdvice, extractCandidates, rankCandidates, extractHand, rankHand, cardValue,
  };
})(typeof window !== "undefined" ? window : globalThis);
