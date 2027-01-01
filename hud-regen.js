// Feature: while the top-HUD "debuff" pill (the post-pill cooldown before you can pill again) is
// showing, draws a thin red line directly on the Health and Hunger bars at the "safe floor" level —
// the lowest the stat can drop to and still regen back to full before the debuff ends — with the
// spendable amount ("↓N") labelled in red in the middle of the bar. On a phone the bars are too narrow
// for that label, so there the amounts go next to the debuff countdown instead. Red for both, since this is specifically
// about what's safe to burn *during* the debuff (red state), not the buff (green) state. Useful if
// you plan to keep fighting in cheap gear during the cooldown rather than sit out waiting to regen.
// Energy is deliberately excluded — only Health and Hunger regen this way.
//
// How the regen math works (per WarEra's own HUD, confirmed by the striped "pending regen" overlay
// on the health/hunger bars): each stat regens 10% of its max, added in one lump at the top of every
// full hour (not continuously) — ASSUMED here to be wall-clock top-of-the-UTC-hour, matching how
// every other hourly mechanic in this project (game day/week boundaries, the backend's own hourly
// fetcher sweep) is anchored to fixed UTC-hour marks. If that assumption is wrong for this specific
// regen tick, the numbers here would be off — flip the popup toggle off if so.
//
// No WarEra API call involved at all — everything is read straight off the HUD's own rendered text/
// icons, the same tile-content-matching approach used throughout this project (see
// account-inventory-value.js). Bars are found by their icon, not their label text or regen-stripe
// presence (Hunger's own stripe is often absent simply because its small max keeps it topped off) —
// matching rankings.js's own FULL_ICONS.userHealth/userHunger glyph paths, explicitly NOT the
// lightning-bolt Energy icon.
(function () {
  const LINE_ATTR = "data-warera-ops-regen-line";
  const FEATURE_KEY = "spendableRegenEnabled";
  const REGEN_RATE = 0.10; // 10% of max per full-hour tick
  const MS_PER_HOUR = 3600 * 1000;
  const NARROW_BAR_PX = 200; // below this, a label on the bar covers the game's own numbers (phones: ~110)

  // rankings.js's FULL_ICONS.userHealth / userHunger glyphs. Deliberately not matching the
  // lightning-bolt Energy icon — Energy doesn't regen this way, so it's never included.
  const HEALTH_ICON_PREFIX = "M12,21.35L10.55,20.03";
  const HUNGER_ICON_PREFIX = "M11,9H9V2H7V9H5V2H3V9C3,11.12";

  // mu-rankings.js's inBuff/inDebuff glyphs — the exact same pill-crossed-out icon WarEra uses for
  // this HUD's own debuff pill (confirmed: identical `d` data). Only the debuff one is ever acted
  // on here — a buff (green) pill just never matches INDEBUFF_PATH_PREFIX, so nothing renders.
  const INBUFF_PATH_PREFIX = "M4.22,11.29L11.29,4.22";
  const INDEBUFF_PATH_PREFIX = "M22.11 21.46L2.39 1.73";

  function fmtAmt(n) {
    return n.toFixed(1).replace(/\.0$/, "");
  }

  // "3h10m19s" / "45m2s" / "19s" -> ms. Returns null for anything that isn't this exact shape (so a
  // random pill that happens to carry the same debuff glyph for some other reason is ignored rather
  // than misread).
  function parseCountdownMs(text) {
    const m = (text || "").trim().match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    if (!m || (!m[1] && !m[2] && !m[3])) return null;
    const h = parseInt(m[1] || "0", 10), mi = parseInt(m[2] || "0", 10), s = parseInt(m[3] || "0", 10);
    return ((h * 60 + mi) * 60 + s) * 1000;
  }

  // The game's own top bar, the same element on PC and mobile. Don't look for aria-haspopup="dialog"
  // in it: the game only sets that for its hover tooltips, so on a touch screen it isn't there.
  const HUD_ID = "layoutUserMenu";

  // The first non-null read(ancestor), going up from *el* within the HUD. The closest one wins, so
  // this can't read a sibling bar's numbers.
  function readUpwards(el, hud, read) {
    for (let a = el.parentElement; a && a !== hud; a = a.parentElement) {
      const result = read(a);
      if (result != null) return result;
    }
    return null;
  }

  // { pill, ms until the debuff ends }, or null. The glyph is also on the avatar, but without a countdown.
  function findDebuffPill(hud) {
    for (const path of hud.querySelectorAll(`svg path[d^="${INDEBUFF_PATH_PREFIX}"]`)) {
      const found = readUpwards(path, hud, (pill) => {
        const ms = parseCountdownMs(pill.textContent);
        return ms == null ? null : { pill, ms };
      });
      if (!found) continue;
      // Its outermost wrapper: the one that sits next to the other pills.
      while (found.pill.parentElement.textContent === found.pill.textContent) found.pill = found.pill.parentElement;
      return found;
    }
    return null;
  }

  function readCurrentMax(wrapper) {
    for (const span of wrapper.querySelectorAll("span")) {
      const text = (span.textContent || "").trim();
      const m = text.match(/^([\d.]+)\s*\/\s*([\d.,]+)$/);
      if (!m) continue;
      const current = parseFloat(m[1]);
      const max = parseFloat(m[2].replace(/,/g, ""));
      if (Number.isFinite(current) && Number.isFinite(max) && max > 0) {
        // The matched span's own parent is the label row — icon + this value span + (if a regen
        // is pending) the native "▲17" badge, all as direct siblings. labelRow's great-grandparent
        // is the "card" div that also holds the bar track (fill + stripe) as its OTHER child — see
        // renderFloorLine, which overlays the marker line there alongside it.
        const labelRow = span.parentElement;
        const card = labelRow.parentElement && labelRow.parentElement.parentElement &&
          labelRow.parentElement.parentElement.parentElement;
        return { current, max, labelRow, card };
      }
    }
    return null;
  }

  // Health + Hunger bars specifically, matched by their own icon glyph — never Energy, regardless
  // of whether Energy also happens to show a regen-preview stripe.
  function findTrackedBars(hud) {
    const out = [];
    for (const path of hud.querySelectorAll("svg path")) {
      const d = path.getAttribute("d") || "";
      if (!d.startsWith(HEALTH_ICON_PREFIX) && !d.startsWith(HUNGER_ICON_PREFIX)) continue;
      const bar = readUpwards(path, hud, readCurrentMax);
      if (bar && !out.some((b) => b.card === bar.card)) out.push(bar);
    }
    return out;
  }

  // ms from *now* until the next wall-clock UTC hour boundary — see the file-top comment for why
  // this is the assumed tick schedule.
  function msUntilNextHourTick(now) {
    const d = new Date(now);
    d.setUTCMinutes(0, 0, 0);
    d.setUTCHours(d.getUTCHours() + 1);
    return d.getTime() - now;
  }

  // How many regen ticks land at-or-before *deadline*, counting from *now*.
  function ticksBeforeDeadline(now, deadline) {
    const firstTickAt = now + msUntilNextHourTick(now);
    if (firstTickAt > deadline) return 0;
    return 1 + Math.floor((deadline - firstTickAt) / MS_PER_HOUR);
  }

  // The stable "safe floor" level for this bar — independent of its *current* value, so it doesn't
  // jitter as current changes in battle, only when ticks changes (i.e. at an hour boundary). It's
  // the lowest level *ticks* worth of regen can still fully recover from by the deadline.
  function computeFloor(bar, ticks) {
    return Math.min(bar.max, Math.max(0, bar.max - ticks * bar.max * REGEN_RATE));
  }

  // How much of *current* sits above the floor — i.e. how much can be spent immediately without
  // it mattering, since regen (a flat amount per tick, independent of current value) will still
  // land back on `max` exactly by the deadline. Naturally capped at `current` itself (can never
  // imply spending more than the player actually has).
  function computeSpendable(bar, floorValue) {
    return Math.max(0, bar.current - floorValue);
  }

  function removeLabel() {
    document.querySelectorAll(`[${LINE_ATTR}]`).forEach((el) => el.remove());
  }

  // Red halo helper so the red line/text stay readable regardless of what's behind them — the
  // Hunger bar's own fill is brown, which is close enough to red in both hue and luminance that
  // plain red-on-brown is genuinely hard to read, so both the line and the number get a dark
  // outline/glow baked in rather than relying on red alone for contrast.
  const RED = "#ff3b30";
  const RED_HALO = "0 0 2px #000, 0 0 4px #000, 1px 1px 1px #000, -1px -1px 1px #000";

  // A thin red line overlaid on the bar track at the floor level, with the spendable amount
  // labelled in red just to its left — so the player can watch the bar during a fight instead of
  // re-reading a number somewhere else on the HUD. Added as a third child of `card` (a sibling of
  // the track and of the label row's own overlay wrapper), the same "position:absolute; inset:0"
  // overlay idiom WarEra's own label row already uses on that element — reused rather than
  // touching the track's own inline style, which React fully re-writes on every render anyway.
  function renderFloorMarker(bar, ticks, floorValue, amount, key, withLabel) {
    if (!bar.card) return;
    const pct = Math.max(0, Math.min(100, (floorValue / bar.max) * 100));

    const overlay = document.createElement("div");
    overlay.setAttribute(LINE_ATTR, key);
    Object.assign(overlay.style, { position: "absolute", inset: "0", pointerEvents: "none" });
    overlay.title =
      "Safe to spend right now and still regen to full before your debuff ends " +
      `(${ticks} regen tick${ticks === 1 ? "" : "s"} left in this window). ` +
      "Assumes regen lands on the next full hour, then hourly after — turn this off in the " +
      "WarEra Ops popup (Spendable HP/Hunger) if that doesn't match what you see.";

    const line = document.createElement("div");
    Object.assign(line.style, {
      position: "absolute", top: "0", bottom: "0", left: pct + "%",
      width: "2px", background: RED, boxShadow: "0 0 0 1px #000, " + RED_HALO,
    });

    overlay.appendChild(line);
    bar.card.appendChild(overlay);
    if (!withLabel) return;

    // Tried floating this entirely above the bar instead of centered on it, to dodge WarEra's own
    // current/max text — reverted: the Health bar sits right at the top of the HUD, right at the top
    // of the viewport, so "above the bar" had nowhere to go and got clipped off-screen entirely
    // (confirmed live — worse than the overlap it was meant to fix). Vertically centered on the bar,
    // same as before, with the dark pill background kept so it still reads as a distinct badge.
    //
    // Horizontal position is deliberately NOT tied to `pct` (the floor line's own x-position) — pct
    // is frequently 0% or near 100% (e.g. a fully-recoverable or barely-recoverable floor), which
    // jammed the label into the bar's edge, on top of the icon or the native current/max text.
    // Fixed at the bar's horizontal middle instead, regardless of where the floor line itself sits.
    const label = document.createElement("div");
    label.textContent = "↓" + fmtAmt(amount);
    Object.assign(label.style, {
      position: "absolute", top: "50%", left: "50%",
      transform: "translate(-50%, -50%)",
      background: "rgba(0,0,0,0.75)", boxShadow: "0 0 0 1px rgba(255,255,255,0.1)",
      color: RED, textShadow: RED_HALO, fontWeight: "700", fontSize: "10px",
      padding: "0 3px", borderRadius: "3px", lineHeight: "1.5", whiteSpace: "nowrap",
    });

    overlay.appendChild(label);
  }

  // For narrow bars: the amounts of all bars together, each with its bar's own icon, in the free space
  // after the debuff countdown.
  function renderAmountsPill(debuffPill, entries, key) {
    const pill = document.createElement("div");
    pill.setAttribute(LINE_ATTR, key);
    Object.assign(pill.style, {
      display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: "0", pointerEvents: "none",
      background: "rgba(0,0,0,0.75)", boxShadow: "0 0 0 1px rgba(255,255,255,0.1)",
      color: RED, textShadow: RED_HALO, fontWeight: "700", fontSize: "11px",
      padding: "0 5px", borderRadius: "5px", lineHeight: "1.5", whiteSpace: "nowrap",
    });
    for (const { bar, amount } of entries) {
      const item = document.createElement("span");
      Object.assign(item.style, { display: "inline-flex", alignItems: "center", gap: "2px" });
      const icon = bar.labelRow.querySelector("svg");
      if (icon) item.appendChild(icon.cloneNode(true));
      item.append("↓" + fmtAmt(amount));
      pill.appendChild(item);
    }
    debuffPill.after(pill);
  }

  function sync() {
    if (!active || !window.WarEraOps.isEnabled() || !featureEnabled) { removeLabel(); return; }
    const hud = document.getElementById(HUD_ID);
    const debuff = hud && findDebuffPill(hud);
    if (!debuff) { removeLabel(); return; } // not debuffed (buffed, or neither) — nothing to show
    const bars = findTrackedBars(hud);
    if (bars.length === 0) { removeLabel(); return; }

    const now = Date.now();
    const ticks = ticksBeforeDeadline(now, now + debuff.ms);

    const narrow = bars.some((bar) => bar.card && bar.card.clientWidth < NARROW_BAR_PX);

    // Leave it alone while nothing changed: this runs on every DOM change, including our own.
    const key = [ticks, narrow, ...bars.map((bar) => `${bar.current}/${bar.max}`)].join(" ");
    const drawn = Array.from(hud.querySelectorAll(`[${LINE_ATTR}]`));
    if (drawn.length === bars.length + (narrow ? 1 : 0) && drawn.every((el) => el.getAttribute(LINE_ATTR) === key)) return;

    removeLabel();
    const entries = bars.map((bar) => {
      const floorValue = computeFloor(bar, ticks);
      return { bar, floorValue, amount: computeSpendable(bar, floorValue) };
    });
    for (const e of entries) renderFloorMarker(e.bar, ticks, e.floorValue, e.amount, key, !narrow);
    if (narrow) renderAmountsPill(debuff.pill, entries, key);
  }

  let active = false;
  let observer = null;
  let pollTimer = null;
  let scheduled = false;
  let featureEnabled = true; // popup key "spendableRegenEnabled" (default on)
  let storageListener = null;

  function scheduleSync() {
    if (!active || scheduled) return;
    scheduled = true;
    // setTimeout rather than requestAnimationFrame — see account-inventory-value.js's identical
    // comment: rAF is throttled in a background tab, which would leave this stuck stale there.
    // Throttled (was 0 ms): the game changes its DOM many times a second; 250 ms is plenty here.
    setTimeout(() => {
      scheduled = false;
      sync();
    }, 250);
  }

  function activate() {
    active = true;

    storageListener = (changes, area) => {
      if (area !== "local" || !(FEATURE_KEY in changes)) return;
      featureEnabled = changes[FEATURE_KEY].newValue !== false;
      scheduleSync();
    };
    browser.storage.onChanged.addListener(storageListener);
    browser.storage.local.get(FEATURE_KEY).then((v) => {
      featureEnabled = v[FEATURE_KEY] !== false; // default on
      scheduleSync();
    });

    // The HUD re-renders client-side constantly (the countdown text alone changes every second),
    // which both wipes our injected label (React doesn't know about it) and is exactly the signal
    // we want to resync on.
    observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    // Fallback in case a quiet second somehow produces no observable mutation.
    pollTimer = setInterval(scheduleSync, 5000);

    scheduleSync();
  }

  function deactivate() {
    active = false;
    if (storageListener) {
      browser.storage.onChanged.removeListener(storageListener);
      storageListener = null;
    }
    if (observer) { observer.disconnect(); observer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    removeLabel();
  }

  window.WarEraOps.registerFeature({ name: "hudRegen", activate, deactivate });
})();
