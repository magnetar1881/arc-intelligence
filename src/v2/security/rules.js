"use strict";
// Deterministic alert rules (spec sections 16, 19). AI never decides anything here.
// Severity and confidence are separate fields. Unverified records can never produce Critical or High.
//
//  Critical : funds moved OUT of an address tied to a VERIFIED incident, record confidence confirmed/high
//  High     : verified incident but lower record confidence, or verified phishing/scam address activity
//  Medium   : unverified record, incoming transfer to an incident address, inferred downstream exposure
//  Informational : dust, victim-address activity, monitoring-only observations
//  Unknown  : the record lacks the information needed to classify

const { ASSET_DECIMALS, formatUnits } = require("../amounts");
const { explorerTx } = require("../http");

const ATTACKER_ROLES = new Set(["exploiter", "proceeds", "malicious"]);
const DUST_UNITS = 10n;

const isVerified = (inc) => inc.status === "verified" || inc.status === "corrected";
const isStrong = (inc) => isVerified(inc) && (inc.confidence === "confirmed" || inc.confidence === "high");

function amountText(t) { return `${formatUnits(t.assetRaw.toString(), ASSET_DECIMALS[t.asset])} ${t.asset}`; }

// boundaryOf(address) -> { label, category } for verified bridge / privacy contracts.
function evaluateTransfer(t, incidentIndex, { boundaryOf = () => null, protocolOf = () => null } = {}) {
  const drafts = [];
  for (const side of ["from", "to"]) {
    const address = t[side];
    const incidents = incidentIndex.get(address);
    if (!incidents) continue;
    const other = side === "from" ? t.to : t.from;
    for (const inc of incidents) {
      const out = side === "from";
      const boundary = boundaryOf(other);
      const proto = protocolOf(other) || protocolOf(address);
      let rule, category, severity, confidence, explanation;
      const units = t.assetRaw / 10n ** BigInt(ASSET_DECIMALS[t.asset]);
      const limitations = ["Matching an address from an incident record shows an on-chain movement; it does not identify who controls the address.", "Only Arc stablecoin transfers (USDC, EURC) are visible to Lensora."];

      if (out && ATTACKER_ROLES.has(inc.role)) {
        rule = inc.classification === "phishing" || inc.classification === "scam" ? "R2_known_malicious_address_activity" : "R1_incident_funds_moved";
        category = "incident_fund_movement";
        if (!isVerified(inc)) { severity = "Medium"; confidence = "low"; }
        else if (isStrong(inc) && rule === "R1_incident_funds_moved") { severity = "Critical"; confidence = inc.confidence; }
        else { severity = "High"; confidence = inc.confidence; }
        explanation = `${amountText(t)} moved out of an address that a ${isVerified(inc) ? "verified" : "UNVERIFIED"} record (${inc.id}) links to a ${inc.classification}. Source: ${inc.source_url}`;
        if (!isVerified(inc)) limitations.push("This incident record is not verified; treat the alert as a lead, not as fact.");
      } else if (out) {
        rule = "R1_incident_linked_address_activity"; category = "incident_related_activity"; severity = "Informational"; confidence = "low";
        explanation = `${amountText(t)} moved out of an address listed as ${inc.role} in incident ${inc.id}. This is monitoring information, not evidence of malicious behavior.`;
      } else {
        rule = "R1_transfer_to_incident_address"; category = "incident_exposure"; confidence = "low";
        severity = units < DUST_UNITS ? "Informational" : "Medium";
        explanation = `${amountText(t)} was sent to an address linked to incident ${inc.id}. Sending funds to an address says nothing about the sender's intent (dust and address poisoning are common).`;
        limitations.push("The sender is NOT classified as malicious by this alert.");
      }
      if (boundary) { explanation += ` The counterparty is the verified ${boundary.category} contract "${boundary.label}": the Arc-side transfer is visible, the onward route is not.`; limitations.push("Visibility ends at the bridge or privacy-related contract; the final destination is unknown."); }
      if (!rule) continue;
      drafts.push({
        dedupeKey: `${rule}:${t.txHash}:${t.logIndex}:${inc.id}:${side}`, category, severity, confidence, rule, asset: t.asset, assetRaw: t.assetRaw.toString(), txHash: t.txHash, logIndex: t.logIndex,
        addresses: [t.from, t.to], protocolId: proto || null, incidentId: inc.id, blockTimestamp: t.blockTimestamp || null, explanation, limitations,
        evidence: [{ type: "transaction", txHash: t.txHash, explorerUrl: explorerTx(t.txHash) }, { type: "incident", id: inc.id, sourceUrl: inc.source_url, status: inc.status }, ...(boundary ? [{ type: "visibility_boundary", label: boundary.label, category: boundary.category }] : [])],
        transfer: t, incident: inc, outgoingFromAttacker: out && ATTACKER_ROLES.has(inc.role),
      });
    }
  }
  return drafts;
}

module.exports = { evaluateTransfer, isVerified, isStrong };
