"use strict";
// Unprocessed Sentinel or signal evidence that reaches the maximum retention limit is NEVER discarded silently: a durable
// processing-loss event is written in the same transaction, and the affected coverage is reported as incomplete.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Store } = require("../src/v2/store");
const { runRetention } = require("../src/v2/retention");
const { computeCoverage, publicHealth } = require("../src/v2/health");
const { loadConfig } = require("../src/v2/config");
const { bootApi } = require("./helpers/api-harness");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const cfgOf = (env = {}) => loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", SENTINEL_ENABLED: "true", ...env });
const A = addr(0xa1), B = addr(0xb2);
const ordinary = (block, tx) => rawLog({ from: A, to: B, value: 5n * U18, block, tx });
async function ingest(store, logs) {
  const { transfers } = canonicalOf(logs); const blocks = [...new Set(transfers.map((t) => t.blockNumber))].sort((a, b) => a - b);
  await store.commitRange({ start: blocks[0], end: blocks[blocks.length - 1], transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, 1790000000 + b]))); await store.applyAggregates();
}
function failing(store, name, bit = true) { const st = { fail: true }; store.consumers.register(name, { interested: (t) => t.kind === "TRANSFER", handle: async () => { if (st.fail) throw new Error("down"); } }); return st; }
const lossRows = (store) => store.db.all("SELECT consumer, seq, block_number, reason FROM v2_processing_loss ORDER BY seq");
const runtimeFor = (store, cfg) => ({ config: cfg, mode: "adaptive", store, readStore: async () => store, scanner: { snapshot: () => ({ status: "healthy", head: 100, lastSuccessAt: Date.now(), failStreak: 0 }) } });

test("a pin that reaches the maximum age records one durable loss event per released row, in the same transaction as the release", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    failing(store, "signals");
    await ingest(store, [ordinary(100, 1), ordinary(101, 2), ordinary(102, 3)]);
    await store.db.run("UPDATE v2_transfers SET indexed_at = 1");
    await store.db.run("UPDATE v2_consume_queue SET queued_at = 1 WHERE block_number IN (100, 101)"); // only two of the three are past the maximum pin age
    const r = await runRetention(store, cfgOf(), Date.now());
    const rows = await lossRows(store);
    assert.equal(r.rawDeleted, 2, "only the two rows whose pin expired were released");
    assert.deepEqual(rows.map((x) => x.block_number), [100, 101], "exactly the rows whose pin expired, nothing else");
    assert.ok(rows.every((x) => x.consumer === "signals" && /max_pin_age/.test(x.reason)));
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE block_number IN (100,101)")).n, 0, "released");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE block_number = 102")).n, 1, "the still-pinned row is kept");
    // idempotent: further maintenance and consumer runs never duplicate the events
    await runRetention(store, cfgOf(), Date.now()); await store.consumers.run({ force: true });
    assert.equal((await lossRows(store)).length, 2);
  } finally { await store.close(); t.cleanup(); }
});

test("the loss is durable across restarts and keeps the affected coverage incomplete, per consumer", async () => {
  const t = tmpDir(); const file = path.join(t.dir, "v2.db"); let store = await Store.open(file);
  try {
    failing(store, "signals");
    await ingest(store, [ordinary(100, 1)]);
    await store.db.run("UPDATE v2_transfers SET indexed_at = 1"); await store.db.run("UPDATE v2_consume_queue SET queued_at = 1");
    await runRetention(store, cfgOf(), Date.now());
    await store.close(); store = await Store.open(file);                                   // restart
    assert.equal((await lossRows(store)).length, 1, "still there");
    const cfg = cfgOf(); const cov = await computeCoverage(runtimeFor(store, cfg));
    assert.equal(cov.signalEvaluationComplete, false); assert.equal(cov.securityEvaluationComplete, true, "Sentinel itself lost nothing");
    assert.equal(cov.completeFromCoverageStart, false, "coverage is never reported complete after a loss");
    assert.equal(cov.processingLoss.total, 1); assert.equal(cov.processingLoss.byConsumer.signals.firstBlock, 100);
    const pub = await publicHealth(runtimeFor(store, cfg));
    assert.equal(pub.processingLossEvents, 1); assert.equal(pub.signalEvaluationComplete, false); assert.equal(pub.completeFromCoverageStart, false);
    assert.ok(!JSON.stringify(pub).includes("0x"), "the public health carries counts only, no transaction identity");
  } finally { await store.close(); t.cleanup(); }
});

