<img src="icons/icon128.png" width="96" height="96" alt="WarEra Ops icon">

# WarEra Ops

A browser extension (Firefox and Chrome, Manifest V3) that adds extra stats, a live battle damage tracker, and map overlays (bases, bunkers, resistance, core country colors, proxy countries) to the [WarEra](https://app.warera.io) browser game — mostly pulled from WarEra's own public API, with some whitelist-gated features backed by a companion server — styled to match the game's own UI.

## Table of contents

- [Screenshots](#screenshots)
- [Features](#features)
  - [Profile & inventory](#profile--inventory)
  - [Country & MU](#country--mu)
  - [Battles](#battles)
  - [Map](#map)
  - [Notifications](#notifications)
  - [Extension controls](#extension-controls)
- [Signing in with Discord](#signing-in-with-discord)
- [Installing](#installing)
  - [1. Download it](#1-download-it)
  - [2. Load it in Chrome (or Edge, Brave, and other Chromium browsers)](#2-load-it-in-chrome-or-edge-brave-and-other-chromium-browsers)
  - [3. Load it in Firefox](#3-load-it-in-firefox)

## Screenshots

<img src="docs/screenshots/damage-tracker-country.png" alt="LIVE Damage tracker showing where one country is dealing damage in battles" width="100%">

<img src="docs/screenshots/damage-tracker-battle.png" alt="LIVE Damage tracker showing where the damage in a battle is coming from" width="100%">

## Features

### Profile & inventory

- **Profile pages** — extra ranking tiles: Elite cases opened, Health, Hunger, Damage Today (whitelist-gated). Hover the elite cases tile for a loot rarity breakdown, or the Damage Today tile for the last 7 game days.
- **Inventory page** — "Export JSON" button next to Craft/Dismantle, for your full items and equipment.
- **Market page** — the total price (market tax included) and number of your own equipment offers, in the "Equipment offers" header.
- **Craft advisor** (window tab) — per rarity, the expected profit and ROI of crafting one item at today's market prices (per-roll prices when logged in). Below it, **Plan a craft run**: pick a rarity and a gold budget; your scraps, steel, gold and market tax are filled in from the game, and it shows how many you can craft, what to buy, the likely profit with a likely range, and the chance of ending in profit (simulated, rolls included when logged in).
- **Battle loot** (window tab) — the equipment you really got from battles, per day: how many of each rarity, the total value, and each item with its stats and value (exact stats when logged in, WarEra's averages otherwise). Loads the newest 100 items, older days on request. Cases and money aren't included.
- **Employee** (window tab + Companies page) — advice for your hired employees: warnings (losing money, close to quitting, retiring soon, broken or worn tool, trait mismatches like a Loner with coworkers), which tool to give to whom (free tools and swaps between employees), better arrangements across your companies (checked with the game's own simulator), who to replace, and the best training card and hiring candidate marked right in the game's Train and Recruit dialogs. On the Companies page every employee gets a small badge row (days until retirement, top warnings). Advice only — it never moves, fires, hires or trains anyone.
- **Top HUD, while debuffed** — a red line on the Health and Hunger bars at the lowest level that still regens back to full before the debuff ends, with how much you can spend until there. On phones the amounts are next to the debuff countdown.

### Country & MU

- **Country pages** — Region Diff and Country Bounty tiles, plus Tax Revenue and Damage Today tiles (whitelist-gated, hover Damage Today for the last 7 game days). Shows a "(proxy of X)" badge if the country is currently a proxy (see [Map](#map)).
- **MU pages** — Bounty, # players in buff/debuff, Invested Money, and Damage Today (whitelist-gated, hover for the last 7 game days) tiles. Every help request shows whether that player is in war or eco, green when to give health (eco, or war with a pill active) and red when to wait. In your own MU a **Help green** button helps only the green ones, with one click; it loads the whole list first, including the requests behind "Show more".
- **Country/MU account pages** — total inventory value (money + all items at market price, plus open buy/sell market orders).

### Battles

- **Battle pages** — true total money earned per side, from the full battle ranking rather than just what's scrolled into view.
- **LIVE Damage tracker** — floating window(s) with real-time damage-flow lines per battle, colour-coded and sized by country, plus a K/min timeline. Pick any active battle from a searchable dropdown; open several windows to watch multiple battles at once.
- **Country/MU damage** — a companion window that tracks one country's/MU's damage across every active battle it's involved in, including via allies/mercenaries — Total or Now (since last reset), colour-split by attacker/defender ratio, plus its own timeline.
- **Damage bonuses** — a "Bonuses" button beside each side's own bonus number, showing the Citizens/Allies/Pact/Other breakdown on hover.
- **Loot sniper** (off by default — opt-in; only for logged-in members of one specific Discord server, hidden for everyone else) — a floating panel: pick one or more gear rarities and it lists the ongoing battles where loot of those rarities is snipeable right now, cheapest (least damage needed) first, split into per-round and per-battle reward pools. Rows turn green once you've already dealt enough damage to qualify, and are clickable to jump straight to that battle. Scans WarEra's own API client-side — no backend — but gated behind Discord login and server membership as a matter of access policy.
- **Loot thresholds** (off by default — opt-in) — on a battle page, shows the minimum damage needed per gear rarity to still snipe that item, right in the battle's own UI. No login needed.

### Map

- **Military bases / Bunkers** (whitelist-gated) — marks regions with an active or activating base/bunker, with a live countdown and a toast alert when one lights up. Also marks a region still on cooldown from its last upgrade/downgrade (a clock icon + time remaining), even if the base/bunker itself is currently disabled.
- **Resistance** (whitelist-gated) — each region's current/max resistance, colour-coded, on the map.
- **Core country colors** — colours regions by their *original* owner instead of whoever currently controls them.
- **Capitals & unlinked regions** — marks each country's capital and any region cut off from its capital with a small icon. Can't be used together with Core country colors.
- **Proxy countries** (whitelist-gated) — flags puppet countries and shows the controlling ("origin") country's flag on the map.
- **Priority lines** - shows the priority + duration & direction of wars between countries

### Notifications

- **Intel feed** (whitelist-gated) — toast notifications from a third-party WarEra-watching service: attack vectors, suspicious border activity, alliance/NAP changes, resistance spikes, sworn enemies, proxy takeovers, and new articles.

### Extension controls

- **Popup menu** (toolbar icon) — toggle Extra stats, Damage tracker, Country damage, Core country colors, and Proxy countries directly; expand **Map features**, **Battle features**, or **Inventory** for the rest. Sign in with Discord here too, for features that need it.

## Signing in with Discord

A few features need data that isn't in WarEra's own public API, so they're served by a small companion server instead and gated to a Discord whitelist:

- Military base, bunker, and resistance icons on the map
- Daily/Weekly/Monthly Tax Revenue tiles on country pages
- Proxy countries on the map, and the matching "(proxy of X)" badge on country pages
- The Intel feed notifications
- The Damage Today tile on profile, country, and MU pages

Everything else in this extension (most profile/country/MU/battle stats, the damage tracker, country damage, core country colors) works without signing in.

To sign in:

1. Open the popup (click the WarEra Ops icon in your toolbar) and scroll to the bottom.
2. Click **Login with Discord**. A new tab opens to complete the Discord login.
3. If your Discord account is on the whitelist, the popup shows "Logged in as &lt;your name&gt;" and the gated rows (Military bases / Bunkers / Resistance / Proxy countries under Map features, Intel feed, the tax tiles + proxy badge on country pages, and the Damage Today tile on profile/country/MU pages) become available.
4. If it isn't, you'll see "That Discord account isn't on the WarEra Ops whitelist." — reach out to **RealMarijn** in-game or on Discord to request access.

Click **Logout** in the popup at any time to sign out again; that immediately revokes the session on the server. See the [Privacy Policy](https://warera.realmarijn.nl/privacy) for exactly what's stored on each side.

## Installing

The extension isn't required to come from a store — you can load it straight from a downloaded copy of this repository.

### 1. Download it

Go to the [GitHub repository](https://github.com/RealMarijn/warera-ops) and either:
- click **Code → Download ZIP** and unzip it somewhere, or
- clone it: `git clone https://github.com/RealMarijn/warera-ops.git`

Either way you should end up with a folder that has `manifest.json` directly inside it — that's the folder you'll point your browser at below.

### 2. Load it in Chrome (or Edge, Brave, and other Chromium browsers)

1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the folder from step 1.
4. The WarEra Ops icon appears in your toolbar. Open [app.warera.io](https://app.warera.io) to see it in action.

### 3. Load it in Firefox

Firefox only allows unsigned extensions to be loaded *temporarily* — they're removed on browser restart and need to be reloaded each session.

1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select the `manifest.json` file inside the folder from step 1.
4. The WarEra Ops icon appears in your toolbar. Open [app.warera.io](https://app.warera.io) to see it in action.

If you update the downloaded files later, click **Reload** next to the extension on that same `about:debugging` page (Chrome: the reload icon on `chrome://extensions`) to pick up the changes.
