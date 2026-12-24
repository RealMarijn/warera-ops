// Chrome's service_worker field only accepts a single file (no array), unlike content_scripts —
// so this can't share browser-polyfill.js the way the content scripts do; inlined instead.
if (typeof browser === "undefined" && typeof chrome !== "undefined") {
  globalThis.browser = chrome;
}

// api2 is primary; the rest are fallbacks observed in WarEra's own bundle in case one host is down/rate-limited.
const API_HOSTS = ["api2", "api3", "api4", "api5", "api6"].map(
  (h) => `https://${h}.warera.io/trpc`
);

// ── Rate limit ──
// WarEra's API allows 100 requests per 60 s (response headers: ratelimit-policy "100;w=60",
// ratelimit-remaining, ratelimit-reset), and api2…api6 share ONE counter (confirmed: remaining kept
// counting down across hosts). That budget is shared with the game itself — every request we make
// is one the game can't, and once it's used up the player's own hits and page loads get 429s too.
// A tRPC batch of N calls counts as a single request, so heavy features batch.
// So: never retry a 429 (or any other 4xx) on the next host — that only burns 4 more requests on
// the same counter — and after a 429 send nothing until the window resets.
const apiStats = { log: [], remaining: null, limit: null, resetAt: 0, blockedUntil: 0, last429At: 0 };
const API_STATS_WINDOW_MS = 60_000;

function noteApiResponse(res) {
  const num = (h) => { const v = Number(res.headers.get(h)); return Number.isFinite(v) && res.headers.get(h) !== null ? v : null; };
  const remaining = num("ratelimit-remaining"), limit = num("ratelimit-limit"), reset = num("ratelimit-reset");
  if (remaining !== null) apiStats.remaining = remaining;
  if (limit !== null) apiStats.limit = limit;
  if (reset !== null) apiStats.resetAt = Date.now() + reset * 1000;
  if (res.status === 429) {
    const retry = num("retry-after");
    const waitS = retry !== null ? retry : reset !== null ? reset : 30;
    apiStats.blockedUntil = Date.now() + Math.max(5, waitS) * 1000;
    apiStats.last429At = Date.now();
  }
}

