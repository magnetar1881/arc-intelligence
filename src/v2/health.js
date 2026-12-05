"use strict";
// Coverage and health computation (spec sections 7, 30).
// States: healthy | catching_up | degraded | paused | stale | unavailable.
// Complete coverage is never claimed while gaps are open, the scanner lags, or the pipeline is not running.

const CATCHUP_LAG_BLOCKS = 200;
const STALE_AFTER_MS = 120000;

const LIMITATIONS = Object.freeze([
  "Only USDC (native + ERC-20 interface) and EURC Transfer logs are indexed. Other tokens are not covered.",
  "Gas deductions and block rewards emit no Transfer log and are not visible in indexed activity.",
  "Zero-value and self transfers emit no native USDC log and carry no value movement; they are not stored.",
  "Indexed activity is not a wallet balance and not a complete transaction history.",
  "Coverage starts at the configured starting block; earlier history is partial (legacy sampling) or absent.",
  "Raw ordinary transfers are retained for a limited number of days; aggregates and whale evidence are long-term.",
]);

function deriveState({ mode, enabled, hasStore, snap, lag, openGaps, diskLow, now = Date.now() }) {
  if (!enabled || mode === "legacy") return { state: "unavailable", reason: "the adaptive scanner is not enabled (legacy mode)" };
  if (mode === "shadow") return { state: "unavailable", reason: "shadow mode writes to an isolated database; production V2 data is not served" };
  if (!hasStore) return { state: "unavailable", reason: "the V2 database is not available" };
  if (snap && snap.status === "unavailable") return { state: "unavailable", reason: "the scanner refused to run (see operator logs)" };
  if (diskLow || (snap && snap.status === "paused")) {
    const why = snap && snap.resource && Array.isArray(snap.resource.reasons) ? snap.resource.reasons.filter((r) => /disk|budget|baseline|resource/.test(r.code)).map((r) => r.message) : [];
    return { state: "paused", reason: `indexing is paused by a resource limit${why.length ? `: ${why.join("; ")}` : ""}` };
  }
  if (openGaps > 0 || (snap && (snap.status === "degraded" || snap.failStreak > 0))) return { state: "degraded", reason: openGaps > 0 ? `${openGaps} block range(s) are not yet indexed` : "recent RPC or database errors" };
  if (!snap || snap.status === "stopped" || snap.status === "starting" || (snap.lastSuccessAt && now - snap.lastSuccessAt > STALE_AFTER_MS)) return { state: "stale", reason: "no recent successful scan" };
  if (lag !== null && lag > CATCHUP_LAG_BLOCKS) return { state: "catching_up", reason: `${lag} blocks behind the chain head` };
  return { state: "healthy", reason: "indexing is current" };
}

