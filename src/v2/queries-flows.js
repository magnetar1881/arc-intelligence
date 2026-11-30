"use strict";
// Capital Flow Intelligence (spec section 14). UTC day buckets, USDC and EURC kept separate.
// Gross transfer activity, mint, burn, group (protocol / labeled) flows are different things and are never merged.
// Mint and burn are not interpreted as cross-chain flows; ordinary internal transfers are not capital entering or leaving Arc.

const { ASSET_DECIMALS, formatUnits } = require("./amounts");

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const shiftDay = (day, delta) => dayOf(Date.parse(day + "T00:00:00Z") + delta * 86400000);

async function activeCounts(store, days) {
  const out = new Map();
  const sum = await store.db.all(`SELECT day, asset, active_count FROM v2_daily_active_summary WHERE day >= ?`, [days[0]]);
  for (const r of sum) out.set(`${r.day}|${r.asset}`, r.active_count);
  const live = await store.db.all(`SELECT day, asset, COUNT(*) n FROM v2_daily_active WHERE day >= ? GROUP BY day, asset`, [days[0]]);
  for (const r of live) out.set(`${r.day}|${r.asset}`, r.n);
  return out;
}

async function dailyFlows(store, { days = 14, asset = null, now = Date.now() } = {}) {
  const today = dayOf(now);
  const from = shiftDay(today, -(days - 1));
  const rows = await store.db.all(
    `SELECT day, asset, kind, transfer_count, volume_raw, large_count FROM v2_daily_metrics WHERE day >= ? ${asset ? "AND asset = ?" : ""} ORDER BY day`, asset ? [from, asset] : [from]);
  const first = await store.db.get("SELECT MIN(day) d FROM v2_daily_metrics");
  const active = await activeCounts(store, [from]);
  const byKey = new Map();
  for (const r of rows) {
    const k = `${r.day}|${r.asset}`;
    if (!byKey.has(k)) byKey.set(k, { day: r.day, asset: r.asset, transfers: { count: 0, volume: "0" }, mint: { count: 0, volume: "0" }, burn: { count: 0, volume: "0" }, largeTransfers: 0 });
    const e = byKey.get(k);
    const d = ASSET_DECIMALS[r.asset];
    const v = formatUnits(r.volume_raw, d);
    if (r.kind === "TRANSFER") { e.transfers = { count: r.transfer_count, volume: v }; e.largeTransfers = r.large_count; }
    else if (r.kind === "MINT") e.mint = { count: r.transfer_count, volume: v };
    else if (r.kind === "BURN") e.burn = { count: r.transfer_count, volume: v };
  }
  const data = [...byKey.values()].map((e) => ({
    ...e, activeAddresses: active.has(`${e.day}|${e.asset}`) ? active.get(`${e.day}|${e.asset}`) : null,
    complete: e.day < today && first && e.day > first.d, // today and the first indexed day are partial
  }));
  return { data, meta: { timezone: "UTC", firstIndexedDay: first ? first.d : null, note: "Gross transfer activity counts each transfer once. Mint and burn are separate and are not cross-chain flows." } };
}

// Exact decimal string -> BigInt micro units (6 decimals, extra fractional digits truncated). No floating point.
function toMicro(str) {
  const [w, f = ""] = String(str).split(".");
  return BigInt(w) * 1000000n + BigInt((f + "000000").slice(0, 6));
}

function sumDays(data, asset, dayList) {
  let count = 0, micro = 0n, complete = true;
  for (const day of dayList) {
    const row = data.find((r) => r.day === day && r.asset === asset);
    if (!row || !row.complete) complete = false;
    if (row) { count += row.transfers.count; micro += toMicro(row.transfers.volume); }
  }
  return { count, volume: formatUnits(micro.toString(), 6), volumeUnits: Number(micro) / 1e6, complete };
}

const pct = (cur, prev) => (prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);

// UTC-day based comparisons: yesterday vs the day before, last 7 complete days vs the 7 before. Only complete days are compared.
async function flowSummary(store, { now = Date.now() } = {}) {
  const { data } = await dailyFlows(store, { days: 16, now });
  const today = dayOf(now);
  const out = {};
  for (const asset of ["USDC", "EURC"]) {
    const y = shiftDay(today, -1), y2 = shiftDay(today, -2);
    const d1 = sumDays(data, asset, [y]), d0 = sumDays(data, asset, [y2]);
    const w1 = sumDays(data, asset, Array.from({ length: 7 }, (_, i) => shiftDay(today, -1 - i)));
    const w0 = sumDays(data, asset, Array.from({ length: 7 }, (_, i) => shiftDay(today, -8 - i)));
    out[asset] = {
      day: { latestCompleteDay: y, count: d1.count, volume: d1.volume, previousCount: d0.count, previousVolume: d0.volume, comparable: d1.complete && d0.complete, countChangePct: d1.complete && d0.complete ? pct(d1.count, d0.count) : null, volumeChangePct: d1.complete && d0.complete ? pct(d1.volumeUnits, d0.volumeUnits) : null },
      week: { count: w1.count, volume: w1.volume, previousCount: w0.count, previousVolume: w0.volume, comparable: w1.complete && w0.complete, countChangePct: w1.complete && w0.complete ? pct(w1.count, w0.count) : null, volumeChangePct: w1.complete && w0.complete ? pct(w1.volumeUnits, w0.volumeUnits) : null },
    };
  }
  return { data: out, meta: { timezone: "UTC", basis: "UTC calendar days; only fully indexed days are compared, otherwise comparable is false and no change is reported" } };
}

// Protocol-level or labeled group flows. net = incoming - outgoing for the group, internal transfers are excluded.
async function groupFlows(store, { group, days = 14, now = Date.now() }) {
  const from = shiftDay(dayOf(now), -(days - 1));
  const rows = await store.db.all("SELECT * FROM v2_group_daily WHERE group_key = ? AND day >= ? ORDER BY day", [group, from]);
  const active = await store.db.all(
    `SELECT day, active_count n FROM v2_group_active_summary WHERE group_key = ? AND day >= ?
     UNION ALL SELECT day, COUNT(*) FROM v2_group_active WHERE group_key = ? AND day >= ? GROUP BY day`, [group, from, group, from]);
  const act = new Map(active.map((r) => [r.day, r.n]));
  return rows.map((r) => {
    const d = ASSET_DECIMALS[r.asset];
    return { day: r.day, asset: r.asset, incoming: { amount: formatUnits(r.in_raw, d), count: r.in_count }, outgoing: { amount: formatUnits(r.out_raw, d), count: r.out_count },
      netObservedFlow: formatUnits((BigInt(r.in_raw) - BigInt(r.out_raw)).toString(), d), largeMovements: r.large_count, internalTransfersExcluded: r.internal_count, uniqueInteractingAddresses: act.has(r.day) ? act.get(r.day) : null };
  });
}

module.exports = { toMicro, dailyFlows, flowSummary, groupFlows, dayOf, shiftDay };
