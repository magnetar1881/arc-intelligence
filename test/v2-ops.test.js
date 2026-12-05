"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const sqlite3 = require("sqlite3");

const { Store } = require("../src/v2/store");
const { runRetention } = require("../src/v2/retention");
const { diskReport } = require("../src/v2/disk");
const legacy = require("../src/v2/legacy");
const { Db } = require("../src/v2/sqlite");
const { V2Runtime } = require("../src/v2/runtime");
const { ResourceGuard } = require("../src/v2/resource-guard");
const { runShadow, assertIsolated } = require("../src/v2/shadow");
const { loadConfig, ConfigError } = require("../src/v2/config");
const storage = require("../scripts/lib/storage-estimate");
const { FakeRpc } = require("./helpers/fake-rpc");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

// Private temp directory for this file: tests run in parallel processes, and the cleanup assertions below
// inspect the temp folder, so they must not share it with other test files.
const PRIVATE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "v2ops-private-"));
process.env.TMPDIR = PRIVATE_TMP;
test.after(() => fs.rmSync(PRIVATE_TMP, { recursive: true, force: true }));

const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3);
const DAY = 86400000;

async function ingest(store, items) {
  const { transfers } = canonicalOf(items);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  const start = Math.min(...blocks), end = Math.max(...blocks);
  await store.commitRange({ start, end, transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, 1790000000 + b])));
  await store.applyAggregates();
  return { start, end };
}

// ---------- retention ----------
test("retention deletes only aggregated raw rows, keeps whale evidence, aggregates and the ledger, and replay stays a no-op", async () => {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const items = [
      rawLog({ from: A, to: B, value: 150000n * U18, block: 10, index: 0, tx: 1 }),
      rawLog({ from: B, to: C, value: 3n * U18, block: 11, index: 0, tx: 2 }),
    ];
    const { transfers } = canonicalOf(items);
    await ingest(store, items);
    const statsBefore = await store.db.all("SELECT * FROM v2_wallet_stats ORDER BY wallet, asset");
    const dailyBefore = await store.db.all("SELECT * FROM v2_daily_metrics ORDER BY day, asset, kind");

    await store.db.run("UPDATE v2_transfers SET indexed_at = ?", [Date.now() - 10 * DAY]);
    const cfg = loadConfig({ RETENTION_RAW_DAYS: "7" });
    const r = await runRetention(store, cfg);
    assert.equal(r.rawDeleted, 2);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 0);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_whales")).n, 1); // long-term evidence survives
    assert.deepEqual(await store.db.all("SELECT * FROM v2_wallet_stats ORDER BY wallet, asset"), statsBefore);
    assert.deepEqual(await store.db.all("SELECT * FROM v2_daily_metrics ORDER BY day, asset, kind"), dailyBefore);

    // replaying an old range after its raw rows were deleted must not inflate anything
    const replay = await store.commitRange({ start: 10, end: 11, transfers });
    assert.equal(replay.skipped, true);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 0);
    assert.deepEqual(await store.db.all("SELECT * FROM v2_wallet_stats ORDER BY wallet, asset"), statsBefore);
    assert.deepEqual(await store.coverage(), [{ start_block: 10, end_block: 11 }]);
  } finally { await store.close(); t.cleanup(); }
});

test("retention protects security evidence, unaggregated rows, and works in bounded batches", async () => {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const SEC = addr(0x5ec);
    await ingest(store, [
      rawLog({ from: A, to: B, value: 1n * U18, block: 1, index: 0, tx: 1 }),
      rawLog({ from: A, to: C, value: 1n * U18, block: 1, index: 1, tx: 2 }),
      rawLog({ from: C, to: B, value: 1n * U18, block: 1, index: 2, tx: 3 }),
      rawLog({ from: SEC, to: B, value: 1n * U18, block: 1, index: 3, tx: 4 }), // touches a security address
    ]);
    await store.db.run("INSERT INTO v2_sec_addresses (incident_id, address, role) VALUES ('inc-1', ?, 'exploiter')", [SEC]);
    await store.commitRange({ start: 2, end: 2, transfers: canonicalOf([rawLog({ from: B, to: A, value: 1n * U18, block: 2, index: 0, tx: 9 })]).transfers });
    await store.db.run("UPDATE v2_transfers SET indexed_at = ?", [Date.now() - 30 * DAY]);
    const cfg = loadConfig({ RETENTION_RAW_DAYS: "7", RETENTION_BATCH_ROWS: "100" });
    const first = await runRetention(store, { ...cfg, retention: { ...cfg.retention, batchRows: 2 } });
    assert.equal(first.rawDeleted, 2); // bounded batch
    const second = await runRetention(store, cfg);
    assert.equal(second.rawDeleted, 1); // 3 aggregated, unprotected rows in total
    const left = await store.db.all("SELECT tx_hash, agg_state FROM v2_transfers ORDER BY tx_hash");
    assert.equal(left.length, 2);
    assert.ok(left.some((r) => r.agg_state === 0)); // not yet aggregated: kept
    assert.ok(left.some((r) => r.agg_state === 1)); // the security linked row: kept
  } finally { await store.close(); t.cleanup(); }
});

