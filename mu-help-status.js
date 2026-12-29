// Feature: on a military unit's page, every help request shows whether that player is in war or eco,
// coloured by whether to give them health: eco always, war only while their pill is active.
//
// War/eco is the same rule as the /paraatheid Discord command (services/citizen_cache.py and
// readiness_mode in wareraNL-bot): the side with most skill points, except that a loot build (loot
// chance 9 or 10) always counts as eco, however many points are in health and armour.
//
// Also home of window.WarEraOps.muMembers, the member lookup shared with mu-rankings.js' buff tiles:
// one batched request for everyone that isn't known yet, instead of a request per member.
(function () {
  // ── member lookup ──────────────────────────────────────────────────────────
  const ECO_SKILLS = ["entrepreneurship", "energy", "production", "companies", "management", "lootChance"];
  const WAR_SKILLS = ["attack", "health", "hunger", "criticalChance", "criticalDamages", "armor", "precision", "dodge"];
  const LOOT_BUILD_MIN = 9;
  const BATCH_SIZE = 50;
  const DEBUFF_MS = 15.5 * 3600000;

  const members = new Map();  // userId -> { at, mode: "war" | "eco" | null, loot, buffEnd, debuffEnd }
  const inFlight = new Map(); // userId -> promise of the request it's part of

  function classify(user) {
    const skills = user.skills || {};
    const level = (name) => Number(skills[name] && skills[name].level) || 0;
    const points = (names) => names.reduce((sum, n) => sum + (level(n) * (level(n) + 1)) / 2, 0); // level n costs n points
    const eco = points(ECO_SKILLS), war = points(WAR_SKILLS);
    const loot = level("lootChance") >= LOOT_BUILD_MIN;
    const time = (iso) => (iso ? Date.parse(iso) || 0 : 0);
    const buffs = user.buffs || {};
    return {
      at: Date.now(), loot,
      mode: eco + war === 0 ? null : loot || eco >= war ? "eco" : "war",
      buffEnd: time(buffs.buffEndAt), debuffEnd: time(buffs.debuffEndAt),
    };
  }

  // From the end times, so it stays right while the page is open. A pill that ran out leaves a debuff.
  function buffState(member) {
    const now = Date.now();
    if (member.debuffEnd > now) return "debuff";
    if (member.buffEnd > now) return "buff";
    return member.buffEnd + DEBUFF_MS > now ? "debuff" : "none";
  }

  async function fetchBatch(ids) {
    const answers = await browser.runtime.sendMessage({
      type: "WARERA_OPS_FETCH_BATCH",
      // Not getUserLite: that no longer includes skills.
      calls: ids.map((userId) => ({ endpoint: "user.getUserById", params: { userId } })),
    });
    ids.forEach((id, i) => {
      const user = answers && answers[i] && answers[i].result && answers[i].result.data;
      if (user) members.set(id, classify(user));
    });
  }

  // Make sure these members are known and at most maxAgeMs old. Never rejects: whoever couldn't be
  // loaded just stays unknown (or as old as they were).
  function load(ids, maxAgeMs) {
    const isFresh = (id) => members.has(id) && Date.now() - members.get(id).at < maxAgeMs;
    const wanted = [...new Set(ids)].filter((id) => !isFresh(id));
    const missing = wanted.filter((id) => !inFlight.has(id));
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      const chunk = missing.slice(i, i + BATCH_SIZE);
      const request = fetchBatch(chunk)
        .catch((err) => console.warn("[WarEra Ops] could not load MU members:", err))
        .finally(() => chunk.forEach((id) => inFlight.delete(id)));
      chunk.forEach((id) => inFlight.set(id, request));
    }
    return Promise.all(wanted.map((id) => inFlight.get(id)));
  }

  window.WarEraOps.muMembers = { load, get: (id) => members.get(id), buffState };

  // ── labels on the help requests ────────────────────────────────────────────
  const AVATAR_ID = "mu-help-avatar-"; // the game's own element id: this + the help request's id
  const MARKER = "data-wops-help-status";
  const THROTTLE_MS = 300;
  const CHECK_MS = 30000;
  const MAX_AGE_MS = 5 * 60000;   // someone may take a pill or reset skills while you're looking
  const RETRY_MS = 60000;         // for players that couldn't be loaded
  const GIVE = { color: "#81CE9D", background: "rgba(101,195,136,0.14)" }; // WarEra's own green and red
  const SKIP = { color: "#D87072", background: "rgba(200,90,92,0.14)" };

  let active = false, observer = null, pathTimer = null, checkTimer = null, scheduled = false;
  const lastTried = new Map(); // userId -> when we last asked for them

  const onMuPage = () => /^\/mu\/[a-f0-9]{24}/i.test(location.pathname);

  // Each request on screen: the box holding the avatar (first in its list row) and the player's id.
  function findRequests() {
    const found = [];
    for (const avatar of document.querySelectorAll(`[id^="${AVATAR_ID}"]`)) {
      const link = avatar.closest('a[href^="/user/"]') || avatar.querySelector('a[href^="/user/"]');
      const row = avatar.closest("li");
      const m = link && row && link.getAttribute("href").match(/^\/user\/([a-f0-9]{24})/i);
      if (!m) continue;
      let box = avatar;
      while (box.parentElement !== row) box = box.parentElement;
      if (box !== avatar) found.push({ box, userId: m[1] });
    }
    return found;
  }

  function describe(member) {
    if (member.mode === "eco") {
      return { title: "Eco", sub: member.loot ? "loot build" : "", give: true,
        tip: `${member.loot ? "Loot build (loot chance 9 or 10), which counts as eco" : "Most skill points in eco skills"}: you can always give health.` };
    }
    const buff = buffState(member);
    const why = "Most skill points in war skills";
    if (buff === "buff") return { title: "War", sub: "buffed", give: true, tip: `${why} and a pill active: give health.` };
    return { title: "War", sub: buff === "debuff" ? "debuffed" : "no buff", give: false,
      tip: `${why}, but no pill active: better wait until they're buffed.` };
  }

  function renderLabel(box, member) {
    let label = box.querySelector(`[${MARKER}]`);
    if (!member || !member.mode) { if (label) label.remove(); return; }
    const d = describe(member);
    const key = `${d.title}|${d.sub}`;
    if (label && label.getAttribute(MARKER) === key) return;
    if (!label) {
      label = document.createElement("div");
      box.appendChild(label);
    }
    label.setAttribute(MARKER, key);
    label.title = d.tip;
    const look = d.give ? GIVE : SKIP;
    label.style.cssText = "display:flex;flex-direction:column;align-items:center;justify-content:center;align-self:center;" +
      "box-sizing:border-box;width:58px;min-height:30px;margin-left:8px;padding:3px 2px;border-radius:4px;line-height:1.15;" +
      `white-space:nowrap;color:${look.color};background:${look.background};`;
    const line = (text, css) => {
      const el = document.createElement("span");
      el.textContent = text;
      el.style.cssText = css;
      return el;
    };
    label.replaceChildren(line(d.title, "font-size:12px;font-weight:700;"),
      ...(d.sub ? [line(d.sub, "font-size:10px;opacity:.85;")] : []));
  }

  function sync() {
    if (!active || !onMuPage()) return;
    const requests = findRequests();
    if (!requests.length) return;
    for (const r of requests) renderLabel(r.box, members.get(r.userId));
    if (document.hidden) return;
    const now = Date.now();
    const due = [...new Set(requests.map((r) => r.userId))].filter((id) =>
      now - (members.has(id) ? members.get(id).at : 0) >= MAX_AGE_MS && now - (lastTried.get(id) || 0) >= RETRY_MS);
    if (!due.length) return;
    due.forEach((id) => lastTried.set(id, now));
    load(due, MAX_AGE_MS).then(schedule);
  }

  function schedule() {
    if (!active || scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; sync(); }, THROTTLE_MS);
  }

  // Only watch the page while on an MU page.
  function onPath() {
    const here = onMuPage();
    if (here && !observer) {
      observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true });
      checkTimer = setInterval(schedule, CHECK_MS);
      schedule();
    } else if (!here && observer) {
      stopWatching();
    }
  }
  function stopWatching() {
    if (observer) { observer.disconnect(); observer = null; }
    if (checkTimer) { clearInterval(checkTimer); checkTimer = null; }
  }

  function activate() {
    active = true;
    pathTimer = setInterval(onPath, 1000);
    onPath();
  }

  function deactivate() {
    active = false;
    if (pathTimer) { clearInterval(pathTimer); pathTimer = null; }
    stopWatching();
    document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove());
  }

  window.WarEraOps.registerFeature({ name: "muHelpStatus", activate, deactivate });
})();
