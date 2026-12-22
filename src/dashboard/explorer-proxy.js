"use strict";
// Resilient server-side proxy for the Arc explorer APIs read by the wallet profile page.
//
//   /api/explorer/txlist    explorer.arc.io  account/txlist
//   /api/explorer/tokentx   explorer.arc.io  account/tokentx
//   /api/explorer/tokens    explorer.arc.io  account/tokenlist, then api.arc-scan.org as the fallback
//   /api/arcscan/txlist     api.arc-scan.org account/txlist
//
// Behaviour (all of it is deliberate, see test/explorer-proxy.test.js):
//   - successful responses are cached (TtlCache: bounded, identical in-flight requests are coalesced);
//   - when the upstream fails, a previously cached successful response is served as stale
//     (headers `X-Lensora-Data: stale` and `Age`) instead of an error;
//   - one cooldown per upstream host is shared by every route and address: after a 429 (honouring
//     Retry-After) or an upstream failure no request leaves this server until it ends. There are no retries;
//   - failures and misleading bodies are never cached and never turned into an empty result;
//   - an upstream 429 becomes HTTP 503 with a Retry-After header. Errors never contain a URL or an address;
//   - timed-out requests are destroyed;
//   - diagnostics are logged at most once per minute per host and reason, without URLs, addresses or secrets.

const https = require("https");
const { TtlCache } = require("../v2/cache");

const EXPLORER_BASE = "https://explorer.arc.io";
const ARCSCAN_BASE = "https://api.arc-scan.org";
const USER_AGENT = "Mozilla/5.0 (compatible; lensora/1.0)";
const ADDRESS = /^0x[0-9a-f]{40}$/;

const DEFAULTS = {
  timeoutMs: 8_000,                 // whole request, headers and body
  maxBodyBytes: 2_000_000,
  ttlMs: 30_000,                    // how long a response counts as fresh
  maxEntries: 500,                  // bounded cache (LRU)
  maxStaleMs: 6 * 3_600_000,        // never serve a stale response older than this
  cooldownLadderMs: [15_000, 30_000, 60_000, 120_000], // used when the upstream sends no Retry-After
  minRetryAfterMs: 1_000,
  maxRetryAfterMs: 300_000,         // an upstream Retry-After is respected up to this bound
  logEveryMs: 60_000,
};

// An explicit "nothing here" answer. Anything else with status "0" is an upstream problem, not an empty result.
const EMPTY_OK = /^no (transactions|token transfers|tokens) found\b/i;
const RATE_LIMIT_TEXT = /rate limit|too many|max (calls|rate)|throttl/i;

class UpstreamError extends Error {
  constructor(kind, retryAfterMs, detail) {
    super(detail || kind);
    this.kind = kind;                  // "rate_limited" | "unavailable"
    this.retryAfterMs = retryAfterMs;
  }
}

