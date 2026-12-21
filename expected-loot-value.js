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
//
// Fail soft: if the recap/values can't be fetched (logged out, network), show nothing.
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
      const items = (recap && recap.expectedItems) || [];
      const codes = items.map((it) => it.item && it.item.code).filter(Boolean);
      if (!title.isConnected) return; // modal closed mid-request
      if (!codes.length) { title.removeAttribute(MARKER); document.getElementById(BADGE_ID)?.remove(); return; }
      const valByCode = await fetchValueMap(Array.from(new Set(codes)));
      if (!title.isConnected) return;
      let total = 0;
      for (const code of codes) total += valByCode[code] || 0;
      title.setAttribute(MARKER, "done");
      setBadge(badge, fmtValue(total));
      badge.title = `Total current value of all ${codes.length} expected loot items`;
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