test("a consumer that reaches a row whose raw data is already gone records the loss itself, without duplicating the retention event", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const st = failing(store, "signals");
    await ingest(store, [ordinary(100, 1)]);
    await store.db.run("DELETE FROM v2_transfers");                       // gone by some other route (manual cleanup, restored backup)
    st.fail = false; await store.consumers.run({ force: true });
    let rows = await lossRows(store); assert.equal(rows.length, 1); assert.match(rows[0].reason, /raw_row_missing/);
    await store.consumers.run({ force: true }); assert.equal((await lossRows(store)).length, 1);
    assert.equal((await store.consumers.status()).consumers.signals.expired, 1);
  } finally { await store.close(); t.cleanup(); }
});

test("rows processed in time never produce a loss event, and nothing is fabricated: no alert, signal or incident is created by a loss", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const st = failing(store, "signals"); st.fail = false;
    await ingest(store, [ordinary(100, 1), ordinary(101, 2)]);
    await store.db.run("UPDATE v2_transfers SET indexed_at = 1");
    await runRetention(store, cfgOf(), Date.now());
    assert.equal((await lossRows(store)).length, 0); assert.equal((await store.consumers.lossSummary()).evaluationComplete, true);
    const f = failing(store, "sentinel"); f.fail = true;
    await ingest(store, [ordinary(102, 3)]); await store.db.run("UPDATE v2_transfers SET indexed_at = 1"); await store.db.run("UPDATE v2_consume_queue SET queued_at = 1");
    await runRetention(store, cfgOf(), Date.now());
    assert.equal((await lossRows(store)).length, 1);
    for (const tbl of ["v2_sec_alerts", "v2_sec_incidents", "v2_signals"]) assert.equal((await store.db.get(`SELECT COUNT(*) n FROM ${tbl}`)).n, 0, tbl);
  } finally { await store.close(); t.cleanup(); }
});

test("a dead-lettered row keeps its payload and also keeps security evaluation incomplete until it is handled", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const st = failing(store, "sentinel");
    await ingest(store, [ordinary(100, 1)]);
    for (let i = 0; i < 8; i++) await store.consumers.run({ force: true });
    const s = await store.consumers.lossSummary();
    assert.equal(s.deadLettered, 1); assert.equal(s.evaluationComplete, false);
    assert.ok(JSON.parse((await store.db.get("SELECT payload FROM v2_consume_dead")).payload).txHash, "payload preserved for manual reprocessing");
    const cov = await computeCoverage(runtimeFor(store, cfgOf()));
    assert.equal(cov.securityEvaluationComplete, false);
  } finally { await store.close(); t.cleanup(); }
});

test("GET /sentinel/status tells the truth about evaluation coverage", async () => {
  const h = await bootApi({ env: { SENTINEL_ENABLED: "true" } });
  try {
    let r = await h.get("/sentinel/status"); assert.equal(r.status, 200);
    assert.equal(r.body.data.evaluation.complete, true); assert.equal(r.body.data.evaluation.lostEvaluations, 0);
    failing(h.store, "sentinel");
    await ingest(h.store, [ordinary(100, 1)]);
    await h.store.db.run("UPDATE v2_transfers SET indexed_at = 1"); await h.store.db.run("UPDATE v2_consume_queue SET queued_at = 1");
    await runRetention(h.store, h.config, Date.now());
    h.router.cache.invalidate("");
    r = await h.get("/sentinel/status");
    assert.equal(r.body.data.evaluation.complete, false); assert.equal(r.body.data.evaluation.lostEvaluations, 1);
    assert.equal(r.body.data.evaluation.firstAffectedBlock, 100); assert.match(r.body.data.evaluation.note, /could not be evaluated/);
  } finally { await h.cleanup(); }
});
