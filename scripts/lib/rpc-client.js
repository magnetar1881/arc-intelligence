"use strict";
// Budgeted, strictly sequential JSON-RPC client used by the RPC diagnostics tool.
// Read-only: it only ever issues the JSON-RPC calls the caller asks for.
//
// Enforced here (not left to the caller):
//  - at most one request in flight (calls are queued)
//  - minimum delay between requests
//  - request budget and total runtime budget
//  - per-request timeout and bounded response size
//  - stop on rate limiting, stop on repeated failures, no automatic retries
//  - the endpoint URL (which may embed a key) never appears in errors or stats

const HARD_CAPS = Object.freeze({
  maxRequests: 200,
  maxRuntimeMs: 600_000,
  minDelayMsFloor: 500,
  maxBlockRange: 500,
});

const DEFAULTS = Object.freeze({
  timeoutMs: 10_000,
  minDelayMs: 2_000,
  maxRequests: 60,
  maxRuntimeMs: 180_000,
  maxConsecutiveFailures: 3,
  maxResponseBytes: 8 * 1024 * 1024,
});

class RpcError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = "RpcError";
    this.kind = kind;
    this.code = extra.code;
  }
}

class StoppedError extends RpcError {
  constructor(reason) {
    super("stopped", `RPC client stopped: ${reason}`);
    this.name = "StoppedError";
    this.reason = reason;
  }
}

// Replace the configured URL, its host, and any key-like path/query parts, plus any other URL.
function makeRedactor(url) {
  const tokens = [];
  try {
    const u = new URL(url);
    tokens.push(u.href, u.origin, u.host, u.hostname);
    for (const seg of u.pathname.split("/")) if (seg.length >= 8) tokens.push(seg);
    for (const v of u.searchParams.values()) if (v) tokens.push(v);
    if (u.username) tokens.push(u.username);
    if (u.password) tokens.push(u.password);
  } catch (_) {
    if (url) tokens.push(String(url));
  }
  tokens.sort((a, b) => b.length - a.length);
  return function redact(text) {
    let out = String(text);
    for (const t of tokens) if (t) out = out.split(t).join("[rpc]");
    return out.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "[rpc-url]");
  };
}

async function readBounded(res, limit) {
  const declared = Number(res.headers && res.headers.get ? res.headers.get("content-length") : NaN);
  if (Number.isFinite(declared) && declared > limit) {
    try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (_) { /* ignore */ }
    throw new RpcError("response_too_large", `response larger than ${limit} bytes`);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    const bytes = Buffer.byteLength(text);
    if (bytes > limit) throw new RpcError("response_too_large", `response larger than ${limit} bytes`);
    return { text, bytes };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      try { await reader.cancel(); } catch (_) { /* ignore */ }
      throw new RpcError("response_too_large", `response larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"), bytes: total };
}

const RATE_LIMIT_RE = /rate.?limit|too many requests|throttl|quota exceeded/i;

function createRpcClient(options = {}) {
  const o = { ...DEFAULTS, ...options };
  if (!o.url) throw new Error("RPC_URL is not set");
  const fetchImpl = o.fetchImpl || globalThis.fetch;
  const now = o.now || (() => performance.now());
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const redact = makeRedactor(o.url);

  const maxRequests = Math.min(o.maxRequests, HARD_CAPS.maxRequests);
  const maxRuntimeMs = Math.min(o.maxRuntimeMs, HARD_CAPS.maxRuntimeMs);
  const minDelayMs = Math.max(o.minDelayMs, HARD_CAPS.minDelayMsFloor);

  const stats = { requests: 0, ok: 0, failed: 0, latencies: [], responseBytes: 0, errorsByKind: {} };
  let stopped = null;
  let consecutiveFailures = 0;
  let lastEnd = null;
  let startedAt = null;
  let inflight = 0;
  let maxInflight = 0;
  let queue = Promise.resolve();

  function stop(reason) { if (!stopped) stopped = reason; }
  function fail(kind, message, code) {
    stats.failed += 1;
    stats.errorsByKind[kind] = (stats.errorsByKind[kind] || 0) + 1;
    consecutiveFailures += 1;
    if (kind === "rate_limited") stop("rate_limited");
    else if (consecutiveFailures >= o.maxConsecutiveFailures) stop("repeated_failures");
    return new RpcError(kind, redact(message), { code });
  }

  async function execute(method, params) {
    if (startedAt === null) startedAt = now();
    if (stopped) throw new StoppedError(stopped);
    if (stats.requests >= maxRequests) { stop("request_budget"); throw new StoppedError("request_budget"); }

    if (lastEnd !== null) {
      const wait = Math.max(0, lastEnd + minDelayMs - now());
      if (wait > 0) {
        if (now() + wait - startedAt >= maxRuntimeMs) { stop("time_budget"); throw new StoppedError("time_budget"); }
        await sleep(wait);
      }
    }
    if (now() - startedAt >= maxRuntimeMs) { stop("time_budget"); throw new StoppedError("time_budget"); }

    stats.requests += 1;
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    const t0 = now();
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, o.timeoutMs);

    try {
      let res;
      let body;
      try {
        res = await fetchImpl(o.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: stats.requests, method, params }),
          signal: ac.signal,
        });
        if (res.status === 429) throw fail("rate_limited", "HTTP 429 from RPC endpoint");
        if (!res.ok) throw fail("http_error", `HTTP ${res.status} from RPC endpoint`);
        body = await readBounded(res, o.maxResponseBytes);
      } catch (e) {
        if (e instanceof RpcError && e.kind !== "response_too_large") throw e;
        if (e instanceof RpcError) throw fail(e.kind, e.message);
        if (timedOut) throw fail("timeout", `request timed out after ${o.timeoutMs} ms`);
        throw fail("network", `request failed: ${e && e.message ? e.message : e}`);
      }

      stats.responseBytes += body.bytes;
      let json;
      try { json = JSON.parse(body.text); } catch (_) { throw fail("bad_json", "response was not valid JSON"); }
      if (json && json.error) {
        const code = json.error.code;
        const msg = String(json.error.message || "");
        if (RATE_LIMIT_RE.test(msg) || code === -32005) throw fail("rate_limited", `RPC error ${code}: ${msg}`, code);
        if (code === -32014) throw fail("head_lag", `RPC error ${code}: ${msg}`, code);
        throw fail("rpc_error", `RPC error ${code}: ${msg}`, code);
      }
      if (!json || !("result" in json)) throw fail("bad_json", "response had no result");

      consecutiveFailures = 0;
      stats.ok += 1;
      const latencyMs = now() - t0;
      stats.latencies.push(latencyMs);
      return { result: json.result, latencyMs, bytes: body.bytes };
    } finally {
      clearTimeout(timer);
      inflight -= 1;
      lastEnd = now();
    }
  }

  return {
    // Calls are queued so at most one request is ever in flight.
    call(method, params) {
      const p = queue.then(() => execute(method, params));
      queue = p.then(() => undefined, () => undefined);
      return p;
    },
    stats: () => ({ ...stats, latencies: [...stats.latencies], errorsByKind: { ...stats.errorsByKind } }),
    stopped: () => stopped,
    remainingRequests: () => Math.max(0, maxRequests - stats.requests),
    maxInflight: () => maxInflight,
    limits: () => ({ maxRequests, maxRuntimeMs, minDelayMs, timeoutMs: o.timeoutMs, maxResponseBytes: o.maxResponseBytes }),
    redact,
  };
}

module.exports = { createRpcClient, RpcError, StoppedError, makeRedactor, HARD_CAPS, DEFAULTS };
