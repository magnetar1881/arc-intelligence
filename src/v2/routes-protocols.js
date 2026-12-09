"use strict";
const H = require("./http");
const { listProtocols, protocolProfile } = require("./queries-protocols");

const docs = [
  { method: "get", path: "/protocols", tag: "Protocols", summary: "Protocol registry: verified entries (official sources) have activity analytics; unverified, team-submitted entries are listed with activityAvailable=false.", params: [] },
  { method: "get", path: "/protocols/{id}", tag: "Protocols", summary: "Observed stablecoin activity of a protocol's registered addresses, with coverage limitations.", params: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } }] },
];

function register(router, ctx) {
  const { wrap, cache, cfg } = ctx;
  const enabled = () => { if (!cfg.features.protocolIntel) throw new H.ApiError(503, "feature_disabled", "Protocol intelligence is not enabled (PROTOCOL_INTEL_ENABLED=true)."); };

  router.get("/protocols", wrap(async (req, res) => {
    enabled();
    const store = await ctx.needStore();
    const r = await cache.getOrLoad("protocols", () => listProtocols(store), { ttlMs: 60000, allowStale: true });
    H.sendData(res, { data: r.value }, { cache: "public, max-age=60", meta: { source: "official documentation for verified entries; entries marked unverified were supplied by the project team", stale: r.stale } });
  }));

  router.get("/protocols/:id", wrap(async (req, res) => {
    enabled();
    const id = String(req.params.id || "");
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) throw H.bad("id is invalid");
    const days = H.intParam(req.query.days, { name: "days", min: 1, max: 90, dflt: 14 });
    const store = await ctx.needStore();
    const r = await cache.getOrLoad(`protocol:${id}:${days}`, () => protocolProfile(store, id, { days }), { ttlMs: 30000, allowStale: true });
    if (!r.value) throw new H.ApiError(404, "not_found", "Unknown protocol");
    H.sendData(res, { data: r.value }, { cache: "public, max-age=30", meta: { stale: r.stale } });
  }));
}

module.exports = { docs, register };
