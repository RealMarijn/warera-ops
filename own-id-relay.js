// ISOLATED-world bridge for own-id.js (MAIN world) — see that file's top comment. Asks it for the
// logged-in player's own WarEra id once per page load and stores the answer where the popup (which
// has no page/tab of its own while closed) can read it: browser.storage.local, straight from here —
// no need to round-trip through background.js for this, unlike the WARERA_OPS_* message types the
// popup itself uses, since this never needs an authenticated backend call, just local storage.
(() => {
  "use strict";
  if (window.top !== window) return;

  const CHANNEL = "warera-ops-ownid";
  const STORAGE_KEY = "warEraOwnUserId";

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    if (e.data?.__wops !== CHANNEL || e.data.kind !== "myUserId") return;
    if (e.data.id) browser.storage.local.set({ [STORAGE_KEY]: e.data.id });
  });

  window.postMessage({ __wops: CHANNEL, kind: "requestMyUserId" }, location.origin);
})();
