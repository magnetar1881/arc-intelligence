"use strict";
// Security incident records (spec section 17). External and curated input is untrusted:
// strictly validated, sanitized, and unverified records can never be presented as confirmed fact.

const CLASSIFICATIONS = ["exploit", "hack", "phishing", "scam", "rug_pull", "sanctioned", "other"];
const CONFIDENCES = ["confirmed", "high", "medium", "low"];
const STATUSES = ["verified", "unverified", "corrected", "revoked"];
const ROLES = ["exploiter", "proceeds", "victim", "malicious", "related"];

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TXHASH = /^0x[0-9a-fA-F]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const clean = (v, max = 300) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
const isoMs = (v) => { const t = Date.parse(v); if (Number.isNaN(t)) throw new Error("timestamp is not a valid ISO date"); return t; };

function validateIncident(r, sourceId) {
  if (!r || typeof r !== "object") throw new Error("incident must be an object");
  if (!ID.test(r.id || "")) throw new Error(`invalid incident id: ${clean(r.id, 40)}`);
  if (!/^https:\/\/\S+$/.test(clean(r.sourceUrl, 400))) throw new Error(`incident ${r.id}: sourceUrl must be https`);
  if (Number(r.chainId) !== 5042) throw new Error(`incident ${r.id}: only Arc mainnet (5042) is supported`);
  if (!CLASSIFICATIONS.includes(r.classification)) throw new Error(`incident ${r.id}: invalid classification`);
  if (!CONFIDENCES.includes(r.confidence)) throw new Error(`incident ${r.id}: invalid confidence`);
  const status = STATUSES.includes(r.status) ? r.status : "unverified";
  if (status === "verified" && !r.verifiedAt) throw new Error(`incident ${r.id}: a verified record needs verifiedAt`);
  const addresses = (r.addresses || []).map((a) => {
    if (!ADDRESS.test(a.address || "")) throw new Error(`incident ${r.id}: invalid address`);
    return { address: a.address.toLowerCase(), role: ROLES.includes(a.role) ? a.role : "related" };
  });
  if (!addresses.length) throw new Error(`incident ${r.id}: at least one address is required`);
  const evidence = (r.evidenceTxs || []).map((e) => {
    if (!TXHASH.test(e.txHash || "")) throw new Error(`incident ${r.id}: invalid evidence transaction hash`);
    return { txHash: e.txHash.toLowerCase(), note: clean(e.note, 300), sourceUrl: e.sourceUrl ? clean(e.sourceUrl, 400) : null };
  });
  return {
    id: r.id, sourceId, sourceUrl: clean(r.sourceUrl, 400), title: clean(r.title, 200) || r.id, classification: r.classification,
    confidence: r.confidence, status, verifiedAt: r.verifiedAt ? isoMs(r.verifiedAt) : null, updatedAt: r.updatedAt ? isoMs(r.updatedAt) : Date.now(),
    revokedAt: status === "revoked" ? (r.revokedAt ? isoMs(r.revokedAt) : Date.now()) : null, correctionNote: clean(r.correctionNote, 500) || null, addresses, evidence,
  };
}

async function importIncidents(store, records, sourceId) {
  const valid = records.map((r) => validateIncident(r, sourceId));
  await store.db.transaction(async (tx) => {
    for (const i of valid) {
      await tx.run(`INSERT INTO v2_sec_incidents (id, source_id, source_url, title, chain_id, classification, confidence, status, verified_at, updated_at, revoked_at, correction_note) VALUES (?,?,?,?,5042,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET source_id=excluded.source_id, source_url=excluded.source_url, title=excluded.title, classification=excluded.classification, confidence=excluded.confidence, status=excluded.status, verified_at=excluded.verified_at, updated_at=excluded.updated_at, revoked_at=excluded.revoked_at, correction_note=excluded.correction_note`,
        [i.id, i.sourceId, i.sourceUrl, i.title, i.classification, i.confidence, i.status, i.verifiedAt, i.updatedAt, i.revokedAt, i.correctionNote]);
      await tx.run("DELETE FROM v2_sec_addresses WHERE incident_id = ?", [i.id]);
      for (const a of i.addresses) await tx.run("INSERT OR IGNORE INTO v2_sec_addresses (incident_id, address, role) VALUES (?,?,?)", [i.id, a.address, a.role]);
      for (const e of i.evidence) await tx.run("INSERT OR IGNORE INTO v2_sec_evidence (incident_id, tx_hash, chain_id, note, source_url, created_at) VALUES (?,?,5042,?,?,?)", [i.id, e.txHash, e.note, e.sourceUrl, Date.now()]);
      if (i.status === "revoked") await revokeAlertsOf(tx, i.id, i.correctionNote || "incident record revoked");
    }
  });
  return { imported: valid.length, ids: valid.map((v) => v.id) };
}

// Revoking an incident revokes the alerts built on it and keeps the history (nothing is deleted).
async function revokeAlertsOf(tx, incidentId, note) {
  const alerts = await tx.all("SELECT id FROM v2_sec_alerts WHERE incident_id = ? AND status = 'active'", [incidentId]);
  for (const a of alerts) {
    await tx.run("UPDATE v2_sec_alerts SET status='revoked', revoked_at=?, correction_note=? WHERE id=?", [Date.now(), note, a.id]);
    await tx.run("INSERT INTO v2_sec_alert_events (alert_id, event, note, at) VALUES (?,?,?,?)", [a.id, "revoked", note, Date.now()]);
  }
}

async function revokeIncident(store, id, note) {
  const n = clean(note, 500) || "revoked by operator";
  await store.db.transaction(async (tx) => {
    const r = await tx.run("UPDATE v2_sec_incidents SET status='revoked', revoked_at=?, updated_at=?, correction_note=? WHERE id=?", [Date.now(), Date.now(), n, id]);
    if (!r.changes) throw new Error("unknown incident");
    await revokeAlertsOf(tx, id, n);
  });
}

// Address -> incident context, for VERIFIED and unverified-but-not-revoked records (callers decide by status).
async function loadIncidentIndex(store) {
  const rows = await store.db.all(
    `SELECT a.address, a.role, i.id, i.title, i.classification, i.confidence, i.status, i.source_url FROM v2_sec_addresses a
     JOIN v2_sec_incidents i ON i.id = a.incident_id WHERE i.status != 'revoked'`);
  const map = new Map();
  for (const r of rows) { if (!map.has(r.address)) map.set(r.address, []); map.get(r.address).push(r); }
  return map;
}

module.exports = { validateIncident, importIncidents, revokeIncident, loadIncidentIndex, CLASSIFICATIONS, CONFIDENCES, STATUSES };