// Retry-After: whole seconds, or an HTTP date written in GMT. Anything else is invalid and returns null, so the
// caller falls back to its own cooldown (Date.parse alone is far too lenient: it reads "1.5" or "2 3" as dates).
const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
const HTTP_DATE_IMF = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \\d{2} (?:${MONTHS}) \\d{4} \\d{2}:\\d{2}:\\d{2} GMT$`, "i");
const HTTP_DATE_RFC850 = new RegExp(`^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \\d{2}-(?:${MONTHS})-\\d{2} \\d{2}:\\d{2}:\\d{2} GMT$`, "i");
function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null;
  const s = String(Array.isArray(value) ? value[0] : value).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  if (HTTP_DATE_IMF.test(s) || HTTP_DATE_RFC850.test(s)) {
    const t = Date.parse(s);
    if (Number.isFinite(t)) return Math.max(0, t - now);
  }
  return null;
}

// One HTTPS GET. The body is only parsed for a 200, so a 429 with an HTML page is still a 429.
// The request is destroyed on timeout, on an oversized body and on any failure.
function createFetcher({ get = https.get } = {}) {
  return function fetchJson(url, { timeoutMs, maxBodyBytes }) {
    return new Promise((resolve, reject) => {
      let finished = false;
      let timer = null;
      let req = null;
      const finish = (fn, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        fn(value);
      };
      const fail = (code) => {
        if (finished) return;                    // already settled: nothing left to destroy
        try { if (req) req.destroy(); } catch (_) { /* already gone */ }
        const e = new Error(code); e.code = code; finish(reject, e);
      };
      timer = setTimeout(() => fail("timeout"), timeoutMs);
      req = get(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > maxBodyBytes) return fail("too_large");
          chunks.push(c);
        });
        res.on("error", () => fail("network"));
        res.on("end", () => {
          if (finished) return;
          const status = res.statusCode;
          const retryAfter = res.headers ? res.headers["retry-after"] : null;
          if (status !== 200) return finish(resolve, { status, retryAfter, body: null });
          try { finish(resolve, { status, retryAfter, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
          catch (_) { fail("parse_error"); }
        });
      });
      req.on("error", () => fail("network"));
    });
  };
}

function createExplorerProxy(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const now = opts.now || Date.now;
  const log = opts.log || ((m) => console.log(m));
  const fetchJson = opts.fetchJson || createFetcher();
  const cache = new TtlCache({ maxEntries: cfg.maxEntries, ttlMs: cfg.ttlMs, now });
  const hosts = new Map();      // host -> { until, streak, reason }
  const logState = new Map();   // "host:reason" -> { at, suppressed }

  // ── diagnostics: at most one line per minute per key, no URLs, no addresses ──
  function note(key, message) {
    const t = now();
    const s = logState.get(key) || { at: -Infinity, suppressed: 0 };
    if (t - s.at < cfg.logEveryMs) { s.suppressed += 1; logState.set(key, s); return; }
    const extra = s.suppressed ? ` (+${s.suppressed} similar events suppressed)` : "";
    logState.set(key, { at: t, suppressed: 0 });
    try { log(`explorer proxy: ${message}${extra}`); } catch (_) { /* logging must never break a request */ }
  }

  // ── shared cooldown, one per upstream host ──
  function cooldownLeft(host) {
    const h = hosts.get(host);
    return h && now() < h.until ? h.until - now() : 0;
  }
  function trip(host, reason, retryAfterMs, what) {
    const h = hosts.get(host) || { until: 0, streak: 0, reason };
    const bounded = retryAfterMs != null
      ? Math.min(Math.max(retryAfterMs, cfg.minRetryAfterMs), cfg.maxRetryAfterMs)
      : null;
    if (now() < h.until) {
      // Already cooling: concurrent failures do not escalate the fallback level, but a valid upstream Retry-After
      // that ends later still counts, otherwise it would be ignored and the upstream asked again too early.
      if (bounded != null && now() + bounded > h.until) {
        h.until = now() + bounded; h.reason = reason;
        note(`${host}:${reason}`, `${host} ${what}; cooldown extended to ${Math.round(bounded / 1000)}s (upstream Retry-After)`);
      }
      return h.until - now();
    }
    h.streak += 1;
    const ladder = cfg.cooldownLadderMs;
    const ms = bounded != null ? bounded : ladder[Math.min(h.streak - 1, ladder.length - 1)];
    h.until = now() + ms; h.reason = reason; hosts.set(host, h);
    note(`${host}:${reason}`, `${host} ${what}; cooling down for ${Math.round(ms / 1000)}s `
      + `(${retryAfterMs != null ? "upstream Retry-After" : "fallback"}, failures in a row: ${h.streak})`);
    return ms;
  }
  function recovered(host) {
    const h = hosts.get(host);
    if (h) h.streak = 0;
  }

  // One upstream call. Never retries. Returns the parsed body of a 200, otherwise throws UpstreamError.
  async function callUpstream(host, url) {
    const left = cooldownLeft(host);
    if (left) throw new UpstreamError(hosts.get(host).reason, left, "cooldown");
    let r;
    try {
      r = await fetchJson(url, { timeoutMs: cfg.timeoutMs, maxBodyBytes: cfg.maxBodyBytes });
    } catch (e) {
      throw new UpstreamError("unavailable", trip(host, "unavailable", null, `request failed (${(e && e.code) || "error"})`));
    }
    if (r.status === 200) return r.body;
    if (r.status === 429) {
      throw new UpstreamError("rate_limited",
        trip(host, "rate_limited", parseRetryAfter(r.retryAfter, now()), "answered HTTP 429"));
    }
    if (r.status >= 500) {
      throw new UpstreamError("unavailable", trip(host, "unavailable", parseRetryAfter(r.retryAfter, now()), `answered HTTP ${r.status}`));
    }
    // Other 4xx: the request itself was refused. Not a reason to back off the whole host.
    throw new UpstreamError("unavailable", cfg.cooldownLadderMs[0], `HTTP ${r.status}`);
  }

  // A body only counts as a valid result when it is an array. Status "0" is valid only with an explicit "nothing found".
  function checkList(host, body) {
    const message = body && body.message != null ? String(body.message) : "";
    const resultText = body && typeof body.result === "string" ? body.result : "";
    if (body && typeof body === "object" && Array.isArray(body.result)) {
      if (String(body.status) !== "0") return;
      if (body.result.length === 0 && EMPTY_OK.test(message)) return;
    }
    const limited = RATE_LIMIT_TEXT.test(message) || RATE_LIMIT_TEXT.test(resultText);
    if (limited) throw new UpstreamError("rate_limited", trip(host, "rate_limited", null, "reported a rate limit in its answer"));
    if (body && typeof body === "object" && String(body.status) === "0") {
      // A status "0" answer we do not recognise (possibly a valid empty result worded differently) is not evidence that
      // the host is struggling: fail this request only. It is never cached and never turned into an empty result.
      note(`${host}:unrecognised`, `${host} answered status 0 with an unrecognised message; this request failed, no cooldown`);
      throw new UpstreamError("unavailable", cfg.cooldownLadderMs[0], "unrecognised status 0");
    }
    throw new UpstreamError("unavailable", trip(host, "unavailable", null, "returned an unusable answer"));
  }

  async function accountList(host, base, action, address) {
    const url = `${base}/api?module=account&action=${action}&address=${address}&sort=desc&page=1&offset=25`;
    const body = await callUpstream(host, url);
    checkList(host, body);
    recovered(host);
    return body;
  }

  function normalisePrimary(result) {
    return result.map((t) => ({
      symbol: t.symbol || "",
      contractAddress: (t.contractAddress || t.TokenAddress || "").toLowerCase(),
      balance: t.balance || t.value || "0",
      decimals: t.decimals != null ? t.decimals : null,
    }));
  }
  function normaliseFallback(items) {
    return items.map((t) => ({
      symbol: t.symbol || (t.token && t.token.symbol) || "",
      contractAddress: (t.contractAddress || (t.token && t.token.address) || t.address || "").toLowerCase(),
      balance: String(t.balance || t.value || t.amount || "0"),
      decimals: t.decimals != null ? t.decimals : ((t.token && t.token.decimals) ?? null),
    }));
  }

  // Token holdings: explorer tokenlist first, arc-scan as the fallback. An unrecognised fallback shape is an error, not [].
  async function tokenHoldings(address) {
    let first = null;
    try {
      const body = await callUpstream("explorer", `${EXPLORER_BASE}/api?module=account&action=tokenlist&address=${address}`);
      checkList("explorer", body);
      recovered("explorer");
      return normalisePrimary(body.result);
    } catch (e) { first = e; }
    try {
      const body = await callUpstream("arcscan", `${ARCSCAN_BASE}/v1/address/${address}/tokens`);
      const items = Array.isArray(body) ? body
        : (body && (Array.isArray(body.result) ? body.result : Array.isArray(body.items) ? body.items : Array.isArray(body.tokens) ? body.tokens : null));
      if (!items) {
        throw new UpstreamError("unavailable", trip("arcscan", "unavailable", null, "returned an unusable answer"));
      }
      recovered("arcscan");
      return normaliseFallback(items);
    } catch (second) {
      const a = first instanceof UpstreamError ? first : new UpstreamError("unavailable", cfg.cooldownLadderMs[0]);
      const b = second instanceof UpstreamError ? second : new UpstreamError("unavailable", cfg.cooldownLadderMs[0]);
      throw new UpstreamError(a.kind === "rate_limited" || b.kind === "rate_limited" ? "rate_limited" : "unavailable",
        Math.min(a.retryAfterMs || Infinity, b.retryAfterMs || Infinity));
    }
  }

  // When every source a route can use is cooling down, the client is told the time left until the earliest one may be
  // asked again; otherwise the error's own hint (or the first fallback step) is used, since a retry could go through.
  function retryHintMs(hostList, err) {
    const lefts = hostList.map(cooldownLeft);
    if (lefts.length && lefts.every((l) => l > 0)) return Math.min(...lefts);
    return err instanceof UpstreamError && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0
      ? err.retryAfterMs : cfg.cooldownLadderMs[0];
  }
  function kindFor(hostList) {
    const cooling = hostList.filter((h) => cooldownLeft(h) > 0);
    if (!cooling.length || cooling.length < hostList.length) return "unavailable";
    const earliest = cooling.reduce((a, b) => (cooldownLeft(a) <= cooldownLeft(b) ? a : b));
    return hosts.get(earliest).reason;
  }

  function sendUnavailable(res, err, hostList) {
    const kind = err instanceof UpstreamError ? err.kind : "unavailable";
    const ms = retryHintMs(hostList, err);
    const secs = Math.max(1, Math.min(Math.ceil(cfg.maxRetryAfterMs / 1000), Math.ceil(ms / 1000)));
    res.set("Retry-After", String(secs));
    return res.status(503).json({ error: kind === "rate_limited" ? "explorer_rate_limited" : "explorer_unavailable", retryAfterSec: secs });
  }

  async function serve(res, key, hostList, loader) {
    try {
      const r = await cache.getOrLoad(key, loader, { ttlMs: cfg.ttlMs, allowStale: true });
      if (r.stale) {
        if (r.ageMs > cfg.maxStaleMs) throw new UpstreamError(kindFor(hostList), null, "stale too old");
        res.set("X-Lensora-Data", "stale");
        res.set("Age", String(Math.floor(r.ageMs / 1000)));
        note("stale", "served a stale cached response while the upstream is failing");
      }
      return res.json(r.value);
    } catch (err) {
      if (!(err instanceof UpstreamError)) note("internal", `unexpected error (${(err && err.name) || "Error"})`);
      return sendUnavailable(res, err, hostList);
    }
  }

  return {
    txlist: (res, address) => serve(res, `explorer:txlist:${address}`, ["explorer"], () => accountList("explorer", EXPLORER_BASE, "txlist", address)),
    tokentx: (res, address) => serve(res, `explorer:tokentx:${address}`, ["explorer"], () => accountList("explorer", EXPLORER_BASE, "tokentx", address)),
    arcscanTxlist: (res, address) => serve(res, `arcscan:txlist:${address}`, ["arcscan"], () => accountList("arcscan", ARCSCAN_BASE, "txlist", address)),
    tokens: (res, address) => serve(res, `tokens:${address}`, ["explorer", "arcscan"], () => tokenHoldings(address)),
    cooldownLeft,
    stats: () => ({ cache: cache.stats(), cooling: [...hosts.keys()].filter((h) => cooldownLeft(h) > 0) }),
  };
}

// Registers the existing routes. Validation and the 400 body are unchanged.
function registerExplorerRoutes(app, proxy) {
  const route = (path, handler) => app.get(path, async (req, res) => {
    const addr = String(req.query.address || "").trim().toLowerCase();
    if (!ADDRESS.test(addr)) return res.status(400).json({ error: "Invalid address" });
    await handler(res, addr);
  });
  route("/api/explorer/txlist", (res, a) => proxy.txlist(res, a));
  route("/api/explorer/tokentx", (res, a) => proxy.tokentx(res, a));
  route("/api/arcscan/txlist", (res, a) => proxy.arcscanTxlist(res, a));
  route("/api/explorer/tokens", (res, a) => proxy.tokens(res, a));
}

module.exports = { createExplorerProxy, registerExplorerRoutes, createFetcher, parseRetryAfter, UpstreamError, DEFAULTS };
