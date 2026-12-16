"use strict";
// Home page statistics: the 24-hour USDC/EURC numbers come from the canonical V2 transfers, never from the legacy whale table,
// and a number that is not known is shown as unavailable, never as a zero.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const http = require("http");
const sqlite3 = require("sqlite3");
const express = require("express");

const { Store } = require("../src/v2/store");
const T = require("../src/v2/transfer-core");
const { loadConfig } = require("../src/v2/config");
const { formatUnits } = require("../src/v2/amounts");
const home = require("../src/v2/home-stats");
const { registerHomeRoutes } = require("../src/dashboard/home-routes");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2);
const NOW_MS = Date.now(), NOW = Math.floor(NOW_MS / 1000), H = 3600;

async function open() {
  const d = tmpDir("lensora-home-"); const store = await Store.open(path.join(d.dir, "v2.db"), { whaleThresholdUnits: 100000 });
  const st = { d, store, block: 100, tx: 1 };
  st.put = async (logs, ts) => { // one block per call, contiguous, with its chain timestamp
    const b = st.block++;
    const { transfers } = canonicalOf(logs.map((l) => ({ ...l, blockNumber: "0x" + b.toString(16) })));
    await store.commitRange({ start: b, end: b, transfers });
    await store.setBlockTimestamps(new Map([[b, ts]]));
    return b;
  };
  st.usdc = (value, ts, extra = {}) => st.put([rawLog({ from: A, to: B, value, tx: st.tx++, index: 0, ...extra })], ts);
  st.eurc = (value, ts) => st.put([rawLog({ emitter: T.EURC, from: A, to: B, value, tx: st.tx++ })], ts);
  st.finish = async ({ startedHoursAgo = 48, status = "healthy" } = {}) => {
    await store.applyAggregates();
    await store.setMeta("coverage_started_at", String(NOW - startedHoursAgo * H));
    const last = Number(await store.getMeta("last_committed_block"));
    st.runtime = { mode: "adaptive", config: loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true" }), readStore: async () => store, scanner: { snapshot: () => ({ status, head: last, lastSuccessAt: Date.now(), failStreak: 0 }) } };
    home._cache.invalidate("");
    return st;
  };
  st.close = async () => { await store.close(); d.cleanup(); };
  return st;
}

test("24h figures: canonical rows only (no double count), exact amounts, each row's own decimals, window respected, mint and burn left out", async () => {
  const s = await open();
  try {
    const wei = 1n, big = 123456789012n * U18 + 123456789012345678n;
    await s.put([rawLog({ from: A, to: B, value: 1000n * U18 + 5n * U18 / 10n, tx: 501, index: 0 }), rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 1000n * U6 + 500000n, tx: 501, index: 1 })], NOW - H); // native + its ERC-20 twin: one transfer
    await s.put([rawLog({ emitter: T.USDC_ERC20, from: A, to: B, value: 250n * U6 + 250000n, tx: 502 })], NOW - 2 * H); // ERC-20 only, 6 decimals: scaled, not lost
    await s.eurc(80n * U6 + 123456n, NOW - 3 * H);
    await s.usdc(2000000n * U18, NOW - 4 * H); // whale-sized
    await s.usdc(wei, NOW - 1800); // one wei: exactness
    await s.usdc(big, NOW - 5 * H);
    await s.usdc(999999n * U18, NOW - 25 * H); // older than the window
    await s.put([rawLog({ from: T.ZERO, to: B, value: 5000000n * U18, tx: 90 })], NOW - H); // mint
    await s.put([rawLog({ from: A, to: T.ZERO, value: 7000000n * U18, tx: 91 })], NOW - H); // burn
    await s.finish();
    const snap = await home.homeSnapshot(s.runtime, NOW_MS);
    assert.equal(snap.status, "ok", snap.reason);
    assert.equal(snap.assets.USDC.transfers, 5); // 1 (twin counted once) + 1 + whale + one wei + big
    const expected = 1000n * U18 + 5n * U18 / 10n + 250n * U18 + 250000n * 10n ** 12n + 2000000n * U18 + wei + big;
    assert.equal(snap.assets.USDC.volumeRaw, expected.toString());
    assert.equal(snap.assets.USDC.volume, formatUnits(expected, 18)); // exact, not a float
    assert.equal(snap.assets.EURC.transfers, 1);
    assert.equal(snap.assets.EURC.volume, "80.123456");
    const rows = (await s.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE kind='TRANSFER' AND asset='USDC' AND block_timestamp >= ?", [NOW - 86400])).n;
    assert.equal(snap.assets.USDC.transfers, rows, "the figure is exactly the number of canonical rows in the window");
    const hero = home.stableHero(snap);
    assert.equal(hero.usdc_txs, 5); assert.equal(hero.eurc_txs, 1); assert.equal(typeof hero.usdc_vol, "number");
    assert.match(hero.last_seen, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/); // the form the old client parses
  } finally { await s.close(); }
});

