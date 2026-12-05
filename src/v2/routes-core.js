"use strict";
// Core intelligence routes: health, coverage, whales, wallets, flows. Read-only, no live RPC per request.

const H = require("./http");
const { computeCoverage, publicHealth, diagnostics } = require("./health");
const { whaleFeed, legacyTail } = require("./queries-whales");
const { walletProfile } = require("./queries-wallets");
const { dailyFlows, flowSummary, groupFlows } = require("./queries-flows");
const crypto = require("crypto");

const docs = [
  { method: "get", path: "/health", tag: "Operations", summary: "Sanitized data health: state, lag, open gaps, freshness.", params: [] },
  { method: "get", path: "/coverage", tag: "Operations", summary: "Coverage boundaries, freshness and known limitations.", params: [] },
  { method: "get", path: "/whales", tag: "Whale Radar", summary: "USDC/EURC transfers of 100,000 units or more, one row per wallet side (IN/OUT).", params: [
    { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } }, { name: "cursor", in: "query", schema: { type: "string" } },
    { name: "asset", in: "query", schema: { type: "string", enum: ["USDC", "EURC"] } }, { name: "direction", in: "query", schema: { type: "string", enum: ["IN", "OUT"] } },
    { name: "wallet", in: "query", schema: { type: "string" } }, { name: "include_mint_burn", in: "query", schema: { type: "string", enum: ["0", "1"] } }, { name: "include_legacy", in: "query", schema: { type: "string", enum: ["0", "1"] } }] },
  { method: "get", path: "/wallets/{address}", tag: "Wallet Intelligence", summary: "Indexed wallet activity (not a balance), activity score, labels, verified security links.", params: [{ name: "address", in: "path", required: true, schema: { type: "string" } }] },
  { method: "get", path: "/flows/daily", tag: "Capital Flows", summary: "UTC daily gross transfers, mint and burn per asset.", params: [{ name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } }, { name: "asset", in: "query", schema: { type: "string", enum: ["USDC", "EURC"] } }] },
  { method: "get", path: "/flows/summary", tag: "Capital Flows", summary: "Latest complete UTC day and 7-day comparisons per asset.", params: [] },
  { method: "get", path: "/flows/groups/{group}", tag: "Capital Flows", summary: "Daily net observed flow for a protocol or labeled address group (internal transfers excluded).", params: [{ name: "group", in: "path", required: true, schema: { type: "string" } }, { name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } }] },
  { method: "get", path: "/ops/diagnostics", tag: "Operations", summary: "Protected operational diagnostics (token required, not public).", params: [] },
];

function register(router, ctx) {
  const { wrap, cache, runtime, legacyDb, cfg } = ctx;
  const maxPage = cfg.api.maxPageSize;

  router.get("/health", wrap(async (req, res) => {
    const r = await cache.getOrLoad("health", () => publicHealth(runtime), { ttlMs: 5000, allowStale: true });
    H.sendData(res, { data: r.value }, { cache: "public, max-age=5", meta: { cached: r.cached, stale: r.stale } });
  }));

  router.get("/coverage", wrap(async (req, res) => {
    const r = await cache.getOrLoad("coverage", () => computeCoverage(runtime), { ttlMs: 5000, allowStale: true });
    H.sendData(res, { data: r.value }, { cache: "public, max-age=5", meta: { stale: r.stale } });
  }));

  router.get("/whales", wrap(async (req, res) => {
    const q = req.query;
    const opts = { limit: H.pageLimit(q.limit, maxPage, 20), cursor: q.cursor, asset: H.asset(q.asset), direction: H.oneOf(q.direction, ["IN", "OUT"], "direction"),
      wallet: q.wallet ? H.address(q.wallet, "wallet") : null, includeMintBurn: H.flag(q.include_mint_burn) };
    const store = await ctx.needStore();
    const key = "whales:" + JSON.stringify(opts);
    const r = await cache.getOrLoad(key, () => whaleFeed(store, opts), { ttlMs: 5000, allowStale: true });
    const body = { ...r.value };
    if (H.flag(q.include_legacy) && !r.value.page.hasMore) {
      const ldb = await legacyDb();
      body.legacy = ldb ? await legacyTail(ldb, { limit: opts.limit, asset: opts.asset, direction: opts.direction }) : [];
    }
    const cov = await cache.getOrLoad("coverage", () => computeCoverage(runtime), { ttlMs: 5000, allowStale: true });
    H.sendData(res, body, { cache: "public, max-age=5", meta: { thresholdUnits: 100000, assets: ["USDC", "EURC"], coverage: { state: cov.value.state, coverageStartBlock: cov.value.coverageStartBlock, lastCommittedBlock: cov.value.lastCommittedBlock, freshness: cov.value.freshness }, legacyNote: body.legacy ? "legacy rows are partial coverage (sampling scanner) and are listed separately" : undefined, stale: r.stale } });
  }));

  router.get("/wallets/:address", wrap(async (req, res) => {
    const addr = H.address(req.params.address);
    const store = await ctx.needStore();
    const r = await cache.getOrLoad("wallet:" + addr, () => walletProfile(store, addr, { rawDays: cfg.retention.rawDays }), { ttlMs: 10000, allowStale: true });
    H.sendData(res, { data: r.value }, { cache: "public, max-age=10", meta: { stale: r.stale } });
  }));

  router.get("/flows/daily", wrap(async (req, res) => {
    const days = H.intParam(req.query.days, { name: "days", min: 1, max: 90, dflt: 14 });
    const asset = H.asset(req.query.asset);
    const store = await ctx.needStore();
    const r = await cache.getOrLoad(`flows:${days}:${asset}`, () => dailyFlows(store, { days, asset }), { ttlMs: 30000, allowStale: true });
    H.sendData(res, { data: r.value.data }, { cache: "public, max-age=30", meta: { ...r.value.meta, stale: r.stale } });
  }));

  router.get("/flows/summary", wrap(async (req, res) => {
    const store = await ctx.needStore();
    const r = await cache.getOrLoad("flows:summary", () => flowSummary(store), { ttlMs: 30000, allowStale: true });
    H.sendData(res, { data: r.value.data }, { cache: "public, max-age=30", meta: { ...r.value.meta, stale: r.stale } });
  }));

  router.get("/flows/groups/:group", wrap(async (req, res) => {
    const group = String(req.params.group || "");
    if (!/^(protocol|label):[a-z0-9_.-]{1,60}$/.test(group)) throw H.bad("group must look like protocol:<id> or label:<category>");
    const days = H.intParam(req.query.days, { name: "days", min: 1, max: 90, dflt: 14 });
    const store = await ctx.needStore();
    const r = await cache.getOrLoad(`group:${group}:${days}`, () => groupFlows(store, { group, days }), { ttlMs: 30000, allowStale: true });
    H.sendData(res, { data: r.value }, { cache: "public, max-age=30", meta: { group, timezone: "UTC", note: "Net observed flow of the group's registered addresses; internal transfers are excluded; this is not TVL." } });
  }));

  router.get("/ops/diagnostics", wrap(async (req, res) => {
    // Protected: a configured token is required. There is no loopback bypass because behind a reverse proxy every request looks local.
    const token = cfg.api.opsToken;
    const given = String(req.headers["x-ops-token"] || "");
    const ok = token && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
    if (!ok) return res.status(404).json({ error: { code: "not_found", message: "Not found" } });
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: await diagnostics(runtime) });
  }));
}

module.exports = { docs, register };
