"use strict";
// Home page statistics for the last 24 hours, from the canonical V2 transfers (v2_transfers).
// Read-only: it only SELECTs. The rows are already canonical, so a native USDC transfer and its ERC-20 twin are one row.
// Amounts are summed exactly (BigInt), never as floats, and scaled with each row's own `decimals`.

const { ASSET_DECIMALS, toAssetRaw, formatUnits } = require("./amounts");
const { computeCoverage } = require("./health");
const { TtlCache } = require("./cache");

const DAY_S = 86400;
const INDEXED_SKEW_MS = 5 * 60 * 1000; // a block cannot be indexed before it exists; the margin only absorbs clock drift
const PAD = "0".repeat(32);
const ASSETS = ["USDC", "EURC"];
const SCOPE_ALL = "All indexed USDC/EURC transfers of the last 24 hours (mint and burn excluded). A native USDC transfer and its ERC-20 twin are counted once.";
const cache = new TtlCache({ maxEntries: 4, ttlMs: 60000 });

// raw_amount is a decimal string of up to ~1e30. Split it into four 8-digit limbs so SQLite can add them as exact integers.
async function sumTransfers(store, cutoffSec, nowMs) {
  const rows = await store.db.all(
    `SELECT asset, decimals, COUNT(*) AS n, MAX(LENGTH(raw_amount)) AS maxlen,
            SUM(CAST(SUBSTR(p, 1, 8) AS INTEGER)) AS l3, SUM(CAST(SUBSTR(p, 9, 8) AS INTEGER)) AS l2,
            SUM(CAST(SUBSTR(p, 17, 8) AS INTEGER)) AS l1, SUM(CAST(SUBSTR(p, 25, 8) AS INTEGER)) AS l0
       FROM (SELECT asset, decimals, raw_amount, SUBSTR('${PAD}' || raw_amount, -32) AS p
               FROM v2_transfers
              WHERE kind = 'TRANSFER' AND indexed_at >= ? AND block_timestamp >= ?)
      GROUP BY asset, decimals`,
    [nowMs - DAY_S * 1000 - INDEXED_SKEW_MS, cutoffSec],
  );
  const out = Object.fromEntries(ASSETS.map((a) => [a, { transfers: 0, raw: 0n }]));
  for (const r of rows) {
    if (!out[r.asset]) continue; // only USDC and EURC are indexed; anything else is not shown
    if (r.maxlen > 32 || [r.l3, r.l2, r.l1, r.l0].some((v) => !Number.isSafeInteger(v))) throw new Error("an amount is outside the exactly summable range");
    const total = BigInt(r.l3) * 10n ** 24n + BigInt(r.l2) * 10n ** 16n + BigInt(r.l1) * 10n ** 8n + BigInt(r.l0);
    if (r.decimals > ASSET_DECIMALS[r.asset]) throw new Error("a row has more decimals than its asset's canonical scale");
    out[r.asset].transfers += r.n;
    out[r.asset].raw += toAssetRaw(total, r.decimals, r.asset); // the sum of a group scaled once; scaling is linear
  }
  return out;
}

// Whale-sized (>= the configured threshold) transfers: one count per transaction, and per transaction only its largest transfer.
async function whaleStats(store, cutoffSec) {
  const rows = await store.db.all("SELECT tx_hash, asset, asset_raw FROM v2_whales WHERE kind = 'TRANSFER' AND block_timestamp >= ?", [cutoffSec]);
  const best = { USDC: new Map(), EURC: new Map() };
  const txs = new Set();
  for (const r of rows) {
    if (!best[r.asset]) continue;
    txs.add(r.tx_hash);
    const v = BigInt(r.asset_raw);
    const prev = best[r.asset].get(r.tx_hash);
    if (prev === undefined || v > prev) best[r.asset].set(r.tx_hash, v);
  }
  const volume = {};
  for (const a of ASSETS) volume[a] = [...best[a].values()].reduce((s, v) => s + v, 0n);
  return { transactions: txs.size, byAsset: Object.fromEntries(ASSETS.map((a) => [a, { transactions: best[a].size, raw: volume[a] }])) };
}

