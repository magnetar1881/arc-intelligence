"use strict";
// Mode wiring and lifecycle (spec sections 8, 30, 33).
//   legacy   : the existing scanner runs unchanged; nothing in V2 writes anything.
//   shadow   : legacy keeps running; a bounded adaptive run writes ONLY to an isolated database file.
//   adaptive : the adaptive scanner is the single authoritative writer; the legacy scanner is not started.

const fs = require("fs");
const path = require("path");
const { loadConfig } = require("./config");
const { Store } = require("./store");
const { createRpc } = require("./rpc");
const { AdaptiveScanner } = require("./scanner");
const { runRetention, passiveCheckpoint } = require("./retention");
const { freeBytes, growthSinceBaseline } = require("./disk");
const { runShadow } = require("./shadow");

class V2Runtime {
  constructor({ env = process.env, log = console } = {}) {
    this.config = loadConfig(env);
    this.env = env;
    this.log = log;
    this.mode = this.config.scanner.mode;
    this.store = null; // read/write store in adaptive mode
    this.readOnlyStore = null;
    this.readOnlyCheckedAt = 0;
    this.scanner = null;
    this.timers = [];
    this.shadowReport = null;
    this.maintenance = { lastRetention: null, lastRetentionResult: null, lastError: null };
  }

  // The legacy scanner must only start in legacy and shadow modes.
  shouldStartLegacyScanner() { return this.mode !== "adaptive"; }

  async start() {
    const cfg = this.config;
    if (!cfg.scanner.enabled) { this.log.log(`V2: scanner disabled (SCANNER_ENABLED is not true), mode=${this.mode} has no effect`); return; }
    if (this.mode === "adaptive") return this.startAdaptive();
    if (this.mode === "shadow") return this.startShadow();
    this.log.log("V2: legacy mode, adaptive scanner not started");
  }

  async startAdaptive() {
    const cfg = this.config;
    this.store = await Store.open(cfg.db.path, { whaleThresholdUnits: cfg.scanner.whaleThreshold });
    await require("./registry").activateRegistry(this.store, cfg, this.log);
    const { SignalEngine } = require("./signals");
    this.signals = new SignalEngine({ store: this.store, cfg, log: this.log });
    this.signals.attach();
    if (cfg.features.sentinel) {
      const { Sentinel } = require("./security/sentinel");
      this.sentinel = new Sentinel({ store: this.store, cfg, log: this.log });
      await this.sentinel.init();
      this.sentinel.attach();
      this.timers.push(setInterval(() => this.sentinel.periodic().catch(() => {}), cfg.sentinel.periodicMin * 60 * 1000));
    }
    const rpc = createRpc({ url: this.env.RPC_URL, timeoutMs: cfg.scanner.rpcTimeoutMs });
    this.scanner = new AdaptiveScanner({ rpc, store: this.store, config: cfg, log: this.log, diskFreeBytes: () => freeBytes(path.dirname(cfg.db.path)) });
    this.scanner.start();
    this.timers.push(setInterval(() => this.runMaintenance().catch((e) => { this.maintenance.lastError = e.message; }), 10 * 60 * 1000));
    this.timers.push(setInterval(() => this.sampleMetrics().catch(() => {}), 60 * 1000));
    this.timers.push(setInterval(() => this.store.consumers.run().catch(() => {}), 30 * 1000)); // retries failed consumers with their own backoff
    for (const t of this.timers) t.unref && t.unref();
    this.log.log(`V2: adaptive scanner started (poll ${cfg.scanner.pollMs} ms, batch ${cfg.scanner.batchInitial}..${cfg.scanner.batchMax})`);
  }

  async startShadow() {
    const cfg = this.config;
    const rpc = createRpc({ url: this.env.RPC_URL, timeoutMs: cfg.scanner.rpcTimeoutMs });
    this.log.log(`V2: shadow run started for ${cfg.shadow.durationMin} min into an isolated database`);
    this.shadowPromise = runShadow({ config: cfg, rpc, legacyDbPath: cfg.db.path, productionDbPath: cfg.db.path, log: this.log })
      .then((report) => {
        this.shadowReport = report;
        const out = path.join(path.dirname(cfg.shadow.dbPath), "shadow-report.json");
        try { fs.writeFileSync(out, JSON.stringify(report, null, 2)); } catch (_) { /* report stays in memory */ }
        this.log.log("V2: shadow run finished (report written next to the shadow database)");
      })
      .catch((e) => { this.log.error(`V2: shadow run failed: ${e.message}`); });
  }

