"use strict";
// Explorer proxy resilience (src/dashboard/explorer-proxy.js): cache, stale-on-error, one shared cooldown,
// 429 answered as 503, coalescing, no cached failures, timed-out requests destroyed, rate-limited logging.
// The upstream is a stand-in function and the clock is fake: nothing here contacts a real explorer.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createExplorerProxy, registerExplorerRoutes, createFetcher, parseRetryAfter } = require("../src/dashboard/explorer-proxy");

const A1 = "0x" + "11".repeat(20);
const A2 = "0x" + "22".repeat(20);
const START = 1_700_000_000_000;   // a whole second, so HTTP dates round-trip exactly
const GOOD = { status: "1", message: "OK", result: [{ hash: "0xaaa", value: "5" }] };
const ok = (body = GOOD) => ({ status: 200, body });

async function setup({ responder, ...opts } = {}) {
  let t = START;
  const calls = [];
  const logs = [];
  const proxy = createExplorerProxy({
    now: () => t,
    log: (m) => logs.push(m),
    fetchJson: async (url) => {
      calls.push(url);
      const r = await responder(url, calls.length);
      if (r instanceof Error) throw r;
      return r;
    },
    ...opts,
  });
  const app = express();
  registerExplorerRoutes(app, proxy);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const r = await fetch(base + p);
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  return { proxy, calls, logs, get, now: () => t, advance: (ms) => { t += ms; }, close: () => server.close() };
}
const tx = (a = A1) => `/api/explorer/txlist?address=${a}`;
const tt = (a = A1) => `/api/explorer/tokentx?address=${a}`;
const tokens = (a = A1) => `/api/explorer/tokens?address=${a}`;
const scan = (a = A1) => `/api/arcscan/txlist?address=${a}`;
const hostOf = (u) => (u.includes("explorer.arc.io") ? "explorer" : "arcscan");

test("a successful response is passed through unchanged and cached", async () => {
  const s = await setup({ responder: () => ok() });
  try {
    const a = await s.get(tx()); const b = await s.get(tx());
    assert.equal(a.status, 200); assert.deepEqual(a.json, GOOD); assert.deepEqual(b.json, GOOD);
    assert.equal(s.calls.length, 1, "the second request is served from the cache");
    assert.equal(a.headers.get("x-lensora-data"), null, "a fresh response is not marked stale");
    assert.ok(s.calls[0].includes("action=txlist") && s.calls[0].includes("offset=25"), "the upstream request is unchanged");
  } finally { s.close(); }
});

test("identical concurrent requests are coalesced into one upstream call", async () => {
  const s = await setup({ responder: async () => { await new Promise((r) => setTimeout(r, 40)); return ok(); } });
  try {
    const all = await Promise.all(Array.from({ length: 6 }, () => s.get(tx())));
    assert.ok(all.every((r) => r.status === 200));
    assert.equal(s.calls.length, 1);
  } finally { s.close(); }
});

test("an upstream 429 becomes 503 with a safe Retry-After, is not retried, and starts one shared cooldown", async () => {
  const s = await setup({ responder: () => ({ status: 429, retryAfter: "42", body: null }) });
  try {
    const first = await s.get(tx(A1));
    assert.equal(first.status, 503);
    assert.equal(first.headers.get("retry-after"), "42");
    assert.deepEqual(first.json, { error: "explorer_rate_limited", retryAfterSec: 42 });
    assert.equal(s.calls.length, 1, "no retry");
    // the error exposes neither the upstream URL nor the wallet address
    assert.ok(!/https?:|explorer\.arc\.io|arc-scan|0x/i.test(first.text + JSON.stringify([...first.headers])), "no URL or address in the response");

    // another route and another address: blocked by the shared cooldown without contacting the upstream
    const other = await s.get(tt(A2)); const again = await s.get(tx(A2));
    assert.equal(other.status, 503); assert.equal(again.status, 503);
    assert.equal(s.calls.length, 1, "the cooldown is shared by every route and address");

    s.advance(10_000);
    assert.equal((await s.get(tx(A2))).headers.get("retry-after"), "32", "the header counts down");
    s.advance(32_000);
    await s.get(tx(A2));
    assert.equal(s.calls.length, 2, "one probe once the cooldown has ended");
  } finally { s.close(); }
});