async function apiRequest(pathAndQuery, body, label) {
  const left = apiStats.blockedUntil - Date.now();
  if (left > 0) throw new Error(`HTTP 429 (rate limited — paused ${Math.ceil(left / 1000)}s)`);
  const now = Date.now();
  apiStats.log.push({ at: now, label });
  while (apiStats.log.length && now - apiStats.log[0].at > API_STATS_WINDOW_MS) apiStats.log.shift();
  let lastError;
  for (const base of API_HOSTS) {
    let res;
    try {
      res = await fetch(`${base}/${pathAndQuery}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      lastError = err; // network failure: this host may be down — try the next one
      continue;
    }
    noteApiResponse(res);
    if (res.ok) return await res.json();
    lastError = new Error(`HTTP ${res.status} from ${base}`);
    if (res.status < 500) throw lastError; // 429/4xx: the same on every host (shared limit, same input)
  }
  throw lastError ?? new Error("All API hosts failed");
}

function apiStatsSummary() {
  const now = Date.now();
  const recent = apiStats.log.filter((x) => now - x.at <= API_STATS_WINDOW_MS);
  const byLabel = {};
  for (const x of recent) byLabel[x.label] = (byLabel[x.label] || 0) + 1;
  const top = Object.entries(byLabel).sort((a, b) => b[1] - a[1]).slice(0, 4);
  return {
    lastMinute: recent.length, top,
    remaining: apiStats.resetAt > now ? apiStats.remaining : null, limit: apiStats.limit,
    blockedFor: Math.max(0, Math.ceil((apiStats.blockedUntil - now) / 1000)),
    last429Ago: apiStats.last429At ? Math.round((now - apiStats.last429At) / 1000) : null,
  };
}

async function callApi(endpoint, params) {
  return apiRequest(endpoint, params, endpoint);
}

// tRPC request batching: many procedure calls in ONE HTTP request (the same mechanism WarEra's own
// client uses) — `POST /trpc/proc1,proc2,...?batch=1` with body `{0:input0,1:input1,...}` returns an
// array `[{result:{data}}|{error}, ...]` in the same order. Lets heavy features (loot-sniper's
// game-wide scan) collapse hundreds of per-battle calls into a handful of requests, avoiding 429s.
async function callApiBatch(calls) {
  const procs = calls.map((c) => c.endpoint).join(",");
  const body = {};
  calls.forEach((c, i) => { body[i] = c.params || {}; });
  return apiRequest(`${procs}?batch=1`, body, `${calls[0] ? calls[0].endpoint : "batch"} ×${calls.length}`);
}

// Generic passthrough so any feature can call any tRPC endpoint without background.js
// needing a dedicated function per endpoint.
browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "WARERA_OPS_FETCH") {
    return callApi(message.endpoint, message.params);
  }
  if (message?.type === "WARERA_OPS_FETCH_BATCH") {
    return callApiBatch(message.calls);
  }
  if (message?.type === "WARERA_OPS_API_STATS") {
    return Promise.resolve(apiStatsSummary());
  }
  if (message?.type === "WARERA_OPS_AUTHED_FETCH") {
    return authedFetch(message.path, { method: message.method, body: message.body });
  }
  if (message?.type === "WARERA_OPS_AUTH_STATUS") {
    return getAuthStatus();
  }
  if (message?.type === "WARERA_OPS_AUTH_LOGIN") {
    return startLogin(sender && sender.tab);
  }
  if (message?.type === "WARERA_OPS_AUTH_LOGOUT") {
    return logout().then(() => ({ ok: true }));
  }
  return undefined;
});

// ── Toolbar icon: toggles the in-page WarEra Ops window (ops-window.js) ──
// There's no popup anymore. On a WarEra tab, the click flips opsWindowVisible (every WarEra tab's
// window follows that key). Anywhere else, it brings up a WarEra tab — an existing one if there is
// one, else a new one — with the window opened.
const WARERA_APP = "https://app.warera.io/";
browser.action.onClicked.addListener(async (tab) => {
  const { opsWindowVisible } = await browser.storage.local.get("opsWindowVisible");
  if (tab?.url?.startsWith(WARERA_APP)) {
    await browser.storage.local.set({ opsWindowVisible: !opsWindowVisible });
    return;
  }
  await browser.storage.local.set({ opsWindowVisible: true });
  const [existing] = await browser.tabs.query({ url: WARERA_APP + "*" });
  if (existing) {
    await browser.tabs.update(existing.id, { active: true });
    // No windows API on Firefox for Android (one window, tabs only).
    if (browser.windows) await browser.windows.update(existing.windowId, { focused: true });
  } else {
    await browser.tabs.create({ url: WARERA_APP });
  }
});

// ── Host permissions check ──
// MV3 host permissions are user-revocable in Firefox, and Firefox for Android neither shows a
// pending grant nor lets the user edit grants in its add-ons manager — without app.warera.io the
// content scripts simply never run there, with no visible reason. So if the grant is missing, open
// grant.html, whose button asks for it (permissions.request needs a click in an extension page).
// At most once per extension version, though: someone who deliberately limited site access (Chrome's
// "On click" / "On specific sites", or removing it in Firefox) shouldn't get this tab at every start.
const REQUIRED_ORIGINS = (browser.runtime.getManifest().host_permissions || []).slice();
const GRANT_PROMPT_KEY = "grantPromptVersion"; // version the access page was last opened for
async function checkHostPermissions() {
  try {
    if (!browser.permissions || !REQUIRED_ORIGINS.length) return;
    if (await browser.permissions.contains({ origins: REQUIRED_ORIGINS })) return;
    const version = browser.runtime.getManifest().version;
    if ((await browser.storage.local.get(GRANT_PROMPT_KEY))[GRANT_PROMPT_KEY] === version) return;
    await browser.storage.local.set({ [GRANT_PROMPT_KEY]: version });
    const url = browser.runtime.getURL("grant.html");
    const [open] = await browser.tabs.query({ url });
    if (open) await browser.tabs.update(open.id, { active: true });
    else await browser.tabs.create({ url });
  } catch (err) {
    console.warn("[WarEra Ops] host permission check failed", err);
  }
}
browser.runtime.onInstalled.addListener(checkHostPermissions);
browser.runtime.onStartup.addListener(checkHostPermissions);

// ── Discord-login + token system (whitelist-gated access to our own backend) ──
//
// This background script owns the whole client-side auth lifecycle: pairing
// (see rijksoverheid_web/app/routers/extension_auth.py for the server side),
// token storage, and lazy refresh-on-demand. Content scripts and the popup
// never see a raw token — they go through the message types above.
//
// Storage keys (chrome.storage.local, so this is per-browser-profile — not
// synced — meaning each browser install needs its own one-time login, which
// is the point: sync would silently propagate a session to every device
// signed into the same account).
const BACKEND = "https://warera.realmarijn.nl";
const PAIR_POLL_INTERVAL_MS = 1500;
const PAIR_TIMEOUT_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000; // refresh this long before actual expiry

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getStoredAuth() {
  const v = await browser.storage.local.get([
    "wopsAccessToken", "wopsAccessExp", "wopsRefreshToken", "wopsUser",
  ]);
  return {
    accessToken: v.wopsAccessToken || null,
    accessExp: v.wopsAccessExp || 0,
    refreshToken: v.wopsRefreshToken || null,
    user: v.wopsUser || null,
  };
}

async function storeAuth({ access_token, access_expires_in, refresh_token, user }) {
  const current = await getStoredAuth();
  await browser.storage.local.set({
    wopsAccessToken: access_token,
    wopsAccessExp: Date.now() + access_expires_in * 1000,
    wopsRefreshToken: refresh_token,
    wopsUser: user || current.user || null,
  });
}

async function clearStoredAuth() {
  await browser.storage.local.remove([
    "wopsAccessToken", "wopsAccessExp", "wopsRefreshToken", "wopsUser", FEATURES_KEY,
  ]);
}

// ── per-user feature flags ──
// Some tabs are only for members of a specific Discord server (e.g. the loot sniper). The backend
// checks that membership with a bot and answers GET /api/ext/features → { features: ["loot-sniper", …] }.
// Cached in storage for FEATURES_TTL_MS (and re-read whenever the access token changes, via the
// content scripts' auth check), so leaving the server takes effect within minutes. On a network
// error the last known list is kept, so tabs don't flicker away on a hiccup.
const FEATURES_KEY = "wopsFeatures"; // { list: string[], at: ms }
const FEATURES_TTL_MS = 10 * 60 * 1000;
let featuresInFlight = null;
async function getFeatures(token) {
  const cached = (await browser.storage.local.get(FEATURES_KEY))[FEATURES_KEY];
  if (cached && Array.isArray(cached.list) && Date.now() - cached.at < FEATURES_TTL_MS) return cached.list;
  if (featuresInFlight) return featuresInFlight;
  featuresInFlight = (async () => {
    try {
      const res = await fetch(`${BACKEND}/api/ext/features`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const list = Array.isArray(j && j.features) ? j.features.filter((f) => typeof f === "string") : [];
      await browser.storage.local.set({ [FEATURES_KEY]: { list, at: Date.now() } });
      return list;
    } catch (_) {
      return cached && Array.isArray(cached.list) ? cached.list : [];
    } finally {
      featuresInFlight = null;
    }
  })();
  return featuresInFlight;
}

// Best-effort broadcast so an open popup can update live during/after login.
// Rejects with "Could not establish connection" when nothing is listening
// (e.g. popup closed) — that's expected, not an error.
function broadcastAuthChanged() {
  browser.runtime.sendMessage({ type: "WARERA_OPS_AUTH_CHANGED" }).catch(() => {});
}

// Serializes concurrent refresh attempts within THIS worker instance — see getValidAccessToken's
// comment below for why this exists, and why it's not sufficient by itself. null whenever no
// refresh is currently in progress in this instance.
let refreshInFlight = null;

// Cross-instance lock: refreshInFlight above only dedupes calls landing in the SAME live service
// worker. Chrome can kill and respawn this worker at any time (idle timeout, memory pressure,
// computer sleep) — each respawn resets refreshInFlight to null, so two calls arriving in two
// different instances a moment apart had no way to know about each other, and could each fire
// their own /api/ext/auth/refresh with the same (about-to-be-stale) token. storage.local survives
// a respawn, so a short-lived marker there closes most of that gap: before starting a fresh
// refresh, check whether another (possibly now-dead) instance claimed one recently, and if so,
// wait briefly for that instance's result instead of racing it. This narrows the remaining window
// to the gap between reading and writing the lock itself (storage.local has no atomic
// compare-and-swap) — the backend's grace-window handling (rotate_extension_session /
// ext_auth_refresh in wareraNL-bot) is what makes anything that still slips through harmless
// (re-answers an unlucky loser with the same token pair instead of revoking the session) rather
// than this trying to be a perfect mutex.
const REFRESH_LOCK_KEY = "wopsRefreshLockAt";
const REFRESH_LOCK_TTL_MS = 15_000; // generous vs. a normal refresh's round-trip time
const REFRESH_LOCK_POLL_MS = 250;
const REFRESH_LOCK_POLL_ATTEMPTS = 8; // ~2s total

// Waits to see if the instance that set `lockAt` finishes (and stores a fresh token) before we'd
// give up and attempt our own refresh. Returns the fresh token, or undefined if we should stop
// waiting and reassess (lock cleared/changed, or we simply ran out of patience).
async function waitForOtherRefresh(lockAt) {
  for (let i = 0; i < REFRESH_LOCK_POLL_ATTEMPTS; i++) {
    await sleep(REFRESH_LOCK_POLL_MS);
    const auth = await getStoredAuth();
    if (auth.accessToken && auth.accessExp - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) {
      return auth.accessToken; // the other instance finished and stored a fresh token
    }
    const stored = await browser.storage.local.get(REFRESH_LOCK_KEY);
    if (stored[REFRESH_LOCK_KEY] !== lockAt) return undefined; // lock cleared/changed — stop waiting
  }
  return undefined; // gave up — caller will attempt its own refresh
}

// Returns a live access token, refreshing it first if it's missing/near-expiry.
// Refresh tokens rotate on every use (see extension_tokens.py) — a session that
// was revoked server-side (logged out elsewhere, de-whitelisted, or a shared
// token got caught by reuse detection) surfaces here as a failed refresh, which
// clears local state so the UI falls back to "logged out" instead of retrying
// forever with a dead token. A refresh request that never got a response at all
// (offline, DNS hiccup, the service worker dying mid-fetch, ...) is different: the
// token was never actually presented in a way the server could react to, so it's
// still perfectly valid — that case fails this one attempt without touching
// stored auth, instead of wiping a perfectly good session over a network blip.
async function getValidAccessToken() {
  const auth = await getStoredAuth();
  if (!auth.refreshToken) return null;
  if (auth.accessToken && auth.accessExp - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return auth.accessToken;
  }
  if (refreshInFlight) return refreshInFlight;

  const existingLock = (await browser.storage.local.get(REFRESH_LOCK_KEY))[REFRESH_LOCK_KEY];
  if (existingLock && Date.now() - existingLock < REFRESH_LOCK_TTL_MS) {
    const got = await waitForOtherRefresh(existingLock);
    if (got) return got;
    // Timed out waiting, or the other instance's attempt cleared/failed — fall through and try.
  }

  refreshInFlight = (async () => {
    const myLock = Date.now();
    await browser.storage.local.set({ [REFRESH_LOCK_KEY]: myLock });
    try {
      // Re-check in case the wait above (or another instance entirely) already refreshed this.
      const latest = await getStoredAuth();
      if (latest.accessToken && latest.accessExp - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) {
        return latest.accessToken;
      }

      let res;
      try {
        res = await fetch(`${BACKEND}/api/ext/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: latest.refreshToken }),
        });
      } catch (err) {
        console.warn("[WarEra Ops] token refresh request failed (network), keeping existing auth:", err);
        return null;
      }

      if (!res.ok) throw new Error(`refresh rejected: HTTP ${res.status}`);
      const data = await res.json();
      await storeAuth({ ...data, user: latest.user });
      broadcastAuthChanged();
      return data.access_token;
    } catch (err) {
      console.warn("[WarEra Ops] token refresh rejected, logging out locally:", err);
      await clearStoredAuth();
      broadcastAuthChanged();
      return null;
    } finally {
      refreshInFlight = null;
      const stored = await browser.storage.local.get(REFRESH_LOCK_KEY);
      if (stored[REFRESH_LOCK_KEY] === myLock) await browser.storage.local.remove(REFRESH_LOCK_KEY);
    }
  })();
  return refreshInFlight;
}

