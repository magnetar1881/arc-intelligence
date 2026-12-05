"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const { AdaptiveScanner, FatalScannerError } = require("../src/v2/scanner");
const { loadConfig } = require("../src/v2/config");
const T = require("../src/v2/transfer-core");
const { ResourceGuard } = require("../src/v2/resource-guard");
const { FakeRpc, RpcError } = require("./helpers/fake-rpc");
const { addr, U18, rawLog, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2);

async function setup({ env = {}, rpc = new FakeRpc(), file = null } = {}) {
  const t = tmpDir();
  const dbFile = file || path.join(t.dir, "v2.db");
  const store = await Store.open(dbFile);
  const config = loadConfig({ SCANNER_START_BLOCK: "1", SCANNER_BATCH_INITIAL: "50", SCANNER_BACKOFF_MIN_MS: "2000", SCANNER_BACKOFF_MAX_MS: "60000", ...env });
  const slept = [];
  const scanner = new AdaptiveScanner({ rpc, store, config, sleep: async (ms) => { slept.push(ms); }, random: () => 0.5, log: { error() {} } });
  return { t, store, rpc, scanner, slept, config, dbFile, cleanup: async () => { await store.close(); t.cleanup(); } };
}
const logAt = (block, index = 0, tx = block) => rawLog({ from: A, to: B, value: 150000n * U18, block, index, tx });

test("an incorrect chain ID is refused before any log is fetched", async () => {
  const s = await setup({ rpc: new FakeRpc({ chainId: 1 }) });
  try {
    await assert.rejects(s.scanner.init(), FatalScannerError);
    assert.equal(s.scanner.status, "unavailable");
    assert.equal(s.rpc.calls.length, 0);
    assert.equal(await s.store.getCheckpoint(), null);
  } finally { await s.cleanup(); }
});

test("empty ranges still advance the checkpoint and keep coverage contiguous", async () => {
  const s = await setup({ rpc: new FakeRpc({ head: 200 }) });
  try {
    await s.scanner.init();
    while ((await s.scanner.tick()).progressed) { /* drain */ }
    assert.equal(await s.store.getCheckpoint(), 200 - s.config.scanner.headMargin);
    assert.deepEqual(await s.store.coverage(), [{ start_block: 1, end_block: 198 }]);
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 0);
  } finally { await s.cleanup(); }
});

test("live scanning does not wait to accumulate a full batch and never leaves gaps or overlaps", async () => {
  const s = await setup({ rpc: new FakeRpc({ head: 33, logs: [logAt(10), logAt(30)] }) });
  try {
    await s.scanner.init();
    const first = await s.scanner.tick();
    assert.equal(first.progressed, true);
    assert.deepEqual(s.rpc.calls[0], { from: 1, to: 31 }); // 31 blocks available, capacity is 50: no waiting for 50
    s.rpc.headValue = 40;
    await s.scanner.tick();
    assert.deepEqual(s.rpc.calls[1], { from: 32, to: 38 });
    for (let i = 1; i < s.rpc.calls.length; i++) assert.equal(s.rpc.calls[i].from, s.rpc.calls[i - 1].to + 1);
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 2);
  } finally { await s.cleanup(); }
});

test("finality: the scanner stays below head minus margin and never re-reads a committed block", async () => {
  const s = await setup({ env: { SCANNER_HEAD_MARGIN: "5" }, rpc: new FakeRpc({ head: 100 }) });
  try {
    await s.scanner.init();
    await s.scanner.tick();
    assert.ok(s.rpc.calls.every((c) => c.to <= 95));
    await s.scanner.tick();
    await s.scanner.tick();
    const seen = new Set();
    for (const c of s.rpc.calls) for (let b = c.from; b <= c.to; b++) { assert.equal(seen.has(b), false); seen.add(b); }
  } finally { await s.cleanup(); }
});

test("batch capacity grows gradually when healthy and shrinks on slow responses", async () => {
  const s = await setup({ env: { SCANNER_BATCH_INITIAL: "10", SCANNER_BATCH_MAX: "40" }, rpc: new FakeRpc({ head: 5000 }) });
  try {
    await s.scanner.init();
    const caps = [s.scanner.batchCap];
    for (let i = 0; i < 4; i++) { await s.scanner.tick(); caps.push(s.scanner.batchCap); }
    assert.deepEqual(caps, [10, 13, 17, 22, 28]); // +25% per healthy full batch
    for (let i = 0; i < 20; i++) await s.scanner.tick();
    assert.equal(s.scanner.batchCap, 40); // never above the configured maximum
    s.rpc.script.push({ latencyMs: 9000 }); // one slow but successful response
    const before = s.scanner.batchCap;
    await s.scanner.tick();
    assert.ok(s.scanner.batchCap < before);
  } finally { await s.cleanup(); }
});

