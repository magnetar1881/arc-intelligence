"use strict";
// /api/whales (adaptive mode): one row per transfer, the sender side, the limit honoured. /api/v2/whales and Whale Radar keep both sides.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Store } = require("../src/v2/store");
const { Db } = require("../src/v2/sqlite");
const { whaleFeed } = require("../src/v2/queries-whales");
const { compatWhales } = require("../src/v2/compat");
const T = require("../src/v2/transfer-core");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const NOW = Math.floor(Date.now() / 1000);
async function open(extra) {
  const t = tmpDir("lensora-compat-");
  const store = await Store.open(path.join(t.dir, "v2.db"), { whaleThresholdUnits: 100000 });
  let block = 100;
  const api = {
    t, store,
    // one transfer per block; `logs` may hold several transfers of one transaction; ts null = block timestamp not resolved yet
    async put(logs, ts) {
      const b = block++;
      const { transfers } = canonicalOf(logs.map((l) => ({ ...l, blockNumber: "0x" + b.toString(16) })));
      await store.commitRange({ start: b, end: b, transfers });
      if (ts !== null) await store.setBlockTimestamps(new Map([[b, ts]]));
    },
    close: async () => { await store.close(); t.cleanup(); },
  };
  return api;
}
const transfer = (i, value = BigInt(100000 + i) * U18, o = {}) => rawLog({ from: addr(1000 + i), to: addr(2000 + i), value, block: 100, index: 0, tx: i, ...o });

