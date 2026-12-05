"use strict";
// Cursor based retrieval for watched wallets (spec section 20, review finding R1).
//
// An EVENT is one side of one canonical transfer: (blockNumber, logIndex, txHash, side) with side 0 = OUT (sender row)
// and 1 = IN (recipient row). Events are totally ordered by that key, so a client that follows the cursor receives every
// event exactly once, even when both counterparties of a transfer are watched and even with a page size of 1.
//
// Guarantees
//  - The complete cursor predicate and the amount threshold are evaluated in SQL BEFORE LIMIT: rows at or before the
//    cursor, and rows below the threshold, can never occupy the scan budget (no starvation, no skipped events).
//  - Every request scans at most SCAN_WINDOW_BLOCKS blocks, so its cost is bounded however far behind a client is.
//  - A cursor that points into data raw retention has deleted is reported explicitly ("cursor_expired"), never silently.

const { formatUnits, ASSET_DECIMALS } = require("./amounts");

const SCAN_WINDOW_BLOCKS = 20000;   // about 2.8 hours of Arc blocks
const MAX_LOG_INDEX = 2147483647;
const OUT = 0, IN = 1, AFTER_BOTH = 2;
const ZERO_HASH = "0x" + "0".repeat(64);

const eventKey = (r, side) => ({ b: r.block_number, l: r.log_index, t: r.tx_hash, s: side });
const cmpKey = (a, c) => a.b - c.b || a.l - c.l || (a.t < c.t ? -1 : a.t > c.t ? 1 : 0) || a.s - c.s;
const endOfBlock = (b) => ({ b, l: MAX_LOG_INDEX, t: "", s: AFTER_BOTH });

function validCursor(c) {
  return c && Number.isInteger(c.b) && c.b >= 0 && c.b < 1e12 && Number.isInteger(c.l) && c.l >= -1 && c.l <= MAX_LOG_INDEX
    && typeof c.t === "string" && (c.t === "" || /^0x[0-9a-f]{64}$/.test(c.t)) && (c.s === undefined || c.s === OUT || c.s === IN || c.s === AFTER_BOTH);
}
const normalize = (c) => ({ b: c.b, l: c.l, t: c.t, s: c.s === undefined ? AFTER_BOTH : c.s }); // an old cursor without a side means "after both sides"

const assetRaw = (r) => (r.asset === "USDC" && r.decimals === 6 ? BigInt(r.raw_amount) * 10n ** 12n : BigInt(r.raw_amount));

// Lossless decimal-string comparison in SQL: raw amounts never have leading zeros, so longer means larger.
function thresholdClause(assets, minUnits) {
  const combos = []; // [asset, decimals]
  for (const a of assets) { if (a === "USDC") combos.push(["USDC", 18], ["USDC", 6]); if (a === "EURC") combos.push(["EURC", 6]); }
  const sql = combos.map(() => "(asset = ? AND decimals = ? AND (LENGTH(raw_amount) > ? OR (LENGTH(raw_amount) = ? AND raw_amount >= ?)))").join(" OR ");
  const params = [];
  for (const [a, d] of combos) { const thr = (BigInt(minUnits) * 10n ** BigInt(d)).toString(); params.push(a, d, thr.length, thr.length, thr); }
  return { sql: `(${sql})`, params };
}

async function newestBlock(store) {
  const r = await store.db.get("SELECT MAX(block_number) b FROM v2_transfers");
  return r && r.b !== null && r.b !== undefined ? r.b : null;
}

async function scanSide(store, col, side, p, start, windowEnd, limit) {
  const wph = p.wallets.map(() => "?").join(","), aph = p.assets.map(() => "?").join(",");
  const thr = thresholdClause(p.assets, p.minUnits);
  return store.db.all(
    `SELECT tx_hash, log_index, block_number, from_addr, to_addr, asset, raw_amount, decimals, block_timestamp FROM v2_transfers
     WHERE ${col} IN (${wph}) AND kind = 'TRANSFER' AND asset IN (${aph}) AND block_number >= ? AND block_number <= ?
       AND (block_number > ? OR (block_number = ? AND (log_index > ? OR (log_index = ? AND (tx_hash > ? OR (tx_hash = ? AND ? > ?))))))
       AND ${thr.sql}
     ORDER BY block_number, log_index, tx_hash LIMIT ?`,
    [...p.wallets, ...p.assets, start.b, windowEnd, start.b, start.b, start.l, start.l, start.t, start.t, side, start.s, ...thr.params, limit]);
}

