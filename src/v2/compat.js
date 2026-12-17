"use strict";
// Compatibility for the existing /api/whales route (spec sections 10, 12).
// Same row shape as before (txHash, wallet, token, amount, type, timestamp, source, direction) and the same contract as the
// original route: ONE row per transfer, never the sender's and the recipient's row of the same transfer ("to avoid
// double-counting IN + OUT legs of the same transfer"). A transfer has two sides; the feed keeps the sender side (WHALE_OUT).
// /api/v2/whales and Whale Radar call whaleFeed directly and keep showing both wallet sides.
// Rows from the legacy sampling scanner are appended only after the adaptive history and are marked partial.

const { whaleFeed } = require("./queries-whales");
const { legacyFeed } = require("./legacy");

const legacyTimestamp = (iso) => (iso ? iso.slice(0, 19).replace("T", " ") : null);
const MAX_PAGES = 6; // bounded: only the newest transfers that still wait for a block timestamp are ever skipped

function toLegacyShape(r) {
  return {
    txHash: r.txHash, wallet: r.wallet, token: r.asset, amount: Number(r.amount), type: r.direction === "OUT" ? "WHALE_OUT" : "WHALE_IN",
    timestamp: legacyTimestamp(r.timestamp), source: null, direction: null, coverage: r.coverage, amountExact: r.amount,
  };
}

// Keeps the first-seen order. Per key the largest amount wins; on a tie the sender side (OUT) does, as the original did in practice.
function onePerKey(rows, keyOf, isOut, amountOf) {
  const best = new Map(), order = [];
  for (const r of rows) {
    const k = keyOf(r), cur = best.get(k);
    if (!cur) { best.set(k, r); order.push(k); continue; }
    const a = amountOf(r), b = amountOf(cur);
    if (a > b || (a === b && isOut(r) && !isOut(cur))) best.set(k, r);
  }
  return order.map((k) => best.get(k));
}

// The newest `limit` transfers (txHash + logIndex), sender side only. whaleFeed counts transfers and expands each into its two rows.
async function adaptiveTransfers(store, limit) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < MAX_PAGES && out.length < limit; i++) {
    const page = await whaleFeed(store, { limit: limit - out.length, cursor, asset: null, direction: null, includeMintBurn: false, wallet: null });
    const sides = onePerKey(page.data, (r) => `${r.txHash}:${r.logIndex}`, (r) => r.direction === "OUT", (r) => Number(r.amount));
    out.push(...sides.filter((r) => r.timestamp)); // a transfer without a block timestamp yet is not shown (and does not use up the limit)
    if (!page.page.hasMore) break;
    cursor = page.page.nextCursor;
  }
  return out.slice(0, limit).map(toLegacyShape);
}

async function compatWhales(store, legacyDb, limit) {
  let rows = await adaptiveTransfers(store, limit);
  if (rows.length < limit && legacyDb) {
    const need = limit - rows.length;
    const oldest = rows.length ? rows[rows.length - 1].timestamp : null;
    // legacy rows are one per wallet side (at most two per transaction), so ask for twice as many and keep one per txHash
    const raw = await legacyFeed(legacyDb, { limit: need * 2 + 2, beforeIso: oldest ? oldest.replace(" ", "T") + "Z" : null });
    const tail = onePerKey(raw, (r) => r.txHash, (r) => r.direction === "OUT", (r) => Number(r.amount)).slice(0, need);
    rows = rows.concat(tail.map((r) => ({ txHash: r.txHash, wallet: r.wallet, token: r.asset, amount: r.amount, type: r.direction === "OUT" ? "WHALE_OUT" : "WHALE_IN", timestamp: legacyTimestamp(r.timestamp), source: r.bridgeSource, direction: r.bridgeDirection, coverage: "legacy_partial" })));
  }
  return rows.slice(0, limit);
}

module.exports = { compatWhales, toLegacyShape };
