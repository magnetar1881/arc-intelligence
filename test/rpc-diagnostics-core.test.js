"use strict";
// Offline tests (mocked RPC only). Nothing here touches the network or any database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const L = require("../scripts/lib/log-analysis");
const { createRpcClient, StoppedError, RpcError, HARD_CAPS } = require("../scripts/lib/rpc-client");
const { makeLog, makeFetch, makeClock, jsonResponse } = require("./helpers/rpc-mock");

const A = "0x" + "aa".repeat(20);
const B = "0x" + "bb".repeat(20);
const URL_SECRET = "https://rpc.example.invalid/v2/SECRETKEY123456";
const mk = (extra = {}) => createRpcClient({ url: URL_SECRET, ...extra });

function analyze(logs, opts = {}) {
  const acc = L.emptyAnalysis();
  const sink = [];
  L.analyzeLogs(logs, acc, opts.seen || new Set(), { thresholdUnits: 100000n, sink, ...opts });
  return { acc, sink };
}

// ---------- decoding and classification ----------
test("USDC 18-decimal decoding is exact and threshold is inclusive", () => {
  const exact = 100000n * 10n ** 18n;
  const { acc, sink } = analyze([
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: 123456789012345678901n, index: 0 }),
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: exact, index: 1 }),
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: exact - 1n, index: 2 }),
  ]);
  assert.equal(ethers.formatUnits(sink[0].value, sink[0].decimals), "123.456789012345678901");
  assert.equal(acc.bySource.USDC_SYSTEM.atOrAboveThreshold, 1);
  assert.equal(acc.bySource.USDC_SYSTEM.belowThreshold, 2);
});

test("EURC 6-decimal decoding and threshold", () => {
  const { acc, sink } = analyze([
    makeLog({ emitter: L.EURC, from: A, to: B, value: 100000n * 10n ** 6n, index: 0 }),
    makeLog({ emitter: L.EURC, from: A, to: B, value: 100000n * 10n ** 6n - 1n, index: 1 }),
  ]);
  assert.equal(sink[0].decimals, 6);
  assert.equal(ethers.formatUnits(sink[1].value, 6), "99999.999999");
  assert.equal(acc.bySource.EURC.atOrAboveThreshold, 1);
  assert.equal(acc.bySource.EURC.belowThreshold, 1);
});

test("large integers keep full precision (BigInt)", () => {
  const max = 2n ** 256n - 1n;
  const big = 2n ** 255n + 12345n;
  const { acc, sink } = analyze([
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: max, index: 0 }),
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: big, index: 1 }),
  ]);
  assert.equal(sink[0].value, max);
  assert.equal(sink[1].value, big);
  assert.equal(acc.bySource.USDC_SYSTEM.transferVolumeRaw, max + big);
  assert.equal(acc.bySource.USDC_SYSTEM.atOrAboveThreshold, 2);
});

test("mint and burn are classified from the zero address", () => {
  const { acc, sink } = analyze([
    makeLog({ emitter: L.SYSTEM_EMITTER, from: L.ZERO, to: B, value: 5n, index: 0 }),
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: L.ZERO, value: 6n, index: 1 }),
    makeLog({ emitter: L.EURC, from: A, to: B, value: 7n, index: 2 }),
  ]);
  assert.deepEqual(sink.map((r) => r.kind), ["MINT", "BURN", "TRANSFER"]);
  assert.equal(acc.bySource.USDC_SYSTEM.mint, 1);
  assert.equal(acc.bySource.USDC_SYSTEM.burn, 1);
  assert.equal(acc.bySource.EURC.transfer, 1);
  assert.equal(acc.bySource.USDC_SYSTEM.transferVolumeRaw, 0n); // mint/burn are not ordinary volume
});

test("malformed logs are counted by reason and excluded from statistics", () => {
  const good = makeLog({ emitter: L.EURC, from: A, to: B, value: 1n, index: 0 });
  const bad = [
    { ...good, data: "0x" },
    { ...good, topics: [...good.topics, "0x" + "00".repeat(32)] },
    { ...good, topics: [good.topics[0], "0x1234", good.topics[2]] },
    { ...good, removed: true },
    { ...good, address: "0x" + "99".repeat(20) },
    { ...good, topics: ["0x" + "11".repeat(32), good.topics[1], good.topics[2]] },
    { ...good, transactionHash: undefined },
    { ...good, logIndex: "zz" },
    null,
  ];
  const { acc } = analyze([good, ...bad]);
  assert.equal(acc.malformed, bad.length);
  assert.equal(acc.bySource.EURC.total, 1);
  for (const reason of ["bad_data", "topic_count", "bad_address_topic", "removed", "unexpected_emitter", "wrong_topic0", "bad_tx_hash", "bad_position", "not_an_object"]) {
    assert.ok(acc.malformedReasons[reason] >= 1, `missing reason ${reason}`);
  }
});

