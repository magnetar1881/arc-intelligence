"use strict";
// Regression tests for review finding R10: shadow isolation by resolved filesystem identity, guaranteed cleanup, cancellation,
// and a comparison that checks asset, amount, wallet side and canonical event.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sqlite3 = require("sqlite3");
const { runShadow, assertIsolated } = require("../src/v2/shadow");
const { compareShadowToLegacy } = require("../src/v2/shadow-compare");
const { ResourceGuard } = require("../src/v2/resource-guard");
const { Store } = require("../src/v2/store");
const { loadConfig } = require("../src/v2/config");
const { FakeRpc } = require("./helpers/fake-rpc");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const quiet = { log() {}, error() {}, warn() {} };
const cfgOf = (dir, env = {}) => loadConfig({ SCANNER_MODE: "shadow", SCANNER_ENABLED: "true", SCANNER_START_BLOCK: "1", SCANNER_POLL_MS: "1000", SHADOW_DB_PATH: path.join(dir, "shadow.db"), V2_DB_PATH: path.join(dir, "whale.db"), ...env });
const guardOf = (cfg) => new ResourceGuard({ dbPath: cfg.shadow.dbPath, cfg, statfs: async () => 2 ** 40 });
const touch = (f, body = "x") => fs.writeFileSync(f, body);

test("the shadow database may not alias production by name, relative path, symlink, symlinked directory or hard link", () => {
  const t = tmpDir();
  try {
    const prod = path.join(t.dir, "whale.db"); touch(prod);
    assert.throws(() => assertIsolated(prod, prod), /must not be the production database/);
    assert.throws(() => assertIsolated(path.join(t.dir, "sub", "..", "whale.db"), prod), /must not be the production database/, "a relative path resolves to the same file");
    const link = path.join(t.dir, "alias.db"); fs.symlinkSync(prod, link);
    assert.throws(() => assertIsolated(link, prod), /symbolic link/, "a symlinked shadow path is refused outright");
    const real = path.join(t.dir, "real"); fs.mkdirSync(real); const dirLink = path.join(t.dir, "dirlink"); fs.symlinkSync(real, dirLink);
    touch(path.join(real, "whale2.db")); assert.throws(() => assertIsolated(path.join(dirLink, "whale2.db"), path.join(real, "whale2.db")), /must not be the production database/, "a symlinked directory resolves to the same file");
    const hard = path.join(t.dir, "hard.db"); fs.linkSync(prod, hard);
    assert.throws(() => assertIsolated(hard, prod), /hard link/);
    // the shadow WAL or SHM may not be a link to the production WAL either
    touch(prod + "-wal"); const shadow = path.join(t.dir, "shadow.db"); fs.symlinkSync(prod + "-wal", shadow + "-wal");
    assert.throws(() => assertIsolated(shadow, prod), /symbolic link|production/);
    // a genuinely separate file in the same directory is fine
    fs.rmSync(shadow + "-wal"); assert.doesNotThrow(() => assertIsolated(shadow, prod));
    assert.doesNotThrow(() => assertIsolated(path.join(t.dir, "not-created-yet.db"), prod));
  } finally { t.cleanup(); }
});

test("runShadow refuses an aliased database before opening or writing anything", async () => {
  const t = tmpDir();
  try {
    const cfg = cfgOf(t.dir); const prod = cfg.db.path; touch(prod, "PRODUCTION");
    fs.symlinkSync(prod, cfg.shadow.dbPath);
    const rpc = new FakeRpc({ head: 100 });
    await assert.rejects(runShadow({ config: cfg, rpc, productionDbPath: prod, log: quiet, durationMs: 100, guard: guardOf(cfg) }), /symbolic link/);
    assert.equal(fs.readFileSync(prod, "utf8"), "PRODUCTION"); assert.equal(rpc.calls.length, 0);
  } finally { t.cleanup(); }
});

test("everything started by a shadow run is stopped and closed when it fails, finishes or is cancelled", async () => {
  const t = tmpDir();
  try {
    const cfg = cfgOf(t.dir);
    // 1. failure: a legacy database that cannot be compared. The run rejects, yet the scanner is stopped and the shadow store closed.
    const bad = path.join(t.dir, "legacy-broken.db"); touch(bad, "this is not a sqlite database");
    const rpc1 = new FakeRpc({ head: 100, logs: [rawLog({ from: addr(1), to: addr(2), value: 150000n * U18, block: 5, tx: 1 })] });
    await assert.rejects(runShadow({ config: cfg, rpc: rpc1, legacyDbPath: bad, productionDbPath: cfg.db.path, log: quiet, durationMs: 300, sampleEveryMs: 20, guard: guardOf(cfg) }));
    assert.ok(rpc1.aborted >= 1, "the in-flight request was aborted by scanner.stop()");
    const callsAfter = rpc1.calls.length; await new Promise((r) => setTimeout(r, 1300));
    assert.equal(rpc1.calls.length, callsAfter, "no scanner activity after the failed run");
    const probe = await Store.open(cfg.shadow.dbPath); await probe.db.get("PRAGMA wal_checkpoint(TRUNCATE)"); await probe.close();   // the file is closed and usable
    // 2. cancellation through an AbortSignal ends a long run quickly and says so
    const ac = new AbortController(); const rpc2 = new FakeRpc({ head: 100 });
    const t0 = Date.now(); const p = runShadow({ config: cfg, rpc: rpc2, productionDbPath: cfg.db.path, log: quiet, durationMs: 60000, sampleEveryMs: 20, signal: ac.signal, guard: guardOf(cfg) });
    setTimeout(() => ac.abort(), 150);
    const rep = await p;
    assert.equal(rep.cancelled, true); assert.ok(Date.now() - t0 < 5000, "ended long before the 60 s duration");
    // an already aborted signal never starts a long run
    const ac2 = new AbortController(); ac2.abort();
    const rep2 = await runShadow({ config: cfg, rpc: new FakeRpc({ head: 100 }), productionDbPath: cfg.db.path, log: quiet, durationMs: 60000, signal: ac2.signal, guard: guardOf(cfg) });
    assert.equal(rep2.cancelled, true);
  } finally { t.cleanup(); }
});

