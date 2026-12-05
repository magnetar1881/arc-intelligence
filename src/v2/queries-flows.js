"use strict";
// Capital Flow Intelligence (spec section 14, review finding R2). UTC day buckets, USDC and EURC kept separate.
// Gross transfer activity, mint, burn, group (protocol / labeled) flows are different things and are never merged.
//
// Every day carries an explicit status derived from evidence (see day-coverage.js):
//   complete : the committed block segments provably span the whole UTC day and nothing for it is pending.
//   partial  : the day is partly covered or has pending work. Counts are lower bounds and are not comparable.
//   missing  : nothing indexed covers the day. Counts are null (unknown), never 0.
// A complete day without transfers is reported as zero activity ("none_observed"), which is different from missing data.

const { ASSET_DECIMALS, formatUnits } = require("./amounts");
const { dayCoverage } = require("./day-coverage");

const ASSETS = ["USDC", "EURC"];
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const shiftDay = (day, delta) => dayOf(Date.parse(day + "T00:00:00Z") + delta * 86400000);

// Sealed counts are authoritative. A live address set is only read for a day that is not sealed, so a partially pruned set can
// never override a complete count. A sealed day that later received backfilled data is reported with exact = false.
async function activeCounts(store, from) {
  const out = new Map();
  for (const r of await store.db.all("SELECT day, asset, active_count, exact FROM v2_active_seals WHERE day >= ?", [from])) out.set(`${r.day}|${r.asset}`, { count: r.active_count, exact: Boolean(r.exact), sealed: true });
  for (const r of await store.db.all("SELECT day, asset, COUNT(*) n FROM v2_daily_active WHERE day >= ? GROUP BY day, asset", [from])) {
    const k = `${r.day}|${r.asset}`;
    if (!out.has(k)) out.set(k, { count: r.n, exact: true, sealed: false });
  }
  return out;
}

const emptyBucket = () => ({ count: null, volume: null, volumeRaw: null });
const zeroBucket = () => ({ count: 0, volume: "0", volumeRaw: "0" });
const bucket = (count, raw, decimals) => ({ count, volume: formatUnits(raw, decimals), volumeRaw: String(raw) });

async function dailyFlows(store, { days = 14, asset = null, now = Date.now() } = {}) {
  const today = dayOf(now);
  const from = shiftDay(today, -(days - 1));
  const list = Array.from({ length: days }, (_, i) => shiftDay(from, i));
  const coverage = await dayCoverage(store, list);
  const rows = await store.db.all(
    `SELECT day, asset, kind, transfer_count, volume_raw, large_count FROM v2_daily_metrics WHERE day >= ? ${asset ? "AND asset = ?" : ""} ORDER BY day`, asset ? [from, asset] : [from]);
  const active = await activeCounts(store, from);
  const byKey = new Map(rows.map((r) => [`${r.day}|${r.asset}|${r.kind}`, r]));
  const data = [];
  for (const day of list) {
    const cov = coverage.get(day);
    for (const a of asset ? [asset] : ASSETS) {
      const dec = ASSET_DECIMALS[a];
      const t = byKey.get(`${day}|${a}|TRANSFER`), m = byKey.get(`${day}|${a}|MINT`), b = byKey.get(`${day}|${a}|BURN`);
      const observed = Boolean(t || m || b);
      let status, activity, transfers, mint, burn, largeTransfers, activeAddresses, activeExact;
      if (cov.complete) {
        status = "complete"; activity = observed ? "observed" : "none_observed"; // a complete day without rows is a real zero
        transfers = t ? bucket(t.transfer_count, t.volume_raw, dec) : zeroBucket(); mint = m ? bucket(m.transfer_count, m.volume_raw, dec) : zeroBucket(); burn = b ? bucket(b.transfer_count, b.volume_raw, dec) : zeroBucket();
        largeTransfers = t ? t.large_count : 0;
        const act = active.get(`${day}|${a}`); activeAddresses = act ? act.count : 0; activeExact = act ? act.exact : true;
      } else if (observed || cov.reason !== "no_coverage") {
        status = "partial"; activity = observed ? "observed_partial" : "unknown"; // lower bounds only
        transfers = t ? bucket(t.transfer_count, t.volume_raw, dec) : emptyBucket(); mint = m ? bucket(m.transfer_count, m.volume_raw, dec) : emptyBucket(); burn = b ? bucket(b.transfer_count, b.volume_raw, dec) : emptyBucket();
        largeTransfers = t ? t.large_count : null;
        const act = active.get(`${day}|${a}`); activeAddresses = act ? act.count : null; activeExact = false; // a partial day only has lower bounds
      } else {
        status = "missing"; activity = "unknown"; transfers = emptyBucket(); mint = emptyBucket(); burn = emptyBucket(); largeTransfers = null; activeAddresses = null; activeExact = false;
      }
      data.push({ day, asset: a, status, complete: status === "complete", coverageReason: cov.reason, activity, transfers, mint, burn, largeTransfers, activeAddresses, activeAddressesExact: activeExact });
    }
  }
  return { data, meta: { timezone: "UTC", note: "Gross transfer activity counts each transfer once. Mint and burn are separate and are not cross-chain flows. A day is complete only when indexed blocks provably span it; missing days have null counts, not zero." } };
}

