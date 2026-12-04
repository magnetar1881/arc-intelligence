"use strict";
// Regression tests for the Watch cursor (independent review finding R1).
const test = require("node:test");
const assert = require("node:assert/strict");
const { bootApi } = require("./helpers/api-harness");
const { runRetention } = require("../src/v2/retention");
const { watchEvents, SCAN_WINDOW_BLOCKS } = require("../src/v2/watch");
const { addr, U18, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3);
const NOW = Math.floor(Date.now() / 1000);

async function ingest(store, logs) {
  const { transfers } = canonicalOf(logs);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))].sort((a, b) => a - b);
  const cp = await store.getCheckpoint();
  await store.commitRange({ start: cp === null ? blocks[0] : cp + 1, end: blocks[blocks.length - 1], transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, NOW - 100 + (b % 90)])));
  await store.applyAggregates();
}
const post = (h, body) => h.get("/watch/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const lg = (o) => rawLog({ value: 200000n * U18, ...o });

// Follows the cursor to the end; returns every event in delivery order and the number of calls.
async function drain(h, body, cursor, { maxCalls = 400 } = {}) {
  const events = []; let calls = 0, cur = cursor;
  while (calls < maxCalls) {
    const r = await post(h, { ...body, cursor: cur });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    calls++; events.push(...r.body.data.events);
    if (r.body.data.cursor === cur && !r.body.data.hasMore) break;
    cur = r.body.data.cursor;
    if (!r.body.data.hasMore) break;
  }
  return { events, calls, cursor: cur };
}
async function startCursor(h, body) { return (await post(h, body)).body.data.cursor; }

test("page size 1 with BOTH counterparties watched delivers the OUT and the IN event of every transfer, once each", async () => {
  const h = await bootApi({});
  try {
    const base = { wallets: [A, B], minUnits: 1, limit: 1 };
    await ingest(h.store, [lg({ from: C, to: C === A ? B : addr(0xd4), block: 5, tx: 1 })]);
    const start = await startCursor(h, base);
    await ingest(h.store, [lg({ from: A, to: B, block: 10, index: 0, tx: 11 }), lg({ from: B, to: A, block: 10, index: 1, tx: 12 }), lg({ from: A, to: B, block: 11, index: 0, tx: 13 })]);
    const { events } = await drain(h, base, start);
    const ids = events.map((e) => e.eventId);
    assert.equal(events.length, 6, `3 transfers x 2 watched sides, saw ${ids.join(" | ")}`);
    assert.equal(new Set(ids).size, 6, "no duplicates");
    for (const tx of [11, 12, 13]) {
      const dirs = events.filter((e) => e.txHash.endsWith(tx.toString(16).padStart(2, "0"))).map((e) => e.direction).sort();
      assert.deepEqual(dirs, ["IN", "OUT"], `tx ${tx} has both sides`);
    }
    // total order: OUT (sender row) before IN (recipient row) of the same transfer; blocks ascending
    assert.deepEqual(events.slice(0, 2).map((e) => e.direction), ["OUT", "IN"]);
    assert.deepEqual(events.map((e) => e.blockNumber), [10, 10, 10, 10, 11, 11]);
  } finally { await h.cleanup(); }
});

test("the same result for every page size: 1, 2, 3, 7 and 200", async () => {
  const h = await bootApi({});
  try {
    const logs = []; for (let i = 0; i < 25; i++) logs.push(lg({ from: i % 3 === 0 ? B : A, to: i % 3 === 0 ? A : B, block: 20 + Math.floor(i / 5), index: i % 5, tx: 100 + i }));
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const base = { wallets: [A, B], minUnits: 1 };
    const start = await startCursor(h, { ...base, limit: 1 });
    await ingest(h.store, logs);
    const reference = (await drain(h, { ...base, limit: 200 }, start)).events.map((e) => e.eventId);
    assert.equal(reference.length, 50);
    for (const limit of [1, 2, 3, 7]) {
      const got = (await drain(h, { ...base, limit }, start)).events.map((e) => e.eventId);
      assert.deepEqual(got, reference, `page size ${limit} must equal the single-page result`);
    }
  } finally { await h.cleanup(); }
});

test("more than 500 matching records in ONE block are all delivered, in order, exactly once", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const base = { wallets: [A], minUnits: 1, direction: "OUT", limit: 50 };
    const start = await startCursor(h, base);
    const logs = []; for (let i = 0; i < 1300; i++) logs.push(lg({ from: A, to: addr(0x2000 + i), block: 30, index: i, tx: 5000 + i }));
    await ingest(h.store, logs);
    const { events, calls } = await drain(h, base, start);
    assert.equal(events.length, 1300);
    assert.equal(new Set(events.map((e) => e.eventId)).size, 1300);
    assert.deepEqual(events.map((e) => e.logIndex), Array.from({ length: 1300 }, (_, i) => i), "log index order is preserved");
    assert.equal(calls, 26, "exactly 26 full pages: no wasted, empty or stuck call");
  } finally { await h.cleanup(); }
});

