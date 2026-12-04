"use strict";
// Regression tests for the recoverable aggregation pipeline (independent review finding R3).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const { AdaptiveScanner } = require("../src/v2/scanner");
const { loadConfig } = require("../src/v2/config");
const { FakeRpc } = require("./helpers/fake-rpc");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2);
const logAt = (block, index = 0, tx = block) => rawLog({ from: A, to: B, value: 150000n * U18, block, index, tx });
const quiet = { error() {}, log() {}, warn() {} };
const count = async (store) => (await store.db.get("SELECT COALESCE(SUM(transfer_count),0) c FROM v2_daily_metrics WHERE kind='TRANSFER'")).c;
const pending = async (store) => (await store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE agg_state = 0")).n;

async function open(file) {
  const store = await Store.open(file);
  const cfg = loadConfig({ SCANNER_START_BLOCK: "1", SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true" });
  return { store, cfg };
}

test("concurrent aggregation calls count every row exactly once", async () => {
  const t = tmpDir(); const { store } = await open(path.join(t.dir, "v2.db"));
  try {
    const logs = []; for (let i = 1; i <= 30; i++) logs.push(rawLog({ from: A, to: B, value: 1000n * U18, block: 10, index: i, tx: i }));
    await store.commitRange({ start: 10, end: 10, transfers: canonicalOf(logs).transfers });
    await store.setBlockTimestamps(new Map([[10, 1790000000]]));
    const results = await Promise.all([store.applyAggregates(), store.applyAggregates(), store.applyAggregates(), store.applyAggregates(7)]);
    assert.equal(results.reduce((a, b) => a + b, 0), 30, "each row is handed out to exactly one caller");
    assert.equal(await count(store), 30);
    assert.equal((await store.db.get("SELECT out_count c FROM v2_wallet_stats WHERE wallet=? AND asset='USDC'", [A])).c, 30);
    assert.equal(await pending(store), 0);
  } finally { await store.close(); t.cleanup(); }
});

test("a partially failing aggregation rolls back completely and leaves every row pending", async () => {
  const t = tmpDir(); const { store } = await open(path.join(t.dir, "v2.db"));
  try {
    await store.commitRange({ start: 10, end: 10, transfers: canonicalOf([logAt(10, 0, 1), logAt(10, 1, 2), logAt(10, 2, 3)]).transfers });
    await store.setBlockTimestamps(new Map([[10, 1790000000]]));
    await store.db.run("CREATE TRIGGER fail_mid BEFORE UPDATE OF agg_state ON v2_transfers WHEN NEW.log_index = 2 BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    await assert.rejects(store.applyAggregates(), /disk error/);
    assert.equal(await count(store), 0, "no metric was written");
    assert.equal(await pending(store), 3, "all three rows are still pending");
    await store.db.run("DROP TRIGGER fail_mid");
    assert.equal(await store.applyAggregates(), 3);
    assert.equal(await count(store), 3);
  } finally { await store.close(); t.cleanup(); }
});

test("crash after timestamps were persisted but before aggregation: a restart recovers without new transfers", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db");
  let { store } = await open(file);
  await store.commitRange({ start: 1, end: 5, transfers: canonicalOf([logAt(3, 0, 11), logAt(4, 0, 12)]).transfers });
  await store.setBlockTimestamps(new Map([[3, 1790000003], [4, 1790000004]]));
  assert.equal(await pending(store), 2, "state at the moment of the simulated crash");
  assert.equal(await count(store), 0);
  await store.close(); // process "dies" here: aggregation never ran

  const reopened = await open(file); store = reopened.store;
  const rpc = new FakeRpc({ head: 5 }); // chain is idle: nothing new, nothing needs a timestamp
  const scanner = new AdaptiveScanner({ rpc, store, config: reopened.cfg, sleep: async () => {}, random: () => 0.5, log: quiet });
  try {
    await scanner.init();
    assert.equal(await pending(store), 0, "init drained the stranded rows");
    assert.equal(await count(store), 2);
    assert.deepEqual(rpc.blockCalls, [], "recovery needed no timestamp lookups");
    const again = await scanner.tick();
    assert.equal(await count(store), 2, "ticking again never double counts");
    assert.ok(again.idle);
  } finally { await store.close(); t.cleanup(); }
});

test("aggregation failure with no later transfers: idle ticks keep retrying, report degraded, then recover", async () => {
  const t = tmpDir(); const { store, cfg } = await open(path.join(t.dir, "v2.db"));
  const rpc = new FakeRpc({ head: 20, logs: [logAt(5, 0, 21)] });
  const scanner = new AdaptiveScanner({ rpc, store, config: cfg, sleep: async () => {}, random: () => 0.5, log: quiet });
  try {
    await store.db.run("CREATE TRIGGER fail_agg BEFORE INSERT ON v2_daily_metrics BEGIN SELECT RAISE(ABORT, 'transient failure'); END");
    await scanner.init();
    await scanner.tick();   // ingests block 5; timestamps resolve; aggregation fails
    assert.equal(await pending(store), 1);
    assert.equal(scanner.snapshot().aggregation.failing, true);
    assert.equal(scanner.snapshot().status, "degraded");
    await scanner.tick();   // idle tick (no new blocks, no timestamps to resolve): still retries and still fails
    assert.ok(scanner.snapshot().metrics.aggregationFailures >= 2, "idle ticks retried the aggregation");
    assert.equal(await count(store), 0);

    await store.db.run("DROP TRIGGER fail_agg");
    await scanner.tick();   // still no new transfers anywhere
    assert.equal(await pending(store), 0, "recovered on an idle tick");
    assert.equal(await count(store), 1);
    assert.equal(scanner.snapshot().aggregation.failing, false);
    assert.equal(scanner.snapshot().status, "healthy");
  } finally { await store.close(); t.cleanup(); }
});

test("rows whose block timestamp is unknown stay pending and are never aggregated or guessed", async () => {
  const t = tmpDir(); const { store } = await open(path.join(t.dir, "v2.db"));
  try {
    await store.commitRange({ start: 1, end: 3, transfers: canonicalOf([logAt(2, 0, 31)]).transfers });
    assert.equal(await store.applyAggregates(), 0);
    assert.equal(await pending(store), 1);
    assert.deepEqual(await store.pendingTimestampBlocks(10), [2]);
    await store.setBlockTimestamps(new Map([[2, 1790000002]]));
    assert.equal(await store.applyAggregates(), 1);
  } finally { await store.close(); t.cleanup(); }
});