test("duplicate event identities (chain, tx hash, log index) are detected, also across windows", () => {
  const seen = new Set();
  const log = makeLog({ emitter: L.EURC, from: A, to: B, value: 1n, tx: 9, index: 3 });
  const a = analyze([log, log], { seen });
  const b = analyze([log], { seen });
  assert.equal(a.acc.duplicates, 1);
  assert.equal(b.acc.duplicates, 1);
  assert.equal(a.acc.bySource.EURC.total, 1);
  assert.equal(b.acc.bySource.EURC.total, 0);
  // same tx, different log index is NOT a duplicate
  const c = analyze([log, { ...log, logIndex: "0x4" }], { seen: new Set() });
  assert.equal(c.acc.duplicates, 0);
  assert.equal(c.acc.bySource.EURC.total, 2);
});

test("native vs ERC-20 USDC comparison measures twins instead of assuming them", () => {
  const sys = (tx, i, from, to, v) => makeLog({ emitter: L.SYSTEM_EMITTER, from, to, value: v, tx, index: i });
  const erc = (tx, i, from, to, v) => makeLog({ emitter: L.USDC_ERC20, from, to, value: v, tx, index: i });
  const { sink } = analyze([
    sys(1, 0, A, B, 50n * 10n ** 18n), erc(1, 1, A, B, 50n * 10n ** 6n), // twin
    sys(2, 0, A, B, 7n * 10n ** 18n), //                                     native send only
    erc(3, 0, A, B, 0n), //                                                  zero-value ERC-20, no native log
    erc(4, 0, A, A, 5n), //                                                  self transfer, no native log
    sys(5, 0, A, B, 9n * 10n ** 18n), erc(5, 1, A, B, 8n * 10n ** 6n), //    value mismatch
  ]);
  const c = L.compareNativeVsErc20(sink);
  assert.deepEqual(
    [c.systemTotal, c.erc20Total, c.erc20MatchedToSystem, c.erc20Unmatched],
    [3, 4, 1, 3],
  );
  assert.deepEqual([c.unmatchedZeroValue, c.unmatchedSelfTransfer, c.unmatchedOther], [1, 1, 1]);
  assert.deepEqual([c.systemWithErc20Twin, c.systemWithoutErc20Twin], [1, 2]);
});

test("transfer sources match the production scanner configuration", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/scanner/blockScanner.js"), "utf8").toLowerCase();
  for (const a of [L.SYSTEM_EMITTER, L.USDC_ERC20, L.EURC]) assert.ok(src.includes(a), `scanner no longer references ${a}`);
  assert.ok(src.includes(L.TRANSFER_TOPIC));
});

// ---------- RPC client limits ----------
test("request budget is enforced before the network is touched", async () => {
  const clock = makeClock();
  const f = makeFetch({ clock });
  const c = mk({ fetchImpl: f, now: clock.now, sleep: clock.sleep, maxRequests: 3 });
  for (let i = 0; i < 3; i += 1) await c.call("eth_chainId", []);
  await assert.rejects(() => c.call("eth_chainId", []), (e) => e instanceof StoppedError && e.reason === "request_budget");
  assert.equal(f.calls.length, 3);
  assert.equal(c.stats().requests, 3);
});

test("hard cap on the request budget cannot be raised by configuration", () => {
  assert.equal(mk({ maxRequests: 100000 }).limits().maxRequests, HARD_CAPS.maxRequests);
  assert.equal(mk({ minDelayMs: 1 }).limits().minDelayMs, HARD_CAPS.minDelayMsFloor);
});

test("at most one request in flight and a minimum delay between requests", async () => {
  const clock = makeClock();
  const f = makeFetch({ clock });
  const c = mk({ fetchImpl: f, now: clock.now, sleep: clock.sleep, minDelayMs: 2000 });
  await Promise.all([c.call("eth_chainId", []), c.call("eth_blockNumber", []), c.call("eth_chainId", [])]);
  assert.equal(f.maxInflight(), 1);
  assert.equal(c.maxInflight(), 1);
  assert.equal(clock.sleeps.length, 2); // the first request does not wait
  for (const s of clock.sleeps) assert.ok(s >= 2000 - 5 && s <= 2000, `delay ${s}`);
});

