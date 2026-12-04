"use strict";
// Regression tests for retention and historical statistics (independent review finding R6).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const { runRetention } = require("../src/v2/retention");
const { dailyFlows } = require("../src/v2/queries-flows");
const { protocolProfile } = require("../src/v2/queries-protocols");
const { loadConfig } = require("../src/v2/config");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const D0 = Date.UTC(2026, 9, 1) / 1000;                 // 2026-10-01
const OLD_DAY = "2026-10-01";
const NOW = Date.UTC(2026, 10, 30);                       // 2026-11-30: the day is far outside the 35 day active-set retention
const cfg = () => loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", RETENTION_BATCH_ROWS: "100" });

async function open() { const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db")); return { t, store, close: async () => { await store.close(); t.cleanup(); } }; }
async function addDay(store, n, { block = 100, start = 1, txBase = 0, ts = D0 + 3600, advance = false } = {}) {
  const logs = []; for (let i = 0; i < n; i++) logs.push(rawLog({ from: addr(0x1000 + txBase + i), to: addr(0x2000 + txBase + i), value: 5n * U18, block, index: txBase + i, tx: txBase + i + 1 }));
  await store.commitRange({ start, end: block, transfers: canonicalOf(logs).transfers, advanceCheckpoint: advance });
  await store.setBlockTimestamps(new Map([[block, ts]]));
  await store.applyAggregates();
}
const setRows = async (store) => (await store.db.get("SELECT COUNT(*) n FROM v2_daily_active")).n;
const apiActive = async (store, day = OLD_DAY) => (await dailyFlows(store, { days: 62, now: NOW })).data.find((r) => r.day === day && r.asset === "USDC");

test("a partially pruned address set never overrides the complete sealed count", async () => {
  const c = await open();
  try {
    await addDay(c.store, 150);                                  // 300 distinct addresses
    assert.equal(await setRows(c.store), 300);
    const seen = [];
    for (let run = 0; run < 5; run++) { await runRetention(c.store, cfg(), NOW); seen.push((await apiActive(c.store)).activeAddresses); }
    assert.deepEqual(seen, [300, 300, 300, 300, 300], "the reported count is 300 before, during and after pruning (the old code reported 200, 100, then 300)");
    assert.equal(await setRows(c.store), 0, "the set is fully pruned after bounded batches");
    const seal = await c.store.db.get("SELECT * FROM v2_active_seals WHERE day = ? AND asset = 'USDC'", [OLD_DAY]);
    assert.equal(seal.active_count, 300);
  } finally { await c.close(); }
});

test("maintenance is idempotent: repeated runs never rewrite or change a seal", async () => {
  const c = await open();
  try {
    await addDay(c.store, 10);
    await runRetention(c.store, cfg(), NOW);
    const first = await c.store.db.get("SELECT * FROM v2_active_seals WHERE day = ?", [OLD_DAY]);
    const r = await runRetention(c.store, cfg(), NOW + 1000);
    assert.equal(r.sealed, 0, "nothing new to seal");
    assert.deepEqual(await c.store.db.get("SELECT * FROM v2_active_seals WHERE day = ?", [OLD_DAY]), first);
    assert.equal(first.active_count, 20);
  } finally { await c.close(); }
});

test("a late historical backfill into a sealed day cannot corrupt the distinct count: it is flagged not exact", async () => {
  const c = await open();
  try {
    await addDay(c.store, 50);                                     // 100 addresses on the old day
    await runRetention(c.store, cfg(), NOW); await runRetention(c.store, cfg(), NOW);
    assert.equal(await setRows(c.store), 0);
    assert.equal((await apiActive(c.store)).activeAddresses, 100);
    const metricsBefore = (await c.store.db.get("SELECT transfer_count c FROM v2_daily_metrics WHERE day = ? AND kind = 'TRANSFER'", [OLD_DAY])).c;
    // the same day receives more transfers later (partial backfill of a historical range); they involve NEW addresses
    await addDay(c.store, 30, { block: 200, start: 101, txBase: 500, ts: D0 + 7200 });
    assert.equal(await setRows(c.store), 0, "the pruned set is never rebuilt from a fragment");
    const seal = await c.store.db.get("SELECT * FROM v2_active_seals WHERE day = ? AND asset = 'USDC'", [OLD_DAY]);
    assert.equal(seal.active_count, 100, "the sealed count is untouched");
    assert.equal(seal.exact, 0, "and now explicitly marked as a lower bound");
    assert.ok(seal.late_rows >= 60, `the late addresses are accounted for: ${seal.late_rows}`);
    assert.equal((await c.store.db.get("SELECT transfer_count c FROM v2_daily_metrics WHERE day = ? AND kind = 'TRANSFER'", [OLD_DAY])).c, metricsBefore + 30, "additive metrics still include the backfill exactly once");
    assert.equal((await apiActive(c.store)).activeAddressesExact, false);
  } finally { await c.close(); }
});

test("late data for a day that is NOT sealed yet is merged exactly into its address set", async () => {
  const c = await open();
  try {
    await addDay(c.store, 50);
    await addDay(c.store, 30, { block: 200, start: 101, txBase: 500, ts: D0 + 7200 });
    assert.equal(await setRows(c.store), 160, "100 + 60 distinct addresses, merged as a set");
    await runRetention(c.store, cfg(), NOW);
    assert.equal((await c.store.db.get("SELECT active_count c FROM v2_active_seals WHERE day = ?", [OLD_DAY])).c, 160);
  } finally { await c.close(); }
});

test("crash between sealing and pruning is safe and resumable", async () => {
  const c = await open();
  try {
    await addDay(c.store, 100);                                                // 200 addresses
    await c.store.db.run("CREATE TRIGGER stop_prune BEFORE DELETE ON v2_daily_active BEGIN SELECT RAISE(ABORT, 'process died while pruning'); END");
    await assert.rejects(runRetention(c.store, cfg(), NOW), /process died while pruning/);
    assert.equal((await c.store.db.get("SELECT active_count c FROM v2_active_seals WHERE day = ?", [OLD_DAY])).c, 200, "the seal is durable");
    assert.equal(await setRows(c.store), 200, "nothing was half deleted");
    assert.equal((await apiActive(c.store)).activeAddresses, 200);
    await c.store.db.run("DROP TRIGGER stop_prune");
    await runRetention(c.store, cfg(), NOW); await runRetention(c.store, cfg(), NOW);
    assert.equal(await setRows(c.store), 0, "the next maintenance run resumes pruning");
    assert.equal((await apiActive(c.store)).activeAddresses, 200);
    assert.equal((await c.store.db.get("SELECT COUNT(*) n FROM v2_active_seals")).n, 1, "no duplicate seal");
  } finally { await c.close(); }
});

test("a failure while sealing leaves the set intact and the count exact", async () => {
  const c = await open();
  try {
    await addDay(c.store, 20);
    await c.store.db.run("CREATE TRIGGER stop_seal BEFORE INSERT ON v2_active_seals BEGIN SELECT RAISE(ABORT, 'disk error while sealing'); END");
    await assert.rejects(runRetention(c.store, cfg(), NOW), /disk error while sealing/);
    assert.equal(await setRows(c.store), 40, "the set was not touched");
    assert.equal((await c.store.db.get("SELECT COUNT(*) n FROM v2_active_seals")).n, 0, "no half-written seal");
    assert.equal((await apiActive(c.store)).activeAddresses, 40);
    await c.store.db.run("DROP TRIGGER stop_seal");
    await runRetention(c.store, cfg(), NOW);
    assert.equal((await c.store.db.get("SELECT active_count c FROM v2_active_seals")).c, 40);
  } finally { await c.close(); }
});

test("a seal records whether the day was provably complete: unproven days are lower bounds", async () => {
  const c = await open();
  try {
    await addDay(c.store, 5);                                                   // no committed segment spans the day by chain time
    await runRetention(c.store, cfg(), NOW);
    assert.equal((await c.store.db.get("SELECT exact FROM v2_active_seals WHERE day = ?", [OLD_DAY])).exact, 0);
    const c2 = await open();
    try {
      // a segment whose boundary timestamps bracket the whole day: complete
      await addDay(c2.store, 5, { block: 500, start: 1 });
      await c2.store.setLedgerTimestamps(new Map([[1, D0 - 3600], [500, D0 + 86400 + 3600]]));
      await runRetention(c2.store, cfg(), NOW);
      assert.equal((await c2.store.db.get("SELECT exact FROM v2_active_seals WHERE day = ?", [OLD_DAY])).exact, 1);
    } finally { await c2.close(); }
  } finally { await c.close(); }
});

test("group (protocol) address sets follow the same seal rules and the cross-day distinct count is withheld, not undercounted", async () => {
  const c = await open();
  try {
    await c.store.db.run("INSERT INTO v2_protocols (id, name, category, verification_status, verified_at, active, coverage_note, updated_at) VALUES ('demo','Demo','bridge','verified','2026-11-30',1,'fixture',1)");
    await c.store.db.run("INSERT INTO v2_group_active (group_key, day, address) VALUES ('protocol:demo','2026-11-20',?),('protocol:demo','2026-11-20',?),('protocol:demo','2026-11-29',?)", [addr(1), addr(2), addr(3)]);
    const cfg2 = loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", RETENTION_BATCH_ROWS: "100", RETENTION_ACTIVE_DAYS: "7" });
    const before = await protocolProfile(c.store, "demo", { days: 14, now: NOW });
    assert.equal(before.uniqueInteractingAddresses.count, 3, "with every set intact the exact union is reported (a lower bound: days are not proven complete)");
    assert.equal(before.uniqueInteractingAddresses.exact, false);
    await runRetention(c.store, cfg2, NOW); await runRetention(c.store, cfg2, NOW);
    assert.equal((await c.store.db.get("SELECT COUNT(*) n FROM v2_group_active WHERE day = '2026-11-20'")).n, 0, "the old day's set was pruned");
    assert.equal((await c.store.db.get("SELECT active_count c FROM v2_group_active_seals WHERE day = '2026-11-20'")).c, 2);
    const after = await protocolProfile(c.store, "demo", { days: 14, now: NOW });
    assert.equal(after.uniqueInteractingAddresses.count, null, "distinct addresses cannot be merged across a compacted day");
    assert.match(after.uniqueInteractingAddresses.reason, /compacted/);
    assert.equal(after.uniqueInteractingAddresses.exact, false);
  } finally { await c.close(); }
});

test("legacy summary rows are carried into the seals by the migration, and the migration guard accepts only v2 copies", async () => {
  const { assertAdditive } = require("../src/v2/migrations");
  assert.doesNotThrow(() => assertAdditive("INSERT OR IGNORE INTO v2_active_seals (day, asset, active_count, exact, late_rows, sealed_at) SELECT day, asset, active_count, 1, 0, 0 FROM v2_daily_active_summary"));
  assert.throws(() => assertAdditive("INSERT OR IGNORE INTO whales (txHash) VALUES ('x')"), /non-additive/);
  assert.throws(() => assertAdditive("INSERT INTO v2_active_seals VALUES (1)"), /non-additive/);
  assert.throws(() => assertAdditive("DELETE FROM v2_active_seals"), /non-additive/);
  const c = await open();
  try {
    await c.store.db.run("INSERT INTO v2_daily_active_summary (day, asset, active_count) VALUES ('2020-02-02','USDC',7)");
    await c.store.db.run("INSERT OR IGNORE INTO v2_active_seals (day, asset, active_count, exact, late_rows, sealed_at) SELECT day, asset, active_count, 1, 0, 0 FROM v2_daily_active_summary");
    await c.store.db.run("INSERT OR IGNORE INTO v2_active_seals (day, asset, active_count, exact, late_rows, sealed_at) SELECT day, asset, active_count, 1, 0, 0 FROM v2_daily_active_summary");
    assert.equal((await c.store.db.get("SELECT COUNT(*) n FROM v2_active_seals WHERE day='2020-02-02'")).n, 1, "the copy is idempotent");
  } finally { await c.close(); }
});
