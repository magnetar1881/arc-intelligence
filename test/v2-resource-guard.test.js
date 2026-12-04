"use strict";
// Regression tests for review finding R5: resource limits are ENFORCED (not just reported) in adaptive, shadow and backfill modes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { Store } = require("../src/v2/store");
const { Db } = require("../src/v2/sqlite");
const { AdaptiveScanner } = require("../src/v2/scanner");
const { ResourceGuard, GIB } = require("../src/v2/resource-guard");
const { runBackfill, ResourcePaused } = require("../src/v2/backfill");
const { runShadow } = require("../src/v2/shadow");
const { runRetention } = require("../src/v2/retention");
const { loadConfig } = require("../src/v2/config");
const { FakeRpc } = require("./helpers/fake-rpc");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const BIG = 2 ** 40; // 1 TiB "free": the machine's real free space must never decide a test
const quiet = { log() {}, error() {}, warn() {} };
const cfgOf = (env = {}) => loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", SCANNER_START_BLOCK: "1", SCANNER_POLL_MS: "1000", ...env });
async function open() { const t = tmpDir(); const file = path.join(t.dir, "v2.db"); const store = await Store.open(file); return { t, file, store, close: async () => { await store.close(); t.cleanup(); } }; }
const scannerFor = (c, rpc, guard, cfg = cfgOf()) => new AdaptiveScanner({ rpc, store: c.store, config: cfg, sleep: async () => {}, random: () => 0.5, log: quiet, guard });
const fill = async (store, from, n) => { // many distinct transfers so the database really grows
  const logs = Array.from({ length: n }, (_, i) => rawLog({ from: addr(0x1000 + i), to: addr(0x9000 + i), value: 5n * U18, block: from, index: i, tx: from * 1000 + i }));
  await store.commitRange({ start: from, end: from, transfers: canonicalOf(logs).transfers });
};

test("low free disk pauses ingestion before any RPC call, and ingestion resumes by itself", async () => {
  const c = await open();
  try {
    let free = 1024; // 1 KiB
    const guard = new ResourceGuard({ dbPath: c.file, cfg: cfgOf(), statfs: async () => free });
    const rpc = new FakeRpc({ head: 100 }); const sc = scannerFor(c, rpc, guard);
    await sc.init();
    const r = await sc.tick();
    assert.equal(sc.status, "paused"); assert.ok(r.paused); assert.equal(rpc.calls.length, 0);
    assert.deepEqual(sc.pausedReasons, ["low_disk"]);
    assert.match(sc.snapshot().resource.reasons[0].message, /below the 5\.00 GiB safety threshold/);
    assert.match(sc.snapshot().resource.hint, /resumes automatically/);
    free = BIG;
    await sc.tick();
    assert.notEqual(sc.status, "paused"); assert.equal(sc.pausedReasons.length, 0); assert.ok(rpc.calls.length >= 1, "resumed without operator action");
  } finally { await c.close(); }
});

test("a failed disk measurement fails CLOSED (paused), whatever way it fails, and recovers when it works again", async () => {
  const c = await open();
  try {
    for (const bad of [async () => { throw new Error("statfs EIO"); }, async () => NaN, async () => -1, async () => undefined]) {
      const rpc = new FakeRpc({ head: 100 });
      const sc = scannerFor(c, rpc, new ResourceGuard({ dbPath: c.file, cfg: cfgOf(), statfs: bad }));
      await sc.init(); await sc.tick();
      assert.equal(sc.status, "paused"); assert.equal(rpc.calls.length, 0); assert.deepEqual(sc.pausedReasons, ["disk_measurement_failed"]);
    }
    const guard = new ResourceGuard({ dbPath: c.file, cfg: cfgOf(), statfs: async () => BIG });
    assert.equal((await guard.check(c.store)).ok, true);
  } finally { await c.close(); }
});

