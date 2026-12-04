"use strict";
// Regression tests for review finding R5 (continued): the growth baseline survives restarts and cannot be reset implicitly;
// backfill and shadow runs are bound by the same limits as live indexing.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { Store } = require("../src/v2/store");
const { AdaptiveScanner } = require("../src/v2/scanner");
const { ResourceGuard } = require("../src/v2/resource-guard");
const { runBackfill, ResourcePaused } = require("../src/v2/backfill");
const { runShadow } = require("../src/v2/shadow");
const { loadConfig } = require("../src/v2/config");
const { FakeRpc } = require("./helpers/fake-rpc");
const { addr, U18, rawLog, tmpDir } = require("./helpers/v2-fixtures");

const BIG = 2 ** 40, quiet = { log() {}, error() {}, warn() {} };
const cfgOf = (env = {}) => loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", SCANNER_START_BLOCK: "1", SCANNER_POLL_MS: "1000", ...env });
const guardFor = (file, extra = {}) => new ResourceGuard({ dbPath: file, cfg: cfgOf(), statfs: async () => BIG, ...extra });
const grow = async (store, n) => { for (let i = 0; i < n; i++) await store.db.run("INSERT INTO v2_transfers (chain_id, tx_hash, log_index, block_number, from_addr, to_addr, token_address, emitter, asset, raw_amount, decimals, kind, indexed_at, provenance, agg_state) VALUES (5042,?,?,?,?,?,?,?,?,?,?,?,?,?,1)", ["0x" + String(i).padStart(64, "0"), 0, i, "0xa", "0xb", "0xc", "0xd", "USDC", "1", 18, "TRANSFER", Date.now(), "x"]); await store.db.run("PRAGMA wal_checkpoint(TRUNCATE)"); };

test("the baseline is persisted BEFORE the first ingestion, in two places, and ingestion never changes it", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db");
  let store = await Store.open(file);
  try {
    const rpc = new FakeRpc({ head: 100 }); const g = guardFor(file);
    const sc = new AdaptiveScanner({ rpc, store, config: cfgOf(), sleep: async () => {}, random: () => 0.5, log: quiet, guard: g });
    assert.equal(await store.getMeta("db_baseline_used_bytes"), null);
    await sc.init();                                                         // before any block is read
    assert.equal(rpc.calls.length, 0);
    const base = Number(await store.getMeta("db_baseline_used_bytes"));
    assert.ok(base > 0, "baseline stored in v2_meta"); assert.ok(fs.existsSync(file + ".baseline.json"), "and next to the database");
    await sc.tick(); await grow(store, 300);
    assert.equal(Number(await store.getMeta("db_baseline_used_bytes")), base, "ingestion and growth never move the baseline");
    assert.ok((await g.check(store)).metrics.growthBytes > 0);
    // RESTART: a new process, a new store handle, a new guard instance
    await store.close(); store = await Store.open(file);
    const g2 = guardFor(file);
    assert.equal(await g2.ensureBaseline(store), base, "a restart does not reset the baseline");
    assert.equal(Number(await store.getMeta("db_baseline_used_bytes")), base);
    const hist = JSON.parse(await store.getMeta("db_baseline_history"));
    assert.deepEqual(hist.map((h) => h.event), ["initial"], "exactly one baseline event across the restart");
  } finally { await store.close(); t.cleanup(); }
});

test("deleting one copy of the baseline cannot reset it; a conflict resolves to the STRICTER value; every repair is logged", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db"); const store = await Store.open(file);
  try {
    const g = guardFor(file); const base = await g.ensureBaseline(store); await grow(store, 200);
    await store.db.run("DELETE FROM v2_meta WHERE k = 'db_baseline_used_bytes'");           // meta copy gone (or database restored)
    assert.equal(await guardFor(file).ensureBaseline(store), base, "restored from the file next to the database, not re-measured");
    fs.rmSync(file + ".baseline.json");                                                     // file copy gone
    assert.equal(await guardFor(file).ensureBaseline(store), base, "restored from v2_meta");
    assert.ok(fs.existsSync(file + ".baseline.json"));
    fs.writeFileSync(file + ".baseline.json", JSON.stringify({ usedBytes: base * 10, at: 1 })); // someone raised the file copy
    assert.equal(await guardFor(file).ensureBaseline(store), base, "the smaller (stricter) value wins");
    fs.writeFileSync(file + ".baseline.json", JSON.stringify({ usedBytes: Math.floor(base / 2), at: 1 }));
    assert.equal(await guardFor(file).ensureBaseline(store), Math.floor(base / 2), "and a lower value is never raised silently");
    const events = JSON.parse(await store.getMeta("db_baseline_history")).map((h) => h.event);
    assert.ok(events.includes("restored_from_file") && events.includes("restored_from_meta") && events.some((e) => /repaired_conflict/.test(e)), events.join());
  } finally { await store.close(); t.cleanup(); }
});

