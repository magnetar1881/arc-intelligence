"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const sqlite3 = require("sqlite3");

const { Store } = require("../src/v2/store");
const { Db } = require("../src/v2/sqlite");
const { migrate, assertAdditive } = require("../src/v2/migrations");
const T = require("../src/v2/transfer-core");
const { loadConfig, ConfigError } = require("../src/v2/config");
const { formatUnits } = require("../src/v2/amounts");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3);

async function openStore() {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  return { store, cleanup: async () => { await store.close(); t.cleanup(); } };
}

// ---------- configuration ----------
test("configuration has safe defaults and rejects dangerous values", () => {
  const c = loadConfig({});
  assert.equal(c.scanner.mode, "legacy");
  assert.equal(c.scanner.pollMs, 5000);
  assert.equal(c.scanner.batchInitial, 50);
  assert.equal(c.scanner.concurrency, 1);
  assert.equal(c.features.sentinel, false);
  assert.equal(c.features.externalSecuritySources, false);
  assert.equal(c.retention.rawDays, 7);
  assert.throws(() => loadConfig({ SCANNER_BATCH_MAX: "501" }), ConfigError);
  assert.throws(() => loadConfig({ SCANNER_MODE: "turbo" }), ConfigError);
  assert.throws(() => loadConfig({ SCANNER_POLL_MS: "10" }), ConfigError);
  assert.throws(() => loadConfig({ SENTINEL_ENABLED: "yes" }), ConfigError);
  assert.throws(() => loadConfig({ SCANNER_BATCH_MIN: "10", SCANNER_BATCH_MAX: "5" }), ConfigError);
});

// ---------- migrations ----------
test("migrations are additive, repeatable and preserve legacy data", async () => {
  const t = tmpDir();
  try {
    const file = path.join(t.dir, "legacy.db");
    // create a legacy-shaped database with data
    await new Promise((resolve, reject) => {
      const h = new sqlite3.Database(file, (e) => {
        if (e) return reject(e);
        h.exec(`CREATE TABLE whales (id INTEGER PRIMARY KEY AUTOINCREMENT, txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, source TEXT, direction TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(txHash, wallet));
                INSERT INTO whales (txHash, wallet, token, amount, type) VALUES ('0xabc','0x1','USDC',150000,'WHALE_OUT');`, (e2) => (e2 ? reject(e2) : h.close(resolve)));
      });
    });
    const db = await Db.open(file);
    const first = await migrate(db);
    assert.ok(first.ran.length >= 4);
    const second = await migrate(db);
    assert.deepEqual(second.ran, []); // repeated migration is a no-op
    const legacy = await db.all("SELECT txHash, wallet, amount, type, direction FROM whales");
    assert.deepEqual(legacy, [{ txHash: "0xabc", wallet: "0x1", amount: 150000, type: "WHALE_OUT", direction: null }]);
    const tables = (await db.all("SELECT name FROM sqlite_master WHERE type='table'")).map((r) => r.name);
    for (const name of ["v2_transfers", "v2_whales", "v2_wallet_stats", "v2_range_ledger", "v2_sec_alerts", "v2_signals"]) assert.ok(tables.includes(name), name);
    await db.close();
  } finally { t.cleanup(); }
});

test("migration guard refuses destructive or non-v2 statements", () => {
  for (const sql of ["DROP TABLE whales", "ALTER TABLE whales ADD COLUMN x TEXT", "DELETE FROM v2_transfers", "CREATE TABLE IF NOT EXISTS whales (a INT)", "UPDATE v2_meta SET v='1'"]) {
    assert.throws(() => assertAdditive(sql), /non-additive/);
  }
  assert.doesNotThrow(() => assertAdditive("CREATE TABLE IF NOT EXISTS v2_x (a INTEGER)"));
});

// ---------- canonicalization ----------
test("native USDC is canonical and its ERC-20 twin is not counted twice", () => {
  const { transfers, counters } = canonicalOf([
    rawLog({ emitter: T.SYSTEM_EMITTER, from: A, to: B, value: 100n * U18, index: 0 }),
    rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 100n * U6, index: 1 }),
  ]);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].provenance, "native_system+erc20_twin");
  assert.equal(transfers[0].decimals, 18);
  assert.equal(counters.erc20Twins, 1);
});

test("ERC-20 USDC without a native twin is stored, not discarded; zero and self are counted", () => {
  const { transfers, counters } = canonicalOf([
    rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 7n * U6, index: 0, tx: 1 }), // no twin
    rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 0n, index: 0, tx: 2 }), //       zero value
    rawLog({ emitter: T.USDC_ERC20, from: A, to: A, value: 5n * U6, index: 0, tx: 3 }), //  self
  ]);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].provenance, "erc20_unmatched");
  assert.equal(transfers[0].assetRaw, 7n * U18); // rescaled to the canonical USDC scale, exactly
  assert.equal(counters.erc20Unmatched, 1);
  assert.equal(counters.ignoredZero, 1);
  assert.equal(counters.ignoredSelf, 1);
});

