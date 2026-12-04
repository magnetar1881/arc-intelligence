"use strict";
// Production JSON-RPC client for the adaptive scanner. Strictly sequential (concurrency 1),
// explicit timeout, bounded response size, typed errors, endpoint never appears in messages.

class RpcError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = "RpcError";
    this.kind = kind; // rate_limit | range_limit | timeout | head_lag | invalid | network | http | aborted
    this.retryAfterMs = extra.retryAfterMs || null;
    this.code = extra.code;
  }
}

function redactor(url) {
  let parts = [String(url)];
  try {
    const u = new URL(url);
    parts = [u.href, u.origin, u.host, ...u.pathname.split("/").filter((s) => s.length >= 8), ...[...u.searchParams.values()].filter(Boolean)];
  } catch (_) { /* keep raw */ }
  parts.sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text);
    for (const p of parts) if (p) out = out.split(p).join("[rpc]");
    return out.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "[rpc-url]");
  };
}

function parseRetryAfter(value) {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.min(secs * 1000, 600000);
  const when = Date.parse(value);
  return Number.isFinite(when) ? Math.max(0, Math.min(when - Date.now(), 600000)) : null;
}

function classifyRpcError(err) {
  const code = err && err.code;
  const msg = String((err && err.message) || "");
  if (code === -32014) return "head_lag"; // documented load-balancer lag near the head
  if (code === 429 || code === -32005 || /rate.?limit|too many requests|throttl/i.test(msg)) return "rate_limit";
  if (/range|exceed|too many (results|logs)|response size|limit|more than \d+ results/i.test(msg)) return "range_limit";
  return "invalid";
}

function createRpc({ url, timeoutMs = 10000, fetchImpl = globalThis.fetch, maxResponseBytes = 16 * 1024 * 1024 } = {}) {
  if (!url) throw new Error("RPC_URL is not set");
  const redact = redactor(url);
  let chain = Promise.resolve();
  let inflight = null;
  let seq = 0;
  const stats = { requests: 0, errors: 0, rateLimits: 0, bytes: 0, lastLatencyMs: null };

  async function post(payload) {
    const ac = new AbortController();
    inflight = ac;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    const t0 = Date.now();
    stats.requests += 1;
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: ac.signal });
      if (res.status === 429) throw new RpcError("rate_limit", "HTTP 429", { retryAfterMs: parseRetryAfter(res.headers && res.headers.get && res.headers.get("retry-after")) });
      if (!res.ok) throw new RpcError("http", `HTTP ${res.status}`);
      const text = await res.text();
      stats.bytes += text.length;
      if (text.length > maxResponseBytes) throw new RpcError("range_limit", "response too large");
      let body;
      try { body = JSON.parse(text); } catch (_) { throw new RpcError("invalid", "response is not JSON"); }
      stats.lastLatencyMs = Date.now() - t0;
      return { body, bytes: text.length, latencyMs: stats.lastLatencyMs };
    } catch (e) {
      stats.errors += 1;
      if (e instanceof RpcError) { if (e.kind === "rate_limit") stats.rateLimits += 1; throw e; }
      if (timedOut) throw new RpcError("timeout", `request timed out after ${timeoutMs} ms`);
      if (e && e.name === "AbortError") throw new RpcError("aborted", "request aborted");
      throw new RpcError("network", redact((e && e.message) || "network error"));
    } finally {
      clearTimeout(timer);
      inflight = null;
    }
  }

  function call(method, params) {
    const job = chain.then(async () => {
      const r = await post({ jsonrpc: "2.0", id: ++seq, method, params });
      if (r.body && r.body.error) {
        const kind = classifyRpcError(r.body.error);
        if (kind === "rate_limit") stats.rateLimits += 1;
        throw new RpcError(kind, redact(r.body.error.message || "rpc error"), { code: r.body.error.code });
      }
      if (!r.body || !("result" in r.body)) throw new RpcError("invalid", "missing result");
      return { result: r.body.result, bytes: r.bytes, latencyMs: r.latencyMs };
    });
    chain = job.catch(() => {});
    return job;
  }

  const hexToNumber = (h) => { if (typeof h !== "string" || !/^0x[0-9a-fA-F]+$/.test(h)) throw new RpcError("invalid", "bad quantity"); return Number(BigInt(h)); };

  return {
    stats,
    abort() { if (inflight) inflight.abort(); },
    async chainId() { return hexToNumber((await call("eth_chainId", [])).result); },
    async blockNumber() { return hexToNumber((await call("eth_blockNumber", [])).result); },
    async getLogs({ fromBlock, toBlock, address, topics }) {
      // Never send a malformed or unbounded request: integers, ordered, and within the hard range cap.
      if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock) || fromBlock < 0 || toBlock < fromBlock || toBlock - fromBlock + 1 > MAX_LOG_RANGE) {
        throw new RpcError("invalid_request", `refusing eth_getLogs for range ${fromBlock}-${toBlock}`);
      }
      const r = await call("eth_getLogs", [{ fromBlock: "0x" + fromBlock.toString(16), toBlock: "0x" + toBlock.toString(16), address, topics }]);
      if (!Array.isArray(r.result)) throw new RpcError("invalid", "eth_getLogs result is not an array");
      return { logs: r.result, bytes: r.bytes, latencyMs: r.latencyMs };
    },
    // One JSON-RPC batch request (verified supported on the Arc public endpoint) for distinct block numbers.
    async getBlocks(numbers) {
      const out = new Map();
      if (!numbers.length) return out;
      const job = chain.then(async () => {
        const payload = numbers.map((n, i) => ({ jsonrpc: "2.0", id: i + 1, method: "eth_getBlockByNumber", params: ["0x" + n.toString(16), false] }));
        const { body } = await post(payload);
        if (!Array.isArray(body)) throw new RpcError("invalid", "batch response is not an array");
        const seenIds = new Set();
        for (const item of body) {
          const n = item && numbers[item.id - 1];
          if (n === undefined || seenIds.has(item.id)) throw new RpcError("integrity", "block batch response has an unknown or repeated id");
          seenIds.add(item.id);
          if (item.error || !item.result) continue; // unresolved blocks stay unknown, never guessed
          const r = item.result;
          if (typeof r.number !== "string" || !/^0x[0-9a-fA-F]+$/.test(r.number) || Number(BigInt(r.number)) !== n) throw new RpcError("integrity", `block ${n}: response carries a different block number`);
          const ts = r.timestamp;
          if (typeof ts !== "string" || !/^0x[0-9a-fA-F]{1,12}$/.test(ts)) throw new RpcError("integrity", `block ${n}: malformed timestamp`);
          const hash = r.hash === undefined || r.hash === null ? null : String(r.hash);
          if (hash !== null && !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new RpcError("integrity", `block ${n}: malformed block hash`);
          out.set(n, { timestamp: Number(BigInt(ts)), hash });
        }
        return out;
      });
      chain = job.catch(() => {});
      return job;
    },
  };
}

const MAX_LOG_RANGE = 500; // hard cap, equal to the largest configurable batch

module.exports = { MAX_LOG_RANGE, createRpc, RpcError, classifyRpcError, parseRetryAfter, redactor };