test("per-day active address sets are summarised before they are dropped", async () => {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    await store.db.run("INSERT INTO v2_daily_active (day, asset, address) VALUES ('2020-01-01','USDC',?), ('2020-01-01','USDC',?), ('2999-01-01','USDC',?)", [A, B, C]);
    const cfg = loadConfig({ RETENTION_ACTIVE_DAYS: "35" });
    const r = await runRetention(store, cfg);
    assert.equal(r.activeDeleted, 2);
    const seal = await store.db.get("SELECT active_count, exact FROM v2_active_seals WHERE day='2020-01-01' AND asset='USDC'");
    assert.equal(seal.active_count, 2);
    assert.equal(seal.exact, 0, "no committed block segment proves that day was fully indexed, so its count is only a lower bound");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_daily_active WHERE day='2999-01-01'")).n, 1);
  } finally { await store.close(); t.cleanup(); }
});

test("retention never runs VACUUM and never mentions legacy tables", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/v2/retention.js"), "utf8");
  assert.ok(!/\bVACUUM\b/i.test(src.replace(/\/\/.*$/gm, "")));
  for (const legacyTable of ["whales", "wallets", "tokens", "signals", "token_wallets"]) assert.ok(!new RegExp(`(FROM|DELETE FROM|UPDATE)\\s+${legacyTable}\\b`, "i").test(src), legacyTable);
});

// ---------- disk ----------
test("disk report exposes free space, database and WAL sizes and the safety threshold", async () => {
  const t = tmpDir();
  try {
    const file = path.join(t.dir, "x.db");
    fs.writeFileSync(file, Buffer.alloc(2048));
    fs.writeFileSync(file + "-wal", Buffer.alloc(1024));
    const rep = await diskReport(file, loadConfig({}));
    assert.equal(rep.dbBytes, 2048);
    assert.equal(rep.walBytes, 1024);
    assert.ok(rep.freeBytes > 0);
    assert.equal(typeof rep.belowSafetyThreshold, "boolean");
    assert.equal(rep.minFreeBytes, 5 * 1024 ** 3);
    const strict = await diskReport(file, loadConfig({ DISK_MIN_FREE_GIB: "1000" }));
    assert.equal(typeof strict.belowSafetyThreshold, "boolean");
  } finally { t.cleanup(); }
});

// ---------- legacy compatibility ----------
async function makeLegacyDb(file, rows) {
  await new Promise((resolve, reject) => {
    const h = new sqlite3.Database(file, (e) => {
      if (e) return reject(e);
      h.serialize(() => {
        h.run("CREATE TABLE whales (id INTEGER PRIMARY KEY AUTOINCREMENT, txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, source TEXT, direction TEXT, timestamp DATETIME, UNIQUE(txHash, wallet))");
        for (const r of rows) h.run("INSERT INTO whales (txHash, wallet, token, amount, type, source, direction, timestamp) VALUES (?,?,?,?,?,?,?,?)", r);
        h.close((e2) => (e2 ? reject(e2) : resolve()));
      });
    });
  });
}
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