test("losing BOTH copies on a database that already ingested data is recorded as a re-creation, never as a normal first run", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db"); const store = await Store.open(file);
  try {
    const g = guardFor(file); await g.ensureBaseline(store);
    await store.commitRange({ start: 1, end: 5, transfers: [] });
    await store.db.run("DELETE FROM v2_meta WHERE k LIKE 'db_baseline%'"); fs.rmSync(file + ".baseline.json");
    const check = await guardFor(file).check(store);
    assert.ok(check.reasons.some((r) => r.code === "baseline_missing" && r.pause), "without any baseline the guard fails closed");
    await guardFor(file).ensureBaseline(store);
    assert.equal(JSON.parse(await store.getMeta("db_baseline_history")).pop().event, "recreated_while_ingested_data_present");
  } finally { await store.close(); t.cleanup(); }
});

test("only an explicit, confirmed, audited operator action can rebaseline (CLI refuses without --confirm)", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db"); const store = await Store.open(file);
  try {
    const g = guardFor(file); const base = await g.ensureBaseline(store); await grow(store, 300);
    const env = { PATH: process.env.PATH, V2_DB_PATH: file, SCANNER_MODE: "adaptive" };
    const refused = spawnSync(process.execPath, ["scripts/v2-disk.js", "rebaseline"], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
    assert.equal(refused.status, 2); assert.match(refused.stderr, /Refusing/);
    assert.equal(Number(await store.getMeta("db_baseline_used_bytes")), base, "unchanged");
    const newBase = await g.rebaseline(store);
    assert.ok(newBase > base);
    const last = JSON.parse(await store.getMeta("db_baseline_history")).pop();
    assert.equal(last.event, "rebaseline_by_operator"); assert.equal(last.usedBytes, newBase);
  } finally { await store.close(); t.cleanup(); }
});

test("the operator CLI reports a paused state with a non-zero exit code and a readable reason (injected disk probe, any machine)", async () => {
  const { diskCli } = require("../src/v2/disk-cli");
  const t = tmpDir(); const file = path.join(t.dir, "v2.db"); const store = await Store.open(file); await store.close();
  try {
    const run = async (statfs) => { const lines = []; const code = await diskCli({ argv: ["status"], env: { V2_DB_PATH: file }, statfs, out: (l) => lines.push(l), err: (l) => lines.push(l) }); return { code, text: lines.join("\n") }; };
    const low = await run(async () => 1024);
    assert.equal(low.code, 3); assert.match(low.text, /state: paused/); assert.match(low.text, /low_disk/); assert.match(low.text, /Nothing is deleted by Lensora/);
    const broken = await run(async () => { throw new Error("EIO"); });
    assert.equal(broken.code, 3); assert.match(broken.text, /disk_measurement_failed/); assert.match(broken.text, /fail closed/);
    const fine = await run(async () => BIG);
    assert.equal(fine.code, 0); assert.match(fine.text, /state: ok/);
  } finally { t.cleanup(); }
});

// ---------------- backfill and shadow are bound by the same limits ----------------
const logsAt = (blocks) => blocks.map((b, i) => rawLog({ from: addr(0x100 + b), to: addr(0x200 + b), value: 150000n * U18, block: b, index: 0, tx: 500 + i }));
const backfillOnce = (c, rpc, guard, extra = {}) => runBackfill({ cfg: cfgOf(), rpc, store: c.store, guard, from: 1, to: 600, batch: 50, delayMs: 0, log: quiet, sleep: async () => {}, ...extra });
async function openStore() { const t = tmpDir(); const file = path.join(t.dir, "v2.db"); const store = await Store.open(file); return { t, file, store, close: async () => { await store.close(); t.cleanup(); } }; }

