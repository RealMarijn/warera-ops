// Profit features, whitelist-gated (Discord login) and computed by our backend (see
// BACKEND_API.md: case-profit, craft-profit):
//
//   * "Profit tracking" window tab — your own case-opening and crafting profit over a chosen window,
//     with a per-rarity breakdown and a per-item details table (each item priced at its exact roll).
//   * A "Profit" page inside WarEra itself, on your own profile's nav bar next to "Transac.", showing
//     profit tracking plus the Craft advisor (craft-calc.js's view, via
//     window.WarEraOps.renderCraftAdvisor). WarEra (Next.js) owns its routes, so this isn't a real route: clicking the
//     cloned nav tab hides the page's content block (the element(s) right after the nav bar) and
//     renders ours in its place; clicking any real nav tab, or navigating anywhere, restores it.
//     Found structurally (relative to the real "Transac." link), never via WarEra's hashed classes.
//
// Own WarEra user id comes from own-id.js/own-id-relay.js (storage key warEraOwnUserId).
(function () {
  const NAV_MARKER_ATTR = "data-warera-ops-profit-tab";
  const PAGE_ID = "warera-ops-profit-page";
  const OWN_ID_STORAGE_KEY = "warEraOwnUserId";
  const opsWindow = window.WarEraOps.opsWindow;

  const RARITY_ORDER = ["Mythic", "Legendary", "Epic", "Rare", "Uncommon", "Common", "Unknown"];
  const RARITY_COLORS = {
    Mythic: "#d3453b", Legendary: "#d4a92a", Epic: "#a855f7",
    Rare: "#3f8fe0", Uncommon: "#3bb273", Common: "#9aa0a6", Unknown: "#6b6f7a",
  };
  const FAMILY_LABELS = {
    helmet: "Helmet", chest: "Chest", pants: "Pants", boots: "Boots", gloves: "Gloves",
    knife: "Knife", gun: "Gun", rifle: "Rifle", sniper: "Sniper", tank: "Tank", jet: "Jet",
  };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function formatMoney(value) {
    if (typeof value !== "number") return "—";
    const abs = Math.abs(value);
    const sign = value < 0 ? "-" : "";
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
    if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(2).replace(/\.?0+$/, "")}K`;
    return `${sign}${Math.round(abs * 100) / 100}`;
  }
  const signCls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "");

  function relativeTime(iso) {
    if (!iso) return "";
    const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(mins / 60);
    if (hours < 48) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
  }

  function equipmentIconUrl(code) {
    if (!code) return null;
    try { return browser.runtime.getURL(`assets/images/equipment/${String(code).replace(/\d+$/, "")}.png`); } catch (_) { return null; }
  }
  // Hide an item icon that fails to load. Done with one listener rather than an inline
  // onerror="..." attribute: WarEra's Content-Security-Policy blocks inline handlers, so every
  // re-render logged a CSP error (and sent the site a violation report) for each icon.
  document.addEventListener("error", (e) => {
    const t = e.target;
    if (t && t.tagName === "IMG" && t.classList && t.classList.contains("wops-ico")) t.remove();
  }, true);
  // `rarity` (optional) colors the item name like the game colors it.
  function itemLabel(code, rarity) {
    if (!code) return "?";
    const base = String(code).replace(/\d+$/, "");
    const icon = equipmentIconUrl(code);
    const img = icon ? `<img class="wops-ico" src="${esc(icon)}" alt="" style="width:16px;height:16px;object-fit:contain;vertical-align:middle;margin-right:4px;">` : "";
    const color = rarity && RARITY_COLORS[rarity] ? ` style="color:${RARITY_COLORS[rarity]}"` : "";
    return `${img}<span${color}>${esc(FAMILY_LABELS[base] || code)}</span>`;
  }

  // The rolled stats of one item, e.g. {attack: 54, criticalChance: 6} -> "54 atk · 6% crit".
  const STAT_LABELS = [
    ["attack", "atk", ""], ["criticalChance", "crit", "%"], ["criticalDamages", "crit dmg", "%"],
    ["armor", "armor", "%"], ["precision", "prec", "%"], ["dodge", "dodge", "%"],
  ];
  function statsLabel(skills) {
    if (!skills || typeof skills !== "object") return "—";
    const parts = [];
    const known = new Set();
    for (const [key, label, unit] of STAT_LABELS) {
      known.add(key);
      if (typeof skills[key] === "number") parts.push(`${skills[key]}${unit} ${label}`);
    }
    for (const [key, v] of Object.entries(skills)) {
      if (!known.has(key) && typeof v === "number") parts.push(`${v} ${key}`);
    }
    return parts.length ? esc(parts.join(" · ")) : "—";
  }

  async function authedGet(path) {
    return browser.runtime.sendMessage({ type: "WARERA_OPS_AUTHED_FETCH", path, method: "GET" });
  }
  function errorText(err) {
    return err?.code === "not_logged_in"
      ? "Log in with Discord in the Settings tab first."
      : "Couldn't reach the backend — try again.";
  }

  // ── styles, scoped to .wops-pt so the same views work in a window tab and on the in-game page ───
  const STYLES = `
    .wops-pt { color: #eef0f4; font: 12px/1.4 "Saira", system-ui, sans-serif; }
    .wops-pt .pt-section + .pt-section { margin-top: 14px; padding-top: 14px; border-top: 1px solid rgba(255,255,255,0.08); }
    .wops-pt .pt-section-title { font-weight: 700; font-size: 13px; margin-bottom: 2px; }
    .wops-pt .pt-section-hint { font-size: 10.5px; opacity: 0.6; margin-bottom: 8px; }
    .wops-pt .pt-controls { display: flex; align-items: center; gap: 6px; }
    .wops-pt .pt-amount, .wops-pt .pt-unit {
      color-scheme: dark; font: inherit; font-size: 12px; padding: 5px 6px; border-radius: 6px;
      border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.06); color: #eef0f4;
    }
    .wops-pt .pt-amount { width: 60px; }
    .wops-pt button.pt-btn {
      font: inherit; font-size: 12px; font-weight: 600; padding: 5px 12px; border-radius: 6px;
      border: 1px solid rgba(255,255,255,0.14); cursor: pointer; background: rgba(255,255,255,0.08); color: #eef0f4;
    }
    .wops-pt button.pt-btn:hover { background: rgba(255,255,255,0.14); }
    .wops-pt button.pt-btn:disabled { opacity: 0.5; cursor: default; }
    .wops-pt .pt-result { margin-top: 10px; }
    .wops-pt .error { color: #ff9a9a; }
    .wops-pt .pt-summary { display: flex; gap: 16px; flex-wrap: wrap; }
    .wops-pt .pt-stat { display: flex; flex-direction: column; gap: 1px; }
    .wops-pt .pt-stat .n { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .wops-pt .pt-stat .l { font-size: 9.5px; letter-spacing: .3px; text-transform: uppercase; opacity: 0.55; }
    .wops-pt .pos { color: #3bb273; }
    .wops-pt .neg { color: #ff9a9a; }
    .wops-pt .pt-note { font-size: 10.5px; opacity: 0.55; margin-top: 6px; }
    .wops-pt .pt-link {
      margin-top: 8px; font-size: 11px; cursor: pointer; opacity: 0.75; text-decoration: underline;
      background: none; border: none; color: #eef0f4; padding: 0; font-family: inherit;
    }
    .wops-pt .pt-link:hover { opacity: 1; }
    .wops-pt .pt-table { width: 100%; border-collapse: separate; border-spacing: 0 3px; font-size: 11.5px; margin-top: 8px; }
    .wops-pt .pt-table th { text-align: left; font-weight: 600; opacity: 0.5; font-size: 9.5px;
      text-transform: uppercase; letter-spacing: .3px; padding: 0 8px 4px; }
    .wops-pt .pt-table th.r, .wops-pt .pt-table td.r { text-align: right; }
    .wops-pt .pt-table td { background: rgba(255,255,255,0.045); padding: 5px 8px; font-variant-numeric: tabular-nums; }
    .wops-pt .pt-table tr td:first-child { border-radius: 4px 0 0 4px; }
    .wops-pt .pt-table tr td:last-child { border-radius: 0 4px 4px 0; }
    .wops-pt .pt-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
    .wops-pt .pt-muted { opacity: 0.55; }
    .wops-pt .pt-table td.pt-stats { font-size: 11px; color: rgba(238,240,244,0.75); white-space: nowrap; }
    #${PAGE_ID} { padding-top: 16px; }
    #${PAGE_ID} .pt-page-card { background: rgb(14,20,22); border-radius: 6px; padding: 14px 16px; }
    #${PAGE_ID} .pt-page-card + .pt-page-card { margin-top: 14px; }
    #${PAGE_ID} .pt-page-title { font-weight: 700; font-size: 15px; margin-bottom: 10px; letter-spacing: .3px; }
  `;
  let stylesInjected = false;
  function ensureStyles() {
    if (stylesInjected) return;
    const style = document.createElement("style");
    style.id = "warera-ops-profit-css";
    style.textContent = STYLES;
    document.head.appendChild(style);
    stylesInjected = true;
  }

  // ── Profit tracking view (case + craft profit) ──────────────────────────────────────────────────
  async function getMyWarEraUserId() {
    const stored = await browser.storage.local.get(OWN_ID_STORAGE_KEY);
    return stored[OWN_ID_STORAGE_KEY] || null;
  }

  function groupByRarity(rows) {
    const buckets = new Map();
    for (const row of rows) {
      const rarity = row.rarity || "Unknown";
      if (!buckets.has(rarity)) buckets.set(rarity, { count: 0, cost: 0, value: 0 });
      const b = buckets.get(rarity);
      b.count += 1;
      b.cost += row.cost || 0;
      b.value += row.value || 0;
    }
    return RARITY_ORDER.filter((r) => buckets.has(r)).map((r) => ({ rarity: r, ...buckets.get(r) }));
  }

  function rarityTableHTML(rows) {
    const groups = groupByRarity(rows);
    if (!groups.length) return "";
    return `<table class="pt-table">
      <thead><tr><th>Rarity</th><th class="r">Count</th><th class="r">Value</th><th class="r">Cost</th><th class="r">Profit</th></tr></thead>
      <tbody>${groups.map((g) => `<tr>
        <td><span class="pt-dot" style="background:${RARITY_COLORS[g.rarity]}"></span>${esc(g.rarity)}</td>
        <td class="r">${g.count}</td>
        <td class="r">${formatMoney(g.value)}</td>
        <td class="r">${formatMoney(g.cost)}</td>
        <td class="r ${signCls(g.value - g.cost)}">${formatMoney(g.value - g.cost)}</td>
      </tr>`).join("")}</tbody>
    </table>`;
  }

  function detailsTableHTML(rows, kind) {
    return `<table class="pt-table">
      <thead><tr>
        <th>When</th><th>Item</th><th>Stats</th><th>Rarity</th>
        <th class="r">Cost</th><th class="r">Value</th><th class="r">Profit</th>
      </tr></thead>
      <tbody>${rows.map((row) => {
        const known = row.cost != null && row.value != null;
        const profit = (row.value || 0) - (row.cost || 0);
        return `<tr>
          <td class="pt-muted">${esc(relativeTime(row.at))}</td>
          <td>${itemLabel(row.item, row.rarity)}</td>
          <td class="pt-stats">${statsLabel(row.skills)}</td>
          <td style="color:${RARITY_COLORS[row.rarity || "Unknown"]}">${esc(row.rarity || "—")}</td>
          <td class="r">${row.cost == null ? "—" : formatMoney(row.cost)}</td>
          <td class="r">${row.value == null ? "—" : formatMoney(row.value)}</td>
          <td class="r ${known ? signCls(profit) : ""}">${known ? formatMoney(profit) : "—"}</td>
        </tr>`;
      }).join("")}</tbody>
    </table>`;
  }

  function resultHTML(data, countLabel) {
    const rows = data.rows || [];
    let html = `
      <div class="pt-summary">
        <div class="pt-stat"><span class="n">${data[countLabel] ?? 0}</span><span class="l">${esc(countLabel)}</span></div>
        <div class="pt-stat"><span class="n">${formatMoney(data.cost)}</span><span class="l">cost</span></div>
        <div class="pt-stat"><span class="n">${formatMoney(data.value)}</span><span class="l">value</span></div>
        <div class="pt-stat"><span class="n ${signCls(data.profit)}">${formatMoney(data.profit)}</span><span class="l">profit</span></div>
      </div>`;
    if (data.unpriced > 0) {
      html += `<div class="pt-note">${data.unpriced} item(s) had no market price and count as 0 above.</div>`;
    }
    html += rarityTableHTML(rows);
    if (rows.length) {
      html += `<button type="button" class="pt-link" data-details-toggle>Show details (${rows.length})</button>
        <div data-details-body style="display:none;"></div>`;
    }
    return html;
  }

  function sectionHTML(title, hint, kind) {
    return `
      <div class="pt-section" data-section="${kind}">
        <div class="pt-section-title">${esc(title)}</div>
        <div class="pt-section-hint">${esc(hint)}</div>
        <div class="pt-controls">
          <input type="number" min="1" max="720" value="24" class="pt-amount" />
          <select class="pt-unit">
            <option value="1" selected>hours</option>
            <option value="24">days</option>
          </select>
          <button type="button" class="pt-btn" data-check>Check</button>
        </div>
        <div class="pt-result" data-result></div>
      </div>`;
  }

  function wireSection(root, { kind, path, countLabel }) {
    const section = root.querySelector(`[data-section="${kind}"]`);
    const amountEl = section.querySelector(".pt-amount");
    const unitEl = section.querySelector(".pt-unit");
    const buttonEl = section.querySelector("[data-check]");
    const resultEl = section.querySelector("[data-result]");
    let busy = false;
    let lastRows = [];

    resultEl.addEventListener("click", (e) => {
      const toggle = e.target.closest("[data-details-toggle]");
      if (!toggle) return;
      const body = resultEl.querySelector("[data-details-body]");
      const open = body.style.display !== "none";
      body.style.display = open ? "none" : "block";
      toggle.textContent = open ? `Show details (${lastRows.length})` : "Hide details";
      if (!open && !body.dataset.filled) {
        body.innerHTML = detailsTableHTML(lastRows, kind);
        body.dataset.filled = "1";
      }
    });

    buttonEl.addEventListener("click", async () => {
      if (busy) return;
      const amount = Number(amountEl.value);
      if (!Number.isFinite(amount) || amount <= 0) {
        resultEl.innerHTML = `<span class="error">Enter a positive number.</span>`;
        return;
      }
      const hours = amount * Number(unitEl.value);
      busy = true;
      buttonEl.disabled = true;
      resultEl.innerHTML = `<span class="pt-muted">Checking…</span>`;
      try {
        const userId = await getMyWarEraUserId();
        if (!userId) {
          resultEl.innerHTML = `<span class="error">Couldn't find your WarEra account id yet — reload the page and try again.</span>`;
          return;
        }
        const data = await authedGet(`/api/ext/users/${encodeURIComponent(userId)}/${path}?hours=${hours}`);
        lastRows = data.rows || [];
        resultEl.innerHTML = resultHTML(data, countLabel);
      } catch (err) {
        resultEl.innerHTML = `<span class="error">${esc(errorText(err))}</span>`;
      } finally {
        busy = false;
        buttonEl.disabled = false;
      }
    });
  }

  function renderProfitView(container) {
    ensureStyles();
    const root = document.createElement("div");
    root.className = "wops-pt";
    root.innerHTML =
      sectionHTML("Case profit", "Loot value vs. case cost, for cases you opened in the chosen window.", "case") +
      sectionHTML("Craft profit", "Crafted items' market value vs. scrap + steel cost, for the chosen window.", "craft");
    container.appendChild(root);
    wireSection(root, { kind: "case", path: "case-profit", countLabel: "opens" });
    wireSection(root, { kind: "craft", path: "craft-profit", countLabel: "crafts" });
  }

  // For battle-loot.js, which shows the same kind of item tables.
  window.WarEraOps.itemView = { esc, formatMoney, itemLabel, statsLabel, ensureStyles, RARITY_ORDER, RARITY_COLORS };

  // ── window tabs ─────────────────────────────────────────────────────────────────────────────────
  opsWindow.registerTab({
    id: "profit",
    title: "Profit tracking",
    gated: true,
    mount(el) { renderProfitView(el); },
    unmount() {},
  });

  // ── in-game "Profit" page on your own profile's nav bar ─────────────────────────────────────────
  const OWN_TRANSAC_RE = /^\/user\/[a-f0-9]{24}\/transactions$/i;
  const TRENDING_UP_PATH =
    "M16,6L18.29,8.29L13.41,13.17L9.41,9.17L2,16.59L3.41,18L9.41,12L13.41,16L19.71,9.71L22,12V6H16Z";

  function findTransacAnchor() {
    return Array.from(document.querySelectorAll('a[href$="/transactions"]'))
      .find((a) => !a.closest(`[${NAV_MARKER_ATTR}]`) && OWN_TRANSAC_RE.test(new URL(a.href).pathname));
  }

  // Turns a clone of a real nav item (the inactive "Transac." one, or the currently-active one) into ours.
  function makeOurTab(sourceWrapper) {
    const clone = sourceWrapper.cloneNode(true);
    clone.setAttribute(NAV_MARKER_ATTR, "true");
    const anchor = clone.querySelector("a") || clone;
    anchor.removeAttribute("href");
    anchor.removeAttribute("aria-current");
    anchor.style.cursor = "pointer";
    const path = clone.querySelector("svg path");
    if (path) path.setAttribute("d", TRENDING_UP_PATH);
    // Innermost span holds the label text — walk to the deepest span so icon markup isn't overwritten.
    let textEl = anchor.querySelector("span");
    while (textEl && textEl.querySelector("span")) textEl = textEl.querySelector("span");
    if (textEl) textEl.textContent = "Profit";
    anchor.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      activatePage();
    });
    return clone;
  }

  // From the nav row, walk up until an ancestor has following siblings that look like the page's
  // content block (below the nav, with real height) — tmp.html confirmed the Inventory content is its
  // own block (a padding-top:16px div) after the nav.
  function findContentBlock(navRow) {
    const navBottom = navRow.getBoundingClientRect().bottom;
    let el = navRow;
    for (let depth = 0; el && el !== document.body && depth < 8; depth++, el = el.parentElement) {
      const following = [];
      for (let sib = el.nextElementSibling; sib; sib = sib.nextElementSibling) following.push(sib);
      const looksLikeContent = following.some((s) => {
        const r = s.getBoundingClientRect();
        return r.height > 40 && r.top >= navBottom - 2;
      });
      if (looksLikeContent) return { navBlock: el, contentEls: following };
    }
    return null;
  }

  // Our tab gets the active look and the real active tab the inactive look, by copying classes/styles
  // between real nav items (one active, one inactive) instead of knowing WarEra's class names.
  function swapActiveLook(navRow, transacWrapper) {
    const items = [...navRow.children].filter((c) => !c.hasAttribute(NAV_MARKER_ATTR) && c.querySelector("a[href]"));
    const activeWrapper = items.find((w) => new URL(w.querySelector("a[href]").href).pathname === location.pathname);
    if (!activeWrapper) return { activeClone: null, restore: () => {} };
    const activeClone = activeWrapper.cloneNode(true);
    const inactiveRef = activeWrapper === transacWrapper ? items.find((w) => w !== activeWrapper) : transacWrapper;
    const nodes = (root) => [root, ...root.querySelectorAll("*")];
    const target = nodes(activeWrapper);
    const ref = inactiveRef ? nodes(inactiveRef) : [];
    if (!inactiveRef || target.length !== ref.length) return { activeClone, restore: () => {} };
    // get/setAttribute("class") rather than .className — on SVG elements className isn't a string.
    const setAttr = (n, name, v) => (v == null ? n.removeAttribute(name) : n.setAttribute(name, v));
    const saved = target.map((n) => [n.getAttribute("class"), n.getAttribute("style")]);
    target.forEach((n, i) => {
      setAttr(n, "class", ref[i].getAttribute("class"));
      setAttr(n, "style", ref[i].getAttribute("style"));
    });
    return {
      activeClone,
      restore: () => target.forEach((n, i) => { setAttr(n, "class", saved[i][0]); setAttr(n, "style", saved[i][1]); }),
    };
  }

  let page = null;

  function activatePage() {
    if (page) return;
    const transacWrapper = findTransacAnchor()?.parentElement;
    const navRow = transacWrapper?.parentElement;
    const ourTab = navRow?.querySelector(`[${NAV_MARKER_ATTR}]`);
    if (!navRow || !ourTab) return;
    const block = findContentBlock(navRow);
    if (!block) { opsWindow.showTab("profit"); return; } // layout not recognised — fall back to the window
    ensureStyles();

    const { activeClone, restore } = swapActiveLook(navRow, transacWrapper);
    ourTab.replaceWith(makeOurTab(activeClone || transacWrapper));

    const hidden = block.contentEls.map((el) => ({ el, display: el.style.display }));
    hidden.forEach(({ el }) => { el.style.display = "none"; });
    const pageEl = document.createElement("div");
    pageEl.id = PAGE_ID;
    pageEl.innerHTML = `
      <div class="pt-page-card"><div class="pt-page-title wops-pt">Profit tracking</div><div data-profit></div></div>
      <div class="pt-page-card"><div class="pt-page-title wops-pt">Craft advisor</div><div data-advisor></div></div>`;
    block.navBlock.after(pageEl);
    renderProfitView(pageEl.querySelector("[data-profit]"));
    // craft-calc.js loads after this file; by the time the page is opened it has registered its view.
    const advisorEl = pageEl.querySelector("[data-advisor]");
    if (typeof window.WarEraOps.renderCraftAdvisor === "function") {
      window.WarEraOps.renderCraftAdvisor(advisorEl).loadOnce();
    } else {
      advisorEl.closest(".pt-page-card").remove();
    }

    // Any real nav click (capture phase, so before Next.js handles it) or route change ends the page.
    const onNavClick = (e) => {
      const a = e.target.closest("a[href]");
      if (a && !a.closest(`[${NAV_MARKER_ATTR}]`)) deactivatePage();
    };
    navRow.addEventListener("click", onNavClick, true);
    const path = location.pathname;
    const timer = setInterval(() => {
      if (location.pathname !== path || !pageEl.isConnected) deactivatePage();
    }, 400);
    page = { navRow, pageEl, hidden, restore, onNavClick, timer, transacWrapper };
  }

  function deactivatePage() {
    if (!page) return;
    const p = page;
    page = null;
    clearInterval(p.timer);
    p.navRow.removeEventListener("click", p.onNavClick, true);
    p.restore();
    p.hidden.forEach(({ el, display }) => { el.style.display = display; });
    p.pageEl.remove();
    const ours = p.navRow.querySelector(`[${NAV_MARKER_ATTR}]`);
    if (ours && p.transacWrapper.isConnected) ours.replaceWith(makeOurTab(p.transacWrapper));
  }

  function tryInjectNavTab() {
    if (document.querySelector(`[${NAV_MARKER_ATTR}]`)) return;
    const wrapper = findTransacAnchor()?.parentElement; // the nav item's own wrapper — clone keeps real spacing/sizing
    if (!wrapper || !wrapper.parentElement) return;
    wrapper.after(makeOurTab(wrapper));
  }

  let navObserver = null;
  let navPollTimer = null;
  function startNavWatch() {
    tryInjectNavTab();
    if (!navObserver) {
      navObserver = new MutationObserver(tryInjectNavTab);
      navObserver.observe(document.body, { childList: true, subtree: true });
    }
    if (!navPollTimer) navPollTimer = setInterval(tryInjectNavTab, 1500);
  }
  function stopNavWatch() {
    deactivatePage();
    if (navObserver) { navObserver.disconnect(); navObserver = null; }
    if (navPollTimer) { clearInterval(navPollTimer); navPollTimer = null; }
    document.querySelectorAll(`[${NAV_MARKER_ATTR}]`).forEach((el) => el.remove());
  }

  opsWindow.onAuthChange((loggedIn) => { if (loggedIn) startNavWatch(); else stopNavWatch(); });
})();
