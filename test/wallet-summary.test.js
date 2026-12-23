"use strict";
// GET /api/wallet/:addr (src/dashboard/wallet-summary.js): one shared provider with a static network, a short
// timeout, a pause after a failure, an unknown nonce is null (never 0, never cached), rate-limited diagnostics.
// Nothing here contacts a real RPC: ethers talks to a local stand-in server.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const express = require("express");
const { createNonceReader, registerWalletSummaryRoute } = require("../src/dashboard/wallet-summary");

const ADDR = "0x" + "ab".repeat(20);
const START = 1_700_000_000_000;
const clock = () => { let t = START; return { now: () => t, advance: (ms) => { t += ms; } }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("one provider serves every lookup and the nonce is returned as a number", async () => {
  let made = 0, asked = 0;
  const read = createNonceReader({ makeProvider: () => { made += 1; return { getTransactionCount: async () => { asked += 1; return 7; } }; } });
  assert.equal(await read(ADDR), 7); assert.equal(await read(ADDR), 7); assert.equal(await read("0x" + "cd".repeat(20)), 7);
  assert.equal(made, 1, "the provider is created once, not per request"); assert.equal(asked, 3);
});

test("a lookup that never answers ends at the hard limit as null, then the RPC is left alone for a while", async () => {
  const c = clock(); const logs = []; let asked = 0; let hang = true;
  const read = createNonceReader({ now: c.now, log: (m) => logs.push(m), hardTimeoutMs: 30, cooldownMs: 15_000,
    makeProvider: () => ({ getTransactionCount: () => { asked += 1; return hang ? new Promise(() => {}) : Promise.resolve(9); } }) });
  const t0 = Date.now();
  assert.equal(await read(ADDR), null, "unknown, not 0");
  assert.ok(Date.now() - t0 < 1000, "it did not wait for ethers' own 300 s");
  assert.equal(asked, 1);
  assert.equal(await read(ADDR), null); assert.equal(await read(ADDR), null);
  assert.equal(asked, 1, "during the pause nothing is sent to the RPC: no aggressive retries");
  c.advance(15_001); hang = false;
  assert.equal(await read(ADDR), 9, "after the pause it asks again and recovers"); assert.equal(asked, 2);
  assert.equal(logs.length, 1); assert.match(logs[0], /^wallet nonce: RPC lookup failed \(TIMEOUT\)/);
});

test("the diagnostic line is rate limited and carries no URL, address or message text", async () => {
  const c = clock(); const logs = [];
  const read = createNonceReader({ now: c.now, log: (m) => logs.push(m), cooldownMs: 15_000, logEveryMs: 60_000,
    makeProvider: () => ({ getTransactionCount: async () => { throw Object.assign(new Error(`GET https://user:secret@rpc.example/${ADDR} failed`), { code: "SERVER_ERROR" }); } }) });
  for (let i = 0; i < 4; i++) { assert.equal(await read(ADDR), null); c.advance(16_000); }   // failures at 0, 16, 32, 48 s
  assert.equal(logs.length, 1, "one line per minute");
  assert.match(logs[0], /SERVER_ERROR/); assert.ok(!/https?:|0x|secret|rpc\.example/.test(logs[0]));
  assert.equal(await read(ADDR), null);                                                      // 64 s: the minute is over
  assert.equal(logs.length, 2); assert.match(logs[1], /\+3 similar events suppressed/);
});

// A tiny JSON-RPC server that records which methods ethers sends.
async function rpcServer(handler) {
  const methods = [];
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const batch = [].concat(JSON.parse(body || "[]"));
      batch.forEach((p) => methods.push(p.method));
      handler(batch, res);
    });
  });
  srv.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${srv.address().port}`, methods, close: () => { sockets.forEach((s) => s.destroy()); srv.close(); } };
}

test("real ethers, healthy RPC: the network is static, so only eth_getTransactionCount is sent (no eth_chainId detection)", async () => {
  const rpc = await rpcServer((batch, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(batch.map((p) => ({ jsonrpc: "2.0", id: p.id, result: "0x5" })))); });
  try {
    const read = createNonceReader({ rpcUrl: rpc.url });
    assert.equal(await read(ADDR), 5);
    assert.equal(await read("0x" + "cd".repeat(20)), 5);
    assert.deepEqual(rpc.methods, ["eth_getTransactionCount", "eth_getTransactionCount"]);
  } finally { rpc.close(); }
});

test("real ethers, RPC that never answers: null within the limit, one request, and no detection loop left behind", async () => {
  const rpc = await rpcServer(() => { /* never answers */ });
  try {
    const read = createNonceReader({ rpcUrl: rpc.url, timeoutMs: 150, hardTimeoutMs: 400, log: () => {} });
    const t0 = Date.now();
    assert.equal(await read(ADDR), null);
    assert.ok(Date.now() - t0 < 1500, `ended in ${Date.now() - t0} ms`);
    await sleep(1400);                                   // the old code retried eth_chainId every second from a leaked provider
    assert.ok(!rpc.methods.includes("eth_chainId"), "no network detection request");
    assert.ok(rpc.methods.length <= 1, `at most the one lookup reached the RPC, saw ${rpc.methods.length}`);
  } finally { rpc.close(); }
});

// ── the route ──
async function app({ readNonce, rows = {}, ...opts }) {
  const server = express();
  const db = { get: (sql, params, cb) => cb(null, rows[params[0]] || undefined) };
  registerWalletSummaryRoute(server, { db, readNonce, ...opts });
  const srv = await new Promise((r) => { const s = server.listen(0, "127.0.0.1", () => r(s)); });
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${p}`); return { status: r.status, json: await r.json() }; };
  return { get, close: () => srv.close() };
}

