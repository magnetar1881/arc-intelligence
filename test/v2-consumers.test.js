"use strict";
// Regression tests for durable, bounded, replay-safe Sentinel and signal processing (independent review finding R8).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const { Sentinel } = require("../src/v2/security/sentinel");
const { SignalEngine } = require("../src/v2/signals");
const { importIncidents } = require("../src/v2/security/incidents");
const { runRetention } = require("../src/v2/retention");
const { loadConfig } = require("../src/v2/config");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const BAD = addr(0xbad), NEXT = addr(0x2e), A = addr(0xa1);
const NOW = 1790000000;
const quiet = { error() {}, log() {}, warn() {} };
const incident = { id: "TEST-INC-1", sourceUrl: "https://example.org/report", chainId: 5042, title: "Synthetic fixture incident", classification: "exploit", confidence: "confirmed", status: "verified", verifiedAt: "2026-11-30T00:00:00Z",
  addresses: [{ address: BAD, role: "exploiter" }], evidenceTxs: [{ txHash: "0x" + "ab".repeat(32), note: "fixture", sourceUrl: "https://example.org/report" }] };

const cfgOf = () => loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", SENTINEL_ENABLED: "true", RETENTION_RAW_DAYS: "7" });
async function open(file) { return Store.open(file, { whaleThresholdUnits: 100000 }); }
async function ingest(store, logs, ts = NOW) {
  const { transfers } = canonicalOf(logs);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  const cp = await store.getCheckpoint();
  const start = cp === null ? Math.min(...blocks) : cp + 1;
  await store.commitRange({ start, end: Math.max(...blocks), transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b, i) => [b, ts + i])));
  return transfers;
}
async function withSentinel(store) {
  const s = new Sentinel({ store, cfg: cfgOf(), log: quiet, now: () => NOW * 1000 });
  await s.init(); await importIncidents(store, [incident], "manual-verified"); await s.refresh(); s.attach();
  return s;
}
const alerts = async (store) => (await store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts")).n;
const sentinelStatus = async (store) => (await store.consumers.status()).consumers.sentinel;
const hit = (block, tx, value = 3n) => rawLog({ from: BAD, to: NEXT, value: value * U18, block, tx });

test("transient failure inside the handler: the cursor stays, the failure is exposed, the retry succeeds exactly once", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    await withSentinel(store);
    await store.db.run("CREATE TRIGGER fail_alert BEFORE INSERT ON v2_sec_alerts BEGIN SELECT RAISE(ABORT, 'transient storage failure'); END");
    await ingest(store, [hit(100, 1)]);
    await store.applyAggregates(); // ingestion succeeds; the consumer fails and records it
    assert.equal(await alerts(store), 0);
    const st = await sentinelStatus(store);
    assert.equal(st.lagRows, 1, "the unprocessed row is still queued");
    assert.equal(st.consecutiveFailures, 1);
    assert.match(st.lastError, /transient storage failure/);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE agg_state = 1")).n, 1, "ingestion and aggregation were not affected");
    await store.db.run("DROP TRIGGER fail_alert");
    await store.consumers.run({ force: true });
    assert.equal(await alerts(store), 1);
    const ok = await sentinelStatus(store);
    assert.equal(ok.lagRows, 0); assert.equal(ok.consecutiveFailures, 0); assert.equal(ok.lastError, null); assert.equal(ok.processed, 1);
    await store.consumers.run({ force: true });
    assert.equal(await alerts(store), 1, "re-running never duplicates the alert");
  } finally { await store.close(); t.cleanup(); }
});

test("crash after aggregation and before the consumer ran: a restart recovers the evaluation", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db");
  let store = await open(file);
  await withSentinel(store);
  store.consumers.run = async () => ({}); // the process "dies" before any consumer runs
  await ingest(store, [hit(100, 1)]);
  await store.applyAggregates();
  assert.equal(await alerts(store), 0);
  assert.equal((await sentinelStatus(store)).lagRows, 1, "the work is durably queued");
  await store.close();

  store = await open(file); // restart
  try {
    const s = await withSentinel(store);
    await store.consumers.run({ force: true });
    assert.equal(await alerts(store), 1, "the security evaluation was recovered after the crash");
    assert.ok(s.stats.alertsCreated >= 1);
  } finally { await store.close(); t.cleanup(); }
});

