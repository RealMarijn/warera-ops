// Feature: sum the market value of every item in your expected battle loot and show the total in two
// places:
//   • at the end of the equipment-loot row of the Ongoing-battles alert (always there, also when the
//     row is short and the game shows no "+N" badge to open the modal), and
//   • in WarEra's "Expected loot" modal (opened from that "+N" badge), right next to its title.
// Both read the same cached total, so they always agree.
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
  const INLINE_ID = "warera-ops-loot-value-inline"; // the total at the end of the alert's loot row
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

  // ── total (shared by the alert row and the modal) ───────────────────────────
  // → { total, count, byRoll, notLoggedIn } or null when there's no expected loot.
  async function computeTotal() {
    const recap = await wareraFetch("battleLootSummary.getMyActiveRecap", {}, true);
    const items = ((recap && recap.expectedItems) || []).map((it) => it && it.item).filter((it) => it && it.code);
    if (!items.length) return null;
    const [valByCode, rollPrices] = await Promise.all([
      fetchValueMap(Array.from(new Set(items.map((it) => it.code)))),
      fetchRollPrices(items),
    ]);
    let total = 0, byRoll = 0;
    items.forEach((it, i) => {
      const p = rollPrices && rollPrices[i];
      if (p && p.source === "roll" && typeof p.value === "number") { total += p.value; byRoll += 1; }
      else total += valByCode[it.code] || 0;
    });
    return { total, count: items.length, byRoll, notLoggedIn: rollPrices === NOT_LOGGED_IN };
  }

  function describe(r) {
    const n = r.count;
    return r.byRoll === n
      ? `Total value of all ${n} expected loot items, each priced at its exact rolled stats (WarEra Ops market prices)`
      : r.byRoll > 0
        ? `Total value of all ${n} expected loot items: ${r.byRoll} priced at their exact rolled stats, the rest at WarEra's average value`
        : `Total current value of all ${n} expected loot items (WarEra's average value per item type)` +
          (r.notLoggedIn ? " — log in with Discord in the WarEra Ops settings for prices per exact roll" : "");
  }

  // One in-flight/cached computation per loot-row signature: a new drop changes the row, which changes
  // the key and triggers a fresh sum; an unchanged row is re-summed at most once per CACHE_MS.
  const CACHE_MS = 60 * 1000;
  const RETRY_MS = 30 * 1000;
  let totalCache = null; // { key, at, promise }
  function getTotal(key) {
    if (totalCache && totalCache.key === key && Date.now() - totalCache.at < CACHE_MS) return totalCache.promise;
    const promise = computeTotal();
    const entry = { key, at: Date.now(), promise };
    totalCache = entry;
    promise.catch(() => { if (totalCache === entry) totalCache = null; });
    return promise;
  }

  // ── DOM: Ongoing-battles alert row ────────────────────────────────────────
  // The alert is a card: a header ("Ongoing battles" + ⓘ), the stats (clicks, damage, cases, money)
  // and the equipment-loot row (one icon per item, plus a "+N" pill when there are more). Depending
  // on the window width the stats and loot sit on separate lines or share one wrapper, and class names
  // are hashed — so find the header by its own text, then look around it for the element whose
  // children are ONLY item icons (an icon button with no text) and optionally a "+N" pill.
  let rowCache = null;
  const isPlusPill = (c) => /^\+\s*\d+$/.test(c.textContent.trim());
  // An item icon: an image and no text. On desktop it's a popup button (aria-haspopup="dialog");
  // on touch screens the game renders a plain tap target instead (no aria-haspopup), so don't
  // require that attribute — "only images, no text" is what sets the loot row apart from the stats.
  const isItemIcon = (c) => !!c.querySelector("img") && !c.textContent.trim();
  // The stats line's case icon (case1/case2/toolbox, next to its count) is not equipment loot.
  const isStatIcon = (c) => Array.from(c.querySelectorAll("img")).every((i) => /^(case\d*|toolbox)$/i.test(i.alt || ""));
  function isLootRow(el) {
    if (isStatIcon(el)) return false;
    let items = 0;
    for (const c of el.children) {
      if (c.id === INLINE_ID) continue;
      if (isItemIcon(c)) items++;
      else if (!isPlusPill(c)) return false;
    }
    return items > 0;
  }
  function ownText(el) {
    let t = "";
    el.childNodes.forEach((n) => { if (n.id !== INLINE_ID) t += n.textContent; });
    return t.trim();
  }
  // Text lookups go through XPath: the browser matches natively instead of this script looping over
  // every div/span on the page in JS (which, run after every DOM change, cost ~15% of the tab's CPU).
  const LOWER = "translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')";
  function xpathAll(expr) {
    const r = document.evaluate(expr, document.body, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const out = [];
    for (let i = 0; i < r.snapshotLength; i++) out.push(r.snapshotItem(i));
    return out;
  }
  // A header whose own first non-blank text node reads "Ongoing battles" (so the ⓘ icon inside it
  // doesn't matter).
  const HEADING_XPATH = ".//*[self::div or self::span or self::h1 or self::h2 or self::h3 or self::h4 or self::p]" +
    `[text()[normalize-space()][1][${LOWER}='ongoing battles']]`;
  // The modal title: a leaf span/div reading exactly "Expected loot".
  const TITLE_XPATH = `.//*[(self::span or self::div) and not(*) and ${LOWER}='expected loot']`;
  const isVisible = (el) => el.getClientRects().length > 0;
  // Every "Ongoing battles" header on the page (there can be more than one, e.g. a hidden copy for
  // another screen size): widen the search one ancestor at a time (at most 4) until a loot row turns
  // up. Prefer a row that's actually on screen.
  let missLogged = false;
  function findLootRow() {
    if (rowCache && rowCache.isConnected && isLootRow(rowCache) && isVisible(rowCache)) return rowCache;
    rowCache = null;
    const found = [];
    let headings = 0;
    for (const el of xpathAll(HEADING_XPATH)) {
      headings++;
      let node = el;
      for (let i = 0; i < 4 && node.parentElement; i++) {
        const scope = node.parentElement;
        // Outermost matches only: an item's own inner wrappers (one image, no text) match too.
        const rows = Array.from(scope.querySelectorAll("div"))
          .filter((d) => !node.contains(d) && isLootRow(d))
          .filter((d, _, all) => !all.some((o) => o !== d && o.contains(d)));
        if (rows.length) { found.push(rows[rows.length - 1]); break; }
        node = scope;
      }
    }
    rowCache = found.find(isVisible) || found[0] || null;
    if (!rowCache && headings && !missLogged) {
      missLogged = true; // once per page load — a hint for debugging layout changes, not an error
      console.info(`[WarEra Ops] expected-loot-value: found ${headings} "Ongoing battles" header(s) but no loot row next to it`);
    }
    return rowCache;
  }
  function rowSignature(row) {
    const alts = Array.from(row.querySelectorAll("img")).map((i) => i.alt).join(",");
    return alts + "|" + ownText(row);
  }

  function makeInlineBadge() {
    const b = document.createElement("span");
    b.id = INLINE_ID;
    b.style.cssText = "display:inline-flex;align-items:center;gap:4px;margin-left:6px;font-weight:700;" +
      "color:#c1c397;font-variant-numeric:tabular-nums;white-space:nowrap;align-self:center;cursor:default;";
    return b;
  }
  function renderInline(row, r) {
    let b = document.getElementById(INLINE_ID);
    if (!r) { b?.remove(); return; }
    if (!b || b.parentElement !== row) { b?.remove(); b = makeInlineBadge(); row.appendChild(b); }
    else if (b !== row.lastElementChild) row.appendChild(b); // keep it after the items / "+N"
    const text = fmtValue(r.total);
    if (b.dataset.v !== text) { setBadge(b, text); b.dataset.v = text; }
    b.title = describe(r);
  }

  let lastInline = null, inlinePending = false, inlineFailAt = 0;
  function updateInline(row) {
    const key = rowSignature(row);
    if (lastInline && lastInline.key === key && Date.now() - lastInline.at < CACHE_MS) {
      renderInline(row, lastInline.result);
      return;
    }
    if (lastInline) renderInline(row, lastInline.result); // keep the old total up while re-summing
    if (inlinePending || Date.now() - inlineFailAt < RETRY_MS) return;
    inlinePending = true;
    getTotal(key)
      .then((r) => { lastInline = { key, result: r, at: Date.now() }; })
      .catch((e) => { inlineFailAt = Date.now(); console.warn("[WarEra Ops] expected-loot-value (row) failed", e); })
      .finally(() => { inlinePending = false; schedule(); });
  }

  // ── DOM: "Expected loot" modal ────────────────────────────────────────────
  // The modal is a body-level portal; its title is a leaf element reading exactly "Expected loot".
  function findTitle() {
    return xpathAll(TITLE_XPATH)[0];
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
      const row = findLootRow();
      const r = await getTotal(row ? rowSignature(row) : "modal");
      if (!title.isConnected) return; // modal closed mid-request
      if (!r) { title.removeAttribute(MARKER); document.getElementById(BADGE_ID)?.remove(); return; }
      title.setAttribute(MARKER, "done");
      setBadge(badge, fmtValue(r.total));
      badge.title = describe(r);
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
      document.getElementById(INLINE_ID)?.remove();
      return;
    }
    const row = findLootRow();
    if (row) updateInline(row);
    const title = findTitle();
    if (!title) return;
    if (title.getAttribute(MARKER)) {                 // already handled this modal instance…
      if (!document.getElementById(BADGE_ID)) title.removeAttribute(MARKER); // …unless React wiped our badge
      else return;
    }
    compute(title);
  }

  // At most one check per THROTTLE_MS: the game changes its DOM many times a second (timers,
  // animations), and re-checking on every frame was pure overhead — the loot row and the modal
  // don't need faster than this.
  const THROTTLE_MS = 300;
  function schedule() {
    if (!active || scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; tryRun(); }, THROTTLE_MS);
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
    document.getElementById(INLINE_ID)?.remove();
  }

  window.WarEraOps.registerFeature({ name: "expectedLootValue", activate, deactivate });
})();
