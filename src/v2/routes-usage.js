"use strict";
const crypto = require("crypto");
const express = require("express");
const H = require("./http");
const { FEATURES } = require("./usage");

const docs = [
  { method: "post", path: "/usage", tag: "Operations", summary: "Records one anonymous feature hit ({sid, feature}). No wallet, IP or free text is stored.", params: [] },
  { method: "get", path: "/usage/summary", tag: "Operations", summary: "Protected aggregate usage report (anonymous sessions, feature usage, API errors).", params: [{ name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } }] },
];

function tokenOk(req, expected) {
  const given = String(req.headers["x-ops-token"] || "");
  if (!expected || !given || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function register(router, ctx) {
  const { wrap, cfg } = ctx;

  router.post("/usage", express.json({ limit: "512b" }), wrap(async (req, res) => {
    const usage = ctx.getUsage();
    if (!usage) throw new H.ApiError(503, "feature_disabled", "Usage analytics need the V2 database (adaptive mode).");
    try { await usage.record(req.body); } catch (e) { throw H.bad(e.message); }
    res.status(204).end();
  }));

  router.get("/usage/summary", wrap(async (req, res) => {
    if (!tokenOk(req, cfg.api.opsToken)) throw new H.ApiError(404, "not_found", "Unknown endpoint"); // not public, same as diagnostics
    const usage = ctx.getUsage();
    if (!usage) throw new H.ApiError(503, "feature_disabled", "Usage analytics need the V2 database (adaptive mode).");
    const days = H.intParam(req.query.days, { name: "days", min: 1, max: 90, dflt: 14 });
    H.sendData(res, { data: await usage.summary(days) }, { cache: "no-store", meta: { features: FEATURES } });
  }));
}

module.exports = { docs, register };