test("the window edge is inclusive, a transfer one second older is out; both assets are separate", async () => {
  const s = await open();
  try {
    await s.usdc(10n * U18, NOW - 86400); await s.usdc(99n * U18, NOW - 86401); await s.eurc(4n * U6, NOW - 10);
    await s.finish();
    const snap = await home.homeSnapshot(s.runtime, NOW_MS);
    assert.equal(snap.assets.USDC.transfers, 1); assert.equal(snap.assets.USDC.volume, "10");
    assert.equal(snap.assets.EURC.transfers, 1); assert.equal(snap.assets.EURC.volume, "4");
  } finally { await s.close(); }
});

test("'Last indexed' is the V2 indexing time (v2_transfers.indexed_at), not the time of a legacy whale", async () => {
  const s = await open();
  try {
    await s.usdc(5n * U18, NOW - 100); await s.usdc(6n * U18, NOW - 50);
    await s.store.db.run("UPDATE v2_transfers SET indexed_at = ?", [1700000000000]);
    await s.store.db.run("UPDATE v2_transfers SET indexed_at = ? WHERE block_number = (SELECT MAX(block_number) FROM v2_transfers)", [NOW_MS - 45000]);
    await s.finish();
    const snap = await home.homeSnapshot(s.runtime, NOW_MS);
    assert.equal(snap.lastIndexedAt, new Date(NOW_MS - 45000).toISOString());
    assert.equal(home.stableHero(snap).last_indexed_at, new Date(NOW_MS - 45000).toISOString());
  } finally { await s.close(); }
});

test("the 24h sums are cached, but 'Last indexed' is read fresh on every request", async () => {
  const s = await open();
  try {
    await s.usdc(5n * U18, NOW - 100); await s.finish();
    const first = await home.homeSnapshot(s.runtime, NOW_MS);
    await s.usdc(7n * U18, NOW - 50); // new transfer inside the cache window
    await s.store.db.run("UPDATE v2_transfers SET indexed_at = ? WHERE block_number = (SELECT MAX(block_number) FROM v2_transfers)", [NOW_MS + 1234]);
    const second = await home.homeSnapshot(s.runtime, NOW_MS);
    assert.equal(second.assets.USDC.transfers, first.assets.USDC.transfers, "the sums come from the cache");
    assert.equal(second.lastIndexedAt, new Date(NOW_MS + 1234).toISOString(), "the freshness does not");
  } finally { await s.close(); }
});

test("coverage: partial when indexing is younger than 24h, stale, paused or has a gap; unavailable has no numbers; never a made-up zero", async () => {
  const s = await open();
  try {
    await s.usdc(10n * U18, NOW - H);
    await s.finish({ startedHoursAgo: 2 });
    let snap = await home.homeSnapshot(s.runtime, NOW_MS);
    assert.equal(snap.status, "partial"); assert.match(snap.reason, /started 2h 0m ago.*only partly covered/);
    assert.equal(home.stableHero(snap).usdc_txs, 1, "a partial figure is a lower bound and says so");
    for (const status of ["paused", "stopped"]) { home._cache.invalidate(""); s.runtime.scanner.snapshot = () => ({ status, head: 1, lastSuccessAt: Date.now(), failStreak: 0 }); assert.equal((await home.homeSnapshot(s.runtime, NOW_MS)).status, "partial", status); }
    home._cache.invalidate(""); await s.store.setMeta("coverage_started_at", String(NOW - 48 * H));
    s.runtime.scanner.snapshot = () => ({ status: "healthy", head: 105, lastSuccessAt: Date.now(), failStreak: 0 });
    assert.equal((await home.homeSnapshot(s.runtime, NOW_MS)).status, "ok");
    home._cache.invalidate(""); await s.store.db.run("INSERT INTO v2_scanner_gaps (start_block,end_block,reason,first_seen,last_seen) VALUES (1,2,'x',1,1)");
    snap = await home.homeSnapshot(s.runtime, NOW_MS); assert.equal(snap.status, "partial"); assert.match(snap.reason, /not yet indexed/);
    // a partial window with nothing counted yet is unknown, not zero
    const empty = await open();
    try {
      await empty.finish({ startedHoursAgo: 1 }); empty.runtime.scanner.snapshot = () => ({ status: "healthy", head: 100, lastSuccessAt: Date.now(), failStreak: 0 });
      const hero = home.stableHero(await home.homeSnapshot(empty.runtime, NOW_MS));
      assert.equal(hero.status, "partial"); assert.equal(hero.usdc_txs, null); assert.equal(hero.usdc_vol, null); assert.equal(hero.eurc_txs, null);
      assert.equal(home.statsV2(await home.homeSnapshot(empty.runtime, NOW_MS)).whales_24h, null);
    } finally { await empty.close(); }
    // no V2 store at all
    home._cache.invalidate("");
    const none = await home.homeSnapshot({ mode: "adaptive", config: s.runtime.config, readStore: async () => null, scanner: null }, NOW_MS);
    const hero = home.stableHero(none), st = home.statsV2(none);
    assert.equal(none.status, "unavailable");
    for (const k of ["usdc_txs", "usdc_vol", "eurc_txs", "eurc_vol", "last_seen", "last_indexed_at"]) assert.equal(hero[k], null, k);
    assert.equal(st.whales_24h, null); assert.equal(st.volume_24h, null);
  } finally { await s.close(); }
});

