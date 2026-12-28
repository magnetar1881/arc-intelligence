"use strict";
// Home page boards for SCANNER_MODE=adaptive: wallet counts, Top Wallets, Token Activity and the "My wallet" index lookup.
// Everything is read from the canonical V2 tables (v2_wallet_stats, v2_daily_metrics, v2_transfers). Read-only.
//
// - Raw amounts are exact BigInt at each asset's canonical scale. A native USDC transfer and its ERC-20 twin are one row already.
// - The legacy home page figures added USDC and EURC nominal units into one "volume"; the same combined number is kept for the
//   existing UI (total_volume), and the per-asset amounts are returned next to it. Mint and burn are not part of it.
// - The legacy per-wallet behavior and whale score are deterministic functions of the wallet's in/out volume and transfer count
//   (src/database/db.js updateWalletBehavior / updateWalletScore). They are ported unchanged, so they now come from V2 data.
// - Every result carries a status: ok | partial | unavailable. A genuine zero is only reported as ok.

const { ASSET_DECIMALS, formatUnits, pow10 } = require("./amounts");
const { computeCoverage } = require("./health");
const { TtlCache } = require("./cache");
const { USDC_ERC20, EURC, ZERO } = require("./transfer-core");

const ASSETS = ["USDC", "EURC"];
const TOKEN_ADDRESS = { USDC: USDC_ERC20, EURC };
const SCALE = 18; // common scale for the combined legacy-style volume
const UNIT = pow10(SCALE);
const WHALE_WALLET_UNITS = 100000n;
const TOP_MAX = 50; // /api/top never returned more than 50
const CANDIDATES = TOP_MAX + 20;
const INDEXED_SKEW_MS = 5 * 60 * 1000;
const cache = new TtlCache({ maxEntries: 4, ttlMs: 60000 });

const toCommon = (raw, asset) => BigInt(raw) * pow10(SCALE - ASSET_DECIMALS[asset]);
const num = (common) => Number(formatUnits(common.toString(), SCALE));
const stamp = (sec) => (sec ? new Date(sec * 1000).toISOString().replace("T", " ").slice(0, 19) : null); // legacy 'YYYY-MM-DD HH:MM:SS' (UTC)

// Counts that cover "everything since indexing began" are exact only while indexing is healthy and complete from its start.
function assessSince(cov) {
  if (cov.state === "unavailable") return { status: "unavailable", reason: cov.reason };
  const reasons = [];
  if (cov.state !== "healthy") reasons.push(cov.reason);
  if (!cov.coverageStartedAt) reasons.push("indexing has not recorded a coverage start yet");
  if (!cov.completeFromCoverageStart && cov.state === "healthy") reasons.push("indexing is not yet complete from its start (pending work, gaps or non-contiguous ranges)");
  if (reasons.length) return { status: "partial", reason: `${reasons.join("; ")}. Figures are lower bounds.` };
  return { status: "ok", reason: `Counts cover USDC/EURC activity since indexing began (${cov.coverageStartedAt}).` };
}

// ---- legacy-equivalent behavior and score, from exact in/out volume (BigInt, common scale) and the transfer count ----
function behaviorOf(inV, outV) {
  if (outV === 0n && inV > 0n) return "holder";
  if (outV > 0n && inV === 0n) return "exited";
  if (outV * 10n > inV * 8n) return "exited";   // outgoing > incoming * 0.8
  if (inV > 0n && outV > 0n) return "trader";
  return "unknown";
}

function scoreOf(inV, outV, count) {
  const total = inV + outV;
  const u = (n) => BigInt(n) * UNIT;
  const vol = total >= u(1000000) ? 45 : total >= u(250000) ? 35 : total >= u(100000) ? 25 : total >= u(50000) ? 15 : total >= u(10000) ? 8 : 3;
  const act = count >= 50 ? 25 : count >= 20 ? 18 : count >= 10 ? 12 : count >= 5 ? 8 : count >= 2 ? 4 : 2;
  const beh = { trader: 20, holder: 12, exited: 5 }[behaviorOf(inV, outV)] || 8;
  let flow = 4;
  if (inV > 0n && outV > 0n && outV * 2n <= inV * 3n && outV * 5n >= inV) flow = 10;
  else if (inV > 0n && outV === 0n) flow = 6;
  else if (outV > inV * 2n) flow = 2;
  return Math.min(100, vol + act + beh + flow) / 100;
}

