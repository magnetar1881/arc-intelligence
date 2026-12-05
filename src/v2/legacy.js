"use strict";
// Read-only compatibility with the legacy whales table (spec section 10).
//
// Investigation result (src/scanner/blockScanner.js): the legacy `direction` column is NOT the transfer
// direction. It holds the CCTP bridge direction ("OUT" = burn on Arc, "IN" = mint on Arc) and is only
// written when a CCTP signature is found, so it is NULL for every ordinary transfer. The transfer
// direction is stored in `type`: the scanner inserts a WHALE_OUT row for the sender and a WHALE_IN row
// for the recipient from the same code path. Direction is therefore derived from `type` at read time.
// Nothing is written to the legacy tables; no block numbers or log indexes are invented.

const DIRECTION_SQL = `CASE type WHEN 'WHALE_OUT' THEN 'OUT' WHEN 'WHALE_IN' THEN 'IN' ELSE NULL END`;

function legacyIso(ts) {
  if (!ts) return null;
  const d = new Date(String(ts).replace(" ", "T") + "Z"); // legacy timestamps are CURRENT_TIMESTAMP (UTC)
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeLegacyRow(r) {
  const derived = r.type === "WHALE_OUT" ? "OUT" : r.type === "WHALE_IN" ? "IN" : null;
  return {
    txHash: r.txHash,
    wallet: String(r.wallet || "").toLowerCase(),
    asset: String(r.token || "").toUpperCase(),
    amount: r.amount, // legacy REAL, approximate by nature
    amountExact: false,
    direction: derived,
    directionEvidence: derived ? "derived_from_type" : "unknown",
    bridgeDirection: r.direction || null, // stored legacy value: CCTP direction only
    bridgeSource: r.source || null,
    timestamp: legacyIso(r.timestamp),
    coverage: "legacy_partial",
  };
}

async function inspectLegacy(legacyDb) {
  const one = (sql) => legacyDb.get(sql);
  const rows = (await one("SELECT COUNT(*) n FROM whales")).n;
  const distinctTx = (await one("SELECT COUNT(DISTINCT txHash) n FROM whales")).n;
  const nullDirection = (await one("SELECT COUNT(*) n FROM whales WHERE direction IS NULL")).n;
  const byType = await legacyDb.all("SELECT type, COUNT(*) n FROM whales GROUP BY type");
  const byStoredDirection = await legacyDb.all("SELECT COALESCE(direction,'NULL') d, COUNT(*) n FROM whales GROUP BY direction");
  const derivable = (await one("SELECT COUNT(*) n FROM whales WHERE type IN ('WHALE_OUT','WHALE_IN')")).n;
  const range = await one("SELECT MIN(timestamp) first_ts, MAX(timestamp) last_ts FROM whales");
  return { rows, distinctTx, nullDirection, byType, byStoredDirection, derivableDirection: derivable, firstTimestamp: legacyIso(range.first_ts), lastTimestamp: legacyIso(range.last_ts), coverage: "legacy_partial" };
}

// Most recent legacy rows (before an optional ISO cutoff), shaped like the v2 feed.
async function legacyFeed(legacyDb, { limit = 20, beforeIso = null, asset = null } = {}) {
  const where = ["type IN ('WHALE_OUT','WHALE_IN')"];
  const params = [];
  if (beforeIso) { where.push("timestamp < ?"); params.push(beforeIso.slice(0, 19).replace("T", " ")); }
  if (asset) { where.push("upper(token) = ?"); params.push(asset); }
  params.push(limit);
  const rows = await legacyDb.all(
    `SELECT txHash, wallet, token, amount, type, source, direction, timestamp FROM whales WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, id DESC LIMIT ?`, params);
  return rows.map(normalizeLegacyRow);
}

module.exports = { DIRECTION_SQL, legacyIso, normalizeLegacyRow, inspectLegacy, legacyFeed };