test("crash between a successful handler and the cursor update: replay is idempotent for alerts and signals", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    await withSentinel(store);
    const sig = new SignalEngine({ store, cfg: cfgOf(), log: quiet }); sig.attach();
    await store.db.run("CREATE TRIGGER block_cursor BEFORE UPDATE OF cursor_seq ON v2_consumers BEGIN SELECT RAISE(ABORT, 'crash before cursor update'); END");
    await ingest(store, [hit(100, 1, 150000n)]); // large enough for the signal engine too
    await store.applyAggregates();
    const firstAlerts = await alerts(store), firstSignals = (await store.db.get("SELECT COUNT(*) n FROM v2_signals")).n;
    assert.equal(firstAlerts, 1); assert.ok(firstSignals >= 1, "handlers ran and wrote their results");
    assert.equal((await sentinelStatus(store)).lagRows, 1, "...but the cursors did not move");
    await store.db.run("DROP TRIGGER block_cursor");
    await store.consumers.run({ force: true }); // the same rows are delivered again
    assert.equal(await alerts(store), firstAlerts, "no duplicate alert");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_signals")).n, firstSignals, "no duplicate signal");
    assert.equal((await sentinelStatus(store)).lagRows, 0);
  } finally { await store.close(); t.cleanup(); }
});

test("a poison row is isolated and dead-lettered WITH its payload; later rows are still processed", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    const seen = [];
    store.consumers.register("signals", {
      interested: (x) => x.kind === "TRANSFER",
      handle: async (rows) => { for (const r of rows) { if (r.txHash.endsWith("0002")) throw new Error("cannot evaluate this row"); seen.push(r.txHash); } },
    });
    await ingest(store, [1, 2, 3].map((n) => rawLog({ from: A, to: NEXT, value: 5n * U18, block: 100, index: n, tx: n === 2 ? 0x2 : 0x10 + n })));
    await store.applyAggregates();
    for (let i = 0; i < 8; i++) await store.consumers.run({ force: true });
    const st = (await store.consumers.status()).consumers.signals;
    assert.equal(st.deadLetters, 1, "exactly the poison row was parked");
    assert.equal(st.lagRows, 0, "the consumer is no longer blocked");
    assert.equal(new Set(seen).size, 2, "the two healthy rows were processed (a retried row may repeat: handlers are idempotent)");
    const dead = await store.db.get("SELECT * FROM v2_consume_dead");
    const payload = JSON.parse(dead.payload);
    assert.equal(payload.assetRaw, (5n * U18).toString(), "the payload keeps the full evidence");
    assert.match(dead.error, /cannot evaluate/); assert.ok(dead.attempts >= 5);
  } finally { await store.close(); t.cleanup(); }
});

test("only rows a consumer wants are queued: the queue stays bounded and never fabricates work", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    const s = await withSentinel(store);
    const sig = new SignalEngine({ store, cfg: cfgOf(), log: quiet }); sig.attach();
    const small = Array.from({ length: 50 }, (_, i) => rawLog({ from: A, to: addr(0x900 + i), value: 5n * U18, block: 100, index: i, tx: 500 + i }));
    await ingest(store, [...small, hit(100, 9000)]);
    await store.applyAggregates();
    const st = await store.consumers.status();
    assert.equal(st.queueRows, 1, "51 transfers finalized, only the one involving an incident address was queued");
    assert.equal(await alerts(store), 1);
    assert.equal(s.index.size, 1, "no incident was invented");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_sec_incidents")).n, 1);
    const cleaned = await store.consumers.cleanup();
    assert.equal(cleaned, 1, "processed queue entries are removed in bounded batches");
    assert.equal((await store.consumers.status()).queueRows, 0);
  } finally { await store.close(); t.cleanup(); }
});

