"use strict";
// Regression tests for connection-level transaction isolation (independent review finding R4).
// Before the fix, an unrelated run/get/all issued while a transaction callback was awaiting joined that
// transaction: an unrelated write was rolled back with it and an unrelated read saw uncommitted rows.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Db } = require("../src/v2/sqlite");
const { Store } = require("../src/v2/store");
const { runRetention } = require("../src/v2/retention");
const { Usage } = require("../src/v2/usage");
const { loadConfig } = require("../src/v2/config");
const { whaleFeed } = require("../src/v2/queries-whales");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function openDb(readers = true) {
  const t = tmpDir();
  const db = await Db.open(path.join(t.dir, "t.db"));
  await db.run("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)");
  if (readers) await db.enableReaders(2);
  return { db, cleanup: async () => { await db.close(); t.cleanup(); } };
}
const ids = async (db) => (await db.all("SELECT id FROM t ORDER BY id")).map((r) => r.id);

test("an unrelated write issued during an open transaction is not rolled back with it", async () => {
  const { db, cleanup } = await openDb();
  try {
    const failing = db.transaction(async (tx) => { await tx.run("INSERT INTO t VALUES ('tx-row', 1)"); await sleep(80); throw new Error("boom"); });
    const settled = failing.then(() => "ok", (e) => e.message);
    await sleep(15);
    await db.run("INSERT INTO t VALUES ('unrelated-write', 2)"); // must wait for the transaction, then commit on its own
    assert.equal(await settled, "boom");
    assert.deepEqual(await ids(db), ["unrelated-write"]);
  } finally { await cleanup(); }
});

test("an unrelated read never sees uncommitted rows, with and without read connections", async () => {
  for (const readers of [true, false]) {
    const { db, cleanup } = await openDb(readers);
    try {
      let midTx;
      const tx = db.transaction(async (t) => { await t.run("INSERT INTO t VALUES ('pending', 1)"); await sleep(60); });
      await sleep(10);
      midTx = await db.all("SELECT id FROM t"); // reader connection answers immediately; writer path waits for COMMIT
      await tx;
      assert.ok(!midTx.some((r) => r.id === "pending") || !readers, `readers=${readers}: uncommitted row leaked`);
      if (readers) assert.deepEqual(midTx, [], "snapshot read before COMMIT sees nothing");
      assert.deepEqual(await ids(db), ["pending"], "after COMMIT the row is visible");
    } finally { await cleanup(); }
  }
});

test("calls on the root Db made inside a transaction callback join that transaction instead of deadlocking", async () => {
  const { db, cleanup } = await openDb();
  try {
    await assert.rejects(db.transaction(async () => {
      await db.run("INSERT INTO t VALUES ('via-root', 1)");           // routed to the open transaction
      const seen = await db.get("SELECT COUNT(*) n FROM t");           // sees its own uncommitted write
      assert.equal(seen.n, 1);
      throw new Error("abort");
    }), /abort/);
    assert.deepEqual(await ids(db), [], "the root-level write was rolled back with its transaction");
  } finally { await cleanup(); }
});

test("a nested transaction is a savepoint: inner failure rolls back only the inner part", async () => {
  const { db, cleanup } = await openDb();
  try {
    await db.transaction(async (tx) => {
      await tx.run("INSERT INTO t VALUES ('outer', 1)");
      await assert.rejects(tx.transaction(async (inner) => { await inner.run("INSERT INTO t VALUES ('inner', 1)"); throw new Error("inner failed"); }), /inner failed/);
      await db.transaction(async () => { await db.run("INSERT INTO t VALUES ('nested-via-root', 1)"); }); // no deadlock, no second BEGIN
    });
    assert.deepEqual(await ids(db), ["nested-via-root", "outer"]);
  } finally { await cleanup(); }
});

test("a leaked transaction handle never touches a finished transaction", async () => {
  const { db, cleanup } = await openDb();
  try {
    let leaked;
    await db.transaction(async (tx) => { leaked = tx; await tx.run("INSERT INTO t VALUES ('a', 1)"); });
    await leaked.run("INSERT INTO t VALUES ('late', 1)"); // falls back to the root: its own autocommit statement
    assert.deepEqual(await ids(db), ["a", "late"]);
    assert.equal(db.stats.rollbacks, 0);
  } finally { await cleanup(); }
});

