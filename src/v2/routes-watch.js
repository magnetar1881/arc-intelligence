"use strict";
// Watch routes. The watchlist itself stays in the user's browser (existing behavior); the server only answers
// "what happened to these wallets since this cursor". Wallets are sent in a POST body so they do not end up in access logs.

const express = require("express");
const H = require("./http");
const { watchEvents, securityEventsFor } = require("./watch");

const docs = [
  { method: "post", path: "/watch/events", tag: "Watch", summary: "Incremental, cursor-based events for up to 20 watched wallets (IN and OUT kept distinct, personal thresholds, optional verified security events).", params: [] },
];

function register(router, ctx) {
  const { wrap, cfg } = ctx;
  router.post("/watch/events", express.json({ limit: "8kb" }), wrap(async (req, res) => {
    const b = req.body && typeof req.body === "object" ? req.body : {};
    const allowed = new Set(["wallets", "assets", "minUnits", "direction", "cursor", "sinceMinutes", "limit", "includeSecurity", "securityAfterId"]);
    for (const k of Object.keys(b)) if (!allowed.has(k)) throw H.bad(`unknown field: ${String(k).slice(0, 30)}`);
    if (!Array.isArray(b.wallets) || !b.wallets.length) throw H.bad("wallets must be a non-empty array");
    if (b.wallets.length > cfg.watch.maxAddresses) throw H.bad(`at most ${cfg.watch.maxAddresses} wallets can be watched`);
    const wallets = [...new Set(b.wallets.map((w) => H.address(w, "wallet")))];
    const assets = b.assets === undefined ? ["USDC", "EURC"] : (Array.isArray(b.assets) ? b.assets : []).map((a) => H.asset(a));
    if (!assets.length) throw H.bad("assets must list USDC and/or EURC");
    const minUnits = b.minUnits === undefined ? cfg.watch.defaultThresholdUnits : H.intParam(b.minUnits, { name: "minUnits", min: 0, max: 1000000000, dflt: cfg.watch.defaultThresholdUnits });
    const direction = H.oneOf(b.direction, ["IN", "OUT"], "direction", null);
    const limit = H.intParam(b.limit, { name: "limit", min: 1, max: 200, dflt: 50 });
    const sinceMinutes = b.sinceMinutes === undefined ? 0 : H.intParam(b.sinceMinutes, { name: "sinceMinutes", min: 1, max: 1440, dflt: 0 });
    const cursor = H.decodeCursor(b.cursor, { b: "number", l: "number", t: "string" });
    const store = await ctx.needStore();
    const r = await watchEvents(store, { wallets: wallets.map((w) => w.toLowerCase()), assets, minUnits, direction, cursor, sinceMinutes, limit });
    const body = { events: r.events, cursor: H.encodeCursor(r.nextCursor), hasMore: r.hasMore };
    if (b.includeSecurity) {
      if (!cfg.features.sentinel) body.security = { enabled: false, events: [] };
      else { const s = await securityEventsFor(store, wallets.map((w) => w.toLowerCase()), Number(b.securityAfterId) || 0); body.security = { enabled: true, events: s.events, nextAlertId: s.nextAlertId }; }
    }
    H.sendData(res, { data: body }, { cache: "no-store", meta: { mode: r.mode, note: "Events carry an eventId that includes direction and wallet. Clients deduplicate on eventId, not on txHash." } });
  }));
}

module.exports = { docs, register };