test("rate limits honor Retry-After, shrink the batch and still deliver the same range", async () => {
  const rpc = new FakeRpc({ head: 120, logs: [logAt(5)] });
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    rpc.script.push(new RpcError("rate_limit", "HTTP 429", { retryAfterMs: 7000 }));
    const r = await s.scanner.tick();
    assert.equal(r.progressed, true);
    assert.ok(s.slept[0] >= 7000);
    assert.equal(s.scanner.m.rateLimits, 1);
    assert.ok(s.scanner.batchCap < 50);
    assert.equal(rpc.calls[0].from, 1);
    assert.equal(rpc.calls[1].from, 1); // same start, retried, nothing skipped
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 1);
  } finally { await s.cleanup(); }
});

test("provider range limits halve the range until it is accepted", async () => {
  const rpc = new FakeRpc({ head: 400 });
  rpc.maxRange = 12;
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    await s.scanner.tick();
    assert.ok(rpc.calls.at(-1).to - rpc.calls.at(-1).from + 1 <= 12);
    assert.equal(await s.store.getCheckpoint(), rpc.calls.at(-1).to);
    assert.ok(s.scanner.m.rangeLimitHits >= 1);
  } finally { await s.cleanup(); }
});

test("timeouts back off with exponential, jittered delays and respect the retry limit", async () => {
  const rpc = new FakeRpc({ head: 100 });
  const s = await setup({ env: { SCANNER_RETRY_MAX: "2" }, rpc });
  try {
    await s.scanner.init();
    for (let i = 0; i < 3; i++) rpc.script.push(new RpcError("timeout", "request timed out"));
    const r = await s.scanner.tick();
    assert.equal(r.failed, true);
    assert.equal(rpc.calls.length, 3); // retryMax 2 means exactly 3 attempts, then stop
    assert.deepEqual(s.slept.slice(0, 2), [2000, 4000]); // jitter factor 1.0 with the fixed random source
    assert.ok(r.delayMs >= 1500 && r.delayMs <= 2500);
    assert.equal(await s.store.getCheckpoint(), 0); // nothing advanced
    const gap = await s.store.db.get("SELECT * FROM v2_scanner_gaps WHERE status='open'");
    assert.equal(gap.start_block, 1);
    // recovery: the SAME range is retried and the gap is resolved
    const ok = await s.scanner.tick();
    assert.equal(ok.progressed, true);
    assert.equal(rpc.calls.at(-1).from, 1);
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_scanner_gaps WHERE status='open'")).n, 0);
  } finally { await s.cleanup(); }
});

test("backoff is capped and jitter stays within +/-25%", async () => {
  const s = await setup();
  try {
    s.scanner.random = () => 0; assert.equal(s.scanner.backoffMs(1), 1500);
    s.scanner.random = () => 1; assert.equal(s.scanner.backoffMs(1), 2500);
    s.scanner.random = () => 0.5; assert.equal(s.scanner.backoffMs(20), 60000);
  } finally { await s.cleanup(); }
});

test("RPC disconnection leaves the checkpoint untouched and reports degraded", async () => {
  const rpc = new FakeRpc({ head: 100 });
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    rpc.headScript.push(new RpcError("network", "socket hang up"));
    const r = await s.scanner.tick();
    assert.equal(r.failed, true);
    assert.equal(s.scanner.status, "degraded");
    assert.equal(await s.store.getCheckpoint(), 0);
    assert.equal(rpc.calls.length, 0);
    const again = await s.scanner.tick();
    assert.equal(again.progressed, true);
    assert.equal(s.scanner.status, "healthy");
  } finally { await s.cleanup(); }
});