test("cooldown: Retry-After is respected within bounds, otherwise a bounded fallback ladder is used", async () => {
  let reply = { status: 429, retryAfter: null, body: null };
  const s = await setup({ responder: () => reply });
  try {
    const ladder = [15, 30, 60, 120, 120];
    for (const secs of ladder) {
      await s.get(tx());
      assert.equal(s.proxy.cooldownLeft("explorer"), secs * 1000, `fallback cooldown ${secs}s`);
      s.advance(secs * 1000);
    }
    reply = { status: 429, retryAfter: "9999", body: null };
    await s.get(tx()); assert.equal(s.proxy.cooldownLeft("explorer"), 300_000, "an upstream Retry-After is capped");
    s.advance(300_000);
    reply = { status: 429, retryAfter: "0", body: null };
    await s.get(tx()); assert.equal(s.proxy.cooldownLeft("explorer"), 1_000, "and has a floor");
    s.advance(1_000);
    reply = { status: 429, retryAfter: new Date(s.now() + 20_000).toUTCString(), body: null };
    await s.get(tx()); assert.equal(s.proxy.cooldownLeft("explorer"), 20_000, "an HTTP date is understood");
    s.advance(20_000);
    reply = ok(); await s.get(tx());
    reply = { status: 429, retryAfter: null, body: null }; s.advance(31_000);
    await s.get(tx(A2)); assert.equal(s.proxy.cooldownLeft("explorer"), 15_000, "a success resets the ladder");
  } finally { s.close(); }
  assert.equal(parseRetryAfter("7"), 7000);
  assert.equal(parseRetryAfter("garbage"), null);
  assert.equal(parseRetryAfter(null), null);
});

test("when the upstream fails, a cached successful response is served as stale with X-Lensora-Data and Age", async () => {
  let reply = ok();
  const s = await setup({ responder: () => reply });
  try {
    await s.get(tx());
    s.advance(31_000);                                   // past the freshness window
    reply = { status: 429, retryAfter: "60", body: null };
    const stale = await s.get(tx());
    assert.equal(stale.status, 200); assert.deepEqual(stale.json, GOOD);
    assert.equal(stale.headers.get("x-lensora-data"), "stale");
    assert.equal(stale.headers.get("age"), "31");
    const calls = s.calls.length;
    s.advance(5_000);
    const during = await s.get(tx());                    // still cooling down: no upstream call, still stale
    assert.equal(during.headers.get("age"), "36"); assert.equal(s.calls.length, calls);
    // other failure kinds serve stale too
    s.advance(60_000); reply = new Error("x"); reply.code = "timeout";
    assert.equal((await s.get(tx())).headers.get("x-lensora-data"), "stale");
    s.advance(60_000); reply = { status: 500, body: null };
    assert.equal((await s.get(tx())).headers.get("x-lensora-data"), "stale");
    // never older than the bound
    s.advance(7 * 3_600_000); reply = { status: 500, body: null };
    assert.equal((await s.get(tx())).status, 503, "a stale response older than six hours is not served");
  } finally { s.close(); }
});

test("misleading status \"0\" answers are not cached and not turned into empty results; explicit empty answers are valid", async () => {
  const bodies = {
    empty: { status: "0", message: "No transactions found", result: [] },
    emptyTok: { status: "0", message: "No token transfers found", result: [] },
    limited: { status: "0", message: "NOTOK", result: "Max rate limit reached" },
    odd: { status: "0", message: "Something unexpected", result: [] },
    notArray: { status: "1", message: "OK", result: "oops" },
  };
  let reply = ok(bodies.empty);
  const s = await setup({ responder: () => reply });
  try {
    const empty = await s.get(tx(A1));
    assert.equal(empty.status, 200); assert.deepEqual(empty.json, bodies.empty);
    await s.get(tx(A1)); assert.equal(s.calls.length, 1, "a valid empty result is cached like any other");
    reply = ok(bodies.emptyTok);
    assert.equal((await s.get(tt(A1))).status, 200);

    reply = ok(bodies.limited);
    const lim = await s.get(tx(A2));
    assert.equal(lim.status, 503); assert.equal(lim.json.error, "explorer_rate_limited");
    const callsAfterLimit = s.calls.length;
    s.advance(16_000); reply = ok();
    const recovered = await s.get(tx(A2));
    assert.equal(s.calls.length, callsAfterLimit + 1, "the failure was not cached: the next request reached the upstream");
    assert.deepEqual(recovered.json, GOOD);

    for (const key of ["odd", "notArray"]) {
      reply = ok(bodies[key]);
      const r = await s.get(tx("0x" + "33".repeat(20)));
      assert.equal(r.status, 503, key); assert.equal(r.json.error, "explorer_unavailable", key);
      s.advance(130_000);
    }
  } finally { s.close(); }
});

