"use strict";
// Regression tests for RPC integrity and checkpoint safety (independent review finding R7).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const { AdaptiveScanner } = require("../src/v2/scanner");
const { loadConfig } = require("../src/v2/config");
const { createRpc } = require("../src/v2/rpc");
const { validateLogs, validateBlocks } = require("../src/v2/integrity");
const { computeCoverage } = require("../src/v2/health");
const T = require("../src/v2/transfer-core");
const { FakeRpc } = require("./helpers/fake-rpc");
const { addr, U18, U6, rawLog, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2);
const good = (block, index = 0, tx = block) => rawLog({ from: A, to: B, value: 150000n * U18, block, index, tx });
const quiet = { error() {}, log() {}, warn() {} };

async function setup({ rpc, env = {} } = {}) {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  const config = loadConfig({ SCANNER_START_BLOCK: "1", SCANNER_BATCH_INITIAL: "50", SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", ...env });
  const scanner = new AdaptiveScanner({ rpc, store, config, sleep: async () => {}, random: () => 0.5, log: quiet });
  return { t, store, scanner, config, cleanup: async () => { await store.close(); t.cleanup(); } };
}
const rows = async (store) => (await store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n;

test("zero-value and self ERC-20 transfers are INTENTIONALLY ignored: counted, never an integrity failure", async () => {
  const zero = rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 0n, block: 3, index: 0, tx: 1 });
  const self = rawLog({ emitter: T.USDC_ERC20, from: A, to: A, value: 5n * U6, block: 3, index: 1, tx: 2 });
  const s = await setup({ rpc: new FakeRpc({ head: 20, logs: [zero, self, good(4)] }) });
  try {
    await s.scanner.init();
    const r = await s.scanner.tick();
    assert.ok(!r.failed);
    assert.equal(await s.store.getCheckpoint(), 18, "the range is complete and committed");
    assert.equal(await rows(s.store), 1, "only the real transfer is stored");
    assert.equal(s.scanner.m.ignoredZero, 1);
    assert.equal(s.scanner.m.ignoredSelf, 1);
    assert.equal(s.scanner.m.integrityFailures, 0);
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_scanner_gaps")).n, 0);
  } finally { await s.cleanup(); }
});

test("each unexpected record type blocks the range: wrong emitter, removed flag, wrong topic count, bad number, out of range", async () => {
  const variants = {
    "malformed:unexpected_emitter": { ...good(4), address: "0x000000000000000000000000000000000000dEaD" },
    "malformed:removed": { ...good(4), removed: true },
    "malformed:topic_count": { ...good(4), topics: good(4).topics.slice(0, 2) },
    "malformed:numbers": { ...good(4), logIndex: "zz" },
    "malformed:not_object": null,
    "out_of_range": good(900), // requested 1-50, node returned block 900
  };
  for (const [reason, bad] of Object.entries(variants)) {
    const s = await setup({ rpc: new FakeRpc({ head: 60 }) });
    s.scanner.rpc.getLogs = async ({ fromBlock, toBlock }) => ({ logs: [good(5, 0, 7), bad], bytes: 10, latencyMs: 5 });
    try {
      await s.scanner.init();
      const r = await s.scanner.tick();
      assert.ok(r.failed, reason);
      assert.equal(await s.store.getCheckpoint(), 0, `${reason}: checkpoint must not move`);
      assert.equal(await rows(s.store), 0, `${reason}: nothing committed`);
      assert.ok(s.scanner.m.integrityReasons[reason] >= 1, `${reason}: counted (${JSON.stringify(s.scanner.m.integrityReasons)})`);
      assert.match(s.scanner.snapshot().lastError, /integrity/);
    } finally { await s.cleanup(); }
  }
});

test("exact duplicate events are benign and counted; conflicting duplicates are integrity errors", () => {
  const same = validateLogs([good(5, 0, 7), good(5, 0, 7)], 1, 50);
  assert.equal(same.violations.length, 0);
  assert.equal(same.records.length, 1);
  assert.equal(same.benignDuplicates, 1);
  const conflict = validateLogs([good(5, 0, 7), rawLog({ from: A, to: B, value: 1n * U18, block: 5, index: 0, tx: 7 })], 1, 50);
  assert.deepEqual(conflict.violations.map((v) => v.reason), ["conflicting_duplicate"]);
  assert.throws(() => validateLogs([], 10, 5), /invalid requested range/);
});

test("retry is safe: a transient bad response is retried, then the same range commits once, the gap resolves, coverage is complete", async () => {
  const rpc = new FakeRpc({ head: 20, logs: [good(4, 0, 1), good(9, 0, 2)] });
  const realGetLogs = rpc.getLogs.bind(rpc);
  let firstCall = true;
  rpc.getLogs = async (args) => { const r = await realGetLogs(args); if (firstCall) { firstCall = false; return { ...r, logs: [...r.logs, { ...good(6), data: "0xdead" }] }; } return r; };
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    const first = await s.scanner.tick();
    assert.ok(first.failed);
    assert.equal(await s.store.getCheckpoint(), 0);
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_scanner_gaps WHERE status='open'")).n, 1);
    const second = await s.scanner.tick();
    assert.ok(!second.failed);
    assert.equal(await rows(s.store), 2, "committed exactly once");
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_scanner_gaps WHERE status='open'")).n, 0, "gap resolved");
    assert.equal(await s.store.getCheckpoint(), 18);
  } finally { await s.cleanup(); }
});