// Exact percentage change in tenths of a percent using integers only (BigInt amounts never pass through a float).
function pctExact(cur, prev) {
  cur = BigInt(cur); prev = BigInt(prev);
  if (prev <= 0n) return null;
  const num = (cur - prev) * 1000n;
  let q = num / prev; const r = num % prev;
  if (2n * (r < 0n ? -r : r) >= prev) q += num < 0n ? -1n : 1n;
  return Number(q) / 10;
}

function sumDays(data, asset, dayList) {
  let count = 0, raw = 0n, complete = true;
  for (const day of dayList) {
    const row = data.find((r) => r.day === day && r.asset === asset);
    if (!row || !row.complete) complete = false;
    if (row && row.transfers.count !== null) { count += row.transfers.count; raw += BigInt(row.transfers.volumeRaw); }
  }
  return { count, raw, volume: formatUnits(raw.toString(), ASSET_DECIMALS[asset]), complete };
}

// UTC-day based comparisons: yesterday vs the day before, last 7 days vs the 7 before. A change is reported only when
// BOTH compared periods are complete; otherwise comparable is false and no percentage exists.
async function flowSummary(store, { now = Date.now() } = {}) {
  const { data } = await dailyFlows(store, { days: 16, now });
  const today = dayOf(now);
  const out = {};
  for (const asset of ASSETS) {
    const y = shiftDay(today, -1), y2 = shiftDay(today, -2);
    const d1 = sumDays(data, asset, [y]), d0 = sumDays(data, asset, [y2]);
    const w1 = sumDays(data, asset, Array.from({ length: 7 }, (_, i) => shiftDay(today, -1 - i)));
    const w0 = sumDays(data, asset, Array.from({ length: 7 }, (_, i) => shiftDay(today, -8 - i)));
    const block = (a, b) => {
      const comparable = a.complete && b.complete;
      return { count: a.count, volume: a.volume, volumeRaw: a.raw.toString(), previousCount: b.count, previousVolume: b.volume, previousVolumeRaw: b.raw.toString(), periodComplete: a.complete, previousPeriodComplete: b.complete, comparable,
        countChangePct: comparable ? pctExact(a.count, b.count) : null, volumeChangePct: comparable ? pctExact(a.raw, b.raw) : null };
    };
    out[asset] = { day: { latestCompleteDay: y, ...block(d1, d0) }, week: block(w1, w0) };
  }
  return { data: out, meta: { timezone: "UTC", basis: "UTC calendar days; a period is compared only when every day in it is complete, otherwise comparable is false and no change is reported" } };
}

// Protocol-level or labeled group flows. net = incoming - outgoing for the group, internal transfers are excluded.
async function groupFlows(store, { group, days = 14, now = Date.now() }) {
  const from = shiftDay(dayOf(now), -(days - 1));
  const rows = await store.db.all("SELECT * FROM v2_group_daily WHERE group_key = ? AND day >= ? ORDER BY day", [group, from]);
  const act = new Map();
  for (const r of await store.db.all("SELECT day, active_count n, exact FROM v2_group_active_seals WHERE group_key = ? AND day >= ?", [group, from])) act.set(r.day, { n: r.n, exact: Boolean(r.exact) });
  for (const r of await store.db.all("SELECT day, COUNT(*) n FROM v2_group_active WHERE group_key = ? AND day >= ? GROUP BY day", [group, from])) if (!act.has(r.day)) act.set(r.day, { n: r.n, exact: true });
  const coverage = await dayCoverage(store, [...new Set(rows.map((r) => r.day))]);
  return rows.map((r) => {
    const d = ASSET_DECIMALS[r.asset];
    const cov = coverage.get(r.day);
    return { day: r.day, asset: r.asset, complete: cov.complete, status: cov.complete ? "complete" : "partial", coverageReason: cov.reason,
      incoming: { amount: formatUnits(r.in_raw, d), count: r.in_count }, outgoing: { amount: formatUnits(r.out_raw, d), count: r.out_count },
      netObservedFlow: formatUnits((BigInt(r.in_raw) - BigInt(r.out_raw)).toString(), d), largeMovements: r.large_count, internalTransfersExcluded: r.internal_count,
      uniqueInteractingAddresses: act.has(r.day) ? act.get(r.day).n : null, uniqueInteractingAddressesExact: act.has(r.day) ? act.get(r.day).exact && cov.complete : false };
  });
}

// Kept for older callers; display-only and lossy (6 decimals). Aggregates never use it.
function toMicro(str) {
  const [w, f = ""] = String(str).split(".");
  return BigInt(w) * 1000000n + BigInt((f + "000000").slice(0, 6));
}

module.exports = { toMicro, pctExact, dailyFlows, flowSummary, groupFlows, dayOf, shiftDay };
