// WarEra Damage lines — MAIN-world hook.
//
// Runs at document_start, BEFORE the game's own bundle evaluates, so it can replace
// window.WebSocket/window.fetch before the app captures a reference to either. WarEra pushes all
// real-time battle damage over a single long-lived Centrifugo WebSocket; we tap every message and
// forward battle hits to the overlay (which lives in the ISOLATED world) via window.postMessage. We
// also tap the attack/defend button's own fetch call (roundDamages.hit) for the viewer's OWN damage —
// see the own-hit section below.
//
// Centrifugo frame shape we care about (frames can be newline-joined):
//   {"push":{"channel":"battle:<battleId>","pub":{"data":{
//        "type":"new_hit","side":"attacker"|"defender","damages":192, ... }}}}
(() => {
  "use strict";

  const CHANNEL = "warera-dmg-lines"; // postMessage discriminator
  try { document.documentElement.dataset.wdlHook = "0.5.0"; } catch (_) {}
  console.log("[WDL] hook.js v0.5.0 (lasthit + ownhit) loaded");

  const post = (msg) => {
    try {
      window.postMessage({ __wdl: CHANNEL, ...msg }, window.location.origin);
    } catch (_) {
      /* ignore */
    }
  };

  const handleFrame = (frame) => {
    const push = frame && frame.push;
    const channel = push && push.channel;
    const data = push && push.pub && push.pub.data;
    if (!channel || !data || data.type !== "new_hit") return;

    if (channel.startsWith("battleLastHits:")) {
      // Per-hit detail incl. the player (`user`) that dealt it — this is what
      // lets us attribute damage to the player's *country*.
      const lh = data.lastHit || {};
      post({
        kind: "lasthit",
        battleId: channel.slice("battleLastHits:".length),
        side: data.side, // side the hit was dealt for: "attacker" | "defender"
        user: lh.user,
        damages: Number(lh.damages) || 0,
      });
    } else if (channel.startsWith("battle:")) {
      // Aggregate hit — accurate per-side totals/rate, independent of user detail.
      post({
        kind: "hit",
        battleId: channel.slice("battle:".length),
        side: data.side,
        damages: Number(data.damages) || 0,
      });
    }
  };

  const onMessage = (event) => {
    const raw = event && event.data;
    if (typeof raw !== "string") return; // binary/ping frames: ignore
    // A single WS message may contain several newline-separated JSON frames.
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (_) {
        continue;
      }
      handleFrame(frame);
    }
  };

  // ---- own-hit interception (roundDamages.hit) -----------------------------
  // The attack/defend button's own mutation — confirmed live via a devtools capture, POST
  // .../trpc/roundDamages.hit?batch=1, tRPC batch response `[{result:{data:{...}}}]` with fields
  // including battleId, roundId, side, damages (just this one hit) and userRoundDamages (an
  // attacker/defender split of the VIEWER'S OWN cumulative damage so far this round). This is the one
  // place the viewer's own damage can be read INSTANTLY with zero server-side lag — it's literally the
  // mutation's own result, scoped to the request we ourselves just made, unlike
  // battleRanking.getUserRankingPosition (polled from loot-sniper.js), which is confirmed to lag up to
  // a couple of minutes behind a real hit. Used by loot-sniper.js to flip a row green the instant a
  // qualifying hit lands instead of waiting on that laggy ranking endpoint.
  const OWN_HIT_URL_MARKER = "roundDamages.hit";
  const OriginalFetch = window.fetch;
  if (OriginalFetch) {
    window.fetch = new Proxy(OriginalFetch, {
      apply(target, thisArg, args) {
        const resultPromise = Reflect.apply(target, thisArg, args);
        const req = args[0];
        const url = typeof req === "string" ? req : (req && req.url) || "";
        if (typeof url === "string" && url.includes(OWN_HIT_URL_MARKER)) {
          resultPromise.then((res) => {
            try {
              res.clone().json().then((body) => {
                const first = Array.isArray(body) ? body[0] : (body && body["0"]) || body;
                const data = first && first.result && first.result.data;
                if (!data || !data.battleId) return;
                // Loot is awarded from the MERGED (both-sides-combined) ranking, so sum both sides
                // rather than reading just the current hit's side — a player normally only ever has
                // damage on the one side they're actually fighting for, so this is equivalent in the
                // common case, but stays correct if that ever isn't true (e.g. a side switch).
                const urd = data.userRoundDamages;
                const roundTotal = urd ? (Number(urd.attacker) || 0) + (Number(urd.defender) || 0) : null;
                post({
                  kind: "ownHit",
                  battleId: data.battleId,
                  roundId: data.roundId || null,
                  side: data.side,
                  damages: Number(data.damages) || 0,
                  roundTotal,
                  hitId: data._id || null,
                });
              }).catch(() => {});
            } catch (_) { /* ignore */ }
          }).catch(() => {});
        }
        return resultPromise;
      },
    });
  }

  const OriginalWebSocket = window.WebSocket;
  if (!OriginalWebSocket) return;

  // Proxy the constructor so instanceof, static constants, name and prototype
  // are all preserved, and we simply attach an extra passive message listener.
  window.WebSocket = new Proxy(OriginalWebSocket, {
    construct(Target, args) {
      const socket = Reflect.construct(Target, args);
      try {
        socket.addEventListener("message", onMessage);
      } catch (_) {
        /* ignore */
      }
      return socket;
    },
  });
})();
