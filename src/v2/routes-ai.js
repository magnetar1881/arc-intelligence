"use strict";
// AI explanation endpoints. They work without any provider (deterministic text); a provider only rephrases.

const express = require("express");
const H = require("./http");
const { RateLimiter } = require("./ratelimit");
const { AiService, createGroqLlm } = require("./ai");
const { computeCoverage } = require("./health");

const docs = [
  { method: "post", path: "/ai/summary", tag: "AI", summary: "Daily summary with Observed / Calculated / Unknown / Coverage sections. Deterministic when no AI provider is available.", params: [] },
  { method: "post", path: "/ai/explain-alert", tag: "AI", summary: "Explains one alert from its recorded fields. AI never creates or confirms incidents.", params: [] },
];

function register(router, ctx) {
  const { wrap, cfg, runtime } = ctx;
  const limiter = new RateLimiter({ limit: cfg.ai.rateLimitPerMin });
  let service = null;
  const svc = async () => {
    if (service) return service;
    const store = await ctx.needStore();
    const llm = runtime.aiLlm !== undefined ? runtime.aiLlm : createGroqLlm();
    service = new AiService({ store, cfg, llm, coverage: async () => { try { return await computeCoverage(runtime); } catch (_) { return null; } } });
    return service;
  };
  const guardRate = (req) => { const v = limiter.check(H.clientKey(req, cfg.api.trustProxy)); if (!v.allowed) throw new H.ApiError(429, "rate_limited", "AI request limit reached", { retryAfterSec: v.retryAfterSec }); };

  router.post("/ai/summary", express.json({ limit: "512b" }), wrap(async (req, res) => {
    guardRate(req);
    H.sendData(res, { data: await (await svc()).summary() }, { cache: "no-store", meta: { aiEnabled: cfg.features.ai } });
  }));

  router.post("/ai/explain-alert", express.json({ limit: "512b" }), wrap(async (req, res) => {
    guardRate(req);
    const id = H.intParam(req.body && req.body.alertId, { name: "alertId", min: 1, max: 2147483647 });
    const out = await (await svc()).explainAlert(id);
    if (!out) throw new H.ApiError(404, "not_found", "Unknown alert");
    H.sendData(res, { data: out }, { cache: "no-store", meta: { aiEnabled: cfg.features.ai } });
  }));
}

module.exports = { docs, register };
