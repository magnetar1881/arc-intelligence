"use strict";
// Lensora Sentinel: evidence-based stablecoin security monitoring on the canonical transfer pipeline.
// It never runs its own scanner. It consumes finalized canonical transfers and deterministic rules.

const { syncSources, importCurated, DEFAULT_CURATED } = require("./sources");
const { loadIncidentIndex } = require("./incidents");
const { evaluateTransfer } = require("./rules");
const { insertAlert } = require("./alerts");

class Sentinel {
  constructor({ store, cfg, log = console, now = Date.now }) {
    this.store = store; this.cfg = cfg; this.log = log; this.now = now;
    this.index = new Map();       // address -> incident records
    this.boundary = new Map();    // address -> { label, category, sourceUrl } (verified bridge / privacy contracts)
    this.protocols = new Map();   // address -> protocol id
    this.stats = { evaluated: 0, alertsCreated: 0, lastError: null, lastPeriodicAt: null };
  }

  async init() {
    await syncSources(this.store, { externalEnabled: false, manualEnabled: true, now: this.now() });
    try {
      await importCurated(this.store, this.cfg.sentinel.curatedFile || DEFAULT_CURATED, this.now());
    } catch (e) { this.stats.lastError = `curated import: ${e.message}`; this.log.error(`Sentinel: ${this.stats.lastError}`); }
    await this.refresh();
  }

  async refresh() {
    this.index = await loadIncidentIndex(this.store);
    this.boundary = new Map(); this.protocols = new Map();
    const rows = await this.store.db.all(
      `SELECT a.address, a.source_url, p.id, p.name, p.category FROM v2_protocol_addresses a JOIN v2_protocols p ON p.id = a.protocol_id
       WHERE a.verification_status = 'verified' AND p.active = 1`).catch(() => []);
    for (const r of rows) {
      this.protocols.set(r.address, r.id);
      if (r.category === "bridge" || r.category === "privacy") this.boundary.set(r.address, { label: r.name, category: r.category, sourceUrl: r.source_url });
    }
  }

  boundaryOf(address) { return this.boundary.get(address) || null; }
  protocolOf(address) { return this.protocols.get(address) || null; }

  // Durable consumer: only rows touching a known incident address are queued, and the cursor advances only after success.
  attach() {
    this.store.consumers.register("sentinel", {
      interested: (t) => t.kind === "TRANSFER" && (this.index.has(t.from) || this.index.has(t.to)),
      handle: (rows) => this.onFinalized(rows),
    });
  }

  // Called with every batch of finalized canonical transfers. Independent of the whale threshold.
  async onFinalized(rows) {
    if (!this.index.size) return 0;
    let created = 0;
    try {
      for (const t of rows) {
        if (t.kind !== "TRANSFER") continue;
        this.stats.evaluated += 1;
        for (const d of evaluateTransfer(t, this.index, { boundaryOf: (a) => this.boundaryOf(a), protocolOf: (a) => this.protocolOf(a) })) {
          const r = await insertAlert(this.store, d, this.now());
          if (r.created) { created += 1; this.stats.alertsCreated += 1; }
        }
      }
    } catch (e) { this.stats.lastError = e.message; this.log.error(`Sentinel evaluation failed: ${e.message}`); throw e; } // the durable consumer retries
    return created;
  }
}

module.exports = { Sentinel };
require("./sentinel-periodic");