// A controllable consumer on ordinary rows (no security address involved, so only the consumer pin can protect them).
function flaky(store) {
  const state = { fail: true, seen: [] };
  store.consumers.register("signals", {
    interested: (x) => x.kind === "TRANSFER",
    handle: async (rows) => { if (state.fail) throw new Error("consumer down"); for (const r of rows) state.seen.push(r.txHash); },
  });
  return state;
}
const ordinary = (block, tx) => rawLog({ from: A, to: NEXT, value: 5n * U18, block, tx });
const rawAt = async (store, block) => (await store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE block_number = ?", [block])).n;

test("retention never deletes a raw row a consumer has not processed, and releases it afterwards", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    const c = flaky(store);
    await ingest(store, [ordinary(100, 1)]);
    await store.applyAggregates();                       // consumer fails: block 100 is queued and unprocessed
    c.fail = false;                                       // (the consumer is down only for block 100)
    const other = ordinary(101, 2);
    c.fail = true; await ingest(store, [other]); await store.applyAggregates();
    await store.db.run("UPDATE v2_transfers SET indexed_at = 1"); // everything is far older than the retention period
    const cfg = cfgOf();
    const r1 = await runRetention(store, cfg, Date.now());
    assert.equal(r1.pinnedAtBlock, 100);
    assert.equal(await rawAt(store, 100), 1, "the unprocessed row survived retention");
    assert.equal(await rawAt(store, 101), 1, "so did the other unprocessed row");
    c.fail = false;
    await store.consumers.run({ force: true });
    assert.equal(c.seen.length, 2, "the evidence could still be processed after the retention run");
    const r2 = await runRetention(store, cfg, Date.now());
    assert.equal(r2.pinnedAtBlock, null);
    assert.equal(await rawAt(store, 100) + await rawAt(store, 101), 0, "released after successful processing");
  } finally { await store.close(); t.cleanup(); }
});

test("only exact unprocessed rows are pinned: unrelated old rows are still retained away", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    let fail = true; const seen = [];
    store.consumers.register("signals", { interested: (x) => x.txHash.endsWith("0001"), handle: async (rows) => { if (fail) throw new Error("down"); seen.push(...rows.map((r) => r.txHash)); } });
    await ingest(store, [ordinary(100, 1), ordinary(101, 2), ordinary(102, 3)]);
    await store.applyAggregates();
    await store.db.run("UPDATE v2_transfers SET indexed_at = 1");
    await runRetention(store, cfgOf(), Date.now());
    assert.equal(await rawAt(store, 100), 1, "the one queued row is pinned");
    assert.equal(await rawAt(store, 101) + await rawAt(store, 102), 0, "rows after the stuck block are NOT held back");
    fail = false;
  } finally { await store.close(); t.cleanup(); }
});

test("a stuck consumer cannot pin the disk forever: after the maximum pin age the entry expires explicitly", async () => {
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    const c = flaky(store);
    await ingest(store, [ordinary(100, 1)]);
    await store.applyAggregates();
    await store.db.run("UPDATE v2_transfers SET indexed_at = 1"); await store.db.run("UPDATE v2_consume_queue SET queued_at = 1");
    const r = await runRetention(store, cfgOf(), Date.now());
    assert.equal(r.pinnedAtBlock, null, "entries older than 2x the raw retention no longer pin rows");
    assert.equal(await rawAt(store, 100), 0);
    c.fail = false;
    await store.consumers.run({ force: true });
    const st = (await store.consumers.status()).consumers.signals;
    assert.equal(st.expired, 1, "counted as expired, never silently lost");
    assert.equal(st.lagRows, 0);
    assert.equal(c.seen.length, 0, "an expired row is not fabricated");
  } finally { await store.close(); t.cleanup(); }
});

test("consumer lag and failures are visible in the protected diagnostics snapshot", async () => {
  const { V2Runtime } = require("../src/v2/runtime");
  const t = tmpDir(); const store = await open(path.join(t.dir, "v2.db"));
  try {
    await withSentinel(store);
    await store.db.run("CREATE TRIGGER fail_alert BEFORE INSERT ON v2_sec_alerts BEGIN SELECT RAISE(ABORT, 'consumer down'); END");
    await ingest(store, [hit(100, 1)]); await store.applyAggregates();
    const rt = new V2Runtime({ env: { SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", V2_DB_PATH: path.join(t.dir, "v2.db"), RPC_URL: "https://rpc.example/secret-key" }, log: quiet });
    rt.store = store;
    const snap = await rt.snapshot();
    assert.equal(snap.consumers.consumers.sentinel.lagRows, 1);
    assert.match(snap.consumers.consumers.sentinel.lastError, /consumer down/);
    assert.ok(snap.consumers.consumers.sentinel.oldestPendingAgeSec >= 0);
    assert.ok(!/secret-key/.test(JSON.stringify(snap)));
  } finally { await store.close(); t.cleanup(); }
});
