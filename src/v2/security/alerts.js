"use strict";
// Alert persistence, correction, revocation, notification cooldowns and queries (spec section 19).
// Deduplication and cooldowns only affect alerts and notifications, never transfer ingestion.

const { encodeCursor, decodeCursor, bad } = require("../http");

const SEVERITIES = ["Critical", "High", "Medium", "Informational", "Unknown"];
const CONFIDENCES = ["confirmed", "high", "medium", "low", "unknown"];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const parse = (s, d) => { try { return JSON.parse(s); } catch (_) { return d; } };

async function insertAlert(store, d, now = Date.now()) {
  return store.db.transaction(async (tx) => {
    const r = await tx.run(
      `INSERT OR IGNORE INTO v2_sec_alerts (dedupe_key, category, severity, confidence, rule, asset, asset_raw, tx_hash, log_index, addresses, protocol_id, incident_id, block_timestamp, detected_at, evidence, explanation, limitations, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'active')`,
      [d.dedupeKey, d.category, d.severity, d.confidence, d.rule, d.asset || null, d.assetRaw || null, d.txHash || null, d.logIndex ?? null, JSON.stringify(d.addresses || []), d.protocolId || null, d.incidentId || null, d.blockTimestamp || null, now, JSON.stringify(d.evidence || []), d.explanation, JSON.stringify(d.limitations || [])]);
    if (r.changes !== 1) return { created: false };
    const alert = await tx.get("SELECT id FROM v2_sec_alerts WHERE dedupe_key = ?", [d.dedupeKey]);
    await tx.run("INSERT INTO v2_sec_alert_events (alert_id, event, note, at) VALUES (?,?,?,?)", [alert.id, "created", d.rule, now]);
    // security-related transaction evidence is long-term: keep a copy that ordinary retention can never delete
    if (d.transfer && d.incidentId) {
      const t = d.transfer;
      await tx.run(`INSERT OR IGNORE INTO v2_sec_transfers (chain_id, tx_hash, log_index, block_number, from_addr, to_addr, asset, asset_raw, kind, block_timestamp, incident_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [t.chainId || 5042, t.txHash, t.logIndex, t.blockNumber, t.from, t.to, t.asset, t.assetRaw.toString(), t.kind, t.blockTimestamp || null, d.incidentId]);
      await tx.run("INSERT OR IGNORE INTO v2_sec_evidence (incident_id, tx_hash, chain_id, note, source_url, created_at) VALUES (?,?,5042,?,?,?)", [d.incidentId, t.txHash, `alert ${d.rule}`, null, now]);
    }
    return { created: true, id: alert.id };
  });
}

async function setAlertStatus(store, id, status, note, now = Date.now()) {
  const n = String(note || "").replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, 500);
  await store.db.transaction(async (tx) => {
    const r = await tx.run("UPDATE v2_sec_alerts SET status = ?, revoked_at = ?, correction_note = ? WHERE id = ?", [status, status === "revoked" ? now : null, n || null, id]);
    if (!r.changes) throw new Error("unknown alert");
    await tx.run("INSERT INTO v2_sec_alert_events (alert_id, event, note, at) VALUES (?,?,?,?)", [id, status, n, now]);
  });
}
const revokeAlert = (store, id, note) => setAlertStatus(store, id, "revoked", note);
const correctAlert = (store, id, note) => setAlertStatus(store, id, "corrected", note);

// Notification throttling state. Returns true when a notification may be sent now.
async function shouldNotify(store, key, cooldownMs, now = Date.now()) {
  const row = await store.db.get("SELECT last_at FROM v2_alert_state WHERE k = ?", [key]);
  if (row && now - row.last_at < cooldownMs) return false;
  await store.db.run("INSERT INTO v2_alert_state (k, last_at) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET last_at = excluded.last_at", [key, now]);
  return true;
}

function shape(r) {
  return { id: r.id, category: r.category, severity: r.severity, confidence: r.confidence, rule: r.rule, asset: r.asset, amountRaw: r.asset_raw, txHash: r.tx_hash, logIndex: r.log_index,
    addresses: parse(r.addresses, []), protocolId: r.protocol_id, incidentId: r.incident_id, blockTimestamp: r.block_timestamp ? new Date(r.block_timestamp * 1000).toISOString() : null,
    detectedAt: iso(r.detected_at), evidence: parse(r.evidence, []), explanation: r.explanation, limitations: parse(r.limitations, []), status: r.status, revokedAt: iso(r.revoked_at), correctionNote: r.correction_note,
    kind: r.rule && /^R3|R4|R5|R6/.test(r.rule) ? "analytical_inference" : "evidence_match" };
}

async function listAlerts(store, { limit, cursor, severity, confidence, status, incidentId }) {
  const where = [], params = [];
  if (severity) { where.push("severity = ?"); params.push(severity); }
  if (confidence) { where.push("confidence = ?"); params.push(confidence); }
  if (status) { where.push("status = ?"); params.push(status); }
  if (incidentId) { where.push("incident_id = ?"); params.push(incidentId); }
  const cur = decodeCursor(cursor, { t: "number", i: "number" });
  if (cur) { where.push("(detected_at, id) < (?, ?)"); params.push(cur.t, cur.i); }
  params.push(limit + 1);
  const rows = await store.db.all(`SELECT * FROM v2_sec_alerts ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY detected_at DESC, id DESC LIMIT ?`, params);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { data: page.map(shape), page: { limit, hasMore, nextCursor: hasMore && last ? encodeCursor({ t: last.detected_at, i: last.id }) : null } };
}

async function getAlert(store, id) {
  const r = await store.db.get("SELECT * FROM v2_sec_alerts WHERE id = ?", [id]);
  if (!r) return null;
  const events = await store.db.all("SELECT event, note, at FROM v2_sec_alert_events WHERE alert_id = ? ORDER BY id", [id]);
  return { ...shape(r), history: events.map((e) => ({ event: e.event, note: e.note, at: iso(e.at) })) };
}

module.exports = { insertAlert, revokeAlert, correctAlert, shouldNotify, listAlerts, getAlert, shape, SEVERITIES, CONFIDENCES, bad };