const age = (sec) => { const m = Math.max(0, Math.floor(sec / 60)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };

// ok = the whole 24-hour window is covered; partial = numbers are lower bounds; unavailable = no numbers at all.
function assess(cov, nowSec, cutoffSec, label = "24 hours") {
  if (cov.state === "unavailable") return { status: "unavailable", reason: cov.reason };
  const reasons = [];
  const startedAt = cov.coverageStartedAt ? Date.parse(cov.coverageStartedAt) / 1000 : null;
  if (startedAt === null) reasons.push("indexing has not recorded a coverage start yet");
  else if (startedAt > cutoffSec) reasons.push(`indexing started ${age(nowSec - startedAt)} ago, so the last ${label} are only partly covered`);
  if (cov.state !== "healthy") reasons.push(cov.reason);
  if (cov.acceptedIntegrityExceptions > 0) reasons.push("an operator accepted a known-bad record in the indexed range");
  if (cov.ledgerRanges > 1) reasons.push("the indexed block ranges are not contiguous");
  if (!reasons.length && !cov.completeFromCoverageStart) reasons.push("coverage is not complete");
  return reasons.length ? { status: "partial", reason: reasons.join("; ") } : { status: "ok", reason: `the last ${label} are fully indexed` };
}

const money = (raw, asset) => ({ transfers: null, volume: formatUnits(raw, ASSET_DECIMALS[asset]), volumeRaw: raw.toString() });

async function compute(runtime, nowMs) {
  const nowSec = Math.floor(nowMs / 1000);
  const cutoffSec = nowSec - DAY_S;
  const cov = await computeCoverage(runtime);
  const verdict = assess(cov, nowSec, cutoffSec);
  const base = { source: "v2", status: verdict.status, reason: verdict.reason, state: cov.state, window: { hours: 24, from: new Date(cutoffSec * 1000).toISOString(), to: new Date(nowMs).toISOString() }, scope: SCOPE_ALL, lastIndexedAt: cov.freshness ? cov.freshness.lastIndexedAt : null };
  if (verdict.status === "unavailable") return { ...base, lastIndexedAt: null, assets: null, whales: null };
  const store = await runtime.readStore();
  const sums = await sumTransfers(store, cutoffSec, nowMs);
  const whales = await whaleStats(store, cutoffSec);
  const assets = Object.fromEntries(ASSETS.map((a) => [a, { ...money(sums[a].raw, a), transfers: sums[a].transfers }]));
  return { ...base, assets, whales: { transactions: whales.transactions, byAsset: Object.fromEntries(ASSETS.map((a) => [a, { transactions: whales.byAsset[a].transactions, volume: formatUnits(whales.byAsset[a].raw, ASSET_DECIMALS[a]) }])) } };
}

// The 24-hour sums are cached for 60 s and shared by concurrent requests (one scan of the window, about a second at 330k rows).
// The freshness is read on every request: it is one indexed MAX, and a cached age would drift by up to a minute.
async function homeSnapshot(runtime, nowMs = Date.now()) {
  const snap = (await cache.getOrLoad("home", () => compute(runtime, nowMs), { allowStale: false })).value;
  if (snap.status === "unavailable") return snap;
  try {
    const store = await runtime.readStore();
    const f = await store.db.get("SELECT MAX(indexed_at) AS a FROM v2_transfers");
    return { ...snap, lastIndexedAt: f && f.a ? new Date(f.a).toISOString() : null };
  } catch (_) { return snap; }
}

const legacyStamp = (iso) => (iso ? iso.replace("T", " ").slice(0, 19) : null); // the old 'YYYY-MM-DD HH:MM:SS' (UTC) form older clients parse

// Same keys the home page always read, plus additive fields. Never a zero for a number that is not known.
function stableHero(s) {
  const known = (a) => s.status !== "unavailable" && s.assets && !(s.status === "partial" && s.assets[a].transfers === 0);
  const num = (a, k) => (known(a) ? (k === "txs" ? s.assets[a].transfers : Number(s.assets[a].volume)) : null);
  return {
    source: "v2", status: s.status, status_reason: s.reason, scope: s.scope, window: "24h", state: s.state,
    last_seen: legacyStamp(s.lastIndexedAt), last_indexed_at: s.lastIndexedAt,
    usdc_txs: num("USDC", "txs"), usdc_vol: num("USDC", "vol"), eurc_txs: num("EURC", "txs"), eurc_vol: num("EURC", "vol"),
    usdc: known("USDC") ? s.assets.USDC : null, eurc: known("EURC") ? s.assets.EURC : null,
  };
}

// The 24-hour whale figures of /api/stats, from v2_whales instead of the legacy table.
function statsV2(s) {
  if (s.status === "unavailable" || !s.whales) return { source: "v2", status: s.status, status_reason: s.reason, whales_24h: null, volume_24h: null, volume_24h_by_asset: null };
  const none = s.status === "partial" && s.whales.transactions === 0;
  const by = Object.fromEntries(ASSETS.map((a) => [a, s.whales.byAsset[a].volume]));
  return {
    source: "v2", status: s.status, status_reason: s.reason,
    whales_24h: none ? null : s.whales.transactions,
    volume_24h: none ? null : ASSETS.reduce((t, a) => t + Number(by[a]), 0), // the legacy figure added both assets' nominal units; kept for compatibility
    volume_24h_by_asset: none ? null : by,
  };
}

module.exports = { homeSnapshot, stableHero, statsV2, assess, sumTransfers, whaleStats, legacyStamp, SCOPE_ALL, _cache: cache };