test("upstream 5xx, timeouts and network errors answer 503 and back off; an upstream 4xx does not freeze the host", async () => {
  let reply = { status: 500, body: null };
  const s = await setup({ responder: () => reply });
  try {
    const r5 = await s.get(tx());
    assert.equal(r5.status, 503); assert.equal(r5.json.error, "explorer_unavailable"); assert.equal(r5.headers.get("retry-after"), "15");
    s.advance(15_000);
    for (const code of ["timeout", "network", "parse_error"]) {
      reply = Object.assign(new Error(code), { code });
      const r = await s.get(tx()); assert.equal(r.status, 503, code); assert.equal(r.json.error, "explorer_unavailable");
      s.advance(130_000);
    }
    reply = { status: 404, body: null };
    const r4 = await s.get(tx()); assert.equal(r4.status, 503);
    assert.equal(s.proxy.cooldownLeft("explorer"), 0, "a refused request is not a reason to back off the whole host");
  } finally { s.close(); }
});

test("token holdings: fallback to arc-scan, no empty list from an unknown shape, stale on failure, per-host cooldown", async () => {
  const primary = { status: "1", message: "OK", result: [{ symbol: "USDC", contractAddress: "0xABC", balance: "5", decimals: "6" }] };
  const fallbackItems = [{ token: { symbol: "EURC", address: "0xDEF", decimals: 6 }, value: "9" }];
  const route = { explorer: ok(primary), arcscan: ok(fallbackItems) };
  const s = await setup({ responder: (u) => route[hostOf(u)] });
  try {
    const a = await s.get(tokens(A1));
    assert.deepEqual(a.json, [{ symbol: "USDC", contractAddress: "0xabc", balance: "5", decimals: "6" }]);

    route.explorer = { status: 429, retryAfter: "30", body: null };
    const b = await s.get(tokens(A2));
    assert.deepEqual(b.json, [{ symbol: "EURC", contractAddress: "0xdef", balance: "9", decimals: 6 }], "arc-scan is the fallback");
    const exCalls = () => s.calls.filter((u) => hostOf(u) === "explorer").length;
    const before = exCalls();
    await s.get(tokens("0x" + "44".repeat(20)));
    assert.equal(exCalls(), before, "while the explorer cools down only the fallback is contacted");
    assert.ok(s.proxy.cooldownLeft("explorer") > 0 && s.proxy.cooldownLeft("arcscan") === 0, "cooldowns are per host");

    route.arcscan = ok({ unexpected: true });                // unknown shape must not become an empty holdings list
    const c = await s.get(tokens("0x" + "55".repeat(20)));
    assert.equal(c.status, 503); assert.ok(!/0x|https?:/.test(c.text), "no address or URL in the error");

    route.arcscan = { status: 500, body: null };
    s.advance(31_000);
    const stale = await s.get(tokens(A1));
    assert.equal(stale.status, 200); assert.equal(stale.headers.get("x-lensora-data"), "stale");
    assert.equal(stale.json[0].symbol, "USDC");
  } finally { s.close(); }
});

test("the arc-scan route has its own cooldown and an invalid address is rejected as before", async () => {
  const s = await setup({ responder: (u) => (hostOf(u) === "explorer" ? { status: 429, retryAfter: "60", body: null } : ok()) });
  try {
    assert.equal((await s.get(tx())).status, 503);
    const fb = await s.get(scan());
    assert.equal(fb.status, 200); assert.deepEqual(fb.json, GOOD);
    const bad = await s.get("/api/explorer/txlist?address=nope");
    assert.equal(bad.status, 400); assert.deepEqual(bad.json, { error: "Invalid address" });
    assert.equal((await s.get("/api/explorer/tokentx")).status, 400);
    assert.equal(s.calls.length, 2, "the invalid requests never reached the upstream");
  } finally { s.close(); }
});