test("one row per transfer: the sender side (WHALE_OUT), newest first, never the recipient's row of the same transfer", async () => {
  const s = await open();
  try {
    for (let i = 1; i <= 12; i++) await s.put([transfer(i)], NOW - (13 - i) * 10);
    const rows = await compatWhales(s.store, null, 20);
    assert.equal(rows.length, 12, "12 transfers, 12 rows (not 24)");
    assert.ok(rows.every((r) => r.type === "WHALE_OUT"), "only the sender side");
    assert.deepEqual(rows.map((r) => r.wallet), Array.from({ length: 12 }, (_, k) => addr(1000 + 12 - k)), "the wallet is the sender, newest transfer first");
    assert.equal(new Set(rows.map((r) => r.txHash)).size, 12, "no transaction twice");
    assert.deepEqual(Object.keys(rows[0]).slice(0, 8), ["txHash", "wallet", "token", "amount", "type", "timestamp", "source", "direction"], "the row shape pages already read");
    assert.equal(rows[0].coverage, "adaptive"); assert.match(rows[0].timestamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  } finally { await s.close(); }
});

test("the limit is honoured: exactly `limit` rows when there is enough data, however many sides each transfer has", async () => {
  const s = await open();
  try {
    for (let i = 1; i <= 130; i++) await s.put([transfer(i)], NOW - (131 - i));
    assert.equal((await compatWhales(s.store, null, 100)).length, 100, "the home page and /whales ask up to 100");
    assert.equal((await compatWhales(s.store, null, 30)).length, 30, "30 transfers, not 15");
    assert.equal((await compatWhales(s.store, null, 5)).length, 5);
    assert.equal((await compatWhales(s.store, null, 500)).length, 130, "more asked than exists: all of it, once each");
    const all = await compatWhales(s.store, null, 500);
    assert.equal(new Set(all.map((r) => r.txHash)).size, 130);
  } finally { await s.close(); }
});

test("a transaction with several transfers keeps one row per transfer (each with its own sender and amount); mint is never listed; EURC works", async () => {
  const s = await open();
  try {
    await s.put([rawLog({ from: addr(11), to: addr(12), value: 600000n * U18, block: 100, index: 0, tx: 500 }), rawLog({ from: addr(12), to: addr(13), value: 900000n * U18, block: 100, index: 1, tx: 500 })], NOW - 50);
    await s.put([rawLog({ from: T.ZERO, to: addr(14), value: 5000000n * U18, block: 100, index: 0, tx: 501 })], NOW - 40); // a mint
    await s.put([rawLog({ emitter: T.EURC, from: addr(15), to: addr(16), value: 250000n * U6, block: 100, index: 0, tx: 502 })], NOW - 30);
    const rows = await compatWhales(s.store, null, 20);
    assert.deepEqual(rows.map((r) => [r.token, r.amount, r.type, r.wallet]), [["EURC", 250000, "WHALE_OUT", addr(15)], ["USDC", 900000, "WHALE_OUT", addr(12)], ["USDC", 600000, "WHALE_OUT", addr(11)]]);
    assert.equal(rows.filter((r) => r.txHash === rows[1].txHash).length, 2, "the two transfers of the transaction are two rows");
    assert.ok(!rows.some((r) => r.amount === 5000000), "a mint is not a whale transfer");
  } finally { await s.close(); }
});

test("transfers still waiting for a block timestamp are not listed and do not eat into the limit", async () => {
  const s = await open();
  try {
    for (let i = 1; i <= 8; i++) await s.put([transfer(i)], NOW - (20 - i));
    for (let i = 9; i <= 11; i++) await s.put([transfer(i)], null); // the three newest are still unresolved
    const rows = await compatWhales(s.store, null, 6);
    assert.equal(rows.length, 6, "six rows, taken from the resolved transfers behind the three new ones");
    assert.deepEqual(rows.map((r) => r.wallet), [8, 7, 6, 5, 4, 3].map((i) => addr(1000 + i)));
  } finally { await s.close(); }
});

test("/api/v2/whales and Whale Radar are unchanged: both wallet sides of every transfer", async () => {
  const s = await open();
  try {
    for (let i = 1; i <= 6; i++) await s.put([transfer(i)], NOW - (10 - i));
    const feed = await whaleFeed(s.store, { limit: 10, cursor: null, asset: null, direction: null, includeMintBurn: false, wallet: null });
    assert.equal(feed.data.length, 12, "6 transfers, 12 rows");
    for (let i = 1; i <= 6; i++) assert.deepEqual(feed.data.filter((r) => r.txHash === feed.data.find((x) => x.wallet === addr(1000 + i)).txHash).map((r) => r.direction).sort(), ["IN", "OUT"]);
    const outOnly = await whaleFeed(s.store, { limit: 10, cursor: null, asset: null, direction: "IN", includeMintBurn: false, wallet: null });
    assert.equal(outOnly.data.length, 6, "the direction filter still works on the V2 feed");
  } finally { await s.close(); }
});

test("the legacy tail keeps the original rule: one row per txHash, the largest amount, the sender side on a tie", async () => {
  const s = await open();
  const t = tmpDir("lensora-compat-legacy-");
  const legacy = await Db.open(path.join(t.dir, "legacy.db"));
  try {
    await legacy.run("CREATE TABLE whales (id INTEGER PRIMARY KEY AUTOINCREMENT, txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, source TEXT, direction TEXT, timestamp DATETIME, UNIQUE(txHash, wallet))");
    const ins = (tx, wallet, type, amount, ts, token = "USDC") => legacy.run("INSERT INTO whales (txHash, wallet, token, amount, type, timestamp) VALUES (?,?,?,?,?,?)", [tx, wallet, token, amount, type, ts]);
    const day = (n) => new Date((NOW - n * 86400) * 1000).toISOString().slice(0, 19).replace("T", " ");
    await ins("0xaa", "0xin1", "WHALE_IN", 3000000, day(4)); await ins("0xaa", "0xout1", "WHALE_OUT", 3000000, day(4)); // tie, the IN row was stored first
    await ins("0xbb", "0xout2", "WHALE_OUT", 2000000, day(5)); await ins("0xbb", "0xin2", "WHALE_IN", 2000001, day(5)); // the larger one wins
    await ins("0xcc", "0xin3", "WHALE_IN", 700000, day(6));                                                              // only one side was ever stored
    await s.put([transfer(1)], NOW - 10); await s.put([transfer(2)], NOW - 5);
    const rows = await compatWhales(s.store, legacy, 10);
    assert.deepEqual(rows.map((r) => r.coverage), ["adaptive", "adaptive", "legacy_partial", "legacy_partial", "legacy_partial"], "the adaptive history first, the legacy rows after it");
    const tail = rows.slice(2);
    assert.deepEqual(tail.map((r) => [r.txHash, r.type, r.wallet, r.amount]), [["0xaa", "WHALE_OUT", "0xout1", 3000000], ["0xbb", "WHALE_IN", "0xin2", 2000001], ["0xcc", "WHALE_IN", "0xin3", 700000]]);
    assert.equal(new Set(rows.map((r) => r.txHash)).size, rows.length, "every transaction once");
    assert.equal((await compatWhales(s.store, legacy, 3)).length, 3, "the limit is exact across the adaptive rows and the legacy tail");
  } finally { await legacy.close(); await s.close(); t.cleanup(); }
});