test("whale figures: one count per transaction, only its largest transfer, mint left out, each asset on its own", async () => {
  const s = await open();
  try {
    await s.put([rawLog({ from: A, to: B, value: 600000n * U18, tx: 700, index: 0 }), rawLog({ from: B, to: A, value: 900000n * U18, tx: 700, index: 1 })], NOW - H); // same transaction
    await s.usdc(150000n * U18, NOW - 2 * H); await s.eurc(250000n * U6, NOW - 3 * H); await s.usdc(40000n * U18, NOW - H); // below the whale threshold
    await s.put([rawLog({ from: T.ZERO, to: B, value: 9000000n * U18, tx: 95 })], NOW - H); // a mint is not a whale transfer
    await s.finish();
    const w = home.statsV2(await home.homeSnapshot(s.runtime, NOW_MS));
    assert.equal(w.status, "ok"); assert.equal(w.whales_24h, 3); // tx 7, the 150k and the EURC one
    assert.deepEqual(w.volume_24h_by_asset, { USDC: "1050000", EURC: "250000" }); // 900k + 150k, and 250k
    assert.equal(w.volume_24h, 1300000);
  } finally { await s.close(); }
});

// ---------- the endpoints ----------
function legacyDb() {
  const db = new sqlite3.Database(":memory:");
  return new Promise((res) => db.serialize(() => {
    db.run("CREATE TABLE whales (txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
    db.run("CREATE TABLE wallets (wallet TEXT, total_volume REAL)"); db.run("CREATE TABLE tokens (token TEXT)");
    db.run("INSERT INTO whales (txHash, wallet, token, amount) VALUES ('0xa','0x1','USDC',700000),('0xa','0x2','USDC',700000),('0xb','0x3','EURC',120000)");
    db.run("INSERT INTO wallets VALUES ('0x1',500000),('0x2',10),('0x3',100000)");
    db.run("INSERT INTO tokens VALUES ('USDC'),('EURC')", () => res(db));
  }));
}
const serve = async (app) => { const srv = http.createServer(app); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) }; };
const get = async (base, p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };

test("endpoints: legacy and shadow modes answer exactly as before; adaptive mode uses V2 and keeps the wallet counts", async () => {
  const db = await legacyDb();
  const s = await open();
  try {
    await s.usdc(300000n * U18, NOW - H); await s.eurc(3n * U6, NOW - H); await s.finish();
    const mk = async (rt) => { const app = express(); registerHomeRoutes(app, { db, getRuntime: () => rt }); return serve(app); };
    // legacy mode (no runtime) and shadow mode: the legacy table, same keys
    for (const rt of [null, { mode: "legacy" }, { mode: "shadow" }]) {
      const srv = await mk(rt);
      try {
        const st = (await get(srv.base, "/api/stats")).body, hero = (await get(srv.base, "/api/stable-hero")).body;
        for (const k of ["total_whales", "total_wallets", "total_tokens", "whales_24h", "whale_wallets", "volume_24h"]) assert.ok(k in st, `stats keeps ${k}`);
        assert.equal(st.total_whales, 3); assert.equal(st.total_wallets, 3); assert.equal(st.whale_wallets, 2); assert.equal(st.whales_24h, 2); assert.equal(st.source, "legacy");
        assert.equal(hero.source, "legacy"); assert.equal(hero.usdc_txs, 1); assert.equal(hero.usdc_vol, 700000); assert.equal(hero.eurc_txs, 1); assert.ok(hero.last_seen);
      } finally { await srv.close(); }
    }
    // adaptive mode: V2 figures, legacy wallet counts untouched, labelled as such
    home._cache.invalidate("");
    const srv = await mk(s.runtime);
    try {
      const st = (await get(srv.base, "/api/stats")).body, hero = (await get(srv.base, "/api/stable-hero")).body;
      assert.equal(st.source, "v2"); assert.equal(st.whales_24h, 1); assert.deepEqual(st.volume_24h_by_asset, { USDC: "300000", EURC: "0" });
      assert.equal(st.total_wallets, 3); assert.equal(st.whale_wallets, 2); assert.equal(st.total_whales, 3); assert.match(st.wallets_source, /legacy/);
      assert.equal(hero.source, "v2"); assert.equal(hero.status, "ok"); assert.equal(hero.usdc_txs, 1); assert.equal(hero.usdc_vol, 300000); assert.equal(hero.eurc_txs, 1); assert.equal(hero.usdc.volume, "300000");
      assert.ok(hero.last_indexed_at && Date.now() - Date.parse(hero.last_indexed_at) < 60000, "freshness is the V2 indexing time");
    } finally { await srv.close(); }
    // adaptive mode with no V2 data: HTTP 200, honest unavailable, no zeros
    home._cache.invalidate("");
    const dead = await mk({ mode: "adaptive", config: s.runtime.config, readStore: async () => null, scanner: null });
    try {
      const st = (await get(dead.base, "/api/stats")), hero = (await get(dead.base, "/api/stable-hero"));
      assert.equal(st.status, 200); assert.equal(hero.status, 200);
      assert.equal(hero.body.status, "unavailable"); assert.equal(hero.body.usdc_txs, null); assert.equal(hero.body.usdc_vol, null);
      assert.equal(st.body.whales_24h, null); assert.equal(st.body.volume_24h, null); assert.equal(st.body.total_wallets, 3);
    } finally { await dead.close(); }
  } finally { await s.close(); await new Promise((r) => db.close(r)); }
});