// rows of v2_wallet_stats -> exact per-wallet totals
function foldWallets(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!ASSET_DECIMALS[r.asset]) continue;
    const w = m.get(r.wallet) || { inV: 0n, outV: 0n, count: 0, lastTs: null, by: {} };
    const i = BigInt(r.in_raw), o = BigInt(r.out_raw);
    w.inV += toCommon(i, r.asset); w.outV += toCommon(o, r.asset); w.count += r.in_count + r.out_count;
    if (r.last_ts && (!w.lastTs || r.last_ts > w.lastTs)) w.lastTs = r.last_ts;
    w.by[r.asset] = { volume: formatUnits((i + o).toString(), ASSET_DECIMALS[r.asset]) };
    m.set(r.wallet, w);
  }
  return m;
}

async function statsFor(store, wallets) {
  const out = [];
  for (let i = 0; i < wallets.length; i += 400) {
    const part = wallets.slice(i, i + 400);
    out.push(...await store.db.all(`SELECT wallet, asset, in_raw, out_raw, in_count, out_count, last_ts FROM v2_wallet_stats WHERE wallet IN (${part.map(() => "?").join(",")})`, part));
  }
  return out;
}

// The row shape of /api/top and /api/smart-money (the legacy `wallets` columns, plus volume_by_asset).
function walletRow(wallet, w) {
  return {
    wallet, total_volume: num(w.inV + w.outV), transfer_count: w.count, whale_score: scoreOf(w.inV, w.outV, w.count), last_seen: stamp(w.lastTs),
    behavior: behaviorOf(w.inV, w.outV), incoming_volume: num(w.inV), outgoing_volume: num(w.outV), volume_by_asset: Object.fromEntries(Object.entries(w.by).map(([k, v]) => [k, v.volume])),
  };
}

async function computeBoard(runtime) {
  const cov = await computeCoverage(runtime);
  const verdict = assessSince(cov);
  const base = { source: "v2", status: verdict.status, reason: verdict.reason, since: cov.coverageStartedAt || null };
  if (verdict.status === "unavailable") return { ...base, seen: null, whaleWallets: null, top: [] };
  const store = await runtime.readStore();
  if (!store) return { ...base, status: "unavailable", reason: "the V2 database is not available", seen: null, whaleWallets: null, top: [] };

  const seen = (await store.db.get("SELECT COUNT(DISTINCT wallet) n FROM v2_wallet_stats WHERE wallet != ? AND asset IN ('USDC','EURC')", [ZERO])).n;

  // Approximate (double) totals only select candidates; every reported number is recomputed exactly below.
  const approx = await store.db.all(
    `SELECT wallet, SUM((CAST(in_raw AS REAL) + CAST(out_raw AS REAL)) / CASE asset WHEN 'USDC' THEN 1e18 ELSE 1e6 END) AS a
       FROM v2_wallet_stats WHERE wallet != ? AND asset IN ('USDC','EURC') GROUP BY wallet HAVING a >= 99999`, [ZERO]);
  const sure = approx.filter((r) => r.a >= 100001).length;
  const band = approx.filter((r) => r.a < 100001).map((r) => r.wallet);                       // too close to the threshold for a double
  const candidates = approx.slice().sort((x, y) => y.a - x.a).slice(0, CANDIDATES).map((r) => r.wallet);
  const exact = foldWallets(await statsFor(store, [...new Set([...band, ...candidates])]));
  const whaleWallets = sure + band.filter((w) => exact.get(w) && exact.get(w).inV + exact.get(w).outV >= WHALE_WALLET_UNITS * UNIT).length;

  const top = candidates.map((wallet) => ({ wallet, w: exact.get(wallet) })).filter((x) => x.w)
    .sort((x, y) => { const a = x.w.inV + x.w.outV, b = y.w.inV + y.w.outV; return a > b ? -1 : a < b ? 1 : x.wallet < y.wallet ? -1 : 1; })
    .slice(0, TOP_MAX)
    .map(({ wallet, w }) => walletRow(wallet, w));
  return { ...base, seen, whaleWallets, top };
}

const board = (runtime) => cache.getOrLoad("board", () => computeBoard(runtime), { allowStale: false }).then((r) => r.value);

async function walletCounts(runtime) {
  const b = await board(runtime);
  // A zero from an incomplete index is "not known yet", not a count of zero.
  const known = (n) => (n === null || (b.status !== "ok" && n === 0) ? null : n);
  return { status: b.status, reason: b.reason, since: b.since, total_wallets: known(b.seen), whale_wallets: known(b.whaleWallets) };
}

