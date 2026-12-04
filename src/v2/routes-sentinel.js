"use strict";
// Sentinel routes. Read-only. Empty states are explicit: no incidents are ever invented.

const H = require("./http");
const { listAlerts, getAlert, SEVERITIES, CONFIDENCES } = require("./security/alerts");
const { sourceStatus } = require("./security/sources");

const docs = [
  { method: "get", path: "/sentinel/status", tag: "Sentinel", summary: "Sentinel state, source status and methodology summary.", params: [] },
  { method: "get", path: "/sentinel/sources", tag: "Sentinel", summary: "Security source adapters with verification status. Unsupported sources stay disabled.", params: [] },
  { method: "get", path: "/sentinel/incidents", tag: "Sentinel", summary: "Verified incident records with provenance, status and correction history.", params: [{ name: "status", in: "query", schema: { type: "string" } }] },
  { method: "get", path: "/sentinel/incidents/{id}", tag: "Sentinel", summary: "Incident timeline: addresses, evidence transactions, linked alerts, corrections.", params: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] },
  { method: "get", path: "/sentinel/alerts", tag: "Sentinel", summary: "Evidence-linked alerts. Severity and confidence are separate fields.", params: [
    { name: "severity", in: "query", schema: { type: "string", enum: SEVERITIES } }, { name: "confidence", in: "query", schema: { type: "string", enum: CONFIDENCES } },
    { name: "status", in: "query", schema: { type: "string", enum: ["active", "corrected", "revoked"] } }, { name: "limit", in: "query", schema: { type: "integer" } }, { name: "cursor", in: "query", schema: { type: "string" } }] },
  { method: "get", path: "/sentinel/alerts/{id}", tag: "Sentinel", summary: "One alert with its event history.", params: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }] },
];

const METHODOLOGY = {
  principle: "Evidence-based. Verified facts and analytical inference are labeled separately. AI never creates or confirms incidents.",
  severity: { Critical: "Funds moved from an address that a verified, high-confidence incident record links to an attacker.", High: "Strong, corroborated indicators that need investigation.", Medium: "Unusual activity or potential exposure that needs further evidence.", Informational: "Observable, monitoring-relevant activity that is not evidence of malicious behavior.", Unknown: "Insufficient information for a reliable classification." },
  confidence: "Separate from severity. Derived from the source record (confirmed, high, medium, low); inferred analytics are always low.",
  notClaimed: ["Interacting with a suspicious address does not make an address malicious.", "A privacy-related or bridge interaction alone never raises risk.", "Unusual transfers are not proof of a hack.", "Owners are never identified."],
};