// Whitelist-gated features whose popup toggle should default ON the first time someone actually
// becomes whitelisted — rather than leaving them opt-in-forever behind a switch nobody knows to
// flip. Only applies to a key that has literally never been touched (undefined in storage); once a
// user has made any explicit choice — on or off — this never overrides it again. Called once per
// successful NEW pairing (not on routine token refresh), so it fires exactly once per account.
const PREMIUM_DEFAULT_ON_KEYS = ["lootThresholdsEnabled"];
async function enableDefaultsOnFirstLogin() {
  const stored = await browser.storage.local.get(PREMIUM_DEFAULT_ON_KEYS);
  const toSet = {};
  for (const key of PREMIUM_DEFAULT_ON_KEYS) if (stored[key] === undefined) toSet[key] = true;
  if (Object.keys(toSet).length) await browser.storage.local.set(toSet);
}

async function getAuthStatus() {
  const token = await getValidAccessToken();
  if (!token) return { loggedIn: false };
  const auth = await getStoredAuth();
  // Also applied here, not just right after a fresh pairing — so anyone already logged in from
  // before PREMIUM_DEFAULT_ON_KEYS existed gets the same one-time default, the first time any
  // content script's auth check runs after updating, without needing to log out and back in.
  // enableDefaultsOnFirstLogin() only ever writes a key that's still genuinely untouched, so this
  // being called often (every poller's auth check) is harmless — it's a no-op once applied.
  await enableDefaultsOnFirstLogin();
  return { loggedIn: true, username: auth.user?.username || null, features: await getFeatures(token) };
}