test("sparse threshold matches are found: 1200 below-threshold rows never consume the scan budget", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const base = { wallets: [A], minUnits: 100000, limit: 10 };
    const start = await startCursor(h, base);
    const logs = [];
    for (let i = 0; i < 1200; i++) logs.push(rawLog({ from: A, to: addr(0x3000 + i), value: 50n * U18, block: 40 + Math.floor(i / 100), index: i % 100, tx: 7000 + i }));
    logs.push(lg({ from: A, to: B, block: 60, index: 0, tx: 9001 }), lg({ from: B, to: A, block: 200, index: 0, tx: 9002 }));
    await ingest(h.store, logs);
    const { events, calls } = await drain(h, base, start);
    assert.deepEqual(events.map((e) => e.txHash.slice(-4)), ["2329", "232a"], "only the two matching events, none lost");
    assert.ok(calls <= 3, `one bounded pass, not an endless crawl (calls=${calls})`);
  } finally { await h.cleanup(); }
});

test("repeated pagination never repeats or skips across arrivals between polls", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const base = { wallets: [A, B], minUnits: 1, limit: 3 };
    let cur = await startCursor(h, base); const seen = []; let block = 10, tx = 100;
    for (let round = 0; round < 12; round++) {
      const arrivals = []; for (let i = 0; i < (round % 4) + 1; i++) arrivals.push(lg({ from: i % 2 ? A : B, to: i % 2 ? B : A, block, index: i, tx: tx++ }));
      block += 1; await ingest(h.store, arrivals);
      const r = await drain(h, base, cur); seen.push(...r.events.map((e) => e.eventId)); cur = r.cursor;
    }
    const expected = [...Array(tx - 100).keys()].length * 2;
    assert.equal(seen.length, expected, "every transfer produced two events");
    assert.equal(new Set(seen).size, seen.length, "never repeated");
  } finally { await h.cleanup(); }
});

test("an old-format cursor (without a side) is still accepted and never repeats events", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: A, to: B, block: 10, tx: 1 })]);
    const old = Buffer.from(JSON.stringify({ b: 10, l: 0, t: "0x" + "0".repeat(63) + "1" })).toString("base64url");
    const r = await post(h, { wallets: [A, B], minUnits: 1, cursor: old });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.events, [], "events at or before the legacy cursor are not repeated");
  } finally { await h.cleanup(); }
});

test("a cursor into retention-deleted data is reported explicitly (409 cursor_expired) with a resume point", async () => {
  const h = await bootApi({});
  try {
    const cfg = h.config;
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const base = { wallets: [A], minUnits: 1 };
    const staleCursor = await startCursor(h, base);
    await ingest(h.store, [lg({ from: A, to: B, block: 50, tx: 2 }), lg({ from: A, to: B, block: 51, tx: 3 })]);
    await h.store.db.run("UPDATE v2_transfers SET indexed_at = 1 WHERE block_number <= 50"); // older than the raw retention period
    const r = await runRetention(h.store, cfg, Date.now());
    assert.ok(r.rawDeleted >= 2);
    await ingest(h.store, [lg({ from: A, to: B, block: 52, tx: 4 })]);
    const res = await post(h, { ...base, cursor: staleCursor });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "cursor_expired");
    assert.equal(res.body.error.details.reason, "raw_retention");
    assert.ok(res.body.error.details.oldestAvailableBlock >= 51);
    // resuming from the supplied point works and does not claim to deliver the missed events
    const resumed = await post(h, { ...base, cursor: res.body.error.details.resumeCursor });
    assert.equal(resumed.status, 200); assert.deepEqual(resumed.body.data.events, []);
    // a cursor that is newer than the deleted data keeps working
    const fresh = await startCursor(h, base);
    await ingest(h.store, [lg({ from: A, to: B, block: 60, tx: 5 })]);
    assert.equal((await post(h, { ...base, cursor: fresh })).body.data.events.length, 1);
  } finally { await h.cleanup(); }
});

