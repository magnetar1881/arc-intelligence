"use strict";
// Security intelligence source adapters (spec section 17). Modular, disabled until correctly configured.
// No provider is assumed to support Arc and no paid integration is required. Investigation results below
// were obtained by probing each source on 2026-11-30; they are facts, not assumptions.

const fs = require("fs");
const path = require("path");
const { validateIncident, importIncidents } = require("./incidents");

const VERIFIED_ON = "2026-11-30";
const DEFAULT_CURATED = path.join(__dirname, "curated/incidents.json");

const CATALOG = [
  { id: "manual-verified", name: "Manually curated verified records", kind: "manual", status: "available", enableable: true,
    note: "Operator-maintained records, each with a public source URL and verification timestamp. The shipped file contains no incidents because none have been verified." },
  { id: "forta", name: "Forta", kind: "external_api", status: "blocked", enableable: false,
    note: `Probed ${VERIFIED_ON}: GraphQL API answers HTTP 401 without credentials; public documentation does not mention Arc. Arc support is not verified.` },
  { id: "chainabuse", name: "Chainabuse", kind: "external_api", status: "blocked", enableable: false,
    note: `Probed ${VERIFIED_ON}: reports API answers HTTP 401 without a key. Arc support and free usage terms are not verified.` },
  { id: "scamsniffer", name: "ScamSniffer scam-database", kind: "public_list", status: "blocked", enableable: false,
    note: `Probed ${VERIFIED_ON}: public GitHub address list (2,530 plain addresses, no chain field), licensed GPL-3.0. A chain-agnostic address list is not evidence about Arc activity and the license needs review before any use.` },
  { id: "blocksec", name: "BlockSec", kind: "external_api", status: "blocked", enableable: false,
    note: `Probed ${VERIFIED_ON}: documentation is public, API access and Arc support are not verified.` },
  { id: "defihacklabs", name: "DeFiHackLabs", kind: "reference", status: "blocked", enableable: false,
    note: `Probed ${VERIFIED_ON}: Apache-2.0 repository of exploit reproductions, no API, no Arc incidents listed. Useful as a manual reference only.` },
  { id: "official-advisories", name: "Official protocol incident reports and advisories", kind: "manual", status: "available", enableable: true,
    note: "No machine-readable feed exists. Verified reports can be entered through the manual adapter with the report URL as the source." },
];

async function syncSources(store, { externalEnabled = false, manualEnabled = true, now = Date.now() } = {}) {
  await store.db.transaction(async (tx) => {
    for (const s of CATALOG) {
      const enabled = s.kind === "manual" ? (manualEnabled ? 1 : 0) : 0; // external adapters stay off, whatever the flag says
      void externalEnabled;
      await tx.run(`INSERT INTO v2_sec_sources (id, name, kind, enabled, status, status_note, updated_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, enabled=excluded.enabled, status=excluded.status, status_note=excluded.status_note, updated_at=excluded.updated_at`,
        [s.id, s.name, s.kind, enabled, s.status, s.note, now]);
    }
  });
}

// Manual adapter: reads a JSON file of { incidents: [...] }. The file is untrusted input and is fully validated.
function readCurated(file = DEFAULT_CURATED) {
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  const records = Array.isArray(doc.incidents) ? doc.incidents : [];
  records.forEach((r) => validateIncident(r, "manual-verified")); // throws on the first invalid record: nothing partial is imported
  return records;
}

async function importCurated(store, file = DEFAULT_CURATED, now = Date.now()) {
  const records = readCurated(file);
  const res = await importIncidents(store, records, "manual-verified");
  await store.db.run("UPDATE v2_sec_sources SET last_success = ? WHERE id = 'manual-verified'", [now]);
  return res;
}

async function sourceStatus(store) {
  const rows = await store.db.all("SELECT id, name, kind, enabled, status, status_note, last_success, updated_at FROM v2_sec_sources ORDER BY id");
  return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, enabled: Boolean(r.enabled), status: r.status, note: r.status_note, lastSuccess: r.last_success ? new Date(r.last_success).toISOString() : null }));
}

module.exports = { CATALOG, syncSources, readCurated, importCurated, sourceStatus, DEFAULT_CURATED, VERIFIED_ON };