// Protected-backend passthrough for content scripts/popup, mirroring callApi()'s
// role for the public WarEra API above — but authenticated and whitelist-gated.
async function authedFetch(path, { method = "GET", body } = {}) {
  const token = await getValidAccessToken();
  if (!token) {
    const err = new Error("not_logged_in");
    err.code = "not_logged_in";
    throw err;
  }
  const res = await fetch(`${BACKEND}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${path}`);
  return res.json();
}

// Kicks off the pairing handshake: opens a real Discord-login tab, then polls
// our backend until that tab's login completes (approved/denied) or times out.
// See extension_pairing.py for why this is poll-based rather than push-based —
// it's the one approach that needs no browser-specific identity API and no
// extension-ID coupling, so it behaves identically on Chrome and Firefox.
async function startLogin(senderTab) {
  // Everything in here used to be able to throw (a bad tabs.create call, a
  // network error on the initial fetch, ...) with nothing catching it — that
  // rejects the message-response promise, which the popup's `await
  // sendMessage(...)` doesn't catch either, so the UI was left stuck showing
  // "waiting for the tab" forever with no tab and no error. Catch everything
  // here and always resolve to a {ok, reason} the popup can actually render.
  try {
    const startRes = await fetch(`${BACKEND}/api/ext/pair/start`, { method: "POST" });
    if (!startRes.ok) return { ok: false, reason: "start_failed" };
    const { pairing_code: code, login_url } = await startRes.json();

    // Remember where the user came from (the WarEra tab whose Settings tab started the login, or
    // the active tab when it came from the toolbar popup) so we can return there afterwards.
    const originTab = senderTab || (await activeTab());
    let loginTab;
    try {
      loginTab = await browser.tabs.create({ url: login_url });
    } catch (err) {
      console.error("[WarEra Ops] tabs.create failed:", err);
      return { ok: false, reason: "tab_open_failed" };
    }

    const result = await pollAfterTabOpen(code);
    if (result.ok) await returnFromLoginTab(loginTab, originTab);
    return result;
  } catch (err) {
    console.error("[WarEra Ops] startLogin failed:", err);
    return { ok: false, reason: "error" };
  }
}