test("request timeout is explicit and counted as a failure", async () => {
  const hang = (_url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const c = mk({ fetchImpl: hang, timeoutMs: 40, sleep: async () => {} });
  await assert.rejects(() => c.call("eth_chainId", []), (e) => e instanceof RpcError && e.kind === "timeout");
  assert.equal(c.stats().failed, 1);
  assert.equal(c.stats().errorsByKind.timeout, 1);
});

test("rate limiting (HTTP 429 or JSON-RPC) stops the run immediately", async () => {
  for (const make of [
    () => new Response("", { status: 429 }),
    () => jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit exceeded" } }),
    () => jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Too many requests" } }),
  ]) {
    let n = 0;
    const clock = makeClock();
    const c = mk({ fetchImpl: async () => { n += 1; return make(); }, now: clock.now, sleep: clock.sleep });
    await assert.rejects(() => c.call("eth_getLogs", []), (e) => e.kind === "rate_limited");
    assert.equal(c.stopped(), "rate_limited");
    await assert.rejects(() => c.call("eth_getLogs", []), (e) => e instanceof StoppedError);
    assert.equal(n, 1, "no retry after a rate limit");
  }
});

test("repeated failures stop the run; a success resets the counter", async () => {
  const clock = makeClock();
  let mode = "fail";
  const f = async () => (mode === "fail" ? new Response("boom", { status: 500 }) : jsonResponse({ jsonrpc: "2.0", id: 1, result: "0x1" }));
  const c = mk({ fetchImpl: f, now: clock.now, sleep: clock.sleep, maxConsecutiveFailures: 3 });
  await assert.rejects(() => c.call("x", []));
  await assert.rejects(() => c.call("x", []));
  mode = "ok";
  await c.call("x", []);
  mode = "fail";
  await assert.rejects(() => c.call("x", []));
  await assert.rejects(() => c.call("x", []));
  await assert.rejects(() => c.call("x", []));
  assert.equal(c.stopped(), "repeated_failures");
  await assert.rejects(() => c.call("x", []), (e) => e instanceof StoppedError);
});

test("near-head -32014 is recorded as a failure and is not retried automatically", async () => {
  let n = 0;
  const clock = makeClock();
  const f = async () => { n += 1; return jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32014, message: "block not found" } }); };
  const c = mk({ fetchImpl: f, now: clock.now, sleep: clock.sleep });
  await assert.rejects(() => c.call("eth_getLogs", []), (e) => e.kind === "head_lag" && e.code === -32014);
  assert.equal(n, 1);
});

test("oversized responses are rejected instead of buffered", async () => {
  const clock = makeClock();
  const big = async () => new Response("x".repeat(5000), { status: 200 });
  const c = mk({ fetchImpl: big, now: clock.now, sleep: clock.sleep, maxResponseBytes: 1000 });
  await assert.rejects(() => c.call("eth_getLogs", []), (e) => e.kind === "response_too_large");
});

test("runtime budget stops the run", async () => {
  const clock = makeClock();
  const f = makeFetch({ clock });
  const c = mk({ fetchImpl: f, now: clock.now, sleep: clock.sleep, maxRuntimeMs: 3000, minDelayMs: 2000 });
  await c.call("eth_chainId", []);
  await c.call("eth_chainId", []);
  await assert.rejects(() => c.call("eth_chainId", []), (e) => e instanceof StoppedError && e.reason === "time_budget");
});

test("the RPC URL and its key never appear in errors", async () => {
  const clock = makeClock();
  const f = async () => { throw new Error(`connect ECONNREFUSED ${URL_SECRET} (host rpc.example.invalid)`); };
  const c = mk({ fetchImpl: f, now: clock.now, sleep: clock.sleep });
  await assert.rejects(() => c.call("eth_chainId", []), (e) => {
    assert.ok(!e.message.includes("SECRETKEY123456"));
    assert.ok(!e.message.includes("rpc.example.invalid"));
    return true;
  });
  assert.ok(!JSON.stringify(c.stats()).includes("SECRETKEY123456"));
});

// ---------- threshold semantics, self transfers ----------
test("threshold counts keep ordinary transfers apart from mint and burn (like the whale feed)", () => {
  const big = 500000n * 10n ** 18n;
  const { acc } = analyze([
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: big, index: 0 }), //       ordinary, >= threshold
    makeLog({ emitter: L.SYSTEM_EMITTER, from: L.ZERO, to: B, value: big, index: 1 }), //  mint, >= threshold
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: L.ZERO, value: big, index: 2 }), //  burn, >= threshold
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: 5n, index: 3 }), //        ordinary, below
  ]);
  const s = acc.bySource.USDC_SYSTEM;
  assert.equal(s.atOrAboveThreshold, 3);
  assert.equal(s.ordinaryAtOrAbove, 1);
  assert.equal(s.mintBurnAtOrAbove, 2);
  assert.equal(s.ordinaryBelow, 1);
});

test("self transfers and zero-value logs are counted per source", () => {
  const { acc } = analyze([
    makeLog({ emitter: L.USDC_ERC20, from: A, to: A, value: 5n, index: 0 }),
    makeLog({ emitter: L.USDC_ERC20, from: A, to: B, value: 0n, index: 1 }),
    makeLog({ emitter: L.SYSTEM_EMITTER, from: A, to: B, value: 5n, index: 2 }),
  ]);
  assert.equal(acc.bySource.USDC_ERC20.selfTransfer, 1);
  assert.equal(acc.bySource.USDC_ERC20.zeroValue, 1);
  assert.equal(acc.bySource.USDC_SYSTEM.selfTransfer, 0);
  assert.equal(acc.bySource.USDC_SYSTEM.zeroValue, 0);
});