test("EURC decoding, mint and burn classification, multiple events and same wallet in several events", () => {
  const Z = T.ZERO;
  const { transfers } = canonicalOf([
    rawLog({ emitter: T.EURC, from: A, to: B, value: 123456789n, index: 0, tx: 1 }),
    rawLog({ emitter: T.SYSTEM_EMITTER, from: Z, to: A, value: 5n * U18, index: 1, tx: 1 }),
    rawLog({ emitter: T.SYSTEM_EMITTER, from: A, to: Z, value: 3n * U18, index: 2, tx: 1 }),
    rawLog({ emitter: T.SYSTEM_EMITTER, from: A, to: C, value: 1n * U18, index: 3, tx: 1 }),
  ]);
  assert.equal(transfers.length, 4);
  const kinds = Object.fromEntries(transfers.map((t) => [t.logIndex, t.kind]));
  assert.deepEqual(kinds, { 0: "TRANSFER", 1: "MINT", 2: "BURN", 3: "TRANSFER" });
  assert.equal(formatUnits(transfers[0].rawAmount, 6), "123.456789");
  assert.equal(transfers.filter((t) => t.from === A || t.to === A).length, 4);
});

test("large integer amounts keep exact precision", () => {
  const huge = 2n ** 255n + 12345n;
  const { transfers } = canonicalOf([rawLog({ emitter: T.SYSTEM_EMITTER, from: A, to: B, value: huge })]);
  assert.equal(transfers[0].assetRaw, huge);
  assert.equal(BigInt(transfers[0].rawAmount), huge);
});

test("malformed logs are rejected with reasons and never become transfers", () => {
  const good = rawLog({ from: A, to: B, value: 1n });
  const cases = {
    unexpected_emitter: { ...good, address: "0x" + "9".repeat(40) },
    topic_count: { ...good, topics: [...good.topics, good.topics[1]] },
    topic0: { ...good, topics: ["0x" + "1".repeat(64), good.topics[1], good.topics[2]] },
    topic_address: { ...good, topics: [good.topics[0], "0x" + "f".repeat(64), good.topics[2]] },
    data_length: { ...good, data: "0x01" },
    tx_hash: { ...good, transactionHash: "0x12" },
    numbers: { ...good, logIndex: "zz" },
    removed: { ...good, removed: true },
  };
  for (const [reason, log] of Object.entries(cases)) {
    const p = T.parseLog(log);
    assert.equal(p.ok, false, reason);
    assert.equal(p.reason, reason);
  }
  assert.equal(T.parseLog(null).ok, false);
});

test("duplicate event identities are detected inside one response", () => {
  const l = rawLog({ from: A, to: B, value: 1n, index: 4 });
  const { transfers, counters } = canonicalOf([l, l]);
  assert.equal(transfers.length, 1);
  assert.equal(counters.duplicates, 1);
});

// ---------- atomic persistence, replay, aggregates ----------
test("commit is atomic, replay is idempotent and aggregates are not inflated", async () => {
  const { store, cleanup } = await openStore();
  try {
    const { transfers } = canonicalOf([
      rawLog({ from: A, to: B, value: 150000n * U18, block: 100, index: 0, tx: 1 }),
      rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 150000n * U6, block: 100, index: 1, tx: 1 }),
      rawLog({ emitter: T.EURC, from: B, to: C, value: 200000n * U6, block: 101, index: 0, tx: 2 }),
      rawLog({ from: A, to: C, value: 5n * U18, block: 101, index: 1, tx: 3 }),
    ]);
    const r1 = await store.commitRange({ start: 100, end: 101, transfers });
    assert.equal(r1.inserted, 3);
    assert.equal(r1.whales, 2); // 150k USDC and 200k EURC; the 5 USDC transfer is below the threshold
    assert.equal(await store.getCheckpoint(), 101);

    const replay = await store.commitRange({ start: 100, end: 101, transfers });
    assert.equal(replay.skipped, true);
    const overlap = await store.commitRange({ start: 99, end: 102, transfers, advanceCheckpoint: false });
    assert.equal(overlap.inserted, 0);

    const a = await store.db.get("SELECT * FROM v2_wallet_stats WHERE wallet=? AND asset='USDC'", [A]);
    assert.equal(a.out_raw, (150000n * U18 + 5n * U18).toString());
    assert.equal(a.out_count, 2);
    const b = await store.db.get("SELECT * FROM v2_wallet_stats WHERE wallet=? AND asset='EURC'", [B]);
    assert.equal(b.out_raw, (200000n * U6).toString());
    assert.equal(await store.db.get("SELECT COUNT(*) n FROM v2_transfers").then((r) => r.n), 3);
  } finally { await cleanup(); }
});