test("operator acceptance is explicit, per block, recorded, and coverage is never reported complete afterwards", async () => {
  const bad = { ...good(6), data: "0xdead" };
  const rpc = new FakeRpc({ head: 20, logs: [good(4, 0, 1), bad, good(9, 0, 2)] });
  // not accepted: blocks the range
  const blocked = await setup({ rpc });
  try { await blocked.scanner.init(); assert.ok((await blocked.scanner.tick()).failed); } finally { await blocked.cleanup(); }
  // accepting a DIFFERENT block does not help
  const other = await setup({ rpc: new FakeRpc({ head: 20, logs: [good(4, 0, 1), bad] }), env: { SCANNER_ACCEPT_INTEGRITY_BLOCKS: "7" } });
  try { await other.scanner.init(); assert.ok((await other.scanner.tick()).failed); } finally { await other.cleanup(); }
  // accepting exactly block 6
  const s = await setup({ rpc: new FakeRpc({ head: 20, logs: [good(4, 0, 1), bad, good(9, 0, 2)] }), env: { SCANNER_ACCEPT_INTEGRITY_BLOCKS: "6" } });
  try {
    await s.scanner.init();
    const r = await s.scanner.tick();
    assert.ok(!r.failed);
    assert.equal(await rows(s.store), 2, "valid records stored, the bad one excluded");
    const gap = await s.store.db.get("SELECT start_block, reason, status FROM v2_scanner_gaps");
    assert.equal(gap.status, "accepted"); assert.equal(gap.start_block, 6); assert.match(gap.reason, /accepted integrity exception: malformed:data_length/);
    const runtime = { config: s.config, scanner: s.scanner, readStore: async () => s.store };
    const cov = await computeCoverage(runtime);
    assert.equal(cov.acceptedIntegrityExceptions, 1);
    assert.equal(cov.completeFromCoverageStart, false, "never complete while an accepted exception exists");
  } finally { await s.cleanup(); }
  assert.throws(() => loadConfig({ SCANNER_ACCEPT_INTEGRITY_BLOCKS: "abc" }), /SCANNER_ACCEPT_INTEGRITY_BLOCKS/);
  assert.throws(() => loadConfig({ SCANNER_ACCEPT_INTEGRITY_BLOCKS: Array.from({ length: 101 }, (_, i) => i).join(",") }), /SCANNER_ACCEPT_INTEGRITY_BLOCKS/);
});

test("the RPC client refuses malformed or oversized eth_getLogs requests before sending them", async () => {
  let sent = 0;
  const rpc = createRpc({ url: "https://rpc.example/x", fetchImpl: async () => { sent += 1; return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }) }; } });
  for (const [f, t] of [[10, 5], [-1, 3], [1.5, 3], [1, 501 + 1 + 0], [1, "9"], [NaN, 3]]) {
    await assert.rejects(rpc.getLogs({ fromBlock: f, toBlock: t, address: [], topics: [] }), (e) => e.kind === "invalid_request", `${f}-${t}`);
  }
  assert.equal(sent, 0, "nothing was sent to the node");
});

function blockRpc(handler) {
  return createRpc({ url: "https://rpc.example/x", fetchImpl: async (u, init) => {
    const body = JSON.parse(init.body);
    return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(handler(body)) };
  } });
}
const blk = (id, n, ts, hash = "0x" + "ab".repeat(32)) => ({ jsonrpc: "2.0", id, result: { number: "0x" + n.toString(16), timestamp: "0x" + ts.toString(16), hash } });