// Returns { events, nextCursor, hasMore, mode } or { expired: true, reason, oldestAvailableBlock, resumeCursor }.
// params: { wallets[], assets[], minUnits, direction: IN|OUT|null, cursor, sinceMinutes, limit }
async function watchEvents(store, p, now = Date.now()) {
  const newest = await newestBlock(store);
  const current = newest === null ? { b: 0, l: -1, t: ZERO_HASH, s: OUT } : endOfBlock(newest);
  if (!p.cursor && !p.sinceMinutes) return { events: [], nextCursor: current, hasMore: false, mode: "start" }; // a position, not history

  let start;
  if (p.cursor) {
    if (!validCursor(p.cursor)) return { invalid: true };
    start = normalize(p.cursor);
    const through = Number(await store.getMeta("raw_deleted_through_block", "-1"));
    const coverageStart = await store.getMeta("coverage_start_block");
    if (start.b < through) return { expired: true, reason: "raw_retention", oldestAvailableBlock: through + 1, resumeCursor: current };
    if (coverageStart !== null && start.b < Number(coverageStart) - 1) return { expired: true, reason: "before_coverage", oldestAvailableBlock: Number(coverageStart), resumeCursor: current };
  } else {
    const first = await store.db.get("SELECT MIN(block_number) b FROM v2_transfers WHERE block_timestamp >= ?", [Math.floor(now / 1000) - p.sinceMinutes * 60]);
    start = first && first.b !== null && first.b !== undefined ? endOfBlock(first.b - 1) : current;
  }
  if (newest === null || start.b > newest) return { events: [], nextCursor: start, hasMore: false, mode: "incremental" };

  const windowEnd = Math.min(newest, start.b + SCAN_WINDOW_BLOCKS);
  const sides = [];
  if (p.direction !== "IN") sides.push(["from_addr", OUT]);
  if (p.direction !== "OUT") sides.push(["to_addr", IN]);
  const merged = [];
  for (const [col, side] of sides) {
    for (const r of await scanSide(store, col, side, p, start, windowEnd, p.limit + 1)) {
      merged.push({ ...r, side, key: eventKey(r, side), wallet: side === OUT ? r.from_addr : r.to_addr, counterparty: side === OUT ? r.to_addr : r.from_addr });
    }
  }
  merged.sort((a, c) => cmpKey(a.key, c.key));
  const page = merged.slice(0, p.limit);
  const more = merged.length > p.limit;
  let nextCursor, hasMore;
  if (more) { nextCursor = page[page.length - 1].key; hasMore = true; }          // continue right after the last delivered event
  else if (windowEnd < newest) { nextCursor = endOfBlock(windowEnd); hasMore = true; } // window fully scanned, more blocks ahead
  else { nextCursor = endOfBlock(newest); hasMore = false; }                       // everything up to the newest block was scanned
  const events = page.map((r) => {
    const dir = r.side === OUT ? "OUT" : "IN";
    return { eventId: `${r.tx_hash}:${r.log_index}:${dir}:${r.wallet}`, txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, direction: dir, wallet: r.wallet, counterparty: r.counterparty,
      asset: r.asset, amount: formatUnits(assetRaw(r).toString(), ASSET_DECIMALS[r.asset]), timestamp: r.block_timestamp ? new Date(r.block_timestamp * 1000).toISOString() : null };
  });
  return { events, nextCursor, hasMore, mode: "incremental" };
}

async function securityEventsFor(store, wallets, afterId, limit = 20) {
  const out = [];
  const rows = await store.db.all("SELECT id, severity, confidence, rule, category, addresses, explanation, detected_at, status FROM v2_sec_alerts WHERE id > ? AND status != 'revoked' ORDER BY id LIMIT 200", [afterId]);
  const set = new Set(wallets);
  for (const r of rows) {
    let addrs = []; try { addrs = JSON.parse(r.addresses); } catch (_) { /* ignore */ }
    if (addrs.some((a) => set.has(a))) out.push({ alertId: r.id, severity: r.severity, confidence: r.confidence, rule: r.rule, category: r.category, explanation: r.explanation, detectedAt: new Date(r.detected_at).toISOString(), status: r.status });
    if (out.length >= limit) break;
  }
  const lastScanned = rows.length ? rows[rows.length - 1].id : afterId;
  return { events: out, nextAlertId: out.length >= limit ? out[out.length - 1].alertId : lastScanned };
}

module.exports = { watchEvents, securityEventsFor, SCAN_WINDOW_BLOCKS, MAX_LOG_INDEX };
