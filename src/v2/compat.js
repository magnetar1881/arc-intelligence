"use strict";
// Compatibility for the existing /api/whales route (spec sections 10, 12).
// Same row shape as before (txHash, wallet, token, amount, type, timestamp, source, direction) so current
// pages keep working, but one row per WALLET SIDE: a transfer yields a WHALE_OUT row and a WHALE_IN row.
// Rows from the legacy sampling scanner are appended only after the adaptive history and are marked partial.

const { whaleFeed } = require("./queries-whales");
const { legacyFeed } = require("./legacy");

const legacyTimestamp = (iso) => (iso ? iso.slice(0, 19).replace("T", " ") : null);

function toLegacyShape(r) {
  return {
    txHash: r.txHash, wallet: r.wallet, token: r.asset, amount: Number(r.amount), type: r.direction === "OUT" ? "WHALE_OUT" : "WHALE_IN",
    timestamp: legacyTimestamp(r.timestamp), source: null, direction: null, coverage: r.coverage, amountExact: r.amount,
  };
}

async function compatWhales(store, legacyDb, limit) {
  const page = await whaleFeed(store, { limit: Math.max(1, Math.ceil(limit / 2) + 2), cursor: null, asset: null, direction: null, includeMintBurn: false, wallet: null });
  let rows = page.data.filter((r) => r.timestamp).map(toLegacyShape);
  if (rows.length < limit && legacyDb) {
    const oldest = rows.length ? rows[rows.length - 1].timestamp : null;
    const tail = await legacyFeed(legacyDb, { limit: limit - rows.length, beforeIso: oldest ? oldest.replace(" ", "T") + "Z" : null });
    rows = rows.concat(tail.map((r) => ({ txHash: r.txHash, wallet: r.wallet, token: r.asset, amount: r.amount, type: r.direction === "OUT" ? "WHALE_OUT" : "WHALE_IN", timestamp: legacyTimestamp(r.timestamp), source: r.bridgeSource, direction: r.bridgeDirection, coverage: "legacy_partial" })));
  }
  return rows.slice(0, limit);
}

module.exports = { compatWhales, toLegacyShape };
