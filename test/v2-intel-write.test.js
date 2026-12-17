"use strict";
// intel.json writing for the V2 adaptive pipeline (parity with the legacy blockScanner.js, >= 500000 only).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Store } = require("../src/v2/store");
const T = require("../src/v2/transfer-core");
const { IntelWriter, buildPrompt, MAX_AGE_SEC } = require("../src/v2/intel-writer");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3);
const NOWS = () => Math.floor(Date.now() / 1000) - 60;
const KEYS = ["at", "txHash", "from", "to", "token", "amount", "tier", "source", "direction", "fromScore", "toScore", "fromBehavior", "toBehavior", "fromLabel", "toLabel", "text"];

async function setup(opts = {}) {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"), { whaleThresholdUnits: 100000 });
  const calls = [], logs = [];
  const writer = new IntelWriter({
    store, intelPath: path.join(t.dir, "intel.json"), lookupLabel: () => null,
    log: { log: (m) => logs.push(m), error() {} },
    askArc: opts.askArc || (async (q, who) => { calls.push({ q, who }); return { success: true, answer: "A very large move between two wallets." }; }),
  });
  writer.attach();
  const file = path.join(t.dir, "intel.json");
  return { t, store, writer, calls, logs, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")), close: async () => { await store.close(); t.cleanup(); } };
}
async function ingest(s, items, ts = NOWS()) {
  const { transfers } = canonicalOf(items);
  const blocks = [...new Set(transfers.map((x) => x.blockNumber))];
  const cp = await s.store.getCheckpoint();
  await s.store.commitRange({ start: cp === null ? Math.min(...blocks) : cp + 1, end: Math.max(...blocks), transfers });
  await s.store.setBlockTimestamps(new Map(blocks.map((b) => [b, ts])));
  await s.store.applyAggregates(); // finalizes the rows and runs the durable consumers
}
let tx = 100;
const usdc = (value, o = {}) => rawLog({ from: A, to: B, value, block: 10 + (tx % 1000), index: 0, tx: tx++, ...o });

test(">= 500000 writes intel.json with the legacy payload and a plain note (no model request below 10M); below 500000 it is not touched", async () => {
  const s = await setup();
  try {
    await ingest(s, [usdc(600000n * U18, { tx: 1, block: 10 })]);
    const first = fs.readFileSync(s.file, "utf8");
    const rec = JSON.parse(first);
    assert.deepEqual(Object.keys(rec), KEYS, "same fields in the same order as the legacy payload");
    assert.equal(rec.token, "USDC"); assert.equal(rec.amount, 600000); assert.equal(rec.tier, "LARGE");
    assert.equal(rec.from, A.toLowerCase()); assert.equal(rec.to, B.toLowerCase()); assert.match(rec.txHash, /^0x[0-9a-f]{64}$/);
    assert.deepEqual([rec.source, rec.direction, rec.fromScore, rec.toScore, rec.fromBehavior, rec.toBehavior, rec.fromLabel, rec.toLabel], [null, null, null, null, null, null, null, null]);
    assert.equal(rec.text, "600.0K USDC transfer recorded."); assert.ok(!Number.isNaN(Date.parse(rec.at)));
    assert.deepEqual(s.logs, [`intel write ${rec.txHash} 600000`], "one log line in the requested format");
    assert.equal(s.calls.length, 0, "below 10,000,000 the model is not asked");
    // 100k to just below 500k: recorded as whales, intel.json is not rewritten and the model is not called
    await ingest(s, [usdc(150000n * U18, { block: 11 }), usdc(499999n * U18, { block: 12 }), usdc(500000n * U18 - 1n, { block: 13 })]);
    assert.equal(fs.readFileSync(s.file, "utf8"), first, "intel.json is byte-for-byte unchanged");
    assert.equal(s.calls.length, 0); assert.equal(s.logs.length, 1);
    const whales = await s.store.db.get("SELECT COUNT(*) n FROM v2_whales WHERE kind = 'TRANSFER'");
    assert.equal(whales.n, 4, "the 100k whale feed threshold is untouched: all four are whale rows");
  } finally { await s.close(); }
});

test("the model is asked only from 10,000,000, decided before the request; smaller records keep all their data", async () => {
  const s = await setup();
  try {
    // 500000 up to one unit short of 10,000,000: the record is written with every field, and no request is made
    await ingest(s, [usdc(10000000n * U18 - 1n, { block: 10, tx: 1 })]);
    let rec = s.read();
    assert.deepEqual(Object.keys(rec), KEYS); assert.equal(rec.tier, "LARGE"); assert.equal(rec.text, "10.00M USDC transfer recorded.");
    assert.equal(s.calls.length, 0, "one wei below 10,000,000 does not ask the model");
    await ingest(s, [usdc(9000000n * U18, { block: 11, tx: 2 })]);
    assert.equal(s.read().text, "9.00M USDC transfer recorded.", "a plain note, not a claim that a model failed");
    assert.equal(s.calls.length, 0);
    // exactly 10,000,000 asks once, and the model's text is used
    await ingest(s, [usdc(10000000n * U18, { block: 12, tx: 3 })]);
    assert.equal(s.calls.length, 1); assert.equal(s.calls[0].who, "whale-agent");
    assert.equal(s.read().text, "A very large move between two wallets."); assert.equal(s.read().amount, 10000000);
    // EURC follows the same unit rule
    await ingest(s, [rawLog({ emitter: T.EURC, from: A, to: B, value: 10000000n * U6 - 1n, block: 13, index: 0, tx: 4 })]);
    assert.equal(s.calls.length, 1); assert.equal(s.read().token, "EURC");
    await ingest(s, [rawLog({ emitter: T.EURC, from: A, to: B, value: 10000000n * U6, block: 14, index: 0, tx: 5 })]);
    assert.equal(s.calls.length, 2);
    // every one of them is still a whale feed row (the 100k threshold and the stored data are untouched)
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_whales WHERE kind = 'TRANSFER'")).n, 5);
  } finally { await s.close(); }
});

test("every scale, same meaning: native USDC (18), ERC-20 USDC (6) and EURC (6) all ask at exactly 10,000,000, never one unit below", async () => {
  const s = await setup();
  try {
    let n = 0; const logs = (emitter, value, block, tx, index = 0) => rawLog({ emitter, from: A, to: B, value, block, index, tx });
    const asked = async (batch) => { const before = s.calls.length; await ingest(s, batch); return s.calls.length - before; };
    // native USDC, 18 decimals
    assert.equal(await asked([logs(T.SYSTEM_EMITTER, 10000000n * U18 - 1n, 10, ++n)]), 0, "native: 1e-18 below");
    assert.equal(await asked([logs(T.SYSTEM_EMITTER, 10000000n * U18, 11, ++n)]), 1, "native: exactly 10,000,000");
    // ERC-20 USDC with no native twin, 6 decimals (rescaled to the canonical scale, then compared exactly)
    assert.equal(await asked([logs(T.USDC_ERC20, 10000000n * U6 - 1n, 12, ++n)]), 0, "ERC-20: 1e-6 below");
    assert.equal(await asked([logs(T.USDC_ERC20, 10000000n * U6, 13, ++n)]), 1, "ERC-20: exactly 10,000,000");
    assert.equal(s.read().token, "USDC"); assert.equal(s.read().amount, 10000000);
    // a native transfer and its ERC-20 twin are one transfer: one decision, one request, not two
    assert.equal(await asked([logs(T.SYSTEM_EMITTER, 10000000n * U18, 14, ++n, 0), logs(T.USDC_ERC20, 10000000n * U6, 14, n, 1)]), 1, "native + twin: one request");
    // EURC, 6 decimals
    assert.equal(await asked([logs(T.EURC, 10000000n * U6 - 1n, 15, ++n)]), 0, "EURC: 1e-6 below");
    assert.equal(await asked([logs(T.EURC, 10000000n * U6, 16, ++n)]), 1, "EURC: exactly 10,000,000");
    // the three exact 10,000,000 cases left the same canonical size, so they crossed the same line
    const rows = await s.store.db.all("SELECT asset, decimals, raw_amount FROM v2_transfers WHERE raw_amount IN ('10000000000000000000000000','10000000000000','10000000000000') ORDER BY block_number");
    assert.ok(rows.length >= 3, "the 18-decimal, 6-decimal and EURC rows are stored with their own raw amounts");
  } finally { await s.close(); }
});

test("below the threshold the request is never even attempted, whatever the model would do", async () => {
  const s = await setup({ askArc: async () => { throw new Error("the model must not be called below 10,000,000"); } });
  try {
    await ingest(s, [usdc(9999999n * U18, { block: 10, tx: 1 })]);
    assert.equal(s.read().amount, 9999999); assert.equal(s.logs.length, 1);
    assert.equal(s.writer.stats.lastError || null, null, "no failed request, because there was no request");
  } finally { await s.close(); }
});

test("a database with only 100k-499k whales never creates intel.json", async () => {
  const s = await setup();
  try {
    await ingest(s, [usdc(100000n * U18, { block: 10 }), usdc(499999n * U18, { block: 11 })]);
    assert.equal(fs.existsSync(s.file), false); assert.equal(s.calls.length, 0);
  } finally { await s.close(); }
});

test("exactly 500000 writes, EURC works, and mint or burn never writes", async () => {
  const s = await setup();
  try {
    await ingest(s, [rawLog({ emitter: T.EURC, from: A, to: B, value: 500000n * U6, block: 10, index: 0, tx: 7 })]);
    const rec = s.read(); assert.equal(rec.token, "EURC"); assert.equal(rec.amount, 500000);
    const before = fs.readFileSync(s.file, "utf8");
    await ingest(s, [rawLog({ from: T.ZERO, to: B, value: 900000n * U18, block: 11, index: 0, tx: 8 }), rawLog({ from: A, to: T.ZERO, value: 900000n * U18, block: 11, index: 1, tx: 9 })]);
    assert.equal(fs.readFileSync(s.file, "utf8"), before, "a mint and a burn of 900000 do not write");
  } finally { await s.close(); }
});

test("one record per transaction: the largest transfer, even when the transaction spans batches", async () => {
  const s = await setup();
  try {
    await ingest(s, [rawLog({ from: A, to: B, value: 600000n * U18, block: 10, index: 0, tx: 5 }), rawLog({ from: B, to: C, value: 900000n * U18, block: 10, index: 1, tx: 5 })]);
    assert.equal(s.read().amount, 900000, "the 900000 leg, not the 600000 leg and not a sum");
    assert.equal(s.logs.length, 1); assert.equal(s.calls.length, 0, "written once, no model call below 10,000,000");
    // the consumer may be handed only the smaller leg (batch boundary): the larger one is still found in the database
    const small = canonicalOf([rawLog({ from: A, to: B, value: 600000n * U18, block: 10, index: 0, tx: 5 })]).transfers.map((x) => ({ ...x, assetRaw: x.assetRaw, blockTimestamp: NOWS() }));
    await s.writer.handle(small);
    assert.equal(s.read().amount, 900000);
  } finally { await s.close(); }
});

test("when the model is unavailable the legacy fallback text is written", async () => {
  for (const askArc of [async () => { throw new Error("boom"); }, async () => ({ success: false, error: "no key" }), async () => ({ success: true, answer: "   " })]) {
    const s = await setup({ askArc });
    try {
      await ingest(s, [usdc(12000000n * U18, { block: 10, tx: 1 })]);
      assert.equal(s.read().text, "12.00M USDC transfer recorded. Model note unavailable.");
      await ingest(s, [usdc(25000000n * U18, { block: 11, tx: 2 })]);
      assert.equal(s.read().text, "25.00M USDC transfer recorded. Model note unavailable.");
    } finally { await s.close(); }
  }
});

test("the model prompt keeps the legacy rules and leaks no address, hash or score", async () => {
  const s = await setup();
  try {
    await ingest(s, [usdc(12000000n * U18, { block: 10, tx: 3 })]);
    const q = s.calls[0].q, rec = s.read();
    for (const rule of ["FORBIDDEN: any 0x address, any tx hash, any hex string", "FORBIDDEN: raw numeric scores", "FORBIDDEN: markdown of any kind", 'FORBIDDEN: the word "testnet"', "Do not say the transfer will move price, peg, or market sentiment.", "Output ONLY 2 to 4 plain English sentences."]) assert.ok(q.includes(rule), rule);
    assert.ok(!q.includes(rec.from) && !q.includes(rec.to) && !q.includes(rec.txHash) && !/0x[0-9a-fA-F]{8,}/.test(q), "no address or hash in the prompt");
    assert.ok(q.includes("Token: USDC") && q.includes("(tier: LARGE)") && q.includes("Transfer type: same-chain (no CCTP detected)"));
    assert.ok(q.includes("Sender behavior: UNKNOWN") && !/whale score/.test(q), "no score is invented");
  } finally { await s.close(); }
});

test("the prompt text has not drifted from the legacy scanner's prompt", () => {
  const legacy = fs.readFileSync(path.join(__dirname, "../src/scanner/blockScanner.js"), "utf8");
  const body = legacy.slice(legacy.indexOf("const agentQuestion ="), legacy.indexOf("No markdown:`;") + 14);
  const fixed = [...body.matchAll(/`([^`]*)`/g)].map((m) => m[1]).filter((f) => !f.includes("${") && f.trim().length > 8);
  assert.ok(fixed.length >= 20, "found the legacy prompt lines");
  const mine = fs.readFileSync(path.join(__dirname, "../src/v2/intel-writer.js"), "utf8");
  for (const f of fixed) assert.ok(mine.includes(f), `legacy prompt line missing from the V2 prompt: ${f.slice(0, 60)}`);
  assert.ok(buildPrompt({ symbol: "USDC", amount: 1, sizeTier: "LARGE" }).startsWith("Write intel commentary for a whale transfer on Arc mainnet (chainId 5042)."));
});

test("an old event (catch-up or backfill) never replaces newer intel", async () => {
  const s = await setup();
  try {
    await ingest(s, [usdc(600000n * U18, { block: 10, tx: 1 })], NOWS());
    const before = fs.readFileSync(s.file, "utf8");
    await ingest(s, [usdc(900000n * U18, { block: 11, tx: 2 })], NOWS() - MAX_AGE_SEC - 120);
    assert.equal(fs.readFileSync(s.file, "utf8"), before); assert.equal(s.writer.stats.skippedStale, 1);
  } finally { await s.close(); }
});

test("durable: a failed write is retried without another model call, and replay is harmless", async () => {
  const s = await setup();
  try {
    let fail = true; const real = s.writer.writeFile;
    s.writer.writeFile = (...a) => { if (fail) throw new Error("disk full"); return real(...a); };
    await ingest(s, [usdc(12000000n * U18, { block: 10, tx: 1 })]);
    assert.equal(fs.existsSync(s.file), false, "nothing written while the disk fails");
    const st = (await s.store.consumers.status()).consumers.intel;
    assert.ok(st.lagRows >= 1 && st.consecutiveFailures >= 1, "the row stays queued and the failure is visible");
    fail = false; await s.store.consumers.run({ force: true });
    assert.equal(s.read().amount, 12000000); assert.equal(s.calls.length, 1, "the retry reused the model note");
    assert.equal((await s.store.consumers.status()).consumers.intel.lagRows, 0);
    const again = canonicalOf([usdc(12000000n * U18, { block: 10, tx: 1 })]).transfers.map((x) => ({ ...x, blockTimestamp: NOWS() }));
    await s.writer.handle(again); await s.writer.handle(again);
    assert.equal(s.read().amount, 12000000, "replaying the same row rewrites the same record");
  } finally { await s.close(); }
});

test("no database schema change, and intel.json is git-ignored", async () => {
  const s = await setup();
  try {
    const before = (await s.store.db.all("SELECT name FROM sqlite_master ORDER BY name")).map((r) => r.name);
    await ingest(s, [usdc(600000n * U18, { block: 10, tx: 1 })]);
    assert.deepEqual((await s.store.db.all("SELECT name FROM sqlite_master ORDER BY name")).map((r) => r.name), before, "the writer creates no table or index");
  } finally { await s.close(); }
  const gi = fs.readFileSync(path.join(__dirname, "../.gitignore"), "utf8");
  assert.match(gi, /^data\/intel\.json$/m); assert.match(gi, /^data\/\*\.db\*$/m);
});