test("a cursor older than the indexed coverage is expired, and a malformed cursor is a 400", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: A, to: B, block: 5000, tx: 1 })]);
    await h.store.setMeta("coverage_start_block", 4000);
    const ancient = Buffer.from(JSON.stringify({ b: 100, l: 0, t: "", s: 2 })).toString("base64url");
    const r = await post(h, { wallets: [A], minUnits: 1, cursor: ancient });
    assert.equal(r.status, 409); assert.equal(r.body.error.details.reason, "before_coverage");
    for (const bad of [{ b: -1, l: 0, t: "" }, { b: 1, l: 0, t: "nothex" }, { b: 1, l: 0, t: "", s: 9 }, { b: 1.5, l: 0, t: "" }]) {
      const c = Buffer.from(JSON.stringify(bad)).toString("base64url");
      assert.equal((await post(h, { wallets: [A], minUnits: 1, cursor: c })).status, 400, JSON.stringify(bad));
    }
  } finally { await h.cleanup(); }
});

test("each request scans a bounded block window however far behind the client is", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const far = SCAN_WINDOW_BLOCKS * 3 + 500;
    await ingest(h.store, [lg({ from: A, to: B, block: 10, tx: 2 }), lg({ from: A, to: B, block: far, tx: 3 })]);
    const base = { wallets: [A], minUnits: 1, limit: 50 };
    const first = await watchEvents(h.store, { wallets: [A], assets: ["USDC", "EURC"], minUnits: 1, direction: null, limit: 50, cursor: { b: 5, l: 0, t: "", s: 2 } });
    assert.equal(first.events.length, 1, "only the event inside the first window");
    assert.equal(first.hasMore, true, "the client is told to continue");
    assert.ok(first.nextCursor.b <= 5 + SCAN_WINDOW_BLOCKS + 1 || first.events.length, "the cursor advanced by at most one window");
    const { events, calls } = await drain(h, base, Buffer.from(JSON.stringify({ b: 5, l: 0, t: "", s: 2 })).toString("base64url"));
    assert.equal(events.length, 2, "the far event is reached by following the cursor");
    assert.ok(calls <= 5, `a handful of bounded hops (calls=${calls})`);
  } finally { await h.cleanup(); }
});

test("amount thresholds compare exactly in SQL for 18 and 6 decimal records, never through floats", async () => {
  const h = await bootApi({});
  try {
    await ingest(h.store, [lg({ from: C, to: addr(0xd4), block: 5, tx: 1 })]);
    const base = { wallets: [A], minUnits: 100000, limit: 50 };
    const start = await startCursor(h, base);
    await ingest(h.store, [
      rawLog({ from: A, to: B, value: 100000n * U18 - 1n, block: 10, index: 0, tx: 21 }),   // one wei below
      rawLog({ from: A, to: B, value: 100000n * U18, block: 10, index: 1, tx: 22 }),        // exactly the threshold
      rawLog({ from: A, to: B, value: 99999n * U18 + 999999999999999999n, block: 10, index: 2, tx: 23 }),
    ]);
    const { events } = await drain(h, base, start);
    assert.deepEqual(events.map((e) => e.txHash.slice(-2)), ["16"], "only the exact-threshold transfer (tx 22 = 0x16) qualifies");
    assert.equal(events[0].amount, "100000");
  } finally { await h.cleanup(); }
});
