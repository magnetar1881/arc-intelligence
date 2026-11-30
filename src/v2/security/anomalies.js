"use strict";
// Periodic baseline rules (spec section 16): protocol outflow, mint/burn anomalies, fan-out patterns.
// An unusual pattern is NOT proof of a hack. These alerts are Informational or Medium with low confidence,
// need a minimum baseline, and carry explicit false-positive notes.

const { ASSET_DECIMALS, thresholdRaw, formatUnits } = require("../amounts");

const BASELINE_DAYS = 7, MIN_BASELINE_DAYS = 3, MULTIPLE = 5n, STRONG_MULTIPLE = 20n;
const MIN_UNITS = 100000n;
const FANOUT_MIN_RECIPIENTS = 25;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const shiftDay = (day, d) => dayOf(Date.parse(day + "T00:00:00Z") + d * 86400000);

function compare(todayRaw, baselineRaws, asset) {
  if (baselineRaws.length < MIN_BASELINE_DAYS) return null; // not enough history: no alert, no guess
  const avg = baselineRaws.reduce((a, b) => a + b, 0n) / BigInt(baselineRaws.length);
  if (avg === 0n) return null;
  const floor = thresholdRaw(asset, MIN_UNITS);
  if (todayRaw < floor || todayRaw < avg * MULTIPLE) return null;
  const strong = todayRaw >= avg * STRONG_MULTIPLE && todayRaw >= thresholdRaw(asset, 1000000n);
  return { avg, strong };
}

async function protocolOutflowDrafts(store, now) {
  const today = dayOf(now), out = [];
  const protocols = await store.db.all("SELECT id, name FROM v2_protocols WHERE active = 1 AND verification_status = 'verified'");
  for (const p of protocols) for (const asset of ["USDC", "EURC"]) {
    const rows = await store.db.all("SELECT day, out_raw FROM v2_group_daily WHERE group_key = ? AND asset = ? AND day >= ? AND day <= ?", [`protocol:${p.id}`, asset, shiftDay(today, -BASELINE_DAYS), today]);
    const t = rows.find((r) => r.day === today);
    if (!t) continue;
    const res = compare(BigInt(t.out_raw), rows.filter((r) => r.day < today).map((r) => BigInt(r.out_raw)), asset);
    if (!res) continue;
    const d = ASSET_DECIMALS[asset];
    out.push({ dedupeKey: `R4:${p.id}:${asset}:${today}`, category: "protocol_outflow_anomaly", severity: res.strong ? "Medium" : "Informational", confidence: "low", rule: "R4_protocol_outflow_vs_baseline", asset, assetRaw: t.out_raw, protocolId: p.id, addresses: [],
      explanation: `Observed ${asset} outflow of ${p.name}'s registered addresses today (${formatUnits(t.out_raw, d)}) is at least ${res.strong ? 20 : 5}x its ${BASELINE_DAYS}-day average (${formatUnits(res.avg.toString(), d)}).`,
      limitations: ["Unusual outflow is not evidence of an exploit; withdrawals, rebalancing and market events are common causes.", "Only registered addresses of this protocol are observed.", "Today's UTC day is partial."], evidence: [{ type: "metric", name: "group_daily_out", group: `protocol:${p.id}`, day: today }] });
  }
  return out;
}

async function mintBurnDrafts(store, now) {
  const today = dayOf(now), out = [];
  for (const kind of ["MINT", "BURN"]) for (const asset of ["USDC", "EURC"]) {
    const rows = await store.db.all("SELECT day, volume_raw FROM v2_daily_metrics WHERE kind = ? AND asset = ? AND day >= ? AND day <= ?", [kind, asset, shiftDay(today, -BASELINE_DAYS), today]);
    const t = rows.find((r) => r.day === today);
    if (!t) continue;
    const res = compare(BigInt(t.volume_raw), rows.filter((r) => r.day < today).map((r) => BigInt(r.volume_raw)), asset);
    if (!res) continue;
    const d = ASSET_DECIMALS[asset];
    out.push({ dedupeKey: `R5:${kind}:${asset}:${today}`, category: "mint_burn_anomaly", severity: res.strong ? "Medium" : "Informational", confidence: "low", rule: "R5_mint_burn_vs_baseline", asset, assetRaw: t.volume_raw, addresses: [],
      explanation: `${asset} ${kind.toLowerCase()} volume today (${formatUnits(t.volume_raw, d)}) is at least ${res.strong ? 20 : 5}x its ${BASELINE_DAYS}-day average (${formatUnits(res.avg.toString(), d)}).`,
      limitations: ["Mint and burn are issuer operations and are routinely large; this is not evidence of a security incident.", "Mint and burn are not interpreted as cross-chain flows.", "Today's UTC day is partial."], evidence: [{ type: "metric", name: "daily_metrics", kind, day: today }] });
  }
  return out;
}

// Fan-out: one sender reaching many distinct recipients within an hour (bounded query on the retained window).
async function fanOutDrafts(store, now, { isRegistered = () => false } = {}) {
  const since = now - 3600000, hour = Math.floor(now / 3600000), out = [];
  const rows = await store.db.all(
    `SELECT from_addr, asset, COUNT(DISTINCT to_addr) recipients, COUNT(*) transfers FROM v2_transfers
     WHERE indexed_at >= ? AND kind = 'TRANSFER' GROUP BY from_addr, asset HAVING recipients >= ? ORDER BY recipients DESC LIMIT 20`, [since, FANOUT_MIN_RECIPIENTS]);
  for (const r of rows) {
    if (isRegistered(r.from_addr)) continue; // registered infrastructure and protocols fan out by design
    out.push({ dedupeKey: `R6:${r.from_addr}:${r.asset}:${hour}`, category: "unusual_transfer_pattern", severity: "Informational", confidence: "low", rule: "R6_fan_out", asset: r.asset, addresses: [r.from_addr],
      explanation: `One address sent ${r.asset} to ${r.recipients} distinct recipients in the last hour (${r.transfers} transfers).`,
      limitations: ["Payroll, airdrops, exchange withdrawals and relayers produce the same pattern; this is not evidence of malicious activity.", "No owner is identified."], evidence: [{ type: "query", window: "last hour of indexed transfers" }] });
  }
  return out;
}

module.exports = { protocolOutflowDrafts, mintBurnDrafts, fanOutDrafts, compare, MIN_BASELINE_DAYS, FANOUT_MIN_RECIPIENTS };
