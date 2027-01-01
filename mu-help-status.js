// Feature: on a military unit's page, every help request shows whether that player is in war or eco,
// coloured by whether to give them health: eco always, war only while their pill is active.
// In your own unit there's also a "Help green" button, which helps only the green ones.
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
      if (box !== avatar) found.push({ box, userId: m[1], helpId: avatar.id.slice(AVATAR_ID.length) });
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

  // ── "Help green" button ────────────────────────────────────────────────────
  // The game can only help one request or all of them, so this presses the game's own Help buttons one
  // by one. Only ever after a click by the player: WarEra's rules forbid automation, and this
  // one-click version was checked with them first.
  const HELP_ALL_ID = "mu-help-all-button"; // these two are the game's own element ids
  const HELP_BUTTON_ID = "mu-help-btn-";
  const GREEN_MARKER = "data-wops-help-green";
  const HELP_TIMEOUT_MS = 15000;
  const HELP_PAUSE_MS = 300;
  const RESULT_MS = 4000;
  const MAX_FAILED = 2; // then something is wrong (rate limit, connection), so don't keep trying
  // "Show more" presses per run, each one request by the game for 5 players. Normally at most 4 are needed
  // (25 members); 10 covers everyone having two open requests (one per 12 hours, open for 24).
  const MAX_PAGES = 10;

  let progress = null; // button text during and just after a run
  let loadingRest = false;

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function waitUntil(condition, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (condition()) return true;
    return condition();
  }

  // The game only shows a Help button on requests you can still help.
  const helpButton = (helpId) => document.getElementById(HELP_BUTTON_ID + helpId);
  // While any help is being sent, the game puts a spinner in front of the inner <button> of all of them.
  const isReady = (el) => !!el.firstElementChild && el.firstElementChild.tagName === "BUTTON";
  const isGreen = (r) => { const m = members.get(r.userId); return !!(m && m.mode && describe(m).give); };
  const greenRequests = () => findRequests().filter((r) => isGreen(r) && helpButton(r.helpId));

  // True once the game has accepted it, which removes the Help button. After a failure it comes back.
  // Null if it turned out not to be needed anymore.
  async function helpOne(helpId) {
    const gone = () => !helpButton(helpId);
    const ready = () => gone() || isReady(helpButton(helpId));
    if (!await waitUntil(ready, HELP_TIMEOUT_MS)) return false;
    if (gone()) return null;
    helpButton(helpId).click();
    if (!await waitUntil(() => !ready() || gone(), 1500)) return false; // the click did nothing
    await waitUntil(ready, HELP_TIMEOUT_MS);
    return waitUntil(gone, 300);
  }

  const canGoOn = () => active && !!document.getElementById(HELP_ALL_ID); // still on your unit's page

  // The game's "Show more" button, or null when the whole list is loaded. It has no id and its text
  // depends on the language, so it's found by its place: right before the list with the requests.
  function showMoreButton() {
    const helpAll = document.getElementById(HELP_ALL_ID);
    const first = document.querySelector(`[id^="${AVATAR_ID}"]`);
    let el = first && first.closest("li");
    for (; helpAll && el && el.parentElement && !el.parentElement.contains(helpAll); el = el.parentElement) {
      const before = el.previousElementSibling;
      if (before && before.querySelector("button") && !before.querySelector(`[id^="${AVATAR_ID}"]`)) return before;
    }
    return null;
  }

  // Press "Show more" until every request is in the list. False if that didn't work out.
  async function loadRest() {
    const size = () => document.querySelectorAll(`[id^="${AVATAR_ID}"]`).length;
    for (let page = 0; page < MAX_PAGES && canGoOn(); page++) {
      const ready = () => !showMoreButton() || isReady(showMoreButton());
      if (!await waitUntil(ready, HELP_TIMEOUT_MS)) return false;
      const button = showMoreButton();
      if (!button) return true;
      const before = size();
      const grown = () => !showMoreButton() || size() > before;
      button.click();
      await waitUntil(() => !ready() || grown(), 1500);
      await waitUntil(ready, HELP_TIMEOUT_MS);
      if (!await waitUntil(grown, 300)) return false;
    }
    return !showMoreButton();
  }

  // Load the rest of the list, and then look up everyone in it at once.
  async function loadEveryone() {
    if (!showMoreButton()) return true;
    loadingRest = true;
    renderGreenButton();
    try {
      const complete = await loadRest();
      const ids = findRequests().map((r) => r.userId);
      ids.forEach((id) => lastTried.set(id, Date.now()));
      await Promise.race([load(ids, MAX_AGE_MS), wait(HELP_TIMEOUT_MS)]);
      return complete;
    } finally {
      loadingRest = false;
      sync();
    }
  }

  async function helpGreen() {
    if (progress) return;
    progress = "Loading the whole list…"; // before anything is awaited, so a double click starts only one run
    const complete = await loadEveryone();
    const unchecked = findRequests().filter((r) => !members.has(r.userId) && helpButton(r.helpId)).length;
    const queue = greenRequests().map((r) => r.helpId);
    let helped = 0, failed = 0;
    for (let i = 0; i < queue.length && failed < MAX_FAILED && canGoOn(); i++) {
      progress = `Helping ${i + 1} of ${queue.length}…`;
      renderGreenButton();
      // Someone may have been helped by others, or their pill may have run out, since the click.
      if (!greenRequests().some((r) => r.helpId === queue[i])) continue;
      const ok = await helpOne(queue[i]);
      if (ok) helped++;
      else if (ok === false && canGoOn()) failed++;
      await wait(HELP_PAUSE_MS);
    }
    progress = `Helped ${helped}` + (failed ? `, ${failed} failed` : "") +
      (unchecked ? `, ${unchecked} not checked` : "") + (complete ? "" : ", list not fully loaded");
    renderGreenButton();
    await wait(RESULT_MS);
    progress = null;
    renderGreenButton();
  }

  function renderGreenButton() {
    const helpAll = document.getElementById(HELP_ALL_ID); // only there in your own unit
    let button = document.querySelector(`[${GREEN_MARKER}]`);
    if (!active || !helpAll) { if (button) button.remove(); return; }
    const count = greenRequests().length;
    const more = !!showMoreButton(); // then there may be green ones that aren't in the list yet
    const text = progress || (count ? `Help green (${count}${more ? "+" : ""})` : more ? "Help green (load more)" : "No green left to help");
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.title = "Helps only the players marked green: eco, or war with a pill active. Loads the whole list first.";
      button.addEventListener("click", helpGreen);
    }
    // Last in the game's two-column grid but shown first, on a line of its own.
    if (button.parentElement !== helpAll.parentElement) helpAll.parentElement.appendChild(button);
    if (button.getAttribute(GREEN_MARKER) === text) return;
    button.setAttribute(GREEN_MARKER, text);
    button.textContent = text;
    button.disabled = !!progress || !(count || more);
    button.style.cssText = "grid-column:1 / -1;order:-1;min-height:32px;padding:6px 10px;border-radius:6px;font:inherit;" +
      `font-size:12px;font-weight:700;border:1px solid ${GIVE.color}55;color:${GIVE.color};background:${GIVE.background};` +
      (button.disabled ? "cursor:default;opacity:.6;" : "cursor:pointer;");
  }

  function sync() {
    if (!active || !onMuPage()) return;
    const requests = findRequests();
    for (const r of requests) renderLabel(r.box, members.get(r.userId));
    renderGreenButton();
    if (!requests.length) return;
    if (document.hidden || loadingRest) return;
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
    document.querySelectorAll(`[${MARKER}], [${GREEN_MARKER}]`).forEach((n) => n.remove());
  }

  window.WarEraOps.registerFeature({ name: "muHelpStatus", activate, deactivate });
})();
