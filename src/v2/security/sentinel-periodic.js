"use strict";
// Periodic Sentinel work: baseline anomaly rules and bounded downstream exposure refresh.
// Loaded by sentinel.js (adds Sentinel.prototype.periodic).

const { Sentinel } = require("./sentinel");
const { protocolOutflowDrafts, mintBurnDrafts, fanOutDrafts } = require("./anomalies");
const { traceExposure } = require("./graph");
const { insertAlert } = require("./alerts");

const EXPOSURE_RULES = ["R1_incident_funds_moved", "R2_known_malicious_address_activity"];

Sentinel.prototype.periodic = async function periodic() {
  const now = this.now();
  let created = 0;
  try {
    await this.refresh();
    const registered = (a) => this.protocols.has(a) || this.boundary.has(a);
    const drafts = [
      ...(await protocolOutflowDrafts(this.store, now)),
      ...(await mintBurnDrafts(this.store, now)),
      ...(await fanOutDrafts(this.store, now, { isRegistered: registered })),
    ];
    for (const d of drafts) { if ((await insertAlert(this.store, d, now)).created) created += 1; }
    created += await this.refreshExposure(now);
    this.stats.lastPeriodicAt = now;
  } catch (e) { this.stats.lastError = e.message; this.log.error(`Sentinel periodic failed: ${e.message}`); }
  this.stats.alertsCreated += created;
  return created;
};

// Re-trace recent incident fund movements. The result is an INFERRED exposure alert, never a verdict on the addresses reached.
Sentinel.prototype.refreshExposure = async function refreshExposure(now) {
  const alerts = await this.store.db.all(
    `SELECT id, rule, tx_hash, log_index, addresses, incident_id FROM v2_sec_alerts
     WHERE rule IN (${EXPOSURE_RULES.map(() => "?").join(",")}) AND status = 'active' AND detected_at >= ? ORDER BY id DESC LIMIT 20`, [...EXPOSURE_RULES, now - 24 * 3600000]);
  let created = 0;
  for (const a of alerts) {
    const [from, to] = JSON.parse(a.addresses || "[]");
    if (!to) continue;
    const t = await this.store.db.get("SELECT block_number FROM v2_sec_transfers WHERE tx_hash = ? AND log_index = ?", [a.tx_hash, a.log_index]);
    const incidentAddrs = [...this.index.keys()];
    const g = await traceExposure(this.store, to, { fromBlock: t ? t.block_number : 0, maxHops: this.cfg.sentinel.maxHops, maxNodes: this.cfg.sentinel.maxNodes, boundaryOf: (x) => this.boundaryOf(x), excludeAddresses: [from, ...incidentAddrs] });
    if (!g.edges.length) continue;
    const limitations = ["This is inferred downstream exposure from retained Arc transfers; it does not identify owners or intent.", `Bounded trace: at most ${g.bounds.maxHops} hops and ${g.bounds.maxNodes} addresses.${g.truncated ? " The trace was truncated." : ""}`];
    if (g.boundaries.length) limitations.push("Visibility ends at a verified bridge or privacy-related contract; the final destination is unknown.");
    const d = { dedupeKey: `R3:${a.id}`, category: "downstream_exposure", severity: "Medium", confidence: "low", rule: "R3_limited_hop_exposure", txHash: a.tx_hash, logIndex: a.log_index, addresses: [to], incidentId: a.incident_id,
      explanation: `Funds that left an incident-linked address (alert #${a.id}) continued through ${g.edges.length} observed transfer(s) across ${g.nodesVisited} address(es) within the bounded trace.${g.boundaries.length ? ` The route reaches the verified ${g.boundaries[0].category} contract "${g.boundaries[0].label}"; visibility ends there.` : ""}`,
      limitations, evidence: [{ type: "graph", edges: g.edges.slice(0, 20), boundaries: g.boundaries, truncated: g.truncated, bounds: g.bounds }] };
    const r = await insertAlert(this.store, d, now);
    if (r.created) created += 1;
    else await this.store.db.run("UPDATE v2_sec_alerts SET evidence = ?, explanation = ?, limitations = ? WHERE dedupe_key = ? AND status = 'active'", [JSON.stringify(d.evidence), d.explanation, JSON.stringify(limitations), d.dedupeKey]);
  }
  return created;
};