function register(router, ctx) {
  const { wrap, cache, cfg } = ctx;
  const needEnabled = () => { if (!cfg.features.sentinel) throw new H.ApiError(503, "feature_disabled", "Sentinel is not enabled (SENTINEL_ENABLED=true)."); };
  const maxPage = cfg.api.maxPageSize;

  router.get("/sentinel/status", wrap(async (req, res) => {
    if (!cfg.features.sentinel) return H.sendData(res, { data: { enabled: false, reason: "Sentinel is not enabled (SENTINEL_ENABLED=true)." } }, { cache: "public, max-age=30" });
    const store = await ctx.needStore();
    const [inc, alerts] = await Promise.all([store.db.get("SELECT COUNT(*) n FROM v2_sec_incidents WHERE status IN ('verified','corrected')"), store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts WHERE status = 'active'")]);
    const loss = await store.consumers.lossSummary();
    const sentinelLoss = loss.byConsumer.sentinel || null;
    H.sendData(res, { data: { enabled: true, verifiedIncidents: inc.n, activeAlerts: alerts.n, sources: await sourceStatus(store), methodology: METHODOLOGY,
      // Honest coverage: if evidence reached the maximum retention limit before Sentinel evaluated it, the evaluation is incomplete.
      evaluation: { complete: !sentinelLoss && loss.deadLettered === 0, lostEvaluations: sentinelLoss ? sentinelLoss.events : 0, deadLetteredRows: loss.deadLettered,
        firstAffectedBlock: sentinelLoss ? sentinelLoss.firstBlock : null, lastAffectedBlock: sentinelLoss ? sentinelLoss.lastBlock : null,
        note: sentinelLoss || loss.deadLettered ? "Some transfers could not be evaluated against verified incidents. Alerts may be missing for the affected blocks." : "Every queued transfer was evaluated." } } }, { cache: "public, max-age=30" });
  }));

  router.get("/sentinel/sources", wrap(async (req, res) => {
    needEnabled();
    H.sendData(res, { data: await sourceStatus(await ctx.needStore()) }, { cache: "public, max-age=60", meta: { note: "Unsupported external sources are listed as blocked with the reason; they are never enabled by default." } });
  }));

  router.get("/sentinel/incidents", wrap(async (req, res) => {
    needEnabled();
    const store = await ctx.needStore();
    const status = H.oneOf(req.query.status, ["verified", "unverified", "corrected", "revoked"], "status", null);
    const rows = await store.db.all(`SELECT id, source_id, source_url, title, classification, confidence, status, verified_at, updated_at, revoked_at, correction_note FROM v2_sec_incidents ${status ? "WHERE status = ?" : ""} ORDER BY updated_at DESC LIMIT 100`, status ? [status] : []);
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    H.sendData(res, { data: rows.map((r) => ({ id: r.id, sourceId: r.source_id, sourceUrl: r.source_url, title: r.title, classification: r.classification, confidence: r.confidence, status: r.status, verifiedAt: iso(r.verified_at), updatedAt: iso(r.updated_at), revokedAt: iso(r.revoked_at), correctionNote: r.correction_note })) },
      { cache: "public, max-age=30", meta: rows.length ? {} : { note: "No verified security incidents are registered. Lensora does not invent incidents." } });
  }));

  router.get("/sentinel/incidents/:id", wrap(async (req, res) => {
    needEnabled();
    const id = String(req.params.id || "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(id)) throw H.bad("id is invalid");
    const store = await ctx.needStore();
    const inc = await store.db.get("SELECT * FROM v2_sec_incidents WHERE id = ?", [id]);
    if (!inc) throw new H.ApiError(404, "not_found", "Unknown incident");
    const [addresses, evidence, alerts] = await Promise.all([
      store.db.all("SELECT address, role FROM v2_sec_addresses WHERE incident_id = ? ORDER BY role, address", [id]),
      store.db.all("SELECT tx_hash, note, source_url, created_at FROM v2_sec_evidence WHERE incident_id = ? ORDER BY created_at", [id]),
      listAlerts(store, { limit: 50, cursor: null, incidentId: id })]);
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    H.sendData(res, { data: { id: inc.id, title: inc.title, sourceUrl: inc.source_url, classification: inc.classification, confidence: inc.confidence, status: inc.status, verifiedAt: iso(inc.verified_at), updatedAt: iso(inc.updated_at), revokedAt: iso(inc.revoked_at), correctionNote: inc.correction_note,
      addresses, evidenceTransactions: evidence.map((e) => ({ txHash: e.tx_hash, note: e.note, sourceUrl: e.source_url, explorerUrl: H.explorerTx(e.tx_hash), recordedAt: iso(e.created_at) })), alerts: alerts.data } }, { cache: "public, max-age=15" });
  }));

  router.get("/sentinel/alerts", wrap(async (req, res) => {
    needEnabled();
    const q = req.query, store = await ctx.needStore();
    const page = await listAlerts(store, { limit: H.pageLimit(q.limit, maxPage, 20), cursor: q.cursor, severity: H.oneOf(q.severity, SEVERITIES, "severity", null), confidence: H.oneOf(q.confidence, CONFIDENCES, "confidence", null), status: H.oneOf(q.status, ["active", "corrected", "revoked"], "status", null), incidentId: null });
    H.sendData(res, { data: page.data, page: page.page }, { cache: "public, max-age=10", meta: page.data.length ? {} : { note: "No alerts match. Alerts exist only when deterministic rules match verified evidence." } });
  }));

  router.get("/sentinel/alerts/:id", wrap(async (req, res) => {
    needEnabled();
    const id = H.intParam(req.params.id, { name: "id", min: 1, max: 2147483647 });
    const a = await getAlert(await ctx.needStore(), id);
    if (!a) throw new H.ApiError(404, "not_found", "Unknown alert");
    H.sendData(res, { data: a }, { cache: "public, max-age=10" });
  }));
}

module.exports = { docs, register, METHODOLOGY };
