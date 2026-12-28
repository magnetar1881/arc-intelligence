"use strict";
// Adaptive-mode versions of the legacy intelligence endpoints that read the frozen `whales` / `wallets` tables:
//   /api/stablecoin-flow, /api/digest, /api/trending (whale transfers per asset), /api/anomalies, /api/smart-money.
// Source: v2_whales (kind TRANSFER, 100,000+ units) and v2_wallet_stats. Read-only, no second pipeline.
//
// - Amounts are exact BigInt raw values at each asset's canonical scale; a number is produced only at the very end.
// - A transfer is counted ONCE. The legacy table stored one row per wallet side, so its counts and sums were doubled.
// - A row belongs to a window only when its chain timestamp is inside it; rows still waiting for a timestamp are never placed.
// - Status (ok | partial | unavailable) comes from the existing coverage check. Unknown is null / empty with a status, never a zero.
// - Legacy per-wallet behavior and whale score are the ported formulas of home-boards.js.

const { ASSET_DECIMALS, formatUnits, pow10 } = require("./amounts");
const { computeCoverage } = require("./health");
const { assess } = require("./home-stats");
const { TtlCache } = require("./cache");
const boards = require("./home-boards");
const { ZERO } = require("./transfer-core");

const ASSETS = ["USDC", "EURC"];
const SCALE = 18;
const UNIT = pow10(SCALE);
const WHALE_UNITS = 100000n * UNIT;
const SMART_MAX = 200, SMART_CANDIDATES = SMART_MAX + 30, ANOMALY_MAX = 50;
const cache = new TtlCache({ maxEntries: 12, ttlMs: 30000 });

const common = (raw, asset) => BigInt(raw) * pow10(SCALE - ASSET_DECIMALS[asset]);
const asNumber = (raw, asset) => Number(formatUnits(raw.toString(), ASSET_DECIMALS[asset]));
const cmpDesc = (a, b) => (a > b ? -1 : a < b ? 1 : 0);

const FLOW_SCOPE = "Whale-sized (100,000+ units) USDC and EURC transfers in the window, each transfer counted once; mint and burn excluded. "
  + "Every such transfer is one outflow of its sender and one inflow of its recipient, so inflow, outflow and volume are equal per asset: this is gross whale activity, not net flow. "
  + "The earlier legacy figures counted every transfer twice (one row per wallet side).";

// Whale transfers of the last `hours` hours with the status of that window.
async function whaleWindow(runtime, hours, nowMs = Date.now()) {
  return (await cache.getOrLoad(`w:${hours}`, async () => {
    const cov = await computeCoverage(runtime);
    const nowSec = Math.floor(nowMs / 1000), cutoff = nowSec - hours * 3600;
    const verdict = assess(cov, nowSec, cutoff, `${hours} hour${hours === 1 ? "" : "s"}`);
    if (verdict.status === "unavailable") return { status: "unavailable", reason: verdict.reason, rows: [] };
    const store = await runtime.readStore();
    if (!store) return { status: "unavailable", reason: "the V2 database is not available", rows: [] };
    const rows = await store.db.all(
      `SELECT tx_hash, log_index, from_addr, to_addr, asset, asset_raw, block_timestamp FROM v2_whales
        WHERE kind = 'TRANSFER' AND asset IN ('USDC','EURC') AND block_timestamp >= ?`, [cutoff]);
    return { status: verdict.status, reason: verdict.reason, rows: rows.map((r) => ({ ...r, raw: BigInt(r.asset_raw) })) };
  }, { allowStale: false })).value;
}

function perAsset(rows) {
  const out = Object.fromEntries(ASSETS.map((a) => [a, { count: 0, raw: 0n, first: null, last: null }]));
  for (const r of rows) {
    const o = out[r.asset];
    o.count += 1; o.raw += r.raw;
    if (o.first === null || r.block_timestamp < o.first) o.first = r.block_timestamp;
    if (o.last === null || r.block_timestamp > o.last) o.last = r.block_timestamp;
  }
  return Object.entries(out).filter(([, o]) => o.count > 0).map(([asset, o]) => ({ asset, ...o, common: common(o.raw, asset) })).sort((x, y) => cmpDesc(x.common, y.common));
}

// A partial window with nothing found is "not known yet", not an empty result.
const unknownEmpty = (w, assets) => w.status !== "ok" && assets.length === 0;

async function stablecoinFlowV2(runtime, hours) {
  const w = await whaleWindow(runtime, hours);
  const base = { hours, source: "v2", status: w.status, status_reason: w.reason, scope: FLOW_SCOPE };
  const assets = perAsset(w.rows);
  if (w.status === "unavailable" || unknownEmpty(w, assets)) return { ...base, tokens: [], totals: { tx_count: null, volume: null, inflow: null, outflow: null } };
  const tokens = assets.map((a) => {
    const v = asNumber(a.raw, a.asset);
    return { token: a.asset, tx_count: a.count, volume: v, inflow: v, outflow: v, first_seen: boards.stamp(a.first), last_seen: boards.stamp(a.last) };
  });
  const sum = assets.reduce((s, a) => s + a.common, 0n); // as before, the total adds the two assets' nominal units
  const v = boards.num(sum);
  return { ...base, tokens, totals: { tx_count: assets.reduce((s, a) => s + a.count, 0), volume: v, inflow: v, outflow: v } };
}

