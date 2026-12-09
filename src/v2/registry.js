"use strict";
// Protocol and label registry (spec section 15). Verified entries come from official documentation. A provisional entry (for example
// addresses supplied by a project team) may be listed as 'unverified'; it never creates a flow group (see buildResolver).
// External or hand edited data is untrusted: it is validated, sanitized and never trusted blindly.

const fs = require("fs");
const path = require("path");

const SEED_PATH = path.join(__dirname, "registry/official-arc.json");
const CATEGORIES = ["bridge", "fx", "tokenized-yield", "dex-aggregator", "dex", "lending", "payments", "infrastructure", "registry", "token", "privacy", "other"];
const STATUSES = ["verified", "unverified"];
const NO_GROUP = new Set(["token", "registry"]); // labels in these categories never form flow groups

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ID = /^[a-z0-9][a-z0-9-]{1,39}$/;

const clean = (v, max = 200) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
const httpsUrl = (v) => { const s = clean(v, 300); if (!/^https:\/\/[^\s]+$/.test(s)) throw new Error(`invalid https url: ${s.slice(0, 60)}`); return s; };
const optUrl = (v) => (v ? httpsUrl(v) : null);
const day = (v) => { const s = clean(v, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error("verifiedAt must be YYYY-MM-DD"); return s; };

function validateRegistry(doc) {
  if (!doc || typeof doc !== "object") throw new Error("registry document must be an object");
  const seen = new Set();
  const protocols = (doc.protocols || []).map((p) => {
    if (!ID.test(p.id || "")) throw new Error(`invalid protocol id: ${clean(p.id, 40)}`);
    if (!CATEGORIES.includes(p.category)) throw new Error(`invalid category for ${p.id}`);
    const status = STATUSES.includes(p.verificationStatus) ? p.verificationStatus : "unverified";
    const addresses = (p.addresses || []).map((a) => {
      if (!ADDRESS.test(a.address || "")) throw new Error(`invalid address in ${p.id}`);
      const address = a.address.toLowerCase();
      if (seen.has(address)) throw new Error(`address listed twice in the registry: ${address}`);
      seen.add(address);
      return { address, role: clean(a.role, 80), sourceUrl: httpsUrl(a.sourceUrl) };
    });
    return { id: p.id, name: clean(p.name, 80), category: p.category, website: optUrl(p.website), docsUrl: optUrl(p.docsUrl), verificationStatus: status, verifiedAt: status === "verified" ? day(p.verifiedAt) : null, coverageNote: clean(p.coverageNote, 400), addresses };
  });
  const labels = (doc.labels || []).map((l) => {
    if (!ADDRESS.test(l.address || "")) throw new Error("invalid label address");
    const address = l.address.toLowerCase();
    if (seen.has(address)) throw new Error(`address listed twice in the registry: ${address}`);
    seen.add(address);
    if (!CATEGORIES.includes(l.category)) throw new Error("invalid label category");
    const status = STATUSES.includes(l.verificationStatus) ? l.verificationStatus : "unverified";
    return { address, label: clean(l.label, 80), category: l.category, sourceUrl: httpsUrl(l.sourceUrl), verificationStatus: status, verifiedAt: status === "verified" ? day(l.verifiedAt) : null };
  });
  return { protocols, labels };
}

function loadSeed(file = SEED_PATH) { return validateRegistry(JSON.parse(fs.readFileSync(file, "utf8"))); }

// Idempotent upsert into the V2 registry tables only.
async function syncRegistry(store, registry, now = Date.now()) {
  await store.db.transaction(async (tx) => {
    for (const p of registry.protocols) {
      await tx.run(`INSERT INTO v2_protocols (id, name, category, website, docs_url, verification_status, verified_at, active, coverage_note, updated_at) VALUES (?,?,?,?,?,?,?,1,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, category=excluded.category, website=excluded.website, docs_url=excluded.docs_url, verification_status=excluded.verification_status, verified_at=excluded.verified_at, coverage_note=excluded.coverage_note, updated_at=excluded.updated_at`,
        [p.id, p.name, p.category, p.website, p.docsUrl, p.verificationStatus, p.verifiedAt, p.coverageNote, now]);
      for (const a of p.addresses) {
        await tx.run(`INSERT INTO v2_protocol_addresses (address, protocol_id, role, source_url, verification_status, verified_at) VALUES (?,?,?,?,?,?)
          ON CONFLICT(address) DO UPDATE SET protocol_id=excluded.protocol_id, role=excluded.role, source_url=excluded.source_url, verification_status=excluded.verification_status, verified_at=excluded.verified_at`,
          [a.address, p.id, a.role, a.sourceUrl, p.verificationStatus, p.verifiedAt]);
      }
    }
    for (const l of registry.labels) {
      await tx.run(`INSERT INTO v2_labels (address, label, category, source_url, verification_status, verified_at, updated_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(address) DO UPDATE SET label=excluded.label, category=excluded.category, source_url=excluded.source_url, verification_status=excluded.verification_status, verified_at=excluded.verified_at, updated_at=excluded.updated_at`,
        [l.address, l.label, l.category, l.sourceUrl, l.verificationStatus, l.verifiedAt, now]);
    }
  });
  return { protocols: registry.protocols.length, addresses: registry.protocols.reduce((n, p) => n + p.addresses.length, 0), labels: registry.labels.length };
}

// Address -> flow groups, built from VERIFIED entries only. Unverified entries never create groups.
async function buildResolver(store) {
  const map = new Map();
  const add = (address, group) => { if (!map.has(address)) map.set(address, []); if (!map.get(address).includes(group)) map.get(address).push(group); };
  const rows = await store.db.all(
    `SELECT a.address, a.protocol_id, p.category FROM v2_protocol_addresses a JOIN v2_protocols p ON p.id = a.protocol_id
     WHERE a.verification_status = 'verified' AND p.active = 1`);
  for (const r of rows) { add(r.address, `protocol:${r.protocol_id}`); if (!NO_GROUP.has(r.category)) add(r.address, `label:${r.category}`); }
  const labels = await store.db.all("SELECT address, category FROM v2_labels WHERE verification_status = 'verified'");
  for (const l of labels) if (!NO_GROUP.has(l.category) && !map.has(l.address)) add(l.address, `label:${l.category}`);
  return (address) => map.get(address) || [];
}

// Loads the registry into the store and wires the resolver into aggregation. Only runs when the feature is enabled.
async function activateRegistry(store, cfg, log = console) {
  if (!cfg.features.protocolIntel) return { enabled: false };
  const summary = await syncRegistry(store, loadSeed());
  store.setGroupResolver(await buildResolver(store));
  log.log && log.log(`V2: protocol registry loaded (${summary.protocols} protocols, ${summary.addresses} addresses, ${summary.labels} labels)`);
  return { enabled: true, ...summary };
}

module.exports = { validateRegistry, loadSeed, syncRegistry, buildResolver, activateRegistry, CATEGORIES, SEED_PATH };