async function legacyDb(file, rows) {
  await new Promise((resolve, reject) => {
    const h = new sqlite3.Database(file, (e) => {
      if (e) return reject(e);
      h.serialize(() => {
        h.run("CREATE TABLE whales (id INTEGER PRIMARY KEY AUTOINCREMENT, txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, source TEXT, direction TEXT, timestamp DATETIME, UNIQUE(txHash, wallet))");
        for (const r of rows) h.run("INSERT INTO whales (txHash, wallet, token, amount, type, source, direction, timestamp) VALUES (?,?,?,?,?,?,?,?)", [...r, null, null, "2026-09-21 12:00:00"]);
        h.close((e2) => (e2 ? reject(e2) : resolve()));
      });
    });
  });
}

test("the comparison checks wallet side, asset, exact amount and canonical event, and reports each kind of difference separately", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "shadow.db"));
  try {
    const H = (n) => "0x" + n.toString(16).padStart(64, "0"), [W1, W2, W3, W4, W5] = [1, 2, 3, 4, 5].map((n) => addr(0xd0 + n));
    const TS = Date.UTC(2026, 8, 21, 12, 0, 0) / 1000;
    const logs = [
      rawLog({ from: W1, to: W2, value: 150000n * U18, block: 10, tx: 1 }),                                  // tx1: matches exactly on both sides
      rawLog({ from: W1, to: W2, value: 200000n * U18, block: 11, tx: 2 }),                                  // tx2: legacy recorded 200001 (amount mismatch)
      rawLog({ emitter: "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1", from: W3, to: W4, value: 120000n * U6, block: 12, tx: 3 }), // tx3 is EURC, legacy says USDC
      rawLog({ from: W5, to: W1, value: 110000n * U18, block: 13, index: 0, tx: 4 }), rawLog({ from: W5, to: W1, value: 130000n * U18, block: 13, index: 1, tx: 4 }), // tx4: two events in one tx
    ];
    const { transfers } = canonicalOf(logs);
    await store.commitRange({ start: 10, end: 13, transfers });
    await store.setBlockTimestamps(new Map([[10, TS], [11, TS + 1], [12, TS + 2], [13, TS + 3]])); await store.applyAggregates();
    const lf = path.join(t.dir, "legacy.db");
    await legacyDb(lf, [
      [H(1), W1, "USDC", 150000, "WHALE_OUT"], [H(1), W2, "USDC", 150000, "WHALE_IN"],
      [H(2), W1, "USDC", 200001, "WHALE_OUT"],
      [H(3), W3, "USDC", 120000, "WHALE_OUT"],
      [H(4), W5, "USDC", 110000, "WHALE_OUT"],
      [H(9), W1, "USDC", 150000, "WHALE_OUT"],                                                                // never seen by the adaptive scanner
      [H(1), W3, "USDC", 150000, "WHALE_OUT"],                                                                // the right tx but the WRONG wallet side
    ]);
    const r = await compareShadowToLegacy({ shadowStore: store, legacyDbPath: lf, windowStartTs: TS, windowEndTs: TS + 3 });
    assert.equal(r.exactAmountMatches, 2, "tx1 OUT and IN");
    assert.equal(r.amountMismatches, 1, "tx2");
    assert.equal(r.assetMismatches, 1, "tx3 is EURC in the adaptive data, USDC in legacy");
    assert.equal(r.ambiguousMultiEventSides, 1, "tx4: legacy keeps one row per (tx, wallet), so it is reported, not guessed");
    assert.equal(r.missingInAdaptive, 2, "tx9 and the wrong-side row");
    assert.equal(r.matchedSides, 5);
    assert.ok(r.onlyInAdaptive >= 3, "adaptive-only sides are counted separately");
    assert.ok(r.mismatchSample.some((m) => m.legacy === 200001 && m.adaptive === "200000"));
  } finally { await store.close(); t.cleanup(); }
});