test("a failing transaction rolls everything back and never advances the checkpoint", async () => {
  const { store, cleanup } = await openStore();
  try {
    const { transfers } = canonicalOf([rawLog({ from: A, to: B, value: 150000n * U18, block: 10, index: 0 })]);
    await store.commitRange({ start: 10, end: 10, transfers: [] });
    // Inject a storage failure at the last step of the transaction (a SQLite trigger, as a full disk would).
    await store.db.run("CREATE TRIGGER inject_failure BEFORE INSERT ON v2_range_ledger BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await assert.rejects(store.commitRange({ start: 11, end: 11, transfers: [{ ...transfers[0], blockNumber: 11 }] }), /disk full/);
    await store.db.run("DROP TRIGGER inject_failure");
    assert.equal(await store.getCheckpoint(), 10);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 0);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_wallet_stats")).n, 0);
    // after the failure the same range can still be committed normally
    const ok = await store.commitRange({ start: 11, end: 11, transfers: [{ ...transfers[0], blockNumber: 11 }] });
    assert.equal(ok.inserted, 1);
  } finally { await cleanup(); }
});

test("the checkpoint can never skip an uncommitted range", async () => {
  const { store, cleanup } = await openStore();
  try {
    await store.commitRange({ start: 1, end: 10, transfers: [] });
    await assert.rejects(store.commitRange({ start: 12, end: 20, transfers: [] }), /refusing to advance checkpoint/);
    assert.equal(await store.getCheckpoint(), 10);
  } finally { await cleanup(); }
});

test("daily aggregation waits for real block timestamps and is applied exactly once", async () => {
  const { store, cleanup } = await openStore();
  try {
    const { transfers } = canonicalOf([
      rawLog({ from: A, to: B, value: 150000n * U18, block: 5, index: 0, tx: 1 }),
      rawLog({ from: T.ZERO, to: B, value: 9n * U18, block: 5, index: 1, tx: 2 }),
      rawLog({ from: B, to: T.ZERO, value: 4n * U18, block: 6, index: 0, tx: 3 }),
    ]);
    await store.commitRange({ start: 5, end: 6, transfers });
    assert.equal(await store.applyAggregates(), 0); // no timestamps yet: nothing is aggregated, nothing is invented
    assert.deepEqual(await store.pendingTimestampBlocks(10), [5, 6]);
    const day1 = Date.UTC(2026, 10, 1, 23, 59, 59) / 1000;
    await store.setBlockTimestamps(new Map([[5, day1], [6, day1 + 2]])); // crosses the UTC day boundary
    assert.equal(await store.applyAggregates(), 3);
    assert.equal(await store.applyAggregates(), 0); // second pass: already applied
    const rows = await store.db.all("SELECT day, kind, transfer_count, volume_raw, large_count FROM v2_daily_metrics ORDER BY day, kind");
    assert.deepEqual(rows, [
      { day: "2026-11-01", kind: "MINT", transfer_count: 1, volume_raw: (9n * U18).toString(), large_count: 0 },
      { day: "2026-11-01", kind: "TRANSFER", transfer_count: 1, volume_raw: (150000n * U18).toString(), large_count: 1 },
      { day: "2026-11-02", kind: "BURN", transfer_count: 1, volume_raw: (4n * U18).toString(), large_count: 0 },
    ]);
    const active = await store.db.get("SELECT COUNT(*) n FROM v2_daily_active WHERE day='2026-11-01'");
    assert.equal(active.n, 2); // the zero address is never an active address
  } finally { await cleanup(); }
});

test("protocol group flows exclude transfers internal to one group", async () => {
  const { store, cleanup } = await openStore();
  try {
    const P1 = addr(0x901), P2 = addr(0x902);
    store.setGroupResolver((a) => (a === P1 || a === P2 ? ["protocol:demo"] : []));
    const { transfers } = canonicalOf([
      rawLog({ from: A, to: P1, value: 10n * U18, block: 1, index: 0, tx: 1 }), //  inflow
      rawLog({ from: P1, to: P2, value: 99n * U18, block: 1, index: 1, tx: 2 }), // internal
      rawLog({ from: P2, to: B, value: 4n * U18, block: 1, index: 2, tx: 3 }), //   outflow
    ]);
    await store.commitRange({ start: 1, end: 1, transfers });
    await store.setBlockTimestamps(new Map([[1, 1790000000]]));
    await store.applyAggregates();
    const g = await store.db.get("SELECT * FROM v2_group_daily WHERE group_key='protocol:demo'");
    assert.equal(g.in_raw, (10n * U18).toString());
    assert.equal(g.out_raw, (4n * U18).toString());
    assert.equal(g.internal_count, 1);
  } finally { await cleanup(); }
});
