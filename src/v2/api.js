"use strict";
// Versioned read-only intelligence API mounted at /api/v2 (spec section 23).
// Never executes transactions, never exposes RPC methods, never calls the chain per request.

const express = require("express");
const H = require("./http");
const { TtlCache } = require("./cache");
const { RateLimiter } = require("./ratelimit");
const { buildOpenApi } = require("./openapi");
const { Db } = require("./sqlite");
const { Usage } = require("./usage");
const fs = require("fs");

const MODULES = [require("./routes-core"), require("./routes-protocols"), require("./routes-sentinel"), require("./routes-signals"), require("./routes-watch"), require("./routes-usage"), require("./routes-ai")];
// The API is read-only. These two endpoints accept a small JSON body but never change chain, wallet or custody state.
const POST_ALLOWED = new Set(["/watch/events", "/usage", "/ai/explain-alert", "/ai/summary"]);
function registerModule(mod) { MODULES.push(mod); }

function createApiRouter({ runtime }) {
  const cfg = runtime.config;
  const router = express.Router();
  const cache = new TtlCache({ maxEntries: 500, ttlMs: 10000 });
  const limiter = new RateLimiter({ limit: cfg.api.rateLimitPerMin });
  let legacyHandle = null;

  const legacyDb = async () => {
    if (legacyHandle !== null) return legacyHandle || null;
    try {
      if (!fs.existsSync(cfg.db.path)) { legacyHandle = false; return null; }
      const db = await Db.open(cfg.db.path, { readonly: true });
      const has = await db.get("SELECT name FROM sqlite_master WHERE name = 'whales'");
      if (!has) { await db.close(); legacyHandle = false; return null; }
      legacyHandle = db; return db;
    } catch (_) { legacyHandle = false; return null; }
  };

  const needStore = async () => {
    const store = await runtime.readStore();
    if (!store) throw new H.ApiError(503, "data_unavailable", "Indexed data is not available. The adaptive scanner is not enabled or has not been migrated.", { hint: "see /api/v2/coverage" });
    return store;
  };

  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    if (!(err instanceof H.ApiError)) console.error("api v2 error:", String(err && err.message).slice(0, 200)); // never logs request data
    H.sendError(res, err);
  });

  const usage = runtime.store ? new Usage({ store: runtime.store, salt: cfg.usage.salt }) : null;
  const flushTimer = usage ? setInterval(() => usage.flushApi().catch(() => {}), 60000) : null;
  if (flushTimer && flushTimer.unref) flushTimer.unref();
  router.use((req, res, next) => { if (usage) res.on("finish", () => usage.countApi(res.statusCode)); next(); });

  router.use(H.cors);
  router.use((req, res, next) => {
    if (req.method === "POST" && POST_ALLOWED.has(req.path)) { /* allowed, rate limited below */ }
    else if (req.method !== "GET" && req.method !== "HEAD") return H.sendError(res, new H.ApiError(405, "method_not_allowed", "Only GET is supported on this API"));
    const verdict = limiter.check(H.clientKey(req, cfg.api.trustProxy));
    res.setHeader("RateLimit-Limit", String(verdict.limit));
    res.setHeader("RateLimit-Remaining", String(verdict.remaining));
    if (!verdict.allowed) { res.setHeader("Retry-After", String(verdict.retryAfterSec)); return H.sendError(res, new H.ApiError(429, "rate_limited", "Too many requests", { retryAfterSec: verdict.retryAfterSec })); }
    next();
  });

  const ctx = { wrap, cache, runtime, legacyDb, needStore, cfg, limiter, usage, registerInvalidation: (fn) => fn && fn(cache) };
  for (const mod of MODULES) mod.register(router, ctx);

  const docs = MODULES.flatMap((m) => m.docs || []);
  const openapi = buildOpenApi([{ method: "get", path: "/openapi.json", tag: "Operations", summary: "This OpenAPI document.", params: [] }, ...docs]);
  router.get("/openapi.json", (req, res) => { res.setHeader("Cache-Control", "public, max-age=300"); res.json(openapi); });

  router.use((req, res) => H.sendError(res, new H.ApiError(404, "not_found", "Unknown endpoint")));

  // refresh aggregate caches after successful indexing
  const hook = () => cache.invalidate("");
  if (runtime.store) runtime.store.onFinalized(hook);
  router.cache = cache; router.limiter = limiter; router.docs = docs; router.usage = usage; router.close = async () => { if (flushTimer) clearInterval(flushTimer); if (usage) await usage.flushApi().catch(() => {}); if (legacyHandle) await legacyHandle.close(); };
  return router;
}

module.exports = { createApiRouter, registerModule };