test("diagnostic logging is rate limited and carries no URL, address or secret", async () => {
  const s = await setup({ responder: () => ({ status: 429, retryAfter: "20", body: null }) });
  try {
    for (let i = 0; i < 40; i += 1) { await s.get(tx(A1)); await s.get(tt(A2)); }
    assert.equal(s.calls.length, 1);
    assert.ok(s.logs.length <= 2, `at most a couple of lines, got ${s.logs.length}`);
    s.advance(25_000);
    for (let i = 0; i < 20; i += 1) await s.get(tx(A1));     // a second trip inside the same minute is suppressed
    assert.ok(s.logs.length <= 2);
    s.advance(61_000);
    await s.get(tx(A1));                                     // a minute later: logged again, with the suppressed count
    assert.ok(s.logs.length >= 2 && s.logs.some((l) => /suppressed/.test(l)), s.logs.join(" | "));
    for (const line of s.logs) {
      assert.match(line, /^explorer proxy: explorer answered HTTP 429; cooling down for \d+s/);
      assert.ok(!/https?:|0x|api\.arc|apikey|token=|bearer/i.test(line), line);
    }
  } finally { s.close(); }
});

// ── the HTTP layer, with a fake transport ──
function fakeGet(plan) {
  const state = { destroyed: 0 };
  const get = (url, opts, cb) => {
    const req = new EventEmitter();
    req.destroy = () => { state.destroyed += 1; };
    setImmediate(() => {
      if (plan.silent) return;                               // never answers: the timeout has to fire
      const res = new EventEmitter();
      res.statusCode = plan.status; res.headers = plan.headers || {};
      cb(res);
      for (const chunk of plan.chunks || []) res.emit("data", Buffer.from(chunk));
      res.emit("end");
    });
    return req;
  };
  return { get, state };
}
const FETCH_OPTS = { timeoutMs: 40, maxBodyBytes: 100 };

test("fetcher: a timed-out request is destroyed", async () => {
  const f = fakeGet({ silent: true });
  await assert.rejects(createFetcher({ get: f.get })("https://x.invalid/a", FETCH_OPTS), (e) => e.code === "timeout");
  assert.equal(f.state.destroyed, 1, "the request was destroyed");
});

test("fetcher: a 429 with an HTML page is still a 429, only a 200 body is parsed", async () => {
  const f = fakeGet({ status: 429, headers: { "retry-after": "7" }, chunks: ["<html>slow down</html>"] });
  const r = await createFetcher({ get: f.get })("https://x.invalid/a", FETCH_OPTS);
  assert.deepEqual(r, { status: 429, retryAfter: "7", body: null });
  const g = fakeGet({ status: 200, chunks: ['{"a":', "1}"] });
  assert.deepEqual((await createFetcher({ get: g.get })("https://x.invalid/a", FETCH_OPTS)).body, { a: 1 });
});

test("fetcher: bad JSON and oversized bodies fail and the request is destroyed", async () => {
  const bad = fakeGet({ status: 200, chunks: ["not json"] });
  await assert.rejects(createFetcher({ get: bad.get })("https://x.invalid/a", FETCH_OPTS), (e) => e.code === "parse_error");
  const big = fakeGet({ status: 200, chunks: ["x".repeat(60), "x".repeat(60)] });
  await assert.rejects(createFetcher({ get: big.get })("https://x.invalid/a", FETCH_OPTS), (e) => e.code === "too_large");
  assert.equal(big.state.destroyed, 1);
});

test("server.js uses the helper and no longer carries its own explorer proxy", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "dashboard", "server.js"), "utf8");
  assert.match(src, /registerExplorerRoutes\(app, createExplorerProxy\(\)\)/);
  for (const gone of ["explorerProxyFetch", "serveExplorerProxy", "serveArcScanProxy", "explorerCache", "tokensCache", "arcscanCache"]) {
    assert.ok(!src.includes(gone), `${gone} was removed`);
  }
});