async function topWallets(runtime, limit) {
  const b = await board(runtime);
  return { status: b.status, reason: b.reason, rows: b.top.slice(0, limit) };
}

// "My wallet" card: is the wallet in the index, and its score. null = unknown (never a guessed false / 0).
async function walletIndexV2(runtime, address) {
  try {
    const b = await board(runtime);
    if (b.status === "unavailable") return { inWhaleIndex: null, whaleScore: null, status: b.status, reason: b.reason };
    const store = await runtime.readStore();
    const rows = await store.db.all("SELECT wallet, asset, in_raw, out_raw, in_count, out_count, last_ts FROM v2_wallet_stats WHERE wallet = ?", [address]);
    const w = foldWallets(rows).get(address);
    return { inWhaleIndex: Boolean(w), whaleScore: w ? scoreOf(w.inV, w.outV, w.count) : null, status: b.status, reason: b.reason };
  } catch (_) { return { inWhaleIndex: null, whaleScore: null, status: "unavailable", reason: "the V2 statistics could not be computed" }; }
}

// ---- Token Activity: one row per indexed asset (USDC, EURC). Whole-chain transfer counts, not whale-only. ----
async function computeTokens(runtime, nowMs) {
  const cov = await computeCoverage(runtime);
  const verdict = assessSince(cov);
  if (verdict.status === "unavailable") return { status: "unavailable", reason: verdict.reason, rows: [] };
  const store = await runtime.readStore();
  if (!store) return { status: "unavailable", reason: "the V2 database is not available", rows: [] };

  const nowSec = Math.floor(nowMs / 1000), h1 = nowSec - 3600, h2 = nowSec - 7200;
  const totals = Object.fromEntries((await store.db.all("SELECT asset, SUM(transfer_count) n FROM v2_daily_metrics WHERE kind = 'TRANSFER' GROUP BY asset")).map((r) => [r.asset, r.n || 0]));
  const wallets = Object.fromEntries((await store.db.all("SELECT asset, COUNT(*) n FROM v2_wallet_stats WHERE wallet != ? GROUP BY asset", [ZERO])).map((r) => [r.asset, r.n]));
  const win = Object.fromEntries((await store.db.all(
    `SELECT asset, SUM(block_timestamp >= ?) cur, SUM(block_timestamp < ?) prev FROM v2_transfers
      WHERE kind = 'TRANSFER' AND indexed_at >= ? AND block_timestamp >= ? GROUP BY asset`, [h1, h1, nowMs - 7200000 - INDEXED_SKEW_MS, h2])).map((r) => [r.asset, r]));

  // The two hourly windows are only comparable when the last two hours were indexed live and fully.
  const startedSec = cov.coverageStartedAt ? Date.parse(cov.coverageStartedAt) / 1000 : null;
  const pendingTs = cov.pending ? cov.pending.awaitingTimestamp : 0;
  const windowOk = cov.state === "healthy" && startedSec !== null && startedSec <= h2 && pendingTs === 0;
  const rows = ASSETS.map((a) => ({
    token: TOKEN_ADDRESS[a], symbol: a, transfer_count: totals[a] || 0, unique_wallets: wallets[a] || 0,
    count_1h: windowOk ? ((win[a] && win[a].cur) || 0) : null, count_prev_1h: windowOk ? ((win[a] && win[a].prev) || 0) : null,
  })).filter((r) => r.transfer_count > 0 || r.count_1h > 0).sort((x, y) => y.transfer_count - x.transfer_count);

  const reasons = verdict.status === "ok" ? [] : [verdict.reason];
  if (!windowOk) reasons.push("the hourly trend needs two fully indexed hours and is not available yet");
  return { status: verdict.status === "ok" && windowOk ? "ok" : "partial", reason: reasons.join(" ") || verdict.reason, rows };
}

async function tokenActivity(runtime, nowMs = Date.now()) {
  return (await cache.getOrLoad("tokens", () => computeTokens(runtime, nowMs), { allowStale: false })).value;
}

// Status for list endpoints that must keep their array body: ok | partial | unavailable travels in headers.
function statusHeaders(res, s) {
  res.set("X-Lensora-Source", "v2");
  res.set("X-Lensora-Status", s.status);
  res.set("X-Lensora-Reason", String(s.reason || "").replace(/[^\x20-\x7E]/g, "").slice(0, 300));
}

module.exports = { walletCounts, topWallets, walletIndexV2, tokenActivity, statusHeaders, assessSince, behaviorOf, scoreOf, foldWallets, statsFor, walletRow, stamp, num, _cache: cache };