async function activeTab() {
  try {
    const [t] = await browser.tabs.query({ active: true, currentWindow: true });
    return t || null;
  } catch (_) {
    return null;
  }
}

// After a successful login: close the "you're linked" tab (only if it's still on our backend, so a
// tab the user has since navigated elsewhere is left alone) and switch back to the tab the login
// started from — or to any open WarEra tab if that one is gone. A denied/failed login keeps its tab
// open so the reason stays readable.
async function returnFromLoginTab(loginTab, originTab) {
  let back = null;
  if (originTab && originTab.id != null) {
    try { back = await browser.tabs.get(originTab.id); } catch (_) { back = null; }
  }
  if (!back) {
    try { [back] = await browser.tabs.query({ url: WARERA_APP + "*" }); } catch (_) { back = null; }
  }
  try {
    if (back) {
      await browser.tabs.update(back.id, { active: true });
      if (browser.windows) await browser.windows.update(back.windowId, { focused: true });
    }
  } catch (_) { /* best-effort */ }
  if (loginTab && loginTab.id != null && (!back || back.id !== loginTab.id)) {
    try {
      const t = await browser.tabs.get(loginTab.id);
      if (t && typeof t.url === "string" && t.url.startsWith(BACKEND)) await browser.tabs.remove(t.id);
    } catch (_) { /* already closed by the user */ }
  }
}

