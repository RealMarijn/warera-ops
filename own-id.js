// Resolves the logged-in WarEra player's own account id, for features that need "my own data" but
// have no page context of their own — currently just the popup's case/craft profit panels (see
// menu.js), which can only reach the extension's storage, never the page's cookies directly.
//
// Runs in MAIN world because it needs a same-origin, cookie-authenticated call (user.getMe) — same
// reasoning as tools/dmg-lines/map.js's own tRPC helpers ("same-origin tRPC calls with the game's
// auth cookies"). own-id-relay.js (ISOLATED world) asks for it via postMessage and forwards the
// answer into browser.storage.local, since MAIN-world scripts have no extension APIs of their own.
(() => {
  "use strict";
  if (window.top !== window) return;

  const CHANNEL = "warera-ops-ownid";
  const CACHE_MS = 5 * 60 * 1000; // user.getMe is cheap, but no reason to re-ask on every request
  let cached = null; // { id, at }

  // Mirrors tools/dmg-lines/map.js's trpcNull exactly (same no-arg query encoding), kept as its own
  // copy here rather than a shared import — this file has to stay a single, dependency-free script.
  async function trpcNull(proc) {
    const input = { json: null, meta: { values: ["undefined"] } };
    const url = "https://api2.warera.io/trpc/" + proc +
      "?batch=1&input=" + encodeURIComponent(JSON.stringify({ 0: input }));
    const r = await fetch(url, { credentials: "include" });
    const j = await r.json();
    const entry = j && j[0];
    if (!entry || entry.error) return null;
    const d = entry.result.data;
    return d && (d.json ?? d);
  }

  async function resolveMyUserId() {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.id;
    let id = null;
    try {
      const me = await trpcNull("user.getMe");
      id = me && me._id ? me._id : null;
    } catch (_) {
      id = null;
    }
    cached = { id, at: Date.now() };
    return id;
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    if (e.data?.__wops !== CHANNEL || e.data.kind !== "requestMyUserId") return;
    resolveMyUserId().then((id) => {
      window.postMessage({ __wops: CHANNEL, kind: "myUserId", id }, location.origin);
    });
  });
})();