test("block batch responses are verified: block number, timestamp format, hash format and ids", async () => {
  const mismatch = blockRpc((b) => b.map((x, i) => blk(x.id, Number(BigInt(x.params[0])) + 1, 1790000000 + i)));
  await assert.rejects(mismatch.getBlocks([10, 11]), (e) => e.kind === "integrity" && /different block number/.test(e.message));
  const badTs = blockRpc((b) => b.map((x) => ({ jsonrpc: "2.0", id: x.id, result: { number: x.params[0], timestamp: "soon", hash: "0x" + "ab".repeat(32) } })));
  await assert.rejects(badTs.getBlocks([10]), (e) => e.kind === "integrity" && /timestamp/.test(e.message));
  const badHash = blockRpc((b) => b.map((x) => ({ jsonrpc: "2.0", id: x.id, result: { number: x.params[0], timestamp: "0x6b0f1a80", hash: "0x12" } })));
  await assert.rejects(badHash.getBlocks([10]), (e) => e.kind === "integrity" && /hash/.test(e.message));
  const dupId = blockRpc((b) => [blk(1, 10, 1790000000), blk(1, 10, 1790000000)]);
  await assert.rejects(dupId.getBlocks([10, 11]), (e) => e.kind === "integrity");
  const ok = blockRpc((b) => b.map((x) => blk(x.id, Number(BigInt(x.params[0])), 1790000000 + Number(BigInt(x.params[0])))));
  assert.equal((await ok.getBlocks([10, 11])).get(11).timestamp, 1790000011);
});

test("timestamp consistency: decreasing, far-future and hash-mismatched blocks are rejected as a set", () => {
  const now = 1790000100;
  assert.deepEqual(validateBlocks([[1, { timestamp: 100, hash: null }], [2, { timestamp: 101, hash: null }]], { nowSec: now }), []);
  assert.deepEqual(validateBlocks([[1, { timestamp: 200, hash: null }], [2, { timestamp: 100, hash: null }]], { nowSec: 1e10 }).map((p) => p.reason), ["timestamp_decreases"]);
  assert.deepEqual(validateBlocks([[1, { timestamp: now + 10000, hash: null }]], { nowSec: now }).map((p) => p.reason), ["timestamp_in_future"]);
  assert.deepEqual(validateBlocks([[1, { timestamp: 1, hash: "0x" + "aa".repeat(32) }]], { nowSec: now, knownHashes: new Map([[1, "0x" + "bb".repeat(32)]]) }).map((p) => p.reason), ["block_hash_mismatch"]);
  assert.deepEqual(validateBlocks([[1, { timestamp: 0, hash: null }]], { nowSec: now }).map((p) => p.reason), ["bad_timestamp"]);
});

test("inconsistent timestamps are never stored: rows stay pending and unaggregated until a consistent answer arrives", async () => {
  const rpc = new FakeRpc({ head: 20, logs: [good(4, 0, 1), good(9, 0, 2)] });
  const realBlocks = rpc.getBlocks.bind(rpc);
  let poison = true;
  rpc.getBlocks = async (numbers) => { const m = await realBlocks(numbers); if (poison) { const [a, b] = [...m.keys()].sort((x, y) => x - y); m.set(b, { ...m.get(b), timestamp: m.get(a).timestamp - 50 }); } return m; };
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    await s.scanner.tick();
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE block_timestamp IS NOT NULL")).n, 0, "no timestamp from an inconsistent response was stored");
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_daily_metrics")).n, 0);
    assert.match(s.scanner.snapshot().integrity.note, /timestamp_decreases/);
    assert.ok(s.scanner.m.integrityFailures >= 1);
    poison = false; rpc.blockCalls.length = 0; s.scanner.tsCache.clear();
    await s.scanner.tick();
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE block_timestamp IS NOT NULL")).n, 2, "a consistent answer resolves them");
    assert.equal((await s.store.db.get("SELECT COALESCE(SUM(transfer_count),0) c FROM v2_daily_metrics")).c, 2);
  } finally { await s.cleanup(); }
});

test("a block hash that disagrees with the hash seen in the logs is rejected", async () => {
  const withHash = { ...good(4, 0, 1), blockHash: "0x" + "11".repeat(32) };
  const rpc = new FakeRpc({ head: 20, logs: [withHash] }); // FakeRpc.getBlocks answers hash 0x000..04
  const s = await setup({ rpc });
  try {
    await s.scanner.init();
    await s.scanner.tick();
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE block_timestamp IS NOT NULL")).n, 0);
    assert.match(s.scanner.snapshot().integrity.note, /block_hash_mismatch@4/);
  } finally { await s.cleanup(); }
});

test("native USDC canonicalization is unchanged by the integrity layer", async () => {
  const native = good(4, 0, 9);
  const twin = rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 150000n * U6, block: 4, index: 1, tx: 9 });
  const s = await setup({ rpc: new FakeRpc({ head: 20, logs: [native, twin] }) });
  try {
    await s.scanner.init(); await s.scanner.tick();
    assert.equal(await rows(s.store), 1, "the ERC-20 twin is not counted twice");
    assert.equal(s.scanner.m.erc20Twins, 1);
    assert.equal(s.scanner.m.integrityFailures, 0);
  } finally { await s.cleanup(); }
});
