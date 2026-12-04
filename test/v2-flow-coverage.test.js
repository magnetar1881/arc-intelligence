"use strict";
// Regression tests for Capital Flow coverage correctness (independent review finding R2).
// A UTC day is complete only when indexed blocks provably span it by CHAIN time. A date is never enough.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const { dayCoverage } = require("../src/v2/day-coverage");
const { dailyFlows, flowSummary, pctExact } = require("../src/v2/queries-flows");
const { computeCoverage } = require("../src/v2/health");
const { loadConfig } = require("../src/v2/config");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2);
const D0 = Date.UTC(2026, 10, 10) / 1000;               // 2026-11-10 00:00:00 UTC
const day = (n) => new Date((D0 + n * 86400) * 1000).toISOString().slice(0, 10);
const NOW = (D0 + 6 * 86400 + 3600) * 1000;             // 2026-11-16 01:00 UTC
const BPD = 1000;                                       // synthetic: 1000 blocks per day, block b has timestamp D0 + b * 86.4

const ts = (block) => Math.floor(D0 + block * 86.4);
async function open() { const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db")); return { t, store, close: async () => { await store.close(); t.cleanup(); } }; }

// Commits [start, end] with the given transfers, resolves chain timestamps for the transfer blocks and the segment boundaries, aggregates.
async function commit(store, start, end, logs = [], { boundaries = true, aggregate = true, stamps = true } = {}) {
  const transfers = canonicalOf(logs).transfers;
  await store.commitRange({ start, end, transfers, advanceCheckpoint: false });
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  if (stamps) await store.setBlockTimestamps(new Map(blocks.map((b) => [b, ts(b)])));
  if (boundaries) await store.setLedgerTimestamps(new Map((await store.pendingBoundaryBlocks(100)).map((b) => [b, ts(b)])));
  if (aggregate) await store.applyAggregates();
}
const tr = (block, tx, v = 1000n) => rawLog({ from: A, to: B, value: v * U18, block, index: 0, tx });
const cov = async (store, days) => Object.fromEntries([...(await dayCoverage(store, days)).entries()].map(([d, v]) => [d, v.reason || "complete"]));

test("a day is complete only when one committed segment spans it by chain time; edges and today are partial", async () => {
  const c = await open();
  try {
    await commit(c.store, 500, 5 * BPD + 100, [tr(1500, 1), tr(2500, 2)]); // starts mid-day 0 (block 500 = 12:00), ends mid-day 5
    const r = await cov(c.store, [0, 1, 2, 3, 4, 5, 6].map(day));
    assert.deepEqual(r, { [day(0)]: "partial_segment", [day(1)]: "complete", [day(2)]: "complete", [day(3)]: "complete", [day(4)]: "complete", [day(5)]: "partial_segment", [day(6)]: "no_coverage" });
  } finally { await c.close(); }
});

test("scanner downtime across midnight: the day with the outage is incomplete; days a segment fully spans stay complete", async () => {
  const c = await open();
  try {
    await commit(c.store, 0, 2 * BPD + 600, [tr(100, 1)]);                          // live until 14:24 of day 2
    await commit(c.store, 3 * BPD - 200, 6 * BPD, [tr(3 * BPD + 50, 2)]);          // restarts at 19:12 of day 2: blocks 2601..2799 were never indexed
    const r = await cov(c.store, [0, 1, 2, 3, 4, 5].map(day));
    assert.equal(r[day(0)], "partial_segment", "the first segment starts exactly at the day start: no evidence of the day's first block");
    assert.equal(r[day(1)], "complete", "segment one starts before day 1 and runs past its end");
    assert.equal(r[day(2)], "partial_segment", "the outage (blocks 2601..2799) lies inside day 2: it is split between two segments");
    assert.equal(r[day(3)], "complete", "segment two starts before day 3 and runs past its end");
    assert.equal(r[day(4)], "complete");
    assert.equal(r[day(5)], "complete", "the segment ends exactly at day 6: its last block belongs to the next day");
    // an outage that spans midnight
    const c2 = await open();
    try {
      await commit(c2.store, 0, 2 * BPD - 100, [tr(100, 1)]);                        // stops at 21:36 of day 1
      await commit(c2.store, 3 * BPD + 100, 6 * BPD + 100, [tr(3 * BPD + 150, 2)]);  // resumes at 02:24 of day 3
      const r2 = await cov(c2.store, [1, 2, 3, 4].map(day));
      assert.equal(r2[day(1)], "partial_segment", "downtime before midnight");
      assert.equal(r2[day(2)], "no_coverage", "a whole day nothing covered");
      assert.equal(r2[day(3)], "partial_segment", "downtime after midnight");
      assert.equal(r2[day(4)], "complete");
    } finally { await c2.close(); }
  } finally { await c.close(); }
});

test("a missing historical range splits coverage: the days it touches are incomplete until it is backfilled", async () => {
  const c = await open();
  try {
    await commit(c.store, 100, BPD + 100, [tr(300, 1)]);                    // covers part of day 0 and part of day 1
    await commit(c.store, 3 * BPD, 6 * BPD + 100, [tr(3 * BPD + 5, 2)]);   // a hole between block 1100 and 3000
    let r = await cov(c.store, [0, 1, 2, 3, 4, 5].map(day));
    assert.equal(r[day(1)], "partial_segment"); assert.equal(r[day(2)], "no_coverage");
    assert.equal(r[day(3)], "partial_segment", "day 3 starts at block 3000 = the segment start: the first block would be uncovered evidence");
    assert.equal(r[day(4)], "complete"); assert.equal(r[day(5)], "complete");
  } finally { await c.close(); }
});

test("a partial backfill keeps the day incomplete; completing the range makes it complete", async () => {
  const c = await open();
  try {
    await commit(c.store, 0, 3 * BPD + 50, [tr(10, 1)], { boundaries: true });       // live segment
    await commit(c.store, 5 * BPD, 8 * BPD, [tr(5 * BPD + 1, 2)]);                   // newer live range after a hole
    await commit(c.store, 3 * BPD + 51, 4 * BPD + 400, [tr(3 * BPD + 600, 3)]);      // backfill ONLY part of the hole
    let r = await cov(c.store, [2, 3, 4, 5].map(day));
    assert.equal(r[day(4)], "partial_segment", "day 4 is still missing its later half");
    assert.equal(r[day(5)], "partial_segment");
    await commit(c.store, 4 * BPD + 401, 5 * BPD - 1, [tr(4 * BPD + 900, 4)]);       // the rest of the hole: segments coalesce
    r = await cov(c.store, [1, 2, 3, 4, 5].map(day));
    assert.equal(r[day(4)], "complete", "the day became complete only after the whole range was backfilled and its boundary timestamps resolved");
    assert.equal((await c.store.db.get("SELECT COUNT(*) n FROM v2_range_ledger")).n, 1, "segments coalesced");
  } finally { await c.close(); }
});

test("unresolved timestamps and pending aggregation make exactly the days they may belong to incomplete", async () => {
  const c = await open();
  try {
    await commit(c.store, 0, 6 * BPD, [tr(1500, 1), tr(2500, 2), tr(2900, 3)]);
    assert.equal((await cov(c.store, [day(2)]))[day(2)], "complete");
    // a stored row whose block timestamp could not be resolved yet (block 2500 is in day 2)
    await c.store.commitRange({ start: 6 * BPD + 1, end: 6 * BPD + 1, transfers: [], advanceCheckpoint: false });
    await c.store.db.run("INSERT INTO v2_transfers (chain_id, tx_hash, log_index, block_number, from_addr, to_addr, token_address, emitter, asset, raw_amount, decimals, kind, block_timestamp, indexed_at, provenance, agg_state) VALUES (5042, ?, 0, 2700, ?, ?, ?, ?, 'USDC', '1', 18, 'TRANSFER', NULL, 1, 'native_system', 0)", ["0x" + "77".repeat(32), A, B, "0x3600000000000000000000000000000000000000", "0xfffffffffffffffffffffffffffffffffffffffe"]);
    let r = await cov(c.store, [1, 2, 3].map(day));
    assert.equal(r[day(2)], "pending_timestamps", "block 2700 lies between the known timestamps of blocks 2500 and 2900, both in day 2");
    assert.equal(r[day(1)], "complete", "days that cannot contain the pending block are unaffected");
    assert.equal(r[day(3)], "complete");
    await c.store.setBlockTimestamps(new Map([[2700, ts(2700)]]));
    r = await cov(c.store, [day(2)]);
    assert.equal(r[day(2)], "pending_aggregation", "timestamp known, aggregation not yet applied");
    await c.store.applyAggregates();
    assert.equal((await cov(c.store, [day(2)]))[day(2)], "complete");
  } finally { await c.close(); }
});

test("an operator-accepted integrity exception makes its day incomplete", async () => {
  const c = await open();
  try {
    await commit(c.store, 0, 6 * BPD, [tr(1500, 1)]);
    await c.store.db.run("INSERT INTO v2_scanner_gaps (start_block, end_block, reason, status, first_seen, last_seen) VALUES (3300, 3300, 'accepted integrity exception: malformed', 'accepted', 1, 1)");
    let r = await cov(c.store, [2, 3, 4].map(day));
    assert.equal(r[day(3)], "accepted_integrity_exception");
    assert.equal(r[day(2)], "accepted_integrity_exception", "unresolved exception timestamp: every day that may contain it is incomplete (conservative)");
    await c.store.setLedgerTimestamps(new Map([[3300, ts(3300)]])); // the scanner resolves the block's own chain timestamp
    r = await cov(c.store, [2, 3, 4].map(day));
    assert.equal(r[day(3)], "accepted_integrity_exception");
    assert.equal(r[day(2)], "complete"); assert.equal(r[day(4)], "complete");
  } finally { await c.close(); }
});

test("zero activity is distinct from missing data", async () => {
  const c = await open();
  try {
    await commit(c.store, 0, 6 * BPD, [tr(1500, 1)]);                        // transfers only on day 1
    const { data } = await dailyFlows(c.store, { days: 7, now: NOW });
    const row = (d, a = "USDC") => data.find((x) => x.day === d && x.asset === a);
    assert.equal(row(day(2)).status, "complete");
    assert.equal(row(day(2)).activity, "none_observed", "a complete day without transfers is a REAL zero");
    assert.deepEqual(row(day(2)).transfers, { count: 0, volume: "0", volumeRaw: "0" });
    assert.equal(row(day(1)).transfers.count, 1);
    assert.equal(row(day(1)).transfers.volume, "1000");
    // a day nothing covers is unknown, never 0
    const c2 = await open();
    try {
      await commit(c2.store, 3 * BPD, 6 * BPD, [tr(3 * BPD + 10, 1)]);
      const f = (await dailyFlows(c2.store, { days: 7, now: NOW })).data;
      const miss = f.find((x) => x.day === day(0) && x.asset === "USDC");
      assert.equal(miss.status, "missing"); assert.equal(miss.activity, "unknown");
      assert.equal(miss.transfers.count, null); assert.equal(miss.transfers.volume, null); assert.equal(miss.activeAddresses, null);
    } finally { await c2.close(); }
  } finally { await c.close(); }
});

test("percentage comparisons are suppressed when either period is incomplete, and appear when both are complete", async () => {
  const c = await open();
  try {
    // days 0..5 fully covered with 1 / 2 / 4 transfers on days 3, 4, 5 and a hole in the previous week
    await commit(c.store, 3 * BPD - 100, 6 * BPD + 100, [tr(3 * BPD + 1, 1), tr(4 * BPD + 1, 2), tr(4 * BPD + 2, 3), tr(5 * BPD + 1, 4), tr(5 * BPD + 2, 5), tr(5 * BPD + 3, 6), tr(5 * BPD + 4, 7)]);
    const s = (await flowSummary(c.store, { now: NOW })).data.USDC;
    assert.equal(s.day.latestCompleteDay, day(5));
    assert.equal(s.day.comparable, true, "yesterday (day 5) and the day before (day 4) are both complete");
    assert.equal(s.day.countChangePct, 100, "4 vs 2 transfers");
    assert.equal(s.day.volumeChangePct, 100);
    assert.equal(s.week.comparable, false, "the 7-day periods include days with no coverage");
    assert.equal(s.week.countChangePct, null); assert.equal(s.week.volumeChangePct, null);
    assert.equal(s.week.periodComplete, false);
  } finally { await c.close(); }
});

test("exact amounts: 18-decimal USDC totals are never truncated to six decimals, and percentages use integers", async () => {
  const c = await open();
  try {
    const wei = (n) => rawLog({ from: A, to: B, value: n, block: 1500, index: 0, tx: 1 });
    await commit(c.store, 0, 6 * BPD, [wei(123456789012345678n), rawLog({ from: B, to: A, value: 1n, block: 1500, index: 1, tx: 2 })]);
    const { data } = await dailyFlows(c.store, { days: 7, now: NOW });
    const d1 = data.find((x) => x.day === day(1) && x.asset === "USDC");
    assert.equal(d1.transfers.volumeRaw, "123456789012345679");
    assert.equal(d1.transfers.volume, "0.123456789012345679", "all 18 decimals survive");
    // summary: yesterday vs day before, built from raw BigInt sums
    assert.equal(pctExact(2n ** 70n * 3n, 2n ** 70n * 2n), 50);
    assert.equal(pctExact(1n, 3n), -66.7);
    assert.equal(pctExact(5n, 0n), null);
    assert.equal(pctExact(10n ** 30n + 1n, 10n ** 30n), 0);
  } finally { await c.close(); }
});

test("health never reports complete coverage while rows are pending or exceptions exist", async () => {
  const c = await open();
  try {
    const cfg = loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", SCANNER_START_BLOCK: "0" });
    await commit(c.store, 0, 100, [tr(50, 1)], { stamps: false, aggregate: false });
    await c.store.setMeta("coverage_start_block", 0); await c.store.setMeta("last_committed_block", 100);
    const runtime = { config: cfg, scanner: { snapshot: () => ({ status: "healthy", head: 102, lastSuccessAt: Date.now(), failStreak: 0 }) }, readStore: async () => c.store };
    let h = await computeCoverage(runtime);
    assert.equal(h.pending.awaitingTimestamp, 1);
    assert.equal(h.completeFromCoverageStart, false, "a stored row is still waiting for its chain timestamp");
    await c.store.setBlockTimestamps(new Map([[50, ts(50)]]));
    h = await computeCoverage(runtime);
    assert.equal(h.pending.awaitingAggregation, 1); assert.equal(h.completeFromCoverageStart, false);
    await c.store.applyAggregates();
    h = await computeCoverage(runtime);
    assert.deepEqual(h.pending, { awaitingTimestamp: 0, awaitingAggregation: 0, oldestPendingBlock: null });
    assert.equal(h.completeFromCoverageStart, true);
  } finally { await c.close(); }
});
