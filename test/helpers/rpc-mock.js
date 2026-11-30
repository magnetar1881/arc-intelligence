"use strict";
// Mocked JSON-RPC transport for the diagnostics tests. No network is ever used.

const { TRANSFER_TOPIC } = require("../../scripts/lib/log-analysis");

const pad = (addr) => "0x" + "0".repeat(24) + addr.slice(2).toLowerCase();
const hash = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const word = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");

function makeLog({ emitter, from, to, value, block = 1000, tx = 1, index = 0, removed = false }) {
  return {
    address: emitter,
    topics: [TRANSFER_TOPIC, pad(from), pad(to)],
    data: word(value),
    transactionHash: hash(tx),
    blockNumber: "0x" + block.toString(16),
    logIndex: "0x" + index.toString(16),
    removed,
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

// Fake clock so tests never really wait. `fetch` advances it by `latency` ms per request.
function makeClock() {
  const c = { t: 0, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.sleeps.push(ms); c.t += ms; };
  return c;
}

function makeFetch({ clock, chainId = 5042, head = 60_000_000, secondsPerBlock = 0.5, logsFor = () => [], latency = 5, handler = null } = {}) {
  const calls = [];
  let inflight = 0;
  let maxInflight = 0;
  const fn = async (url, init) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      const body = JSON.parse(init.body);
      calls.push({ method: body.method, params: body.params, url });
      if (clock) clock.t += latency;
      await Promise.resolve();
      if (handler) {
        const custom = await handler(body, init);
        if (custom) return custom;
      }
      let result;
      if (body.method === "eth_chainId") result = "0x" + chainId.toString(16);
      else if (body.method === "eth_blockNumber") result = "0x" + head.toString(16);
      else if (body.method === "eth_getBlockByNumber") {
        const n = Number(BigInt(body.params[0]));
        result = { number: body.params[0], timestamp: "0x" + Math.floor(1_700_000_000 + n * secondsPerBlock).toString(16) };
      } else if (body.method === "eth_getLogs") {
        const f = body.params[0];
        result = logsFor(Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock)), f);
      } else return jsonResponse({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } });
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result });
    } finally {
      inflight -= 1;
    }
  };
  fn.calls = calls;
  fn.maxInflight = () => maxInflight;
  return fn;
}

module.exports = { makeLog, makeFetch, makeClock, jsonResponse, pad, hash, word };
