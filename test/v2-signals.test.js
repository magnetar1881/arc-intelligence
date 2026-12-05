"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { SignalEngine } = require("../src/v2/signals");
const { bootApi } = require("./helpers/api-harness");
const { addr, U18, U6, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3), D = addr(0xd4), E = addr(0xe5);
const NOW = 1790000000;
const BANNED = /accumulat|bought|buying|sold|selling|insider|smart money|profit|coordinated|confirmed (swap|conversion)/i;

async function ingest(store, logs, ts = NOW) {
  const { transfers } = canonicalOf(logs);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))].sort((a, b) => a - b);
  await store.commitRange({ start: blocks[0], end: blocks[blocks.length - 1], transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, ts + (b % 1000)])));
  await store.applyAggregates();
}
const big = (o) => rawLog({ value: 150000n * U18, ...o });
async function setup(env = {}) {
  const h = await bootApi({ env, legacy: true });
  const eng = new SignalEngine({ store: h.store, cfg: h.config, log: { error() {} }, now: () => NOW * 1000 });
  eng.attach();
  return { h, eng };
}
const rules = async (h) => (await h.store.db.all("SELECT rule, fingerprint, confidence, summary, limitations FROM v2_signals ORDER BY id"));

test("large transfers are reported as observations with limitations, once per transfer", async () => {
  const { h, eng } = await setup();
  try {
    const logs = [big({ from: A, to: B, block: 100, tx: 1 })];
    await ingest(h.store, logs);
    const { transfers } = canonicalOf(logs);
    await eng.onFinalized([{ ...transfers[0], blockTimestamp: NOW }]);
    const all = await rules(h);
    assert.equal(all.filter((s) => s.rule === "large_transfer_observed").length, 1, "re-evaluating unchanged evidence creates nothing");
    assert.match(all[0].summary, /150000/);
    assert.ok(JSON.parse(all[0].limitations).some((l) => /does not show intent/.test(l)));
    for (const s of all) assert.doesNotMatch(s.summary, BANNED, "no unsupported interpretation in what a signal states");
  } finally { await h.cleanup(); }
});

test("transfers below the threshold create no signals", async () => {
  const { h } = await setup();
  try {
    await ingest(h.store, [rawLog({ from: A, to: B, value: 99999n * U18, block: 100, tx: 1 })]);
    assert.equal((await rules(h)).length, 0);
  } finally { await h.cleanup(); }
});

test("concentrated inflow needs 3 distinct recipients and re-emits only when the evidence set changes", async () => {
  const { h } = await setup();
  try {
    await ingest(h.store, [big({ from: A, to: B, block: 100, tx: 1 }), big({ from: A, to: C, block: 100, index: 1, tx: 2 })]);
    assert.equal((await rules(h)).filter((s) => s.rule === "concentrated_inflow").length, 0, "two recipients are not enough evidence");
    await ingest(h.store, [big({ from: A, to: D, block: 101, tx: 3 })]);
    let ci = (await rules(h)).filter((s) => s.rule === "concentrated_inflow");
    assert.equal(ci.length, 1);
    assert.equal(ci[0].confidence, "low");
    assert.match(ci[0].summary, /3 addresses/);
    assert.doesNotMatch(ci[0].summary, /smart|accumulat|coordinat/i);
    // another poll with no new recipients: nothing new
    await ingest(h.store, [rawLog({ from: A, to: B, value: 1n * U18, block: 102, tx: 4 })]);
    assert.equal((await rules(h)).filter((s) => s.rule === "concentrated_inflow").length, 1);
    await ingest(h.store, [big({ from: A, to: E, block: 103, tx: 5 })]);
    assert.equal((await rules(h)).filter((s) => s.rule === "concentrated_inflow").length, 2, "a new recipient is new evidence");
  } finally { await h.cleanup(); }
});

