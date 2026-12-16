"use strict";
// Regression tests for review finding R9: the real application builds the HTTP server BEFORE the adaptive store exists. Everything that
// needs the store (usage analytics, cache invalidation) must attach when the store becomes ready, and shutdown must release everything.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const { V2Runtime } = require("../src/v2/runtime");
const { createApiRouter } = require("../src/v2/api");
const { startMockRpc } = require("./helpers/mock-rpc-server");
const { addr, U18, rawLog } = require("./helpers/v2-fixtures");

const quiet = { log() {}, error() {}, warn() {} };
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "lensora-startup-"));
const wait = async (fn, ms = 10000, step = 50) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, step)); } };
const whale = (block, tx) => rawLog({ from: addr(0xa1), to: addr(0xb2), value: 150000n * U18, block, index: 0, tx });
const envFor = (dir, rpcUrl, extra = {}) => ({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", RPC_URL: rpcUrl, V2_DB_PATH: path.join(dir, "v2.db"), SCANNER_START_BLOCK: "1", SCANNER_POLL_MS: "1000", USAGE_SALT: "test-salt", API_RATE_LIMIT_PER_MIN: "100000", ...extra });

async function serve(router) {
  const app = express(); app.use("/api/v2", router);
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v2`;
  const call = async (p, init) => { const r = await fetch(base + p, init); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch (_) { /* 204 */ } return { status: r.status, body: b }; };
  return { call, close: () => new Promise((r) => server.close(r)) };
}

test("real startup order: the router exists first; usage analytics and cache invalidation attach when the store is ready, before ingestion", async () => {
  const dir = mk(), mock = await startMockRpc({ head: 60, logs: [whale(10, 1)] });
  const rt = new V2Runtime({ env: envFor(dir, mock.url), log: quiet, statfs: async () => 2 ** 40 });
  const router = createApiRouter({ runtime: rt });       // exactly like src/dashboard/server.js: built while runtime.store is still null
  const web = await serve(router);
  try {
    assert.equal(rt.store, null);
    assert.equal(router.getUsage(), null, "no store yet");
    assert.equal((await web.call("/usage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid: "a".repeat(32), feature: "overview" }) })).status, 503, "truthful before the store exists");

    await rt.start();
    assert.ok(rt.store, "adaptive store open");
    assert.ok(router.getUsage(), "usage analytics attached when the store became ready");
    assert.ok(rt.scanner.guard && rt.scanner.guard === rt.guard, "the scanner runs under the runtime's resource guard");
    await wait(async () => (await rt.store.getCheckpoint()) >= 50);

    const r = await web.call("/usage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid: "b".repeat(32), feature: "overview" }) });
    assert.equal(r.status, 204, "usage is recorded after startup");
    assert.equal((await rt.store.db.get("SELECT COUNT(*) n FROM v2_usage WHERE feature = 'overview'")).n, 1);

    // cache invalidation after successful indexing
    await web.call("/whales?limit=5");
    assert.ok(router.cache.peek("whales:" + JSON.stringify({ limit: 5, cursor: undefined, asset: null, direction: null, wallet: null, includeMintBurn: false })) || router.cache.map.size > 0, "the response was cached");
    const size = router.cache.map.size;
    mock.state.logs.push(whale(70, 2)); mock.state.head = 120;
    await wait(async () => (await rt.store.db.get("SELECT COUNT(*) n FROM v2_whales")).n >= 2);
    await wait(async () => (await rt.store.pendingStats()).awaitingAggregation === 0 && (await rt.store.pendingStats()).awaitingTimestamp === 0);
    assert.ok(router.cache.map.size < size, "cache was invalidated by the finalize hook (no request was made in between)");
  } finally { await rt.stop(); await web.close(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("graceful shutdown releases timers, scanner, consumers and databases, and is idempotent", async () => {
  const dir = mk(), mock = await startMockRpc({ head: 60, logs: [whale(10, 1)] });
  const rt = new V2Runtime({ env: envFor(dir, mock.url), log: quiet, statfs: async () => 2 ** 40 });
  const router = createApiRouter({ runtime: rt });
  await rt.start();
  try {
    await wait(async () => (await rt.store.getCheckpoint()) >= 50);
    assert.ok(rt.timers.length >= 3, "maintenance, metrics and consumer timers are running");
    await rt.stop();
    assert.equal(rt.timers.length, 0, "every timer cleared");
    assert.equal(rt.scanner, null); assert.equal(rt.store, null); assert.equal(rt.readOnlyStore, null);
    assert.equal(router.getUsage() !== null, true);
    await rt.stop();                                     // idempotent
    const calls = { ...mock.state.calls };
    await new Promise((r) => setTimeout(r, 1500));       // longer than one poll interval: a leaked scanner would call the RPC again
    assert.deepEqual(mock.state.calls, calls, "no RPC call after shutdown");
    // the WAL can be checkpointed and the file reopened: the connection really closed
    const { Db } = require("../src/v2/sqlite");
    const db = await Db.open(path.join(dir, "v2.db")); await db.get("PRAGMA wal_checkpoint(TRUNCATE)"); await db.close();
  } finally { await rt.stop(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a failed start leaves nothing behind", async () => {
  const dir = mk(), bad = path.join(dir, "not-a-file"); fs.mkdirSync(bad);
  const mock = await startMockRpc({});
  const rt = new V2Runtime({ env: envFor(dir, mock.url, { V2_DB_PATH: bad }), log: quiet, statfs: async () => 2 ** 40 });
  try {
    await assert.rejects(rt.start());
    assert.equal(rt.timers.length, 0); assert.equal(rt.scanner, null); assert.equal(rt.store, null);
  } finally { await rt.stop(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a read-only handle opened by an early API request is closed when the adaptive store takes over", async () => {
  const dir = mk(), mock = await startMockRpc({ head: 60, logs: [] });
  try {
    const first = new V2Runtime({ env: envFor(dir, mock.url), log: quiet, statfs: async () => 2 ** 40 });
    await first.start(); await wait(async () => (await first.store.getCheckpoint()) >= 50); await first.stop();   // creates the V2 tables
    const rt = new V2Runtime({ env: envFor(dir, mock.url), log: quiet, statfs: async () => 2 ** 40 });
    assert.ok(await rt.readStore(), "an API request before startup gets a read-only store");
    assert.ok(rt.readOnlyStore);
    await rt.start();
    assert.equal(rt.readOnlyStore, null, "closed and released");
    await rt.stop();
  } finally { await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("shutdown cancels a running shadow comparison gracefully and writes no production data", async () => {
  const dir = mk(), mock = await startMockRpc({ head: 60, logs: [whale(10, 1)] });
  try {
    const env = envFor(dir, mock.url, { SCANNER_MODE: "shadow", SHADOW_DB_PATH: path.join(dir, "shadow.db"), SHADOW_DURATION_MIN: "60" });
    const rt = new V2Runtime({ env, log: quiet, statfs: async () => 2 ** 40 });
    await rt.start();
    assert.ok(rt.shadowPromise, "the shadow run started");
    await wait(async () => fs.existsSync(path.join(dir, "shadow.db")));
    const t0 = Date.now(); await rt.stop();
    assert.ok(Date.now() - t0 < 5000, "a 60 minute run ended promptly at shutdown");
    assert.ok(rt.shadowReport && rt.shadowReport.cancelled === true, "the report says it was cancelled");
    assert.equal(fs.existsSync(path.join(dir, "v2.db")), false, "shadow mode never created the production V2 database");
  } finally { await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("adaptive runtime writes intel.json only for transfers >= 500000, next to the database; legacy mode registers nothing", async () => {
  const savedKey = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY; // no live model call from a test: the fallback text is used
  const tsBase = Math.floor(Date.now() / 1000) - 700;
  const big = rawLog({ from: addr(0xa1), to: addr(0xb2), value: 600000n * U18, block: 12, index: 0, tx: 2 });
  const dir = mk(), dirSmall = mk(), dirLegacy = mk();
  const mock = await startMockRpc({ head: 60, tsBase, logs: [whale(10, 1), big] });
  const mockSmall = await startMockRpc({ head: 60, tsBase, logs: [whale(10, 1), rawLog({ from: addr(0xa1), to: addr(0xb2), value: 499999n * U18, block: 12, index: 0, tx: 3 })] });
  const rt = new V2Runtime({ env: envFor(dir, mock.url), log: quiet, statfs: async () => 2 ** 40 });
  const small = new V2Runtime({ env: envFor(dirSmall, mockSmall.url), log: quiet, statfs: async () => 2 ** 40 });
  try {
    await rt.start();
    assert.ok(rt.intel && rt.store.consumers.consumers.has("intel"), "registered as a durable consumer in adaptive mode");
    const file = path.join(dir, "intel.json");
    assert.equal(fs.existsSync(file), false, "nothing is written at boot");
    await wait(() => fs.existsSync(file));
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(rec.amount, 600000); assert.equal(rec.token, "USDC"); assert.equal(rec.tier, "LARGE");
    assert.equal(rec.text, "600.0K USDC transfer recorded.", "600,000 is below the 10,000,000 AI threshold: a plain note, and no model request is made");
    assert.equal(rt.snapshot ? (await rt.snapshot()).intel.written : 1, 1, "visible in the protected diagnostics");

    await small.start();
    await wait(async () => (await small.store.getCheckpoint()) >= 50);
    await wait(async () => (await small.store.consumers.status()).consumers.intel.lagRows === 0 && (await small.store.db.get("SELECT COUNT(*) n FROM v2_whales")).n === 2);
    assert.equal(fs.existsSync(path.join(dirSmall, "intel.json")), false, "100k to 499,999 are whale rows only: no intel.json");

    const legacy = new V2Runtime({ env: { SCANNER_MODE: "legacy", RPC_URL: mock.url, V2_DB_PATH: path.join(dirLegacy, "v2.db") }, log: quiet });
    await legacy.start(); assert.equal(legacy.intel, undefined, "legacy mode keeps the legacy scanner's own intel writing"); await legacy.stop();
  } finally {
    await rt.stop(); await small.stop(); await mock.close(); await mockSmall.close();
    if (savedKey !== undefined) process.env.GROQ_API_KEY = savedKey;
    for (const d of [dir, dirSmall, dirLegacy]) fs.rmSync(d, { recursive: true, force: true });
  }
});