async function computeCoverage(runtime) {
  const cfg = runtime.config;
  const store = await runtime.readStore();
  const snap = runtime.scanner ? runtime.scanner.snapshot() : null;
  const base = { chainId: cfg.scanner.chainId, mode: cfg.scanner.mode, enabled: cfg.scanner.enabled, whaleThresholdUnits: cfg.scanner.whaleThreshold, assets: ["USDC", "EURC"], limitations: LIMITATIONS };
  if (!store) {
    const { state, reason } = deriveState({ mode: cfg.scanner.mode, enabled: cfg.scanner.enabled, hasStore: false, snap, lag: null, openGaps: 0, diskLow: false });
    return { ...base, state, reason, coverageStartBlock: null, lastCommittedBlock: null, head: null, lagBlocks: null, openGaps: 0, completeFromCoverageStart: false, freshness: { lastIndexedAt: null, latestBlockTimestamp: null }, legacy: { coverage: "legacy_partial", note: "Historical whale rows come from the legacy sampling scanner and are partial." } };
  }
  const get = async (k) => { const v = await store.getMeta(k); return v === null ? null : Number(v); };
  const startBlock = await get("coverage_start_block");
  const last = await get("last_committed_block");
  const startedAt = await get("coverage_started_at");
  const gaps = (await store.db.get("SELECT COUNT(*) n FROM v2_scanner_gaps WHERE status='open'")).n;
  const accepted = (await store.db.get("SELECT COUNT(*) n FROM v2_scanner_gaps WHERE status='accepted'")).n; // operator accepted a known-bad record
  const pending = await store.pendingStats(); // stored rows still waiting for a chain timestamp or for aggregation
  const loss = await store.consumers.lossSummary(); // durable events: unprocessed evidence that can no longer be evaluated
  const ranges = (await store.db.get("SELECT COUNT(*) n FROM v2_range_ledger")).n;
  const fresh = await store.db.get("SELECT MAX(indexed_at) a FROM v2_transfers");
  const latestTs = await store.db.get("SELECT MAX(block_timestamp) t FROM v2_transfers");
  const head = snap && snap.head ? snap.head : null;
  const lag = head !== null && last !== null ? Math.max(0, head - last) : null;
  let diskLow = false;
  try { diskLow = Boolean(snap && snap.status === "paused"); } catch (_) { /* optional */ }
  const { state, reason } = deriveState({ mode: cfg.scanner.mode, enabled: cfg.scanner.enabled, hasStore: true, snap, lag, openGaps: gaps, diskLow });
  const complete = state === "healthy" && gaps === 0 && accepted === 0 && ranges <= 1 && last !== null && startBlock !== null && pending.awaitingTimestamp === 0 && pending.awaitingAggregation === 0 && loss.evaluationComplete;
  return {
    ...base, state, reason, coverageStartBlock: startBlock, coverageStartedAt: startedAt ? new Date(startedAt * 1000).toISOString() : null,
    lastCommittedBlock: last, head, lagBlocks: lag, ledgerRanges: ranges, openGaps: gaps, acceptedIntegrityExceptions: accepted, pending, processingLoss: loss, securityEvaluationComplete: !(loss.byConsumer.sentinel) && loss.deadLettered === 0, signalEvaluationComplete: !(loss.byConsumer.signals), completeFromCoverageStart: complete,
    freshness: { lastIndexedAt: fresh && fresh.a ? new Date(fresh.a).toISOString() : null, latestBlockTimestamp: latestTs && latestTs.t ? new Date(latestTs.t * 1000).toISOString() : null },
    legacy: { coverage: "legacy_partial", note: "Rows before the adaptive coverage start come from the legacy sampling scanner and are partial." },
  };
}

// Public, sanitized health: no paths, endpoints, memory or disk figures.
async function publicHealth(runtime) {
  const c = await computeCoverage(runtime);
  return { state: c.state, reason: c.reason, mode: c.mode, chainId: c.chainId, lagBlocks: c.lagBlocks, openGaps: c.openGaps, coverageStartBlock: c.coverageStartBlock, lastCommittedBlock: c.lastCommittedBlock, completeFromCoverageStart: c.completeFromCoverageStart, securityEvaluationComplete: c.securityEvaluationComplete === undefined ? null : c.securityEvaluationComplete, signalEvaluationComplete: c.signalEvaluationComplete === undefined ? null : c.signalEvaluationComplete, processingLossEvents: c.processingLoss ? c.processingLoss.total : null, freshness: c.freshness };
}

// Protected diagnostics (loopback or token only).
async function diagnostics(runtime) {
  const snap = await runtime.snapshot();
  const c = await computeCoverage(runtime);
  return { coverage: c, runtime: snap, process: { rssBytes: process.memoryUsage().rss, heapUsedBytes: process.memoryUsage().heapUsed, uptimeSec: Math.round(process.uptime()), cpuMs: Math.round((process.cpuUsage().user + process.cpuUsage().system) / 1000) } };
}

module.exports = { deriveState, computeCoverage, publicHealth, diagnostics, LIMITATIONS, CATCHUP_LAG_BLOCKS };