test("restart recovery: the durable checkpoint resumes exactly after the last committed block", async () => {
  const s1 = await setup({ rpc: new FakeRpc({ head: 60, logs: [logAt(10), logAt(55)] }) });
  let file = s1.dbFile;
  await s1.scanner.init();
  await s1.scanner.tick();
  const cp = await s1.store.getCheckpoint();
  assert.equal(cp, 50); // one full batch of 50 blocks
  await s1.store.close(); // simulated crash/restart
  const rpc2 = new FakeRpc({ head: 120, logs: [logAt(10), logAt(55), logAt(100)] });
  const store2 = await Store.open(file);
  const config = loadConfig({ SCANNER_START_BLOCK: "999999" }); // ignored: a checkpoint already exists
  const sc2 = new AdaptiveScanner({ rpc: rpc2, store: store2, config, sleep: async () => {}, random: () => 0.5, log: { error() {} } });
  assert.equal(await sc2.init(), 50);
  await sc2.tick();
  assert.equal(rpc2.calls[0].from, 51);
  assert.equal((await store2.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 3); // no duplicate for blocks 10 and 55
  await store2.close();
  s1.t.cleanup();
});

test("a failed database transaction does not advance the checkpoint and the range is retried without duplicates", async () => {
  const rpc = new FakeRpc({ head: 50, logs: [logAt(7), logAt(8)] });
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    const original = s.store.commitRange.bind(s.store);
    let fail = true;
    s.store.commitRange = async (args) => { if (fail) { fail = false; throw new Error("SQLITE_FULL"); } return original(args); };
    const r = await s.scanner.tick();
    assert.equal(r.failed, true);
    assert.match(s.scanner.lastError, /db_write/);
    assert.equal(await s.store.getCheckpoint(), 0);
    const ok = await s.scanner.tick();
    assert.equal(ok.progressed, true);
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 2);
  } finally { await s.cleanup(); }
});

test("a range containing a malformed log is NOT committed: the checkpoint stays and an integrity gap is recorded", async () => {
  const bad = { ...logAt(3), data: "0x01" };
  const s = await setup({ rpc: new FakeRpc({ head: 20, logs: [bad, logAt(4)] }) });
  try {
    await s.scanner.init();
    const r = await s.scanner.tick();
    assert.ok(r.failed);
    assert.equal(await s.store.getCheckpoint(), 0, "the checkpoint never crosses an unresolved integrity error");
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 0, "the valid neighbour is not committed either: the range is atomic");
    assert.equal(s.scanner.m.integrityReasons["malformed:data_length"], 1);
    const gap = await s.store.db.get("SELECT reason, status FROM v2_scanner_gaps");
    assert.match(gap.reason, /integrity/);
    assert.equal(gap.status, "open");
  } finally { await s.cleanup(); }
});

test("block timestamps come from the chain, are cached, and stay unknown when lookup fails", async () => {
  const rpc = new FakeRpc({ head: 30, logs: [logAt(5, 0, 1), logAt(5, 1, 2), logAt(9, 0, 3)] });
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    rpc.blockScript.push(new RpcError("network", "lookup down"));
    await s.scanner.tick();
    let row = await s.store.db.get("SELECT block_timestamp, agg_state FROM v2_transfers LIMIT 1");
    assert.equal(row.block_timestamp, null); // unknown, not replaced by an ingestion time
    assert.equal(row.agg_state, 0);
    await s.scanner.tick(); // idle tick still resolves pending timestamps
    row = await s.store.db.get("SELECT block_timestamp, agg_state FROM v2_transfers WHERE block_number=5 LIMIT 1");
    assert.equal(row.block_timestamp, 1790000005);
    assert.equal(row.agg_state, 1);
    const fetched = rpc.blockCalls.flat();
    assert.equal(new Set(fetched.filter((n) => n === 5)).size, 1);
    const callsBefore = rpc.blockCalls.length;
    await s.scanner.tick();
    assert.equal(rpc.blockCalls.length, callsBefore); // nothing pending, nothing refetched
  } finally { await s.cleanup(); }
});

test("graceful shutdown stops the loop, aborts the in-flight request and issues no further RPC calls", async () => {
  const rpc = new FakeRpc({ head: 100 });
  rpc.delayMs = 20;
  const s = await setup({ rpc, env: { SCANNER_POLL_MS: "1000" } });
  try {
    const loop = s.scanner.start();
    await new Promise((r) => setTimeout(r, 60));
    await s.scanner.stop();
    await loop;
    const calls = rpc.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(rpc.calls.length, calls);
    assert.equal(rpc.aborted, 1);
    assert.equal(s.scanner.status, "stopped");
    assert.ok((await s.store.getCheckpoint()) >= 0); // checkpoint is durable and consistent
  } finally { await s.cleanup(); }
});

test("low disk space pauses indexing without touching the checkpoint", async () => {
  const rpc = new FakeRpc({ head: 100 });
  const s = await setup({ rpc });
  try {
    s.scanner.guard = new ResourceGuard({ dbPath: s.dbFile, cfg: s.config, statfs: async () => 1024 }); // 1 KiB free
    await s.scanner.init();
    const r = await s.scanner.tick();
    assert.equal(s.scanner.status, "paused");
    assert.equal(r.idle, true);
    assert.equal(rpc.calls.length, 0);
    assert.equal(await s.store.getCheckpoint(), 0);
  } finally { await s.cleanup(); }
});
