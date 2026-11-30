"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const express = require("express");

const { Store } = require("../src/v2/store");
const { createApiRouter } = require("../src/v2/api");
const { loadConfig } = require("../src/v2/config");
const { TtlCache } = require("../src/v2/cache");
const { RateLimiter } = require("../src/v2/ratelimit");
const { deriveState } = require("../src/v2/health");
const { compatWhales } = require("../src/v2/compat");
const T = require("../src/v2/transfer-core");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3);
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

async function boot({ env = {}, scanner = undefined, withStore = true, seed = true } = {}) {
  const t = tmpDir();
  const store = withStore ? await Store.open(path.join(t.dir, "v2.db")) : null;
  const config = loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", API_RATE_LIMIT_PER_MIN: "1000", ...env });
  const snap = scanner === undefined ? { status: "healthy", head: 5002, lastSuccessAt: Date.now(), failStreak: 0 } : scanner;
  const runtime = { config, mode: "adaptive", store, scanner: snap ? { snapshot: () => snap } : null, readStore: async () => store, snapshot: async () => ({ mode: "adaptive", scanner: snap }) };
  if (store && seed) {
    const items = [];
    for (let i = 1; i <= 5; i++) items.push(rawLog({ from: A, to: B, value: BigInt(100000 + i) * U18, block: 1000 + i, index: 0, tx: i }));
    items.push(rawLog({ emitter: T.EURC, from: B, to: C, value: 250000n * U6, block: 1010, index: 0, tx: 20 }));
    items.push(rawLog({ from: T.ZERO, to: A, value: 500000n * U18, block: 1011, index: 0, tx: 21 })); // mint
    items.push(rawLog({ from: A, to: C, value: 7n * U18, block: 1012, index: 0, tx: 22 })); //           small, not a whale
    const { transfers } = canonicalOf(items);
    await store.commitRange({ start: 1000, end: 5000, transfers });
    const ts = new Map();
    for (const b of [1001, 1002, 1003, 1004, 1005, 1010, 1011, 1012]) ts.set(b, Math.floor(NOW / 1000) - 3600 + b);
    await store.setBlockTimestamps(ts);
    await store.applyAggregates();
  }
  const app = express();
  const router = createApiRouter({ runtime });
  app.use("/api/v2", router);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v2`;
  const get = async (p, init) => { const r = await fetch(base + p, init); let body = null; try { body = await r.json(); } catch (_) { /* no body */ } return { status: r.status, headers: r.headers, body }; };
  return { base, get, router, store, runtime, config, cleanup: async () => { await new Promise((r) => server.close(r)); await router.close(); if (store) await store.close(); t.cleanup(); } };
}

test("input validation rejects bad addresses, assets, limits, cursors and dates with a consistent error envelope", async () => {
  const s = await boot();
  try {
    for (const p of ["/wallets/0x123", "/wallets/zzz", "/whales?asset=BTC", "/whales?limit=0", "/whales?limit=101", "/whales?limit=abc", "/whales?cursor=%00%00", "/whales?wallet=nope", "/whales?direction=SIDEWAYS", "/flows/daily?days=91", "/flows/daily?days=0", "/flows/groups/evil", "/flows/groups/protocol:%27%3B--"]) {
      const r = await s.get(p);
      assert.equal(r.status, 400, p);
      assert.equal(r.body.error.code, "invalid_request", p);
      assert.equal(typeof r.body.error.message, "string");
    }
    const post = await s.get("/whales", { method: "POST" });
    assert.equal(post.status, 405);
    const unknown = await s.get("/nope");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, "not_found");
  } finally { await s.cleanup(); }
});

test("whale feed: one wallet per row, exact amounts, mint excluded by default, cursor pagination without overlap", async () => {
  const s = await boot();
  try {
    const first = await s.get("/whales?limit=3");
    assert.equal(first.status, 200);
    assert.equal(first.body.page.unit, "transfers");
    assert.equal(first.body.page.hasMore, true);
    const rows1 = first.body.data;
    assert.ok(rows1.length >= 3 && rows1.length <= 6);
    for (const r of rows1) { assert.ok(["IN", "OUT"].includes(r.direction)); assert.notEqual(r.kind, "MINT"); assert.equal(r.coverage, "adaptive"); assert.match(r.explorerUrl, /^https:\/\/explorer\.arc\.io\/tx\/0x/); }
    const tx = rows1[0].txHash;
    const sides = rows1.filter((r) => r.txHash === tx);
    assert.equal(sides.length, 2); // an IN row and an OUT row for the same transfer
    assert.deepEqual(sides.map((r) => r.direction).sort(), ["IN", "OUT"]);
    assert.equal(sides[0].amount, sides[1].amount);
    assert.match(sides[0].amount, /^\d+$/);
    const second = await s.get("/whales?limit=3&cursor=" + encodeURIComponent(first.body.page.nextCursor));
    const seen = new Set(rows1.map((r) => r.txHash + r.direction));
    for (const r of second.body.data) assert.equal(seen.has(r.txHash + r.direction), false);
    const all = [...rows1, ...second.body.data];
    for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].blockNumber >= all[i].blockNumber); // newest first
    const withMint = await s.get("/whales?limit=100&include_mint_burn=1");
    assert.ok(withMint.body.data.some((r) => r.kind === "MINT" && r.direction === "IN" && r.counterparty === null));
    assert.ok(!withMint.body.data.some((r) => r.kind === "MINT" && r.direction === "OUT")); // a mint has no sender row
    const outOnly = await s.get("/whales?limit=100&direction=OUT");
    assert.ok(outOnly.body.data.length > 0 && outOnly.body.data.every((r) => r.direction === "OUT"));
    const eurc = await s.get("/whales?asset=EURC");
    assert.equal(eurc.body.data.length, 2);
    assert.ok(eurc.body.data.every((r) => r.asset === "EURC" && r.amount === "250000"));
    const small = await s.get("/whales?limit=100&include_mint_burn=1");
    assert.ok(!small.body.data.some((r) => r.amount === "7")); // below 100,000: never in the feed
  } finally { await s.cleanup(); }
});

test("responses carry coverage and freshness metadata", async () => {
  const s = await boot();
  try {
    const r = await s.get("/whales");
    assert.equal(r.body.meta.thresholdUnits, 100000);
    assert.deepEqual(r.body.meta.assets, ["USDC", "EURC"]);
    assert.ok(r.body.meta.coverage.freshness);
    assert.ok(r.body.meta.generatedAt);
    assert.equal(r.body.meta.coverage.coverageStartBlock, 1000);
    const c = await s.get("/coverage");
    assert.equal(c.body.data.chainId, 5042);
    assert.ok(c.body.data.limitations.some((l) => /gas/i.test(l)));
    assert.equal(c.body.data.legacy.coverage, "legacy_partial");
  } finally { await s.cleanup(); }
});

test("health states: never healthy with open gaps, lag, a stopped scanner or low disk", async () => {
  const base = { mode: "adaptive", enabled: true, hasStore: true, lag: 0, openGaps: 0, diskLow: false, snap: { status: "healthy", failStreak: 0, lastSuccessAt: Date.now() } };
  assert.equal(deriveState(base).state, "healthy");
  assert.equal(deriveState({ ...base, openGaps: 2 }).state, "degraded");
  assert.equal(deriveState({ ...base, snap: { ...base.snap, failStreak: 1 } }).state, "degraded");
  assert.equal(deriveState({ ...base, lag: 5000 }).state, "catching_up");
  assert.equal(deriveState({ ...base, diskLow: true }).state, "paused");
  assert.equal(deriveState({ ...base, snap: { status: "stopped", failStreak: 0 } }).state, "stale");
  assert.equal(deriveState({ ...base, snap: { ...base.snap, lastSuccessAt: Date.now() - 600000 } }).state, "stale");
  assert.equal(deriveState({ ...base, snap: { status: "unavailable" } }).state, "unavailable");
  assert.equal(deriveState({ ...base, mode: "legacy" }).state, "unavailable");
  assert.equal(deriveState({ ...base, hasStore: false }).state, "unavailable");
  const s = await boot();
  try {
    await s.store.db.run("INSERT INTO v2_scanner_gaps (start_block,end_block,reason,first_seen,last_seen) VALUES (1,2,'x',1,1)");
    const h = await s.get("/health");
    assert.equal(h.body.data.state, "degraded");
    assert.equal(h.body.data.completeFromCoverageStart, false);
    assert.equal(h.body.data.openGaps, 1);
    assert.ok(!JSON.stringify(h.body).match(/rpc|http|\/home|\.db|rss/i)); // sanitized public view
  } finally { await s.cleanup(); }
});

test("without indexed data the API answers with a truthful unavailable state, not fake data", async () => {
  const s = await boot({ withStore: false, scanner: null });
  try {
    const r = await s.get("/whales");
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "data_unavailable");
    const c = await s.get("/coverage");
    assert.equal(c.status, 200);
    assert.equal(c.body.data.state, "unavailable");
    assert.equal(c.body.data.completeFromCoverageStart, false);
  } finally { await s.cleanup(); }
});

test("wallet intelligence keeps USDC and EURC apart, is not a balance and uses the Wallet Activity Score", async () => {
  const s = await boot();
  try {
    const r = await s.get("/wallets/" + B.toUpperCase().replace("0X", "0x"));
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.indexed, true);
    assert.deepEqual(Object.keys(d.assets).sort(), ["EURC", "USDC"]);
    assert.equal(d.assets.EURC.outgoing.amount, "250000");
    assert.equal(d.assets.USDC.incoming.count, 5);
    assert.equal(d.assets.USDC.outgoing.count, 0);
    assert.ok(!("total" in d.assets) && !("combined" in d));
    assert.equal(d.liveBalance, null);
    assert.match(d.assets.USDC.netObservedFlow, /^\d+$/);
    assert.ok(d.walletActivityScore.score >= 0 && d.walletActivityScore.score <= 1);
    assert.match(d.walletActivityScore.methodology, /not profitability/i);
    assert.ok(!("whale_score" in d));
    assert.equal(d.uniqueCounterparties.count, 2);
    assert.ok(d.notes.some((n) => /never added together/i.test(n)));
    const empty = await s.get("/wallets/" + addr(0xdead));
    assert.equal(empty.status, 200);
    assert.equal(empty.body.data.indexed, false);
    assert.deepEqual(empty.body.data.assets, {});
  } finally { await s.cleanup(); }
});

test("daily flows separate gross transfers from mint and flag incomplete days", async () => {
  const s = await boot();
  try {
    const r = await s.get("/flows/daily?days=30&asset=USDC");
    assert.equal(r.status, 200);
    assert.equal(r.body.meta.timezone, "UTC");
    const days = r.body.data;
    assert.ok(days.length >= 1);
    const total = days.reduce((a, d) => a + d.transfers.count, 0);
    assert.equal(total, 6); // 5 whale transfers + 1 small transfer, the mint is NOT a transfer
    const mint = days.reduce((a, d) => a + d.mint.count, 0);
    assert.equal(mint, 1);
    assert.ok(days.every((d) => d.complete === false)); // first indexed day and today are partial
    assert.equal(days.reduce((a, d) => a + d.largeTransfers, 0), 5);
    const sum = await s.get("/flows/summary");
    assert.equal(sum.body.data.USDC.day.comparable, false);
    assert.equal(sum.body.data.USDC.day.countChangePct, null); // no change reported from incomplete days
  } finally { await s.cleanup(); }
});

test("rate limiting answers 429 with Retry-After and a consistent error body", async () => {
  const s = await boot({ env: { API_RATE_LIMIT_PER_MIN: "3" } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await s.get("/coverage")).status, 200);
    const r = await s.get("/coverage");
    assert.equal(r.status, 429);
    assert.equal(r.body.error.code, "rate_limited");
    assert.ok(Number(r.headers.get("retry-after")) >= 1);
    assert.equal(r.headers.get("ratelimit-remaining"), "0");
  } finally { await s.cleanup(); }
});

test("CORS is GET only without credentials", async () => {
  const s = await boot();
  try {
    const r = await s.get("/coverage");
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.equal(r.headers.get("access-control-allow-credentials"), null);
    assert.match(r.headers.get("access-control-allow-methods"), /^GET, HEAD, OPTIONS$/);
    const pre = await fetch(s.base + "/whales", { method: "OPTIONS" });
    assert.equal(pre.status, 204);
  } finally { await s.cleanup(); }
});

test("operational diagnostics are not public: a token is required, there is no loopback bypass", async () => {
  const s = await boot({ env: { V2_OPS_TOKEN: "s3cret-ops-token-value" } });
  try {
    assert.equal((await s.get("/ops/diagnostics")).status, 404); // requests come from 127.0.0.1 and are still refused
    assert.equal((await s.get("/ops/diagnostics", { headers: { "x-ops-token": "wrong-token-value-xxxx" } })).status, 404);
    const ok = await s.get("/ops/diagnostics", { headers: { "x-ops-token": "s3cret-ops-token-value" } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.data.process.rssBytes > 0);
    assert.ok(!JSON.stringify(ok.body).includes("s3cret-ops-token-value"));
    const none = await boot();
    assert.equal((await none.get("/ops/diagnostics", { headers: { "x-ops-token": "" } })).status, 404); // no token configured: always 404
    await none.cleanup();
  } finally { await s.cleanup(); }
});

test("the OpenAPI document matches the routes that are actually registered", async () => {
  const s = await boot();
  try {
    const spec = (await s.get("/openapi.json")).body;
    assert.equal(spec.openapi, "3.0.3");
    const registered = new Set();
    for (const layer of s.router.stack) if (layer.route) for (const m of Object.keys(layer.route.methods)) registered.add(`${m} ${layer.route.path.replace(/:([a-zA-Z]+)/g, "{$1}")}`);
    const documented = new Set();
    for (const [p, ops] of Object.entries(spec.paths)) for (const m of Object.keys(ops)) documented.add(`${m} ${p}`);
    assert.deepEqual([...registered].sort(), [...documented].sort());
  } finally { await s.cleanup(); }
});

test("compatibility whale feed keeps the legacy row shape with one wallet per row and marks legacy rows partial", async () => {
  const s = await boot();
  try {
    const rows = await compatWhales(s.store, null, 6);
    assert.ok(rows.length > 0 && rows.length <= 6);
    for (const r of rows) {
      assert.deepEqual(Object.keys(r).slice(0, 8), ["txHash", "wallet", "token", "amount", "type", "timestamp", "source", "direction"]);
      assert.ok(["WHALE_OUT", "WHALE_IN"].includes(r.type));
      assert.match(r.timestamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.equal(r.coverage, "adaptive");
    }
    const tx = rows[0].txHash;
    assert.deepEqual(rows.filter((r) => r.txHash === tx).map((r) => r.type).sort(), ["WHALE_IN", "WHALE_OUT"]);
  } finally { await s.cleanup(); }
});

// ---------- cache and limiter units ----------
test("cache is bounded, coalesces identical loads, expires, and labels stale data", async () => {
  let t = 0;
  const cache = new TtlCache({ maxEntries: 3, ttlMs: 1000, now: () => t });
  let loads = 0;
  const loader = async () => { loads += 1; await new Promise((r) => setTimeout(r, 20)); return "v" + loads; };
  const [a, b, c] = await Promise.all([cache.getOrLoad("k", loader), cache.getOrLoad("k", loader), cache.getOrLoad("k", loader)]);
  assert.equal(loads, 1);
  assert.equal(a.value, b.value);
  assert.equal(cache.stats().coalesced, 2);
  for (const k of ["a", "b", "c", "d"]) cache.set(k, k);
  assert.ok(cache.stats().size <= 3);
  t += 5000;
  const fresh = await cache.getOrLoad("k", loader);
  assert.equal(fresh.cached, false);
  t += 5000;
  const stale = await cache.getOrLoad("k", async () => { throw new Error("db down"); }, { allowStale: true });
  assert.equal(stale.stale, true);
  await assert.rejects(cache.getOrLoad("k", async () => { throw new Error("db down"); }, { allowStale: false }), /db down/);
  cache.invalidate("");
  assert.equal(cache.stats().size, 0);
});

test("rate limiter keys are hashed and the key table is bounded", () => {
  let t = 0;
  const rl = new RateLimiter({ limit: 2, windowMs: 1000, maxKeys: 5, now: () => t, salt: "x" });
  assert.equal(rl.check("1.2.3.4").allowed, true);
  assert.equal(rl.check("1.2.3.4").allowed, true);
  assert.equal(rl.check("1.2.3.4").allowed, false);
  t += 1001;
  assert.equal(rl.check("1.2.3.4").allowed, true);
  for (let i = 0; i < 50; i++) rl.check("10.0.0." + i);
  assert.ok(rl.buckets.size <= 5);
  for (const k of rl.buckets.keys()) assert.ok(!k.includes("10.0.0"));
});
