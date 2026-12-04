"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { bootApi } = require("./helpers/api-harness");
const { importIncidents } = require("../src/v2/security/incidents");
const { Sentinel } = require("../src/v2/security/sentinel");
const SCAN_CAP = 500; // the scan budget of the previous design; the scenario below must keep working far beyond it
const { addr, U18, U6, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const W = addr(0xaa01), X = addr(0xbb02), Y = addr(0xcc03);
const NOW = Math.floor(Date.now() / 1000);

async function ingest(store, logs) {
  const { transfers } = canonicalOf(logs);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))].sort((a, b) => a - b);
  await store.commitRange({ start: blocks[0], end: blocks[blocks.length - 1], transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, NOW - 100 + (b % 90)])));
  await store.applyAggregates();
}
const post = (h, body) => h.get("/watch/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const base = { wallets: [W], minUnits: 100000 };

test("the first call returns a position, not history; later calls return only newer events", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [rawLog({ from: W, to: X, value: 200000n * U18, block: 100, tx: 1 })]);
    const first = await post(h, base);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.data.events, []);
    assert.ok(first.body.data.cursor);
    await ingest(h.store, [rawLog({ from: W, to: X, value: 300000n * U18, block: 101, tx: 2 })]);
    const next = await post(h, { ...base, cursor: first.body.data.cursor });
    assert.equal(next.body.data.events.length, 1);
    assert.equal(next.body.data.events[0].amount, "300000");
    const again = await post(h, { ...base, cursor: next.body.data.cursor });
    assert.equal(again.body.data.events.length, 0, "nothing is delivered twice");
  } finally { await h.cleanup(); }
});

test("more than 20 events between polls are all delivered, in order, exactly once", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [rawLog({ from: Y, to: X, value: 1n * U18, block: 100, tx: 1 })]);
    let cur = (await post(h, base)).body.data.cursor;
    const logs = Array.from({ length: 57 }, (_, i) => rawLog({ from: W, to: X, value: BigInt(100000 + i) * U18, block: 101 + Math.floor(i / 5), index: i % 5, tx: 100 + i }));
    await ingest(h.store, logs);
    const got = [];
    for (let i = 0; i < 10; i++) {
      const r = await post(h, { ...base, cursor: cur, limit: 20 });
      got.push(...r.body.data.events);
      cur = r.body.data.cursor;
      if (!r.body.data.hasMore) break;
    }
    assert.equal(got.length, 57, "none lost beyond the latest 20");
    assert.equal(new Set(got.map((e) => e.eventId)).size, 57, "none duplicated");
    const amounts = got.map((e) => Number(e.amount));
    assert.deepEqual(amounts, [...amounts].sort((a, b) => a - b), "chronological");
  } finally { await h.cleanup(); }
});

test("IN and OUT of the same transaction are distinct events when both wallets are watched", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [rawLog({ from: Y, to: X, value: 1n * U18, block: 100, tx: 1 })]);
    const cur = (await post(h, { wallets: [W, X] })).body.data.cursor;
    await ingest(h.store, [rawLog({ from: W, to: X, value: 250000n * U18, block: 101, tx: 2 })]);
    const r = await post(h, { wallets: [W, X], cursor: cur });
    const ev = r.body.data.events;
    assert.equal(ev.length, 2, "one OUT for W and one IN for X");
    assert.deepEqual(ev.map((e) => e.direction).sort(), ["IN", "OUT"]);
    assert.equal(new Set(ev.map((e) => e.eventId)).size, 2, "eventId includes direction and wallet, not just txHash");
    assert.equal(new Set(ev.map((e) => e.txHash)).size, 1);
    const onlyIn = await post(h, { wallets: [W, X], cursor: cur, direction: "IN" });
    assert.equal(onlyIn.body.data.events.length, 1);
  } finally { await h.cleanup(); }
});