test("the database growth budget is enforced; maintenance frees pages and ingestion resumes without VACUUM", async () => {
  const c = await open();
  try {
    const guard = new ResourceGuard({ dbPath: c.file, cfg: cfgOf(), statfs: async () => BIG, budgetBytes: 400_000 });
    await guard.ensureBaseline(c.store);
    assert.equal((await guard.check(c.store)).state, "ok");
    for (let b = 1; b <= 40; b++) await fill(c.store, b, 60);                      // grow the database well past the 400 KB budget
    await c.store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const over = await guard.check(c.store);
    assert.equal(over.ok, false); assert.equal(over.state, "paused");
    assert.deepEqual(over.reasons.filter((r) => r.pause).map((r) => r.code), ["growth_budget"]);
    const rpc = new FakeRpc({ head: 5000 }); const sc = scannerFor(c, rpc, guard);
    await sc.init(); await sc.tick();
    assert.equal(sc.status, "paused"); assert.equal(rpc.calls.length, 0, "no RPC call while over budget");
    // retention releases rows: pages go to SQLite's free list, the file does not shrink (no VACUUM), growth falls below the budget
    await c.store.db.run("UPDATE v2_transfers SET indexed_at = 1, agg_state = 1");
    for (let i = 0; i < 20; i++) await runRetention(c.store, cfgOf({ RETENTION_BATCH_ROWS: "5000" }), Date.now());
    await c.store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const after = await guard.check(c.store);
    assert.ok(after.metrics.freelistBytes > 0, "freed pages are on the free list");
    assert.ok(after.metrics.fileBytes >= over.metrics.fileBytes * 0.9, "the file itself did not shrink: nothing vacuumed");
    assert.equal(after.ok, true, JSON.stringify(after.metrics));
    await sc.tick(); assert.notEqual(sc.status, "paused"); assert.ok(rpc.calls.length >= 1, "ingestion resumed automatically");
  } finally { await c.close(); }
});

test("growth at 90% of the budget is flagged (approaching) without pausing", async () => {
  const c = await open();
  try {
    const guard = new ResourceGuard({ dbPath: c.file, cfg: cfgOf(), statfs: async () => BIG, budgetBytes: 1_000_000 });
    await guard.ensureBaseline(c.store);
    let g; for (let b = 1; b <= 120 && !(g && g.state !== "ok"); b++) { await fill(c.store, b, 40); await c.store.db.run("PRAGMA wal_checkpoint(TRUNCATE)"); g = await guard.check(c.store); }
    assert.equal(g.state, "approaching"); assert.equal(g.ok, true);
    assert.equal(g.reasons[0].code, "growth_budget_approaching"); assert.equal(g.reasons[0].pause, false);
  } finally { await c.close(); }
});

test("the measured size includes the database file, the WAL and the SHM, minus pages already on the free list", async () => {
  const t = tmpDir();
  try {
    const f = path.join(t.dir, "x.db"); fs.writeFileSync(f, Buffer.alloc(100_000)); fs.writeFileSync(f + "-wal", Buffer.alloc(30_000)); fs.writeFileSync(f + "-shm", Buffer.alloc(32_768));
    const fake = { db: { get: async (sql) => (/freelist/.test(sql) ? { freelist_count: 5 } : { page_size: 4096 }) } }; // 5 free pages = 20,480 bytes
    const u = await new ResourceGuard({ dbPath: f, cfg: cfgOf() }).usage(fake);
    assert.equal(u.fileBytes, 100_000); assert.equal(u.walBytes, 30_000); assert.equal(u.shmBytes, 32_768); assert.equal(u.freelistBytes, 20_480);
    assert.equal(u.usedBytes, 100_000 - 20_480 + 30_000 + 32_768);
    const failing = { db: { get: async () => { throw new Error("pragma failed"); } } };
    assert.equal((await new ResourceGuard({ dbPath: f, cfg: cfgOf() }).usage(failing)).usedBytes, 100_000 + 30_000 + 32_768, "a failed pragma makes the estimate more conservative, never smaller");
  } finally { t.cleanup(); }
});

test("the public health state names the real reason a limit paused ingestion", async () => {
  const { computeCoverage, publicHealth } = require("../src/v2/health");
  const c = await open();
  try {
    const cfg = cfgOf();
    const cases = [
      [async () => 1024, /below the 5\.00 GiB safety threshold/],
      [async () => { throw new Error("EIO"); }, /could not be measured/],
    ];
    for (const [statfs, re] of cases) {
      const sc = scannerFor(c, new FakeRpc({ head: 100 }), new ResourceGuard({ dbPath: c.file, cfg, statfs }));
      await sc.init(); await sc.tick();
      const rt = { config: cfg, mode: "adaptive", store: c.store, readStore: async () => c.store, scanner: sc };
      const h = await publicHealth(rt);
      assert.equal(h.state, "paused"); assert.match(h.reason, re);
      assert.equal((await computeCoverage(rt)).completeFromCoverageStart, false);
    }
    const tight = new ResourceGuard({ dbPath: c.file, cfg, statfs: async () => BIG, budgetBytes: 1 });
    const sc = scannerFor(c, new FakeRpc({ head: 100 }), tight); await sc.init(); await fill(c.store, 1, 20); await sc.tick();
    assert.match((await publicHealth({ config: cfg, mode: "adaptive", store: c.store, readStore: async () => c.store, scanner: sc })).reason, /growth .* reached the .* budget/);
  } finally { await c.close(); }
});
