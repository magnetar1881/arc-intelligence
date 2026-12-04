"use strict";
// Deterministic, bounded evidence context for AI explanations (spec section 22).
// Nothing here calls an LLM. Text that originates outside Lensora (labels, incident titles, source names) is
// sanitized and always sent as DATA inside an untrusted block, never as instructions.

const { whaleFeed } = require("./queries-whales");
const { dailyFlows } = require("./queries-flows");

function untrusted(value, max = 120) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f<>`]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const LIMITATIONS = [
  "Lensora observes USDC and EURC transfers on Arc mainnet only. Prices, balances, off-chain activity and wallet owners are not known.",
  "Coverage begins at the indexer start block; earlier history is not included.",
  "Activity is described, not interpreted: a transfer does not prove buying, selling, accumulation or intent.",
];
const UNKNOWN = ["wallet owners", "prices and profit", "off-chain context", "activity before the coverage start", "other chains"];

async function buildContext(store, cfg, { coverage = null } = {}) {
  const whales = await whaleFeed(store, { limit: 5, cursor: null, asset: null, direction: null, includeMintBurn: false, wallet: null });
  const flows = await dailyFlows(store, { days: 3, asset: null });
  const [inc, alerts] = await Promise.all([
    store.db.get("SELECT COUNT(*) n FROM v2_sec_incidents WHERE status IN ('verified','corrected')").catch(() => ({ n: 0 })),
    store.db.all("SELECT severity, confidence, rule, explanation FROM v2_sec_alerts WHERE status = 'active' ORDER BY id DESC LIMIT 5").catch(() => []),
  ]);
  const protocols = await store.db.all("SELECT name FROM v2_protocols WHERE active = 1 AND verification_status = 'verified' ORDER BY name LIMIT 10").catch(() => []);
  const ctx = {
    observedFacts: { recentLargeTransfers: whales.data.slice(0, 5).map((r) => ({ asset: r.asset, amount: r.amount, direction: r.direction, txHash: r.txHash, timestamp: r.timestamp })) },
    calculatedMetrics: { dailyFlowsUtc: flows.data.slice(-6).map((d) => ({ day: d.day, asset: d.asset, transfers: d.transfers, mint: d.mint, burn: d.burn, complete: d.complete, status: d.status })) },
    security: { verifiedIncidents: inc.n, activeAlerts: alerts.map((a) => ({ severity: a.severity, confidence: a.confidence, rule: a.rule, explanation: untrusted(a.explanation, 240) })) },
    verifiedProtocols: protocols.map((p) => untrusted(p.name, 60)),
    coverage: coverage ? { state: coverage.state, coverageStartBlock: coverage.coverageStartBlock, lagBlocks: coverage.lagBlocks } : null,
    limitations: LIMITATIONS, unknown: UNKNOWN,
  };
  return bound(ctx, cfg.ai.maxContextChars);
}

// Drop the lowest-value detail first until the serialized context fits.
function bound(ctx, maxChars) {
  const size = () => JSON.stringify(ctx).length;
  const trims = [() => ctx.calculatedMetrics.dailyFlowsUtc.splice(0, Math.ceil(ctx.calculatedMetrics.dailyFlowsUtc.length / 2)), () => ctx.observedFacts.recentLargeTransfers.length > 1 && ctx.observedFacts.recentLargeTransfers.pop(), () => ctx.security.activeAlerts.length > 1 && ctx.security.activeAlerts.pop(), () => ctx.verifiedProtocols.splice(3)];
  for (let i = 0; size() > maxChars && i < 40; i++) trims[i % trims.length]();
  ctx.truncated = size() > maxChars ? true : undefined;
  return ctx;
}

module.exports = { buildContext, untrusted, LIMITATIONS, UNKNOWN };