test("personal thresholds and assets are independent of the public 100,000 whale threshold", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [rawLog({ from: Y, to: X, value: 1n * U18, block: 100, tx: 1 })]);
    const cur = (await post(h, base)).body.data.cursor;
    await ingest(h.store, [rawLog({ from: W, to: X, value: 5000n * U18, block: 101, tx: 2 }), rawLog({ emitter: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", from: W, to: X, value: 7000n * U6, block: 101, index: 1, tx: 3 })]);
    assert.equal((await post(h, { ...base, cursor: cur })).body.data.events.length, 0, "default threshold 100,000 is preserved");
    const low = await post(h, { wallets: [W], minUnits: 1000, cursor: cur });
    assert.equal(low.body.data.events.length, 2);
    const eurc = await post(h, { wallets: [W], minUnits: 1000, assets: ["EURC"], cursor: cur });
    assert.deepEqual(eurc.body.data.events.map((e) => e.asset), ["EURC"]);
    assert.equal(eurc.body.data.events[0].amount, "7000", "exact amount at asset scale");
  } finally { await h.cleanup(); }
});

test("a hot wallet with many sub-threshold transfers cannot stall the cursor", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [rawLog({ from: Y, to: X, value: 1n * U18, block: 100, tx: 1 })]);
    let cur = (await post(h, base)).body.data.cursor;
    const small = Array.from({ length: SCAN_CAP + 100 }, (_, i) => rawLog({ from: W, to: X, value: 1n * U18, block: 101 + Math.floor(i / 50), index: i % 50, tx: 2000 + i }));
    await ingest(h.store, small);
    await ingest(h.store, [rawLog({ from: W, to: X, value: 500000n * U18, block: 101 + Math.ceil((SCAN_CAP + 100) / 50), tx: 9999 })]);
    let found = null, polls = 0;
    while (!found && polls < 6) {
      const r = await post(h, { ...base, cursor: cur });
      polls++;
      if (r.body.data.events.length) found = r.body.data.events[0];
      assert.notEqual(r.body.data.cursor, cur, "the cursor always advances while rows are pending");
      cur = r.body.data.cursor;
    }
    assert.ok(found && found.amount === "500000", `found after ${polls} polls`);
  } finally { await h.cleanup(); }
});

test("sinceMinutes returns a bounded recent window; validation rejects abuse", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [rawLog({ from: W, to: X, value: 200000n * U18, block: 100, tx: 1 })]);
    const r = await post(h, { ...base, sinceMinutes: 60 });
    assert.equal(r.body.data.events.length, 1);
    assert.equal((await post(h, { ...base, sinceMinutes: 99999 })).status, 400);
    assert.equal((await post(h, { wallets: Array.from({ length: 21 }, (_, i) => addr(i + 1)) })).status, 400, "max 20 watched wallets");
    assert.equal((await post(h, { wallets: ["0x123"] })).status, 400);
    assert.equal((await post(h, { wallets: [W], extra: 1 })).status, 400);
    assert.equal((await post(h, { wallets: [W], cursor: "garbage" })).status, 400);
    assert.equal((await post(h, {})).status, 400);
    assert.equal((await post(h, { wallets: [W], assets: ["ETH"] })).status, 400);
    const get = await h.get("/watch/events");
    assert.equal(get.status, 404, "wallets never travel in a query string");
  } finally { await h.cleanup(); }
});

test("verified security events for watched wallets are returned when Sentinel is enabled", async () => {
  const h = await bootApi({ env: { SENTINEL_ENABLED: "true" } });
  try {
    const s = new Sentinel({ store: h.store, cfg: h.config, log: { error() {} } });
    await s.init();
    await importIncidents(h.store, [{ id: "TEST-INC-9", sourceUrl: "https://example.org/r", chainId: 5042, title: "Synthetic", classification: "exploit", confidence: "confirmed", status: "verified", verifiedAt: "2026-11-01T00:00:00Z", addresses: [{ address: W, role: "exploiter" }] }], "manual-verified");
    await s.refresh(); s.attach();
    await ingest(h.store, [rawLog({ from: W, to: X, value: 1n * U18, block: 100, tx: 1 })]);
    const r = await post(h, { wallets: [W], includeSecurity: true, sinceMinutes: 60 });
    assert.equal(r.body.data.security.enabled, true);
    assert.equal(r.body.data.security.events.length, 1);
    assert.equal(r.body.data.security.events[0].severity, "Critical");
    assert.equal((await post(h, { wallets: [Y], includeSecurity: true, sinceMinutes: 60 })).body.data.security.events.length, 0);
  } finally { await h.cleanup(); }
});
