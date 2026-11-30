"use strict";
// Cursor-based retrieval for watched wallets (spec section 20). Ascending order over (block, logIndex, txHash)
// so a client that polls every N seconds receives EVERY matching event exactly once, however many arrive.
// Event identity includes direction and wallet, so an IN and an OUT event of the same transaction are distinct.

const { formatUnits, thresholdRaw, ASSET_DECIMALS } = require("./amounts");

const SCAN_CAP = 500;
const cmp = (a, b) => a.block_number - b.block_number || a.log_index - b.log_index || (a.tx_hash < b.tx_hash ? -1 : a.tx_hash > b.tx_hash ? 1 : 0);
const keyOf = (r) => ({ b: r.block_number, l: r.log_index, t: r.tx_hash });
const after = (r, c) => cmp(r, { block_number: c.b, log_index: c.l, tx_hash: c.t }) > 0;

async function scanSide(store, col, wallets, start, assets) {
  const ph = wallets.map(() => "?").join(",");
  return store.db.all(
    `SELECT tx_hash, log_index, block_number, from_addr, to_addr, asset, raw_amount, decimals, block_timestamp, kind FROM v2_transfers
     WHERE ${col} IN (${ph}) AND kind = 'TRANSFER' AND asset IN (${assets.map(() => "?").join(",")}) AND block_number >= ? ORDER BY block_number, log_index, tx_hash LIMIT ?`,
    [...wallets, ...assets, start.b, SCAN_CAP]);
}

const assetRaw = (r) => (r.asset === "USDC" && r.decimals === 6 ? BigInt(r.raw_amount) * 10n ** 12n : BigInt(r.raw_amount));

async function newestKey(store) {
  const r = await store.db.get("SELECT block_number, log_index, tx_hash FROM v2_transfers ORDER BY block_number DESC, log_index DESC LIMIT 1");
  return r ? keyOf(r) : { b: 0, l: -1, t: "" };
}

// params: { wallets[], assets[], minUnits, direction: IN|OUT|null, cursor, sinceMinutes, limit }
async function watchEvents(store, p, now = Date.now()) {
  if (!p.cursor && !p.sinceMinutes) {
    // First call without history: return the position to continue from, so nothing is flooded and nothing is missed afterwards.
    return { events: [], nextCursor: await newestKey(store), hasMore: false, mode: "start" };
  }
  let start = p.cursor;
  if (!start) {
    const first = await store.db.get("SELECT block_number, log_index, tx_hash FROM v2_transfers WHERE block_timestamp >= ? ORDER BY block_number, log_index, tx_hash LIMIT 1", [Math.floor(now / 1000) - p.sinceMinutes * 60]);
    start = first ? { b: first.block_number, l: first.log_index - 1, t: first.tx_hash } : await newestKey(store);
  }
  const sides = [];
  if (p.direction !== "IN") sides.push(["from_addr", "OUT"]);
  if (p.direction !== "OUT") sides.push(["to_addr", "IN"]);
  const scans = [];
  for (const [col, dir] of sides) scans.push({ dir, col, rows: (await scanSide(store, col, p.wallets, start, p.assets)).filter((r) => after(r, start)) });
  // completeness bound: a side that hit the scan cap is only complete up to its last row
  let bound = null;
  for (const s of scans) if (s.rows.length >= SCAN_CAP) { const last = s.rows[s.rows.length - 1]; if (!bound || cmp(last, bound) < 0) bound = last; }
  const merged = [];
  for (const s of scans) for (const r of s.rows) if (!bound || cmp(r, bound) <= 0) merged.push({ ...r, direction: s.dir, wallet: s.dir === "OUT" ? r.from_addr : r.to_addr, counterparty: s.dir === "OUT" ? r.to_addr : r.from_addr });
  merged.sort((a, b) => cmp(a, b) || (a.direction < b.direction ? -1 : 1));
  const need = {}; for (const a of p.assets) need[a] = thresholdRaw(a, p.minUnits);
  const matching = merged.filter((r) => assetRaw(r) >= need[r.asset]);
  const page = matching.slice(0, p.limit);
  const hasMore = matching.length > p.limit || Boolean(bound);
  const lastKey = matching.length > p.limit ? keyOf(page[page.length - 1]) : bound ? keyOf(bound) : merged.length ? keyOf(merged[merged.length - 1]) : start;
  const events = page.map((r) => ({
    eventId: `${r.tx_hash}:${r.log_index}:${r.direction}:${r.wallet}`, txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, direction: r.direction, wallet: r.wallet, counterparty: r.counterparty,
    asset: r.asset, amount: formatUnits(assetRaw(r).toString(), ASSET_DECIMALS[r.asset]), timestamp: r.block_timestamp ? new Date(r.block_timestamp * 1000).toISOString() : null,
  }));
  return { events, nextCursor: lastKey, hasMore, mode: "incremental" };
}

async function securityEventsFor(store, wallets, afterId, limit = 20) {
  const out = [];
  const rows = await store.db.all("SELECT id, severity, confidence, rule, category, addresses, explanation, detected_at, status FROM v2_sec_alerts WHERE id > ? AND status != 'revoked' ORDER BY id LIMIT 200", [afterId]);
  const set = new Set(wallets);
  for (const r of rows) {
    let addrs = []; try { addrs = JSON.parse(r.addresses); } catch (_) { /* ignore */ }
    if (addrs.some((a) => set.has(a))) out.push({ alertId: r.id, severity: r.severity, confidence: r.confidence, rule: r.rule, category: r.category, explanation: r.explanation, detectedAt: new Date(r.detected_at).toISOString() });
    if (out.length >= limit) break;
  }
  const lastScanned = rows.length ? rows[rows.length - 1].id : afterId;
  return { events: out, nextAlertId: out.length >= limit ? out[out.length - 1].alertId : lastScanned };
}

module.exports = { watchEvents, securityEventsFor, SCAN_CAP };
