"use strict";
// Protocol Intelligence (spec section 15). Observed transfer activity of REGISTERED addresses only.
// It is not TVL, not DEX liquidity and not complete protocol coverage; internal transfers are excluded.

const { ASSET_DECIMALS, formatUnits } = require("./amounts");
const { groupFlows, dayOf, shiftDay } = require("./queries-flows");

const LIMITS = Object.freeze([
  "Covers only the contract addresses listed in the registry; activity through other contracts of the same protocol is not included.",
  "Observed stablecoin transfer activity is not TVL and not DEX liquidity.",
  "Transfers between registered addresses of the same protocol are excluded from inflows and outflows.",
  "Mint and burn events are not interpreted as cross-chain flows.",
]);

async function listProtocols(store) {
  const rows = await store.db.all(
    `SELECT p.id, p.name, p.category, p.website, p.docs_url, p.verification_status, p.verified_at, p.active, p.coverage_note,
            (SELECT COUNT(*) FROM v2_protocol_addresses a WHERE a.protocol_id = p.id) addressCount
     FROM v2_protocols p ORDER BY p.name`);
  return rows.map((r) => ({ id: r.id, name: r.name, category: r.category, website: r.website, docsUrl: r.docs_url, verificationStatus: r.verification_status, verifiedAt: r.verified_at, active: Boolean(r.active), registeredAddresses: r.addressCount, coverageNote: r.coverage_note }));
}

async function protocolProfile(store, id, { days = 14, now = Date.now() } = {}) {
  const p = await store.db.get("SELECT * FROM v2_protocols WHERE id = ?", [id]);
  if (!p) return null;
  const addresses = await store.db.all("SELECT address, role, source_url, verification_status, verified_at FROM v2_protocol_addresses WHERE protocol_id = ? ORDER BY role", [id]);
  const daily = await groupFlows(store, { group: `protocol:${id}`, days, now });
  const totals = {};
  for (const asset of ["USDC", "EURC"]) {
    const rows = daily.filter((d) => d.asset === asset);
    const d = ASSET_DECIMALS[asset];
    const sum = (f) => rows.reduce((a, r) => a + BigInt(r[f]), 0n);
    // amounts are exact decimal strings; sum them back through raw units
    const toRaw = (str) => { const [w, fr = ""] = str.split("."); return BigInt(w) * 10n ** BigInt(d) + BigInt((fr + "0".repeat(d)).slice(0, d)); };
    const inRaw = rows.reduce((a, r) => a + toRaw(r.incoming.amount), 0n), outRaw = rows.reduce((a, r) => a + toRaw(r.outgoing.amount), 0n);
    totals[asset] = { incoming: { amount: formatUnits(inRaw.toString(), d), count: rows.reduce((a, r) => a + r.incoming.count, 0) }, outgoing: { amount: formatUnits(outRaw.toString(), d), count: rows.reduce((a, r) => a + r.outgoing.count, 0) }, netObservedFlow: formatUnits((inRaw - outRaw).toString(), d), largeMovements: rows.reduce((a, r) => a + r.largeMovements, 0), internalTransfersExcluded: rows.reduce((a, r) => a + r.internalTransfersExcluded, 0) };
    void sum;
  }
  const from = shiftDay(dayOf(now), -(days - 1));
  const uniq = await store.db.get("SELECT COUNT(DISTINCT address) n FROM v2_group_active WHERE group_key = ? AND day >= ?", [`protocol:${id}`, from]);
  const alerts = await store.db.all("SELECT id, category, severity, confidence, rule, detected_at, explanation FROM v2_sec_alerts WHERE protocol_id = ? AND status = 'active' ORDER BY detected_at DESC LIMIT 10", [id]);
  return {
    protocol: { id: p.id, name: p.name, category: p.category, website: p.website, docsUrl: p.docs_url, verificationStatus: p.verification_status, verifiedAt: p.verified_at, active: Boolean(p.active) },
    registeredAddresses: addresses.map((a) => ({ address: a.address, role: a.role, sourceUrl: a.source_url, verificationStatus: a.verification_status, verifiedAt: a.verified_at })),
    window: { days, timezone: "UTC", note: "The first indexed day and the current day are partial." },
    totals, daily, uniqueInteractingAddresses: { count: uniq.n, scope: "retained window of per-day address sets" },
    securityAlerts: alerts.map((a) => ({ id: a.id, category: a.category, severity: a.severity, confidence: a.confidence, rule: a.rule, detectedAt: new Date(a.detected_at).toISOString(), explanation: a.explanation })),
    coverage: { coverageNote: p.coverage_note, limitations: LIMITS },
  };
}

module.exports = { listProtocols, protocolProfile, LIMITS };