async function pollAfterTabOpen(code) {
  const deadline = Date.now() + PAIR_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(PAIR_POLL_INTERVAL_MS);
    let data;
    try {
      const r = await fetch(`${BACKEND}/api/ext/pair/poll?code=${encodeURIComponent(code)}`);
      data = await r.json();
    } catch (_) {
      continue; // transient network hiccup — keep polling until the deadline
    }
    if (data.status === "approved") {
      await browser.storage.local.remove(FEATURES_KEY); // possibly a different Discord account now
      await storeAuth({
        access_token: data.access_token,
        access_expires_in: data.access_expires_in,
        refresh_token: data.refresh_token,
        user: data.user,
      });
      await enableDefaultsOnFirstLogin();
      broadcastAuthChanged();
      return { ok: true, user: data.user };
    }
    if (data.status === "denied") return { ok: false, reason: data.reason || "denied" };
    if (data.status === "expired") return { ok: false, reason: "expired" };
    // "pending" / "claimed" (stray duplicate) -> keep polling
  }
  return { ok: false, reason: "timeout" };
}

async function logout() {
  const auth = await getStoredAuth();
  if (auth.refreshToken) {
    try {
      await fetch(`${BACKEND}/api/ext/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: auth.refreshToken }),
      });
    } catch (_) {
      // best-effort server-side revoke; clearing local state below still logs us out here
    }
  }
  await clearStoredAuth();
  broadcastAuthChanged();
}