// ---------- the home page itself ----------
function fnSource(html, header) {
  const i = html.indexOf(header); assert.ok(i >= 0, `${header} exists`);
  let depth = 0, started = false;
  for (let j = html.indexOf("{", i); j < html.length; j++) { if (html[j] === "{") { depth++; started = true; } else if (html[j] === "}") depth--; if (started && depth === 0) return html.slice(i, j + 1); }
  throw new Error("unbalanced");
}
async function runCards(stats, hero) {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const els = {}; const el = (id) => (els[id] ||= { textContent: "", parentElement: { title: "" } });
  const ctx = vm.createContext({ document: { getElementById: el }, fetch: async (u) => ({ json: async () => (u.includes("stable-hero") ? hero : stats) }), Date });
  vm.runInContext(`${fnSource(html, "function fmt(")}\n${fnSource(html, "function timeAgo(")}\n${fnSource(html, "async function loadStats(")}\nthis.__r = loadStats().then(() => 0);`, ctx);
  await ctx.__r;
  return { els, fmt: ctx.fmt };
}

test("home page cards: exact state labels, unknown is a dash or 'unavailable', 'Last indexed' follows the V2 time", async () => {
  const stats = { total_wallets: 5, whale_wallets: 2 };
  const iso = new Date(Date.now() - 30000).toISOString();
  let r = await runCards(stats, { status: "ok", scope: "all indexed transfers", usdc_vol: 1234567, usdc_txs: 42, eurc_vol: 8000, eurc_txs: 3, last_seen: "2020-01-01 00:00:00", last_indexed_at: iso });
  assert.equal(r.els["s-usdc"].textContent, `${r.fmt(1234567)} · 42`); assert.equal(r.els["s-eurc"].textContent, `${r.fmt(8000)} · 3`);
  assert.match(r.els["s-last"].textContent, /^\d+s ago$/, "uses last_indexed_at, not the old last_seen"); assert.match(r.els["s-usdc"].parentElement.title, /all indexed transfers/);
  r = await runCards(stats, { status: "partial", status_reason: "indexing started 2h 0m ago", usdc_vol: 10, usdc_txs: 1, eurc_vol: null, eurc_txs: null, last_indexed_at: iso });
  assert.equal(r.els["s-usdc"].textContent, `${r.fmt(10)} · 1 (partial)`); assert.equal(r.els["s-eurc"].textContent, "—"); assert.match(r.els["s-usdc"].parentElement.title, /started 2h/);
  r = await runCards(stats, { status: "unavailable", status_reason: "the V2 database is not available", usdc_vol: null, usdc_txs: null, eurc_vol: null, eurc_txs: null, last_seen: "2020-01-01 00:00:00", last_indexed_at: null });
  assert.equal(r.els["s-usdc"].textContent, "unavailable"); assert.equal(r.els["s-eurc"].textContent, "unavailable"); assert.equal(r.els["s-last"].textContent, "—");
  r = await runCards(stats, { usdc_vol: 0, usdc_txs: 0, eurc_vol: 0, eurc_txs: 0, last_seen: null }); // an older response without any status
  assert.equal(r.els["s-usdc"].textContent, `${r.fmt(0)} · 0`); assert.equal(r.els["s-last"].textContent, "—");
  assert.equal(r.els["s-wallets"].textContent, "5"); assert.equal(r.els["s-whale-wallets"].textContent, "2", "the wallet counts are filled as before");
});
