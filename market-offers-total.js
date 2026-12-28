// Feature: on your own Market page, the total of your equipment offers in the "Equipment offers"
// header: the summed prices plus how many items that is.
//
// Reads the prices from the cards the game already shows, so it needs no API calls. Those prices are
// what a buyer pays (tax included); the seller gets them minus the market tax. The game loads offers
// 12 at a time — while there's more to load, the total gets a "+" and grows as you load the rest.
(function () {
  const MARKER = "data-wops-offers-total";
  const SECTION_LINK = 'a[href="/market/equipments"]'; // not the title text: that's translated
  const MONEY_GLYPH = "M12 5C7.031 5 2 6.546 2 9.5S7.031 14"; // WarEra's coin icon
  const THROTTLE_MS = 300;

  let active = false, observer = null, pathTimer = null, scheduled = false;

  const onMarketPage = () => /^\/market\/?$/.test(location.pathname);

  function parseAmount(text) {
    const m = String(text || "").trim().replace(/,/g, "").match(/^(\d+(?:\.\d+)?)\s*([KMB])?$/i);
    return m ? parseFloat(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || "").toUpperCase()] || 1) : null;
  }
  const format = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

  // The section's title link and the grid of offer cards below it. The page's "Equipments" tab links
  // to the same place, but has no grid next to it.
  function findSection() {
    for (const link of document.querySelectorAll(SECTION_LINK)) {
      const grid = link.parentElement && link.parentElement.querySelector('div[style*="grid-template-columns"]');
      if (grid) return { link, grid };
    }
    return null;
  }

  // A card's price: the coin icon with the amount right after it.
  function findPrice(card) {
    const path = card.querySelector(`svg path[d^="${MONEY_GLYPH}"]`);
    const icon = path && path.closest("svg").parentElement;
    const amount = icon && icon.nextElementSibling ? parseAmount(icon.nextElementSibling.textContent) : null;
    return amount === null ? null : { el: icon.parentElement, amount };
  }

  function removeAll() { document.querySelectorAll(`[${MARKER}]`).forEach((n) => n.remove()); }

  function render() {
    const section = active && window.WarEraOps.isEnabled() && onMarketPage() ? findSection() : null;
    const cards = section ? Array.from(section.grid.children) : [];
    const prices = cards.map(findPrice).filter(Boolean);
    // A price we can't read would make the total silently wrong: show nothing then.
    if (!prices.length || prices.length !== cards.length) { removeAll(); return; }

    const total = prices.reduce((sum, p) => sum + p.amount, 0);
    const more = !!section.grid.nextElementSibling; // the game's "load more" button
    const amount = format(total) + (more ? "+" : "");
    const count = `${more ? "first " : ""}${cards.length} item${cards.length === 1 ? "" : "s"}`;
    const key = amount + "|" + count;
    const old = section.link.querySelector(`[${MARKER}]`);
    if (old && old.getAttribute(MARKER) === key) return;
    removeAll();

    const box = document.createElement("div");
    box.setAttribute(MARKER, key);
    box.title = "Total price of your equipment offers, market tax included. You receive this minus the tax." +
      (more ? " Only the offers loaded so far: load more below to include the rest." : "");
    box.style.cssText = "margin-left:auto;display:flex;align-items:baseline;gap:6px;white-space:nowrap;letter-spacing:normal;text-transform:none;";
    const price = prices[0].el.cloneNode(true); // the game's own coin + amount styling
    price.lastElementChild.textContent = amount;
    price.style.fontWeight = "700";
    const label = document.createElement("span");
    label.textContent = count;
    label.style.cssText = "font-size:85%;color:rgba(238,240,244,.65);";
    box.append(price, label);
    section.link.appendChild(box);
  }

  function schedule() {
    if (!active || scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; render(); }, THROTTLE_MS);
  }

  // Only watch the page while you're on the Market page.
  function onPath() {
    if (onMarketPage()) {
      if (observer) return;
      observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      schedule();
    } else if (observer) {
      observer.disconnect();
      observer = null;
      removeAll();
    }
  }

  function activate() {
    active = true;
    pathTimer = setInterval(onPath, 1000);
    onPath();
  }
  function deactivate() {
    active = false;
    if (pathTimer) { clearInterval(pathTimer); pathTimer = null; }
    if (observer) { observer.disconnect(); observer = null; }
    removeAll();
  }

  window.WarEraOps.registerFeature({ name: "marketOffersTotal", activate, deactivate });
})();
