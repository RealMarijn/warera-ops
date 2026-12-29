// Feature: on a battle page, show your own damage in the CURRENT ROUND next to the game's own damage
// figure in your stats row (hits · damage · cases · money). The game's figure is your damage over
// the whole battle; round loot is decided by round damage, which the game doesn't show there.
//
// Data, cheapest first:
//  - in the first round: the game's own battle figure, since the two are the same then;
//  - every attack/defend: the hit response's own round total ("ownHit" from tools/dmg-lines/hook.js),
//    instant and exact;
//  - on arrival and every POLL_MS after that round: your damage in the round, through the MAIN-world
//    helper in tools/dmg-lines/map.js (it needs the game's session cookie). That can fall back on the
//    damage ranking, which lags a couple of minutes, so it never lowers an amount we already know.
//  - the current round id: battle.getById, re-read every ROUND_TTL_MS, or straight away when a hit
//    reports a different round.
(function () {
  const CHANNEL = "warera-dmg-lines";
  const MARKER = "data-wops-round-dmg";
  // The hits icon in the stats row: the game shows a mouse-click icon on desktop and a finger-tap one
  // on touch devices.
  const HITS_GLYPHS = ["M10.76,8.69A0.76,0.76", "M10,9A1,1 0 0,1 11,8A1,1"];
  const HITS_SELECTOR = HITS_GLYPHS.map((d) => `svg path[d^="${d}"]`).join(",");
  const DAMAGE_GLYPH = "M6.23316 8.59556";       // the damage (flame) icon in the stats row
  const POLL_MS = 30000;
  const ROUND_TTL_MS = 60000;
  const THROTTLE_MS = 300;

  let active = false, observer = null, pathTimer = null, pollTimer = null, scheduled = false;
  let state = null; // { battleId, roundId, roundAt, firstRound, reqId }
  // roundId -> your damage in it. Kept when you leave the battle: damage never goes down, and hits
  // forgotten here could only be read back from the server.
  const known = new Map();
  const learn = (roundId, value) => known.set(roundId, Math.max(known.get(roundId) || 0, value));
  let reqSeq = 0;

  function currentBattleId() {
    const m = location.pathname.match(/^\/battle\/([a-f0-9]{24})/i);
    return m ? m[1] : null;
  }

  function fmt(v) {
    const trim = (x) => x.toFixed(2).replace(/\.?0+$/, "");
    if (v >= 1e6) return trim(v / 1e6) + "M";
    if (v >= 1e3) return trim(v / 1e3) + "k";
    return String(Math.round(v));
  }

  // ── data ───────────────────────────────────────────────────────────────────
  async function refreshRound(force) {
    if (!state) return;
    if (!force && state.roundId && Date.now() - state.roundAt < ROUND_TTL_MS) return;
    const battleId = state.battleId;
    try {
      const raw = await browser.runtime.sendMessage({ type: "WARERA_OPS_FETCH", endpoint: "battle.getById", params: { battleId } });
      const b = raw && raw.result ? raw.result.data : raw;
      if (!state || state.battleId !== battleId || !b || !b.currentRound) return;
      state.roundId = b.currentRound;
      state.firstRound = Array.isArray(b.rounds) && b.rounds.length === 1;
      state.roundAt = Date.now();
      schedule();
    } catch (_) { /* keep what we have; next poll retries */ }
  }

  function requestOwn() {
    if (!state || !state.roundId || state.firstRound) return;
    state.reqId = ++reqSeq;
    window.postMessage({ __wdl: CHANNEL, kind: "requestRoundDamage", roundId: state.roundId, reqId: state.reqId },
      window.location.origin);
  }

  async function poll(forceRound) {
    if (!state || document.hidden) return;
    await refreshRound(forceRound);
    requestOwn();
  }

  function onMessage(e) {
    if (e.source !== window || e.origin !== window.location.origin) return;
    const d = e.data;
    if (!d || d.__wdl !== CHANNEL || !state) return;
    if (d.kind === "ownRoundDamage") {
      if (d.reqId !== state.reqId || d.value === null) return; // null: lookup failed, keep what we show
      learn(d.roundId, d.value);
      schedule();
    } else if (d.kind === "ownHit") {
      if (d.battleId !== state.battleId || d.roundTotal == null) return;
      if (d.roundId && d.roundId !== state.roundId) {
        // A round we didn't know yet: the next one, or we're still finding out which it is.
        if (state.roundId) { state.firstRound = false; state.roundAt = Date.now(); }
        state.roundId = d.roundId;
      }
      if (!state.roundId) return;
      learn(state.roundId, d.roundTotal);
      schedule();
    }
  }

  // ── DOM ────────────────────────────────────────────────────────────────────
  // The stats row: the element holding both the hits icon and the damage icon. Its damage item is
  // the row child with the flame icon; ours is a clone of it (so it picks up the game's styling),
  // placed right after it.
  const isStat = (el) => /^[\d.,\s]+[kKmMbB]?$/.test(el.textContent.trim()) && el.querySelectorAll("svg").length === 1;
  function findDamageItem() {
    for (const p of document.querySelectorAll(HITS_SELECTOR)) {
      let el = p;
      while (el.parentElement && el.parentElement !== document.body) {
        const parent = el.parentElement;
        const flame = parent.querySelector(`svg path[d^="${DAMAGE_GLYPH}"]`);
        if (flame) {
          let item = flame;
          while (item.parentElement && item.parentElement !== parent) item = item.parentElement;
          // The finger icon can be on buttons too: only accept "icon + number" next to "icon + number".
          if (item !== el && !item.hasAttribute(MARKER) && isStat(el) && isStat(item)) return item;
          break;
        }
        el = parent;
      }
    }
    return null;
  }

  // A stat's number: its own span child (not our label).
  const valueSpanOf = (item) => Array.from(item.children).find((c) => c.tagName === "SPAN" && !c.hasAttribute("data-wops-rd-label"));

  function render() {
    if (!active || !window.WarEraOps.isEnabled()) { document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove()); return; }
    if (!state || !(state.firstRound || known.has(state.roundId))) { document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove()); return; }
    const dmgItem = findDamageItem();
    if (!dmgItem) return;
    let node = dmgItem.parentElement.querySelector(`[${MARKER}]`);
    if (!node) {
      document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove());
      node = dmgItem.cloneNode(true);
      node.setAttribute(MARKER, "1");
      node.title = "Your damage in the current round (the number before it is the whole battle). Round loot goes by this one.";
      const label = document.createElement("span");
      label.setAttribute("data-wops-rd-label", "1");
      label.textContent = "rnd";
      label.style.cssText = "margin-left:3px;font-size:75%;opacity:.65;font-weight:600;";
      node.appendChild(label);
    }
    if (node.previousElementSibling !== dmgItem) dmgItem.insertAdjacentElement("afterend", node);
    // The game splits the number like "13<span>.9k</span>"; one plain text replaces that.
    const valueSpan = valueSpanOf(node);
    const total = valueSpanOf(dmgItem);
    if (!valueSpan || !total) return;
    const text = state.firstRound ? total.textContent : fmt(known.get(state.roundId));
    if (valueSpan.textContent !== text) valueSpan.textContent = text;
  }

  function schedule() {
    if (!active || scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; render(); }, THROTTLE_MS);
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────
  function onPath() {
    const id = currentBattleId();
    if (!id) {
      if (state) { state = null; document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove()); }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (observer) { observer.disconnect(); observer = null; }
      return;
    }
    if (state && state.battleId === id) return;
    document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove());
    state = { battleId: id, roundId: null, roundAt: 0, firstRound: false, reqId: null };
    if (!observer) { observer = new MutationObserver(schedule); observer.observe(document.body, { childList: true, subtree: true, characterData: true }); }
    if (!pollTimer) pollTimer = setInterval(() => poll(false), POLL_MS);
    poll(true);
  }

  function onVisibility() { if (!document.hidden && state) poll(false); }

  function activate() {
    active = true;
    window.addEventListener("message", onMessage);
    document.addEventListener("visibilitychange", onVisibility);
    pathTimer = setInterval(onPath, 1000);
    onPath();
  }

  function deactivate() {
    active = false;
    window.removeEventListener("message", onMessage);
    document.removeEventListener("visibilitychange", onVisibility);
    if (pathTimer) { clearInterval(pathTimer); pathTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (observer) { observer.disconnect(); observer = null; }
    state = null;
    document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove());
  }

  window.WarEraOps.registerFeature({ name: "roundDamage", activate, deactivate });
})();
