// Feature: in WarEra's "Expected loot" modal (opened from the Ongoing-battles alert's loot "+N"
// badge), sum every item's market value and show the total right next to the "Expected loot" title.
//
// Where the numbers come from:
//   • The list of expected-loot items (and their equipment codes) is the same data that builds the
//     modal: battleLootSummary.getMyActiveRecap → { expectedItems: [{ item: { code, … } }, …] }.
//     That's cookie-auth (per-user), so — like battle-contracts.js — we fetch it directly from the
//     content script with credentials:"include" (the modal's rendered <img> skins don't carry the
//     code, and React's fiber isn't readable from this ISOLATED world, so the DOM is no help here).
//   • Each code's value is WarEra's own per-code average, gameStat.getEquipmentAvgByCode
//     { itemCode } → { result: { data: <number> } } — exactly the "Current value" in each item's
//     hover tooltip. It's public, and tRPC lets us ask for every distinct code in ONE batched
//     request. Sum per item instance → the total.
//   • When the user is logged in (Discord whitelist) and a recap item carries its rolled stats
//     (item.skills), that item is priced at its EXACT roll instead, by our backend's
//     /api/ext/equipment-prices (the website builder's per-roll market prices — a well-rolled item
//     is worth more than the per-code average). The badge tooltip says which pricing was used.
//
// Fail soft: if the recap/values can't be fetched (logged out, network), show nothing; if only our
// backend fails, every item keeps WarEra's average.
(function () {
  const FEATURE_KEY = "expectedLootValueEnabled";
  const MARKER = "data-warera-ops-loot-value"; // on the title, marks a modal instance as handled
  const BADGE_ID = "warera-ops-loot-value-badge";
  const VALUE_PROC = "gameStat.getEquipmentAvgByCode";
  const API_HOSTS = ["api2", "api3", "api4", "api5", "api6"];

  // WarEra's own money coin glyph; inherits colour via currentColor.
  const COIN_SVG =
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" stroke="currentColor" ' +
    'stroke-width="0" aria-hidden="true" style="flex:none;overflow:visible;">' +
    '<path d="M12 5C7.031 5 2 6.546 2 9.5S7.031 14 12 14c4.97 0 10-1.546 10-4.5S16.97 5 12 5zm-5 ' +
    '9.938v3c1.237.299 2.605.482 4 .541v-3a21.166 21.166 0 0 1-4-.541zm6 .54v3a20.994 20.994 0 0 0 ' +
    '4-.541v-3a20.994 20.994 0 0 1-4 .541zm6-1.181v3c1.801-.755 3-1.857 3-3.297v-3c0 1.44-1.199 ' +
    '2.542-3 3.297zm-14 3v-3C3.2 13.542 2 12.439 2 11v3c0 1.439 1.2 2.542 3 3.297z"></path></svg>';

  function fmtValue(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(2).replace(/\.?0+$/, "") + "k";
    return (Math.round(n * 100) / 100).toString();
  }

  function setBadge(badge, text) {
    badge.innerHTML = COIN_SVG + "<span>" + text + "</span>";
  }

  // ── data ──────────────────────────────────────────────────────────────────
  // Single tRPC call, host fallback. credentialed=true sends the .warera.io session cookie.
  async function wareraFetch(endpoint, params, credentialed) {
    let lastErr;
    for (const host of API_HOSTS) {
      try {
        const res = await fetch(`https://${host}.warera.io/trpc/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: credentialed ? "include" : "omit",
          body: JSON.stringify(params),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
        const j = await res.json();
        return j?.result?.data ?? j;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("all hosts failed");
  }

  // One batched tRPC request for many codes: POST /trpc/proc,proc,…?batch=1  body {0:in0,1:in1,…}
  // → array of { result: { data } }. Returns a code → value map.
  async function fetchValueMap(uniqCodes) {
    const procs = uniqCodes.map(() => VALUE_PROC).join(",");
    const body = {};
    uniqCodes.forEach((code, i) => { body[i] = { itemCode: code }; });
    let lastErr;
    for (const host of API_HOSTS) {
      try {
        const res = await fetch(`https://${host}.warera.io/trpc/${procs}?batch=1`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
        const arr = await res.json();
        if (!Array.isArray(arr)) throw new Error("bad batch response");
        const map = {};
        uniqCodes.forEach((code, i) => {
          const d = arr[i] && arr[i].result ? arr[i].result.data : null;
          map[code] = typeof d === "number" ? d : 0;
        });
        return map;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("all hosts failed");
  }

  // Per-roll prices from our backend (the website builder's market tables, POST
  // /api/ext/equipment-prices — see BACKEND_API.md) for items that carry their rolled stats.
  // Whitelist-gated: returns NOT_LOGGED_IN when logged out, null when no item has stats or the
  // request fails — the caller then keeps WarEra's per-code average for every item.
  const NOT_LOGGED_IN = "not_logged_in";
  async function fetchRollPrices(items) {
    const hasSkills = (it) => it.skills && typeof it.skills === "object" && Object.keys(it.skills).length > 0;
    if (!items.some(hasSkills)) return null;
    try {
      const res = await browser.runtime.sendMessage({
        type: "WARERA_OPS_AUTHED_FETCH",
        path: "/api/ext/equipment-prices",
        method: "POST",
        body: { items: items.map((it) => ({ code: it.code, skills: hasSkills(it) ? it.skills : {} })) },
      });
      return Array.isArray(res && res.prices) ? res.prices : null;
    } catch (err) {
      return err && (err.code === NOT_LOGGED_IN || /not_logged_in/.test(String(err.message))) ? NOT_LOGGED_IN : null;
    }
  }

  // ── DOM ───────────────────────────────────────────────────────────────────
  // The modal is a body-level portal; its title is a leaf element reading exactly "Expected loot".
  function findTitle() {
    return Array.from(document.querySelectorAll("span, div")).find(
      (e) => e.children.length === 0 && /^expected loot$/i.test(e.textContent.trim())
    );
  }

  // The modal header is a space-between flex (title left, × right), so a bare sibling of the title
  // gets pushed to the far right. Group title + badge in an inline-flex wrapper so the badge sits
  // right next to the "Expected loot" text.
  function ensureBadge(title) {
    let badge = document.getElementById(BADGE_ID);
    if (badge && badge.isConnected) return badge;
    badge = document.createElement("span");
    badge.id = BADGE_ID;
    badge.style.cssText = "display:inline-flex;align-items:center;gap:5px;font-weight:700;color:#c1c397;" +
      "font-variant-numeric:tabular-nums;white-space:nowrap;font-family:Saira,system-ui,-apple-system," +
      'BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;';
    // Match the title's line-height so the badge sits on the same line box.
    const tcs = getComputedStyle(title);
    badge.style.lineHeight = tcs.lineHeight;
    badge.style.fontSize = tcs.fontSize;
    let wrap = title.parentElement && title.parentElement.getAttribute("data-wol-wrap") === "1"
      ? title.parentElement
      : null;
    if (!wrap) {
      wrap = document.createElement("span");
      wrap.setAttribute("data-wol-wrap", "1");
      wrap.style.cssText = "display:inline-flex;align-items:baseline;gap:9px;min-width:0;";
      title.insertAdjacentElement("beforebegin", wrap);
      wrap.appendChild(title);
    }
    wrap.appendChild(badge);
    return badge;
  }

  let computing = false;

  async function compute(title) {
    if (computing) return;
    computing = true;
    title.setAttribute(MARKER, "pending");
    const badge = ensureBadge(title);
    setBadge(badge, "…");
    badge.title = "Summing each item's current value…";
    try {
      const recap = await wareraFetch("battleLootSummary.getMyActiveRecap", {}, true);
      const items = ((recap && recap.expectedItems) || []).map((it) => it && it.item).filter((it) => it && it.code);
      const codes = items.map((it) => it.code);
      if (!title.isConnected) return; // modal closed mid-request
      if (!codes.length) { title.removeAttribute(MARKER); document.getElementById(BADGE_ID)?.remove(); return; }
      const [valByCode, rollPrices] = await Promise.all([
        fetchValueMap(Array.from(new Set(codes))),
        fetchRollPrices(items),
      ]);
      if (!title.isConnected) return;
      let total = 0, byRoll = 0;
      items.forEach((it, i) => {
        const p = rollPrices && rollPrices[i];
        if (p && p.source === "roll" && typeof p.value === "number") { total += p.value; byRoll += 1; }
        else total += valByCode[it.code] || 0;
      });
      title.setAttribute(MARKER, "done");
      setBadge(badge, fmtValue(total));
      badge.title = byRoll === codes.length
        ? `Total value of all ${codes.length} expected loot items, each priced at its exact rolled stats (WarEra Ops market prices)`
        : byRoll > 0
          ? `Total value of all ${codes.length} expected loot items: ${byRoll} priced at their exact rolled stats, the rest at WarEra's average value`
          : `Total current value of all ${codes.length} expected loot items (WarEra's average value per item type)` +
            (rollPrices === NOT_LOGGED_IN ? " — log in with Discord in the WarEra Ops settings for prices per exact roll" : "");
    } catch (e) {
      console.warn("[WarEra Ops] expected-loot-value failed", e);
      title.removeAttribute(MARKER); // let a later mutation retry
      document.getElementById(BADGE_ID)?.remove();
    } finally {
      computing = false;
    }
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────
  let active = false, featureEnabled = false, storageListener = null, observer = null, scheduled = false;

  function tryRun() {
    if (!active || !window.WarEraOps.isEnabled() || !featureEnabled) {
      document.getElementById(BADGE_ID)?.remove();
      return;
    }
    const title = findTitle();
    if (!title) return;
    if (title.getAttribute(MARKER)) {                 // already handled this modal instance…
      if (!document.getElementById(BADGE_ID)) title.removeAttribute(MARKER); // …unless React wiped our badge
      else return;
    }
    compute(title);
  }

  function schedule() {
    if (!active || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; tryRun(); });
  }

  function activate() {
    active = true;
    storageListener = (changes, area) => {
      if (area !== "local" || !(FEATURE_KEY in changes)) return;
      featureEnabled = changes[FEATURE_KEY].newValue === true;
      schedule();
    };
    browser.storage.onChanged.addListener(storageListener);
    browser.storage.local.get(FEATURE_KEY).then((v) => {
      featureEnabled = v[FEATURE_KEY] !== false; // default ON
      schedule();
    });
    observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function deactivate() {
    active = false;
    if (storageListener) { browser.storage.onChanged.removeListener(storageListener); storageListener = null; }
    if (observer) { observer.disconnect(); observer = null; }
    document.getElementById(BADGE_ID)?.remove();
  }

  window.WarEraOps.registerFeature({ name: "expectedLootValue", activate, deactivate });
})();