test("route: same path, validation and response shape; a known nonce is cached for 30 s", async () => {
  const c = clock(); let calls = 0;
  const a = await app({ now: c.now, readNonce: async () => { calls += 1; return 12; }, rows: { [ADDR]: { whale_score: 2.5 } } });
  try {
    assert.deepEqual((await a.get("/api/wallet/not-an-address")).json, { error: "Invalid address: must be 0x + 40 hex chars" });
    assert.equal((await a.get("/api/wallet/not-an-address")).status, 400);
    const r = await a.get("/api/wallet/" + ADDR.toUpperCase().replace("0X", "0x"));
    assert.deepEqual(r.json, { wallet: ADDR, chainId: 5042, txCountFrom: 12, whaleScore: 2.5, inWhaleIndex: true });
    await a.get("/api/wallet/" + ADDR); assert.equal(calls, 1, "cached");
    c.advance(30_001); await a.get("/api/wallet/" + ADDR); assert.equal(calls, 2, "and refreshed after 30 s");
    const unknown = await a.get("/api/wallet/" + "0x" + "cd".repeat(20));
    assert.deepEqual(unknown.json, { wallet: "0x" + "cd".repeat(20), chainId: 5042, txCountFrom: 12, whaleScore: null, inWhaleIndex: false });
  } finally { a.close(); }
});

test("route: an unknown nonce is null, answered with 200 and never cached", async () => {
  let calls = 0; let nonce = null;
  const a = await app({ readNonce: async () => { calls += 1; return nonce; } });
  try {
    const first = await a.get("/api/wallet/" + ADDR);
    assert.equal(first.status, 200); assert.equal(first.json.txCountFrom, null, "not 0");
    await a.get("/api/wallet/" + ADDR); assert.equal(calls, 2, "an unknown result is not cached");
    nonce = 0;                                            // a wallet that really sent nothing is a real zero
    assert.equal((await a.get("/api/wallet/" + ADDR)).json.txCountFrom, 0);
    await a.get("/api/wallet/" + ADDR); assert.equal(calls, 3, "and a known zero is cached like any other known value");
  } finally { a.close(); }
});

test("server.js no longer builds a provider per request; it uses the shared reader", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "dashboard", "server.js"), "utf8");
  assert.ok(!/JsonRpcProvider|getTransactionCount|walletCache/.test(src));
  assert.ok(/require\("\.\/wallet-summary"\)/.test(src) && /registerWalletSummaryRoute\(app/.test(src) && /createNonceReader\(/.test(src));
});