test("backfill refuses to start when disk space is low or cannot be measured, before any RPC log request", async () => {
  const c = await openStore();
  try {
    for (const statfs of [async () => 1024, async () => { throw new Error("EIO"); }]) {
      const rpc = new FakeRpc({ head: 1000, logs: logsAt([10]) });
      await assert.rejects(backfillOnce(c, rpc, guardFor(c.file, { statfs })), (e) => e instanceof ResourcePaused && e.code === "resource_paused");
      assert.equal(rpc.calls.length, 0, "no eth_getLogs call");
    }
    assert.ok(await c.store.getMeta("db_baseline_used_bytes"), "the baseline was persisted before the guard was consulted");
  } finally { await c.close(); }
});

test("backfill stops between batches when the growth budget is reached, keeps what it committed, and resumes exactly where it stopped", async () => {
  const c = await openStore();
  try {
    const many = []; for (let b = 1; b <= 600; b += 5) many.push(...Array.from({ length: 30 }, (_, i) => rawLog({ from: addr(0x1000 + b * 40 + i), to: addr(0x9000 + b * 40 + i), value: 150000n * U18, block: b, index: i, tx: b * 100 + i })));
    const rpc = new FakeRpc({ head: 1000, logs: many });
    const tight = guardFor(c.file, { budgetBytes: 250_000 });
    await assert.rejects(backfillOnce(c, rpc, tight), (e) => e instanceof ResourcePaused && e.reasons.includes("growth_budget"));
    const committed = (await c.store.db.all("SELECT start_block s, end_block e FROM v2_range_ledger ORDER BY start_block"));
    assert.ok(committed.length >= 1, "the batches before the stop are committed");
    const callsBefore = rpc.calls.length;
    assert.ok(callsBefore < 12, "it stopped before reading everything");
    // the operator raises the budget: the same command finishes, re-reading nothing that is already committed
    await backfillOnce(c, rpc, guardFor(c.file, { budgetBytes: 2 ** 40 }));
    const ledger = await c.store.db.all("SELECT start_block s, end_block e FROM v2_range_ledger");
    assert.deepEqual(ledger.map((r) => [r.s, r.e]), [[1, 600]], "one contiguous segment");
    assert.equal((await c.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, many.length, "no transfer lost or duplicated");
    const second = rpc.calls.slice(callsBefore); assert.ok(second.every((x) => x.from >= committed[0].e), "resumed after the committed range");
  } finally { await c.close(); }
});

test("shadow runs obey the same limits: nothing is read while paused, and the baseline lives next to the SHADOW database", async () => {
  const t = tmpDir(); const prod = path.join(t.dir, "whale.db"), shadow = path.join(t.dir, "shadow.db");
  try {
    const config = cfgOf({ SHADOW_DB_PATH: shadow, V2_DB_PATH: prod });
    for (const statfs of [async () => 1024, async () => { throw new Error("statfs failed"); }]) {
      const rpc = new FakeRpc({ head: 100, logs: logsAt([5]) });
      const rep = await runShadow({ config, rpc, productionDbPath: prod, log: quiet, durationMs: 400, sampleEveryMs: 100, guard: new ResourceGuard({ dbPath: shadow, cfg: config, statfs }) });
      assert.equal(rep.resourceGuard.state, "paused"); assert.ok(rep.resourceGuard.pausedReasons.length >= 1); assert.equal(rep.scanner.metrics.transfers, 0);
      assert.equal(rpc.calls.length, 0, "no log request while a limit is exceeded");
      assert.equal(rep.productionWrites, 0); assert.ok(!fs.existsSync(prod), "production database untouched");
    }
    assert.ok(fs.existsSync(shadow + ".baseline.json"), "the shadow baseline sits beside the shadow database");
    // the growth budget applies to the shadow database as well
    const rpc = new FakeRpc({ head: 100, logs: logsAt([5]) });
    fs.rmSync(shadow, { force: true }); fs.rmSync(shadow + "-wal", { force: true }); fs.rmSync(shadow + "-shm", { force: true }); fs.rmSync(shadow + ".baseline.json", { force: true });
    const rep = await runShadow({ config, rpc, productionDbPath: prod, log: quiet, durationMs: 400, sampleEveryMs: 100, guard: new ResourceGuard({ dbPath: shadow, cfg: config, statfs: async () => BIG, budgetBytes: 1 }) });
    assert.deepEqual(rep.resourceGuard.pausedReasons, ["growth_budget"]); assert.equal(rpc.calls.length, 0);
  } finally { t.cleanup(); }
});