test("legacy direction is derived from type, the stored column is the CCTP direction, nothing is written", async () => {
  const t = tmpDir();
  try {
    const file = path.join(t.dir, "legacy.db");
    await makeLegacyDb(file, [
      ["0xaa", "0xAAA", "USDC", 150000, "WHALE_OUT", null, null, "2026-09-20 10:00:00"],
      ["0xaa", "0xBBB", "USDC", 150000, "WHALE_IN", null, null, "2026-09-20 10:00:00"],
      ["0xbb", "0xCCC", "EURC", 200000, "WHALE_OUT", "CCTP", "OUT", "2026-09-21 10:00:00"],
      ["0xcc", "0xDDD", "USDC", 120000, "UNKNOWN_TYPE", null, null, "2026-09-22 10:00:00"],
    ]);
    const before = sha(file);
    const db = await Db.open(file, { readonly: true });
    const info = await legacy.inspectLegacy(db);
    assert.equal(info.rows, 4);
    assert.equal(info.distinctTx, 3);
    assert.equal(info.nullDirection, 3); // NULL direction means "no CCTP detected", not "unknown transfer direction"
    assert.equal(info.derivableDirection, 3);
    const feed = await legacy.legacyFeed(db, { limit: 10 });
    assert.equal(feed.length, 3); // the unknown type is not presented as a transfer row
    const out = feed.find((r) => r.txHash === "0xbb");
    assert.equal(out.direction, "OUT");
    assert.equal(out.bridgeDirection, "OUT"); // the CCTP direction is kept separately
    assert.equal(out.coverage, "legacy_partial");
    assert.equal(out.amountExact, false);
    const inRow = feed.find((r) => r.wallet === "0xbbb");
    assert.equal(inRow.direction, "IN");
    assert.equal(inRow.directionEvidence, "derived_from_type");
    assert.equal(inRow.timestamp, "2026-09-20T10:00:00.000Z");
    await db.close();
    assert.equal(sha(file), before); // byte for byte unchanged
  } finally { t.cleanup(); }
});

// ---------- modes ----------
test("legacy is the default: nothing starts, no database is opened, the legacy scanner is allowed", async () => {
  const rt = new V2Runtime({ env: { SCANNER_ENABLED: "true" }, log: { log() {}, error() {} } });
  assert.equal(rt.mode, "legacy");
  assert.equal(rt.shouldStartLegacyScanner(), true);
  await rt.start();
  assert.equal(rt.scanner, null);
  assert.equal(rt.store, null);
  assert.equal(await rt.readStore(), null);
});

test("adaptive mode never starts the legacy scanner (single authoritative writer) and needs SCANNER_ENABLED", async () => {
  const t = tmpDir();
  try {
    const env = { SCANNER_MODE: "adaptive", V2_DB_PATH: path.join(t.dir, "main.db"), RPC_URL: "https://rpc.example.invalid/x" };
    const off = new V2Runtime({ env, log: { log() {}, error() {} } });
    assert.equal(off.shouldStartLegacyScanner(), false);
    await off.start(); // SCANNER_ENABLED is not true
    assert.equal(off.scanner, null);
    assert.equal(fs.existsSync(path.join(t.dir, "main.db")), false); // no migration, no file, nothing
    const shadow = new V2Runtime({ env: { SCANNER_MODE: "shadow" }, log: { log() {}, error() {} } });
    assert.equal(shadow.shouldStartLegacyScanner(), true); // legacy keeps running during shadow
  } finally { t.cleanup(); }
});

test("invalid V2 configuration is rejected at construction", () => {
  assert.throws(() => new V2Runtime({ env: { SCANNER_MODE: "both" } }), ConfigError);
});

test("shadow mode refuses the production database path", () => {
  assert.throws(() => assertIsolated("/data/whale.db", "/data/../data/whale.db"), /must not be the production database/);
  assert.doesNotThrow(() => assertIsolated("/data/shadow.db", "/data/whale.db"));
});

