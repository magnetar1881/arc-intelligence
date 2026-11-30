"use strict";
// Whale Radar queries (spec section 12). Threshold is the product definition: 100,000 units, USDC and EURC.
// One canonical transfer yields an OUT row (sender) and an IN row (recipient); mint yields only an IN row
// and burn only an OUT row. Economic volume is counted once per transfer, never per row.

const { ASSET_DECIMALS, formatUnits } = require("./amounts");
const { encodeCursor, decodeCursor, explorerTx } = require("./http");
const { legacyFeed } = require("./legacy");

const iso = (ts) => (ts ? new Date(ts * 1000).toISOString() : null);

function rowsFor(t) {
  const decimals = ASSET_DECIMALS[t.asset];
  const common = {
    txHash: t.tx_hash, logIndex: t.log_index, blockNumber: t.block_number, timestamp: iso(t.block_timestamp), asset: t.asset,
    amount: formatUnits(t.asset_raw, decimals), amountRaw: t.asset_raw, decimals, kind: t.kind, provenance: t.provenance,
    explorerUrl: explorerTx(t.tx_hash), coverage: "adaptive",
  };
  const out = [];
  if (t.kind !== "MINT") out.push({ ...common, wallet: t.from_addr, direction: "OUT", counterparty: t.kind === "BURN" ? null : t.to_addr });
  if (t.kind !== "BURN") out.push({ ...common, wallet: t.to_addr, direction: "IN", counterparty: t.kind === "MINT" ? null : t.from_addr });
  return out;
}

// opts: { limit, cursor, asset, direction, includeMintBurn, wallet }
async function whaleFeed(store, opts) {
  const where = [], params = [];
  if (!opts.includeMintBurn) where.push("kind = 'TRANSFER'");
  if (opts.asset) { where.push("asset = ?"); params.push(opts.asset); }
  if (opts.wallet) { where.push("(from_addr = ? OR to_addr = ?)"); params.push(opts.wallet, opts.wallet); }
  const cur = decodeCursor(opts.cursor, { b: "number", l: "number", t: "string" });
  if (cur) { where.push("(block_number, log_index, tx_hash) < (?, ?, ?)"); params.push(cur.b, cur.l, cur.t); }
  params.push(opts.limit + 1);
  const rows = await store.db.all(
    `SELECT tx_hash, log_index, block_number, from_addr, to_addr, asset, asset_raw, kind, block_timestamp, provenance FROM v2_whales
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY block_number DESC, log_index DESC, tx_hash DESC LIMIT ?`, params);
  const hasMore = rows.length > opts.limit;
  const page = rows.slice(0, opts.limit);
  let data = page.flatMap(rowsFor);
  if (opts.direction) data = data.filter((r) => r.direction === opts.direction);
  const last = page[page.length - 1];
  return { data, page: { limit: opts.limit, unit: "transfers", hasMore, nextCursor: hasMore && last ? encodeCursor({ b: last.block_number, l: last.log_index, t: last.tx_hash }) : null } };
}

// Legacy rows are appended only when the adaptive history is exhausted, clearly marked as partial coverage.
async function legacyTail(legacyDb, { limit, asset, direction, beforeIso }) {
  let rows = await legacyFeed(legacyDb, { limit, asset, beforeIso });
  if (direction) rows = rows.filter((r) => r.direction === direction);
  return rows.map((r) => ({ ...r, kind: "TRANSFER", explorerUrl: explorerTx(r.txHash) }));
}

module.exports = { whaleFeed, rowsFor, legacyTail };