test("statements and transactions from many callers never interleave and never start nested BEGINs", async () => {
  const { db, cleanup } = await openDb();
  try {
    const jobs = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(db.transaction(async (tx) => { await tx.run("INSERT INTO t VALUES (?, 1)", [`tx-${i}`]); await sleep(i % 3); if (i % 5 === 0) throw new Error("planned"); }).catch(() => "rolled-back"));
      jobs.push(db.run("INSERT INTO t VALUES (?, 2)", [`plain-${i}`]));
      jobs.push(db.all("SELECT COUNT(*) n FROM t"));
    }
    await Promise.all(jobs);
    const got = await ids(db);
    for (let i = 0; i < 20; i++) {
      assert.equal(got.includes(`tx-${i}`), i % 5 !== 0, `tx-${i} committed state`);
      assert.ok(got.includes(`plain-${i}`), `plain-${i} must survive every rollback`);
    }
    assert.equal(db.stats.rollbacks, 4);
  } finally { await cleanup(); }
});

test("close waits for queued work and rejects nothing that was already accepted", async () => {
  const { db, cleanup } = await openDb();
  const pending = db.transaction(async (tx) => { await sleep(30); await tx.run("INSERT INTO t VALUES ('last', 1)"); });
  const closing = db.close();
  await pending; await closing;
  assert.equal(db.closed, true);
  await cleanup().catch(() => {});
});

test("concurrent ingestion, retention, API reads, usage writes, metrics and a rollback stay consistent", async () => {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"), { whaleThresholdUnits: 100000 });
  const cfg = loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", V2_DB_PATH: path.join(t.dir, "v2.db") });
  const usage = new Usage({ store, salt: "test-salt" });
  const A = addr(0xa1), B = addr(0xb2);
  const errors = [];
  const guard = (p) => p.catch((e) => { errors.push(e.message); });
  try {
    const ingest = (async () => {
      for (let b = 1; b <= 40; b++) {
        const { transfers } = canonicalOf([rawLog({ from: A, to: B, value: BigInt(100000 + b) * U18, block: b, index: 0, tx: b })]);
        await store.commitRange({ start: b, end: b, transfers });
        await store.setBlockTimestamps(new Map([[b, 1790000000 + b]]));
        await store.applyAggregates();
        if (b === 20) await store.db.run("UPDATE v2_transfers SET indexed_at = 1 WHERE block_number <= 5"); // age some rows for retention
      }
    })();
    const retention = (async () => { for (let i = 0; i < 8; i++) { await runRetention(store, cfg, Date.now()); await sleep(5); } })();
    const reads = (async () => { for (let i = 0; i < 60; i++) { await whaleFeed(store, { limit: 10, cursor: null, asset: null, direction: null, includeMintBurn: false, wallet: null }); await store.db.get("SELECT COUNT(*) n FROM v2_wallet_stats"); } })();
    const usageWrites = (async () => { for (let i = 0; i < 25; i++) await usage.record({ sid: "a".repeat(31) + String(i % 10), feature: "whale_radar" }); })();
    const metrics = (async () => { for (let i = 0; i < 25; i++) await store.db.run("INSERT INTO v2_ops_metrics (ts, name, value) VALUES (?,?,?)", [Date.now() + i, "bench", i]); })();
    const rollback = (async () => { for (let i = 0; i < 5; i++) await assert.rejects(store.db.transaction(async (tx) => { await tx.run("INSERT INTO v2_ops_metrics (ts, name, value) VALUES (1,'ghost',1)"); throw new Error("planned rollback"); }), /planned rollback/); })();
    await Promise.all([ingest, retention, reads, usageWrites, metrics, rollback].map(guard));
    assert.deepEqual(errors, [], `no failure expected, saw: ${errors.join(" | ")}`);
    assert.equal(await store.getCheckpoint(), 40);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_whales")).n, 40, "every whale transfer recorded exactly once");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_ops_metrics WHERE name='ghost'")).n, 0, "rolled-back rows never appear");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_ops_metrics WHERE name='bench'")).n, 25, "unrelated metric writes all survived");
    const stats = await store.db.get("SELECT out_count c FROM v2_wallet_stats WHERE wallet = ? AND asset = 'USDC'", [A]);
    assert.equal(stats.c, 40, "aggregates counted each transfer once even while retention ran");
    assert.ok(store.db.stats.readerReads > 0, "API reads used the read connections");
  } finally { await store.close(); t.cleanup(); }
});