test("a shadow run writes only to its isolated database, leaves production untouched and reports the comparison", async () => {
  const t = tmpDir();
  try {
    const prod = path.join(t.dir, "whale.db");
    const big = (block, tx) => rawLog({ from: A, to: B, value: 150000n * U18, block, index: 0, tx });
    const legacyTs = (n) => new Date((1790000000 + n) * 1000).toISOString().slice(0, 19).replace("T", " "); // FakeRpc: timestamp = 1790000000 + block
    await makeLegacyDb(prod, [
      // block 5 -> chain timestamp 1790000005; legacy recorded this tx (match) and one tx the adaptive scanner never saw
      ["0x" + (1).toString(16).padStart(64, "0"), A, "USDC", 150000, "WHALE_OUT", null, null, legacyTs(5)],
      ["0x" + (1).toString(16).padStart(64, "0"), B, "USDC", 150000, "WHALE_IN", null, null, legacyTs(5)],
      ["0x" + (777).toString(16).padStart(64, "0"), A, "USDC", 130000, "WHALE_OUT", null, null, legacyTs(7)],
    ]);
    const before = sha(prod);
    const env = { SCANNER_MODE: "shadow", SCANNER_ENABLED: "true", SCANNER_START_BLOCK: "1", SHADOW_DB_PATH: path.join(t.dir, "shadow.db"), V2_DB_PATH: prod, SCANNER_POLL_MS: "1000" };
    const config = loadConfig(env);
    const rpc = new FakeRpc({ head: 20, logs: [big(5, 1), big(9, 2)] });
    const guard = new ResourceGuard({ dbPath: config.shadow.dbPath, cfg: config, statfs: async () => 2 ** 40 }); // the machine's real free space must not decide the test
    const report = await runShadow({ config, rpc, legacyDbPath: prod, productionDbPath: prod, log: { log() {}, error() {} }, durationMs: 400, sampleEveryMs: 100, guard });
    assert.equal(report.productionWrites, 0);
    assert.equal(sha(prod), before);
    assert.ok(fs.existsSync(path.join(t.dir, "shadow.db")));
    assert.equal(report.scanner.metrics.transfers, 2);
    assert.ok(report.resources.shadowDbGrowthBytes >= 0 && report.resources.rssBytesEnd > 0);
    // Side level comparison (OUT = sender row, IN = recipient row), like the legacy feed: tx 1 matches on both sides, tx 777 is missing
    // in the adaptive scanner (one side), and the adaptive scanner also saw tx 2 (two sides) that legacy never recorded.
    assert.equal(report.comparison.matchedSides, 2);
    assert.equal(report.comparison.missingInAdaptive, 1);
    assert.equal(report.comparison.onlyInAdaptive, 2);
    assert.equal(report.comparison.exactAmountMatches, 2);
    assert.equal(report.comparison.amountMismatches + report.comparison.assetMismatches + report.comparison.ambiguousMultiEventSides, 0);
    assert.equal(report.cancelled, false);
    assert.equal(report.resourceGuard.state, "ok");
  } finally { t.cleanup(); }
});

// ---------- temporary database cleanup (diagnostics storage benchmark) ----------
const prefixDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(storage.TMP_PREFIX));

test("temporary database is removed on success", async () => {
  const before = prefixDirs().length;
  const r = await storage.measureStorage({ targetRecords: 200 });
  assert.equal(r.records, 200);
  assert.equal(prefixDirs().length, before);
  assert.equal(storage.ACTIVE_DIRS.size, 0);
});

test("temporary database is removed on failure", async () => {
  const before = prefixDirs().length;
  await assert.rejects(storage.measureStorage({ targetRecords: 0 }), /no rows to measure/);
  assert.equal(prefixDirs().length, before);
  assert.equal(storage.ACTIVE_DIRS.size, 0);
});

test("temporary database is removed on timeout", async () => {
  const before = prefixDirs().length;
  await assert.rejects(storage.measureStorage({ targetRecords: 200000, timeoutMs: 5 }), /timed out/);
  assert.equal(prefixDirs().length, before);
  await new Promise((r) => setTimeout(r, 300)); // let the abandoned work settle; it must not recreate anything
  assert.equal(prefixDirs().length, before);
});

test("temporary database is removed when the process receives SIGTERM", async () => {
  const before = new Set(prefixDirs());
  const child = spawn(process.execPath, ["-e", "require('./scripts/lib/storage-estimate').measureStorage({targetRecords:600000,timeoutMs:60000}).catch(()=>{})"], { cwd: path.join(__dirname, ".."), stdio: "ignore" });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  let created = null;
  for (let i = 0; i < 60 && !created; i++) {
    await new Promise((r) => setTimeout(r, 50));
    created = prefixDirs().find((n) => !before.has(n)) || null;
  }
  assert.ok(created, "the child should have created its temporary directory");
  child.kill("SIGTERM");
  const res = await exited;
  assert.equal(res.signal, "SIGTERM"); // the signal still takes effect after cleanup
  assert.ok(!prefixDirs().some((n) => !before.has(n)), "no temporary directory may survive the signal");
});