test("paired cross-asset activity requires the SAME wallet and works for both directions", async () => {
  const { h } = await setup();
  try {
    await ingest(h.store, [big({ from: A, to: B, block: 100, tx: 1 }), rawLog({ emitter: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", from: C, to: A, value: 150000n * U6, block: 101, tx: 2 })]);
    let pc = (await rules(h)).filter((s) => s.rule === "paired_cross_asset_activity");
    assert.equal(pc.length, 1, "A sent USDC and received EURC");
    assert.equal(pc[0].confidence, "low");
    assert.match(pc[0].limitations, /does not confirm a swap/);
    // reverse: EURC out, USDC in for another wallet
    await ingest(h.store, [rawLog({ emitter: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", from: D, to: E, value: 150000n * U6, block: 102, tx: 3 }), big({ from: B, to: D, block: 103, tx: 4 })]);
    pc = (await rules(h)).filter((s) => s.rule === "paired_cross_asset_activity");
    assert.equal(pc.length, 2, "EURC out / USDC in is detected the same way");
    // different wallets: no pairing
    await ingest(h.store, [big({ from: addr(0x91), to: addr(0x92), block: 104, tx: 5 }), rawLog({ emitter: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", from: addr(0x93), to: addr(0x94), value: 150000n * U6, block: 105, tx: 6 })]);
    assert.equal((await rules(h)).filter((s) => s.rule === "paired_cross_asset_activity").length, 2, "unrelated wallets are not paired");
  } finally { await h.cleanup(); }
});

test("first-seen receiver is suppressed until coverage is older than 24 hours and never claims the wallet is new", async () => {
  const { h } = await setup();
  try {
    await h.store.setMeta("coverage_started_at", NOW - 3600);
    await ingest(h.store, [big({ from: A, to: B, block: 100, tx: 1 })]);
    assert.equal((await rules(h)).filter((s) => s.rule === "first_seen_receiver").length, 0, "coverage too young: false-positive control");
    await h.store.setMeta("coverage_started_at", NOW - 3 * 86400);
    await ingest(h.store, [big({ from: A, to: C, block: 101, tx: 2 })]);
    const fs = (await rules(h)).filter((s) => s.rule === "first_seen_receiver");
    assert.equal(fs.length, 1);
    assert.match(fs[0].summary, /no earlier activity in Lensora's indexed coverage/);
    assert.match(fs[0].limitations, /does not mean the wallet is new/);
    await ingest(h.store, [big({ from: A, to: C, block: 102, tx: 3 })]);
    assert.equal((await rules(h)).filter((s) => s.rule === "first_seen_receiver").length, 1, "a wallet with prior activity is not first-seen");
  } finally { await h.cleanup(); }
});

test("evaluation per handler call is bounded, and nothing beyond the bound is dropped", async () => {
  const { h, eng } = await setup();
  try {
    const calls = [];
    const original = eng.onFinalized.bind(eng);
    eng.onFinalized = async (rows) => { calls.push(rows.length); return original(rows); };
    const logs = Array.from({ length: 230 }, (_, i) => big({ from: A, to: addr(0x7000 + i), block: 100, index: i, tx: 1000 + i }));
    await ingest(h.store, logs);
    await h.store.consumers.run({ force: true });
    assert.ok(calls.length >= 2 && calls.every((n) => n <= 200), `each call is bounded: ${calls.join(",")}`);
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_signals WHERE rule = 'large_transfer_observed'")).n, 230, "all 230 transfers were evaluated (the old engine silently dropped 30)");
    assert.ok(eng.stats.created > 0);
  } finally { await h.cleanup(); }
});

test("signals API: v2 methodology, pagination, legacy signals are kept but marked", async () => {
  const { h } = await setup();
  try {
    assert.match((await h.get("/signals")).body.meta.note, /never generated without evidence/);
    for (let i = 0; i < 3; i++) await ingest(h.store, [big({ from: A, to: addr(0x40 + i), block: 100 + i, tx: 10 + i })], NOW + i * 10);
    const p1 = await h.get("/signals?limit=2");
    assert.equal(p1.body.data.length, 2);
    assert.ok(p1.body.page.hasMore);
    assert.ok(p1.body.data.every((s) => s.methodology === "v2" && Array.isArray(s.limitations) && s.limitations.length));
    const p2 = await h.get(`/signals?limit=2&cursor=${encodeURIComponent(p1.body.page.nextCursor)}`);
    assert.equal(new Set([...p1.body.data, ...p2.body.data].map((s) => s.id)).size, p1.body.data.length + p2.body.data.length, "no overlap");
    const withLegacy = await h.get("/signals?include_legacy=1");
    assert.equal(withLegacy.body.legacy.length, 1, "history is preserved");
    assert.equal(withLegacy.body.legacy[0].methodology, "legacy_v1");
    assert.match(withLegacy.body.legacy[0].note, /not evidence of buying, coordination or conversion/);
    assert.equal((await h.get("/signals?limit=0")).status, 400);
    assert.equal((await h.get("/signals?cursor=garbage")).status, 400);
  } finally { await h.cleanup(); }
});
