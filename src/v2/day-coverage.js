"use strict";
// Day completeness from evidence (review finding R2). A date is never enough.
//
// A UTC day D = [Ds, De) is COMPLETE only when ALL of the following hold:
//  1. one contiguous committed segment [S, E] provably spans it by CHAIN time: a known timestamp inside it is < Ds and another is >= De
//     (block timestamps are non-decreasing, so every block of D lies strictly between S and E). Downtime, a missing
//     historical range, a partial backfill or an unfinished tail all fail this test because they split or shorten segments.
//  2. no stored transfer that could belong to D is still waiting for its chain timestamp or for aggregation.
//  3. no operator-accepted integrity exception could fall inside D.
// A day that fails reports WHY, so "no data" and "zero activity" are never confused.

const DAY_S = 86400;
const MAX_PENDING_BLOCKS = 200;

const dayStartSec = (day) => Date.parse(day + "T00:00:00Z") / 1000;

// Evidence that a committed segment [S, E] reaches back before a time and forward past a time. Chain timestamps never decrease,
// so ANY known timestamp of a block inside the segment is enough: the earliest known point bounds the start, the latest bounds the end.
// Points are the resolved timestamps of segment boundary blocks (v2_ledger_ts) and of stored transfers. This avoids needing a fresh
// timestamp for the moving tail of the live segment on every tick.
async function segmentSpan(store, s, e) {
  const first = async (table, col, dir) => (await store.db.get(`SELECT ${col} ts FROM ${table} WHERE block_number BETWEEN ? AND ? ${table === "v2_transfers" ? "AND block_timestamp IS NOT NULL" : ""} ORDER BY block_number ${dir} LIMIT 1`, [s, e]));
  const pts = [await first("v2_ledger_ts", "ts", "ASC"), await first("v2_transfers", "block_timestamp", "ASC"), await first("v2_ledger_ts", "ts", "DESC"), await first("v2_transfers", "block_timestamp", "DESC")].filter(Boolean).map((r) => r.ts);
  return pts.length ? { min: Math.min(...pts), max: Math.max(...pts) } : { min: null, max: null };
}

async function segments(store) {
  const rows = await store.db.all("SELECT start_block s, end_block e FROM v2_range_ledger ORDER BY start_block");
  const out = [];
  for (const r of rows) out.push({ s: r.s, e: r.e, ...(await segmentSpan(store, r.s, r.e)) });
  return out;
}

// Known chain timestamps just before and just after a block (monotonic, so they bound the unknown timestamp of that block).
async function bounds(store, block) {
  const q = (sql, p) => store.db.get(sql, p);
  const loA = await q("SELECT ts FROM v2_ledger_ts WHERE block_number <= ? ORDER BY block_number DESC LIMIT 1", [block]);
  const loB = await q("SELECT block_timestamp ts FROM v2_transfers WHERE block_number <= ? AND block_timestamp IS NOT NULL ORDER BY block_number DESC LIMIT 1", [block]);
  const hiA = await q("SELECT ts FROM v2_ledger_ts WHERE block_number >= ? ORDER BY block_number ASC LIMIT 1", [block]);
  const hiB = await q("SELECT block_timestamp ts FROM v2_transfers WHERE block_number >= ? AND block_timestamp IS NOT NULL ORDER BY block_number ASC LIMIT 1", [block]);
  const lo = [loA, loB].filter(Boolean).map((r) => r.ts);
  const hi = [hiA, hiB].filter(Boolean).map((r) => r.ts);
  return { lo: lo.length ? Math.max(...lo) : null, hi: hi.length ? Math.min(...hi) : null };
}
const mayBeIn = (b, ds, de) => (b.lo === null || b.lo < de) && (b.hi === null || b.hi >= ds);

async function pendingByKind(store) {
  const rows = await store.db.all(
    `SELECT block_number b, MAX(block_timestamp IS NULL) noTs FROM v2_transfers WHERE agg_state = 0 GROUP BY block_number ORDER BY block_number LIMIT ?`, [MAX_PENDING_BLOCKS + 1]);
  const overflow = rows.length > MAX_PENDING_BLOCKS;
  const list = rows.slice(0, MAX_PENDING_BLOCKS);
  return { ts: list.filter((r) => r.noTs).map((r) => r.b), agg: list.filter((r) => !r.noTs).map((r) => r.b), overflow, lowest: rows.length ? rows[0].b : null };
}

// days: array of "YYYY-MM-DD". Returns Map(day -> { complete, reason }).
async function dayCoverage(store, days) {
  const segs = await segments(store);
  const pend = await pendingByKind(store);
  const accepted = (await store.db.all("SELECT start_block b FROM v2_scanner_gaps WHERE status = 'accepted'")).map((r) => r.b);
  const pendBounds = { ts: [], agg: [], acc: [] };
  for (const b of pend.ts) pendBounds.ts.push(await bounds(store, b));
  for (const b of pend.agg) pendBounds.agg.push(await bounds(store, b));
  for (const b of accepted.slice(0, MAX_PENDING_BLOCKS)) pendBounds.acc.push(await bounds(store, b));
  const lowestBounds = pend.overflow && pend.lowest !== null ? await bounds(store, pend.lowest) : null;

  const out = new Map();
  for (const day of days) {
    const ds = dayStartSec(day), de = ds + DAY_S;
    let reason = null;
    const spans = segs.find((g) => g.min !== null && g.min < ds && g.max >= de);
    if (!spans) {
      if (segs.some((g) => g.min === null)) reason = "boundary_timestamps_pending";
      else if (segs.some((g) => g.min < de && g.max >= ds)) reason = "partial_segment"; // starts mid-day, ends mid-day, or a gap splits the day
      else reason = "no_coverage";
    }
    if (!reason && pendBounds.ts.some((b) => mayBeIn(b, ds, de))) reason = "pending_timestamps";
    if (!reason && pendBounds.agg.some((b) => mayBeIn(b, ds, de))) reason = "pending_aggregation";
    if (!reason && lowestBounds && (lowestBounds.lo === null || lowestBounds.lo < de)) reason = "pending_aggregation";
    if (!reason && pendBounds.acc.some((b) => mayBeIn(b, ds, de))) reason = "accepted_integrity_exception";
    out.set(day, { complete: reason === null, reason });
  }
  return out;
}

module.exports = { dayCoverage, dayStartSec, DAY_S };
