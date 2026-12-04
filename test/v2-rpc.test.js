"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRpc, RpcError, classifyRpcError, parseRetryAfter } = require("../src/v2/rpc");

const URL_WITH_KEY = "https://rpc.example.invalid/v2/SECRETKEY123456?apikey=TOPSECRETVALUE";
const json = (obj, init = {}) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" }, ...init });

test("HTTP 429 becomes a rate_limit error and Retry-After is parsed", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async () => new Response("", { status: 429, headers: { "retry-after": "7" } }) });
  await assert.rejects(rpc.blockNumber(), (e) => e instanceof RpcError && e.kind === "rate_limit" && e.retryAfterMs === 7000);
  assert.equal(rpc.stats.rateLimits, 1);
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(null), null);
  assert.ok(parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) <= 5000);
});

test("provider specific errors are classified", () => {
  assert.equal(classifyRpcError({ code: -32014, message: "block not found" }), "head_lag");
  assert.equal(classifyRpcError({ code: -32005, message: "limit exceeded" }), "rate_limit");
  assert.equal(classifyRpcError({ code: -32000, message: "Too Many Requests" }), "rate_limit");
  assert.equal(classifyRpcError({ code: -32602, message: "query exceeds max block range 1000" }), "range_limit");
  assert.equal(classifyRpcError({ code: -32000, message: "something odd" }), "invalid");
});

test("JSON-RPC errors surface typed errors without leaking the endpoint", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async () => json({ jsonrpc: "2.0", id: 1, error: { code: -32014, message: `block missing at ${URL_WITH_KEY}` } }) });
  await assert.rejects(rpc.blockNumber(), (e) => {
    assert.equal(e.kind, "head_lag");
    assert.ok(!e.message.includes("SECRETKEY123456") && !e.message.includes("rpc.example.invalid") && !e.message.includes("TOPSECRETVALUE"));
    return true;
  });
});

test("network errors never include the configured URL", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${URL_WITH_KEY}`); } });
  await assert.rejects(rpc.chainId(), (e) => {
    assert.equal(e.kind, "network");
    assert.ok(!/SECRETKEY123456|TOPSECRETVALUE|rpc\.example\.invalid/.test(e.message));
    return true;
  });
});

test("requests have an explicit timeout", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, timeoutMs: 30, fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))) });
  await assert.rejects(rpc.blockNumber(), (e) => e.kind === "timeout");
});

test("abort() cancels the in-flight request with an aborted error", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, timeoutMs: 5000, fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))) });
  const p = rpc.blockNumber();
  await new Promise((r) => setTimeout(r, 10));
  rpc.abort();
  await assert.rejects(p, (e) => e.kind === "aborted");
});

test("requests are strictly sequential even when callers do not wait", async () => {
  let active = 0, peak = 0;
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async (url, init) => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
    return json({ jsonrpc: "2.0", id: 1, result: "0x10" });
  } });
  const results = await Promise.all([rpc.blockNumber(), rpc.blockNumber(), rpc.chainId(), rpc.blockNumber()]);
  assert.deepEqual(results, [16, 16, 16, 16]);
  assert.equal(peak, 1);
});

test("getLogs validates the response and the batch call resolves block timestamps", async () => {
  const seen = [];
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    if (Array.isArray(body)) return json(body.map((b) => (b.params[0] === "0x2" ? { jsonrpc: "2.0", id: b.id, result: null } : { jsonrpc: "2.0", id: b.id, result: { number: b.params[0], timestamp: "0x6b0f1a80", hash: "0x" + "ab".repeat(32) } })));
    return json({ jsonrpc: "2.0", id: body.id, result: body.method === "eth_getLogs" ? [] : "0x1" });
  } });
  const logs = await rpc.getLogs({ fromBlock: 255, toBlock: 256, address: ["0xabc"], topics: ["0xdef"] });
  assert.deepEqual(logs.logs, []);
  assert.equal(seen[0].params[0].fromBlock, "0xff");
  assert.equal(seen[0].params[0].toBlock, "0x100");
  const blocks = await rpc.getBlocks([1, 2, 3]);
  assert.equal(seen.length, 2); // ONE request for three blocks
  assert.equal(blocks.get(1).timestamp, 0x6b0f1a80);
  assert.equal(blocks.has(2), false); // a missing block is unknown, not guessed
  assert.equal(blocks.get(3).hash, "0x" + "ab".repeat(32));
});

test("non array getLogs results and non array batch results are invalid", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async () => json({ jsonrpc: "2.0", id: 1, result: { not: "an array" } }) });
  await assert.rejects(rpc.getLogs({ fromBlock: 1, toBlock: 2, address: [], topics: [] }), (e) => e.kind === "invalid");
  await assert.rejects(rpc.getBlocks([1]), (e) => e.kind === "invalid");
});

test("oversized responses are rejected", async () => {
  const rpc = createRpc({ url: URL_WITH_KEY, maxResponseBytes: 100, fetchImpl: async () => json({ jsonrpc: "2.0", id: 1, result: "x".repeat(500) }) });
  await assert.rejects(rpc.blockNumber(), (e) => e.kind === "range_limit");
});

test("HTTP errors and non JSON bodies are reported without retrying inside the client", async () => {
  let calls = 0;
  const rpc = createRpc({ url: URL_WITH_KEY, fetchImpl: async () => { calls += 1; return calls === 1 ? new Response("bad gateway", { status: 502 }) : new Response("<html>", { status: 200 }); } });
  await assert.rejects(rpc.blockNumber(), (e) => e.kind === "http");
  await assert.rejects(rpc.blockNumber(), (e) => e.kind === "invalid");
  assert.equal(calls, 2);
});