async function digestV2(runtime, hours) {
  const w = await whaleWindow(runtime, hours);
  const assets = perAsset(w.rows);
  const rows = w.status === "unavailable" ? [] : assets.map((a) => ({ token: a.asset, count: a.count, volume: asNumber(a.raw, a.asset) }));
  return { status: w.status, reason: w.reason, rows };
}

async function trendingV2(runtime, hours) {
  const w = await whaleWindow(runtime, hours);
  const assets = perAsset(w.rows).sort((x, y) => y.count - x.count);
  const rows = w.status === "unavailable" ? [] : assets.map((a) => ({ token: a.asset, symbol: a.asset, tx_count: a.count, volume: asNumber(a.raw, a.asset), first_seen: boards.stamp(a.first), last_seen: boards.stamp(a.last) }));
  return { hours, source: "v2", status: w.status, status_reason: w.reason, rows };
}

// One row per wallet side, as the legacy list (a whale transfer is an OUT row of the sender and an IN row of the recipient).
async function anomaliesV2(runtime, hours) {
  const w = await whaleWindow(runtime, hours);
  const base = { hours, source: "v2", status: w.status, status_reason: w.reason };
  if (w.status === "unavailable") return { ...base, count: null, anomalies: [] };
  const sides = [];
  for (const r of w.rows) {
    const amount = common(r.raw, r.asset);
    sides.push({ r, amount, wallet: r.from_addr, type: "WHALE_OUT" }, { r, amount, wallet: r.to_addr, type: "WHALE_IN" });
  }
  sides.sort((a, b) => cmpDesc(a.amount, b.amount) || (a.r.tx_hash < b.r.tx_hash ? -1 : a.r.tx_hash > b.r.tx_hash ? 1 : a.type < b.type ? -1 : 1));
  const top = sides.slice(0, ANOMALY_MAX);
  if (!top.length) return { ...base, count: w.status === "ok" ? 0 : null, anomalies: [] };
  const store = await runtime.readStore();
  const stats = boards.foldWallets(await boards.statsFor(store, [...new Set(top.map((s) => s.wallet))]));
  const anomalies = top.map((s) => {
    const st = stats.get(s.wallet);
    const spike = Boolean(st) && st.count > 1 && s.amount * BigInt(st.count) > (st.inV + st.outV) * 5n; // amount > average transfer * 5
    return {
      txHash: s.r.tx_hash, wallet: s.wallet, token: s.r.asset, amount: asNumber(s.r.raw, s.r.asset), type: s.type, timestamp: boards.stamp(s.r.block_timestamp),
      whale_score: st ? boards.scoreOf(st.inV, st.outV, st.count) : null, behavior: st ? boards.behaviorOf(st.inV, st.outV) : null, total_volume: st ? boards.num(st.inV + st.outV) : null,
      anomaly_type: spike ? "SPIKE" : s.amount >= WHALE_UNITS ? "WHALE_SIZE" : "UNUSUAL",
    };
  });
  return { ...base, count: anomalies.length, anomalies };
}

// Wallets ranked like the legacy table: score, then volume. Candidates are picked from double precision sums,
// then recomputed and re-ranked from exact BigInt totals; every reported figure is exact.
async function computeSmart(runtime) {
  const cov = await computeCoverage(runtime);
  const verdict = boards.assessSince(cov);
  if (verdict.status === "unavailable") return { ...verdict, rows: [] };
  const store = await runtime.readStore();
  if (!store) return { status: "unavailable", reason: "the V2 database is not available", rows: [] };
  const scale = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
  const all = await store.db.all(
    `SELECT wallet, SUM(CAST(in_raw AS REAL) / CASE asset WHEN 'USDC' THEN 1e18 ELSE 1e6 END) AS i,
            SUM(CAST(out_raw AS REAL) / CASE asset WHEN 'USDC' THEN 1e18 ELSE 1e6 END) AS o, SUM(in_count + out_count) AS c
       FROM v2_wallet_stats WHERE wallet != ? AND asset IN ('USDC','EURC') GROUP BY wallet`, [ZERO]);
  const candidates = all.map((r) => { const i = scale(r.i), o = scale(r.o); return { wallet: r.wallet, s: boards.scoreOf(i, o, r.c), t: i + o }; })
    .sort((a, b) => b.s - a.s || cmpDesc(a.t, b.t)).slice(0, SMART_CANDIDATES);
  const exact = boards.foldWallets(await boards.statsFor(store, candidates.map((c) => c.wallet)));
  const rows = candidates.filter((c) => exact.has(c.wallet)).map((c) => ({ row: boards.walletRow(c.wallet, exact.get(c.wallet)), total: exact.get(c.wallet).inV + exact.get(c.wallet).outV }))
    .sort((a, b) => b.row.whale_score - a.row.whale_score || cmpDesc(a.total, b.total) || (a.row.wallet < b.row.wallet ? -1 : 1))
    .slice(0, SMART_MAX).map((x) => x.row);
  return { status: verdict.status, reason: verdict.reason, rows };
}

async function smartMoneyV2(runtime, limit) {
  const r = (await cache.getOrLoad("smart", () => computeSmart(runtime), { ttlMs: 60000, allowStale: false })).value;
  return { status: r.status, reason: r.reason, rows: r.rows.slice(0, limit) };
}

module.exports = { stablecoinFlowV2, digestV2, trendingV2, anomaliesV2, smartMoneyV2, FLOW_SCOPE, _cache: cache };