  async runMaintenance() {
    if (!this.store) return;
    const result = await runRetention(this.store, this.config);
    await passiveCheckpoint(this.store);
    const queueCleaned = await this.store.consumers.cleanup();
    try { await new (require("./usage").Usage)({ store: this.store, salt: this.config.usage.salt }).prune(); } catch (_) { /* usage pruning is best effort */ }
    this.maintenance.lastRetention = Date.now();
    this.maintenance.lastRetentionResult = { ...result, queueCleaned };
  }

  async sampleMetrics() {
    if (!this.store || !this.scanner) return;
    const s = this.scanner.snapshot();
    const cp = await this.store.getCheckpoint();
    const ts = Math.floor(Date.now() / 1000);
    const rows = [
      ["rss_bytes", process.memoryUsage().rss], ["head", s.head || 0], ["checkpoint", cp || 0],
      ["lag_blocks", s.head && cp !== null ? Math.max(0, s.head - cp) : 0], ["rpc_requests", s.rpc.requests],
      ["rpc_errors", s.rpc.errors], ["rate_limits", s.rpc.rateLimits], ["transfers", s.metrics.transfers],
    ];
    await this.store.db.transaction(async (tx) => { for (const [n, v] of rows) await tx.run("INSERT OR REPLACE INTO v2_ops_metrics (ts, name, value) VALUES (?,?,?)", [ts, n, v]); });
  }

  // Store used by read APIs. In legacy/shadow mode the main database is opened read-only and only
  // used if the V2 tables already exist (no migration is ever run implicitly in those modes).
  async readStore() {
    if (this.store) return this.store;
    const now = Date.now();
    if (this.readOnlyStore !== null && now - this.readOnlyCheckedAt < 30000) return this.readOnlyStore || null;
    this.readOnlyCheckedAt = now;
    if (!fs.existsSync(this.config.db.path)) { this.readOnlyStore = false; return null; }
    try {
      if (!this.readOnlyStore) {
        const st = await Store.open(this.config.db.path, { readonly: true });
        const has = await st.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='v2_transfers'");
        if (!has) { await st.close(); this.readOnlyStore = false; return null; }
        this.readOnlyStore = st;
      }
      return this.readOnlyStore;
    } catch (_) { this.readOnlyStore = false; return null; }
  }

  async snapshot() {
    const base = { mode: this.mode, enabled: this.config.scanner.enabled, legacyScannerActive: this.shouldStartLegacyScanner() && this.config.scanner.enabled };
    if (this.scanner) base.scanner = this.scanner.snapshot();
    if (this.store) {
      try { base.disk = await growthSinceBaseline(this.store, this.config.db.path, this.config); } catch (_) { /* optional */ }
    }
    if (this.sentinel && this.store) {
      let sources = [];
      try { sources = (await this.store.db.all("SELECT id, enabled, status, last_success AS lastSuccess, updated_at AS updatedAt FROM v2_sec_sources ORDER BY id")).map((r) => ({ id: r.id, enabled: !!r.enabled, status: r.status, lastSuccess: r.lastSuccess, updatedAt: r.updatedAt })); } catch (_) { /* optional */ }
      base.sentinel = { ...this.sentinel.stats, incidentAddresses: this.sentinel.index.size, sources };
    } else base.sentinel = null;
    base.signals = this.signals ? this.signals.stats || null : null;
    if (this.store) { try { base.consumers = await this.store.consumers.status(); } catch (_) { base.consumers = null; } }
    base.maintenance = this.maintenance;
    base.shadowReport = this.shadowReport ? { endedAt: this.shadowReport.endedAt } : null;
    return base;
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.scanner) await this.scanner.stop();
    if (this.store) await this.store.close();
    if (this.readOnlyStore) await this.readOnlyStore.close();
    this.store = null; this.readOnlyStore = null;
  }
}

module.exports = { V2Runtime };
