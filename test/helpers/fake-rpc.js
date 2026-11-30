"use strict";
// Scripted in-memory chain for scanner tests. It implements the same interface as src/v2/rpc.js.

const { RpcError } = require("../../src/v2/rpc");

class FakeRpc {
  constructor({ chainId = 5042, head = 1000, logs = [] } = {}) {
    this.chain = chainId;
    this.headValue = head;
    this.logs = logs; // raw RPC-shaped logs
    this.calls = []; // { from, to }
    this.script = []; // queued errors/latencies for getLogs
    this.headScript = [];
    this.blockScript = [];
    this.blockCalls = [];
    this.maxRange = Infinity;
    this.aborted = 0;
    this.stats = { requests: 0, errors: 0, rateLimits: 0, bytes: 0, lastLatencyMs: null };
    this.delayMs = 0;
  }
  abort() { this.aborted += 1; }
  async chainId() { return this.chain; }
  async blockNumber() {
    const next = this.headScript.shift();
    if (next instanceof Error) throw next;
    return this.headValue;
  }
  async getLogs({ fromBlock, toBlock }) {
    this.calls.push({ from: fromBlock, to: toBlock });
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const step = this.script.shift();
    if (step instanceof Error) throw step;
    if (toBlock - fromBlock + 1 > this.maxRange) throw new RpcError("range_limit", "block range too large");
    const logs = this.logs.filter((l) => {
      const b = Number(BigInt(l.blockNumber));
      return b >= fromBlock && b <= toBlock;
    });
    return { logs, bytes: JSON.stringify(logs).length, latencyMs: (step && step.latencyMs) || 5 };
  }
  async getBlocks(numbers) {
    this.blockCalls.push([...numbers]);
    const step = this.blockScript.shift();
    if (step instanceof Error) throw step;
    return new Map(numbers.map((n) => [n, { timestamp: 1790000000 + n, hash: "0x" + n.toString(16).padStart(64, "0") }]));
  }
}

module.exports = { FakeRpc, RpcError };
