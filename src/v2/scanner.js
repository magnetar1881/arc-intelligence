"use strict";
// Adaptive, range based scanner (spec section 7). Contiguous block coverage, filtered eth_getLogs,
// durable checkpoint advanced only inside the commit transaction, bounded retries, never skips a failed range.

const T = require("./transfer-core");
const { IntegrityError, validateLogs, validateBlocks, summarize } = require("./integrity");
const { ResourceGuard } = require("./resource-guard");

const AGGREGATE_BATCH = 2000, AGGREGATE_MAX_PASSES = 10; // at most 20,000 rows per tick; the rest continues next tick

class FatalScannerError extends Error {}

class AdaptiveScanner {
  constructor({ rpc, store, config, now = Date.now, sleep, random = Math.random, log = console, diskFreeBytes = null, guard = null, memoryHighBytes = 700 * 1024 * 1024 }) {
    this.rpc = rpc; this.store = store; this.cfg = config.scanner; this.diskMinBytes = config.disk.minFreeGiB * 1024 ** 3;
    this.now = now; this.random = random; this.log = log; this.diskFreeBytes = diskFreeBytes; this.memoryHighBytes = memoryHighBytes;
    // Production paths (runtime, shadow, backfill) always pass a ResourceGuard. Unit tests may pass none, or only a free-space probe.
    this.guard = guard || (diskFreeBytes ? new ResourceGuard({ dbPath: store.db.filePath, cfg: config, statfs: async () => diskFreeBytes() }) : null);
    this.resource = null; this.pausedReasons = [];
    this.sleepImpl = sleep || ((ms) => new Promise((res) => { this._wake = res; setTimeout(res, ms); }));
    this.batchCap = this.cfg.batchInitial;
    this.status = "starting"; this.running = false; this.failStreak = 0; this.loop = null;
    this.tsCache = new Map();
    this.head = null; this.lastSuccessAt = null; this.lastError = null; this.lastTickMs = null;
    this.m = { ranges: 0, failedRanges: 0, transfers: 0, duplicates: 0, malformed: 0, malformedReasons: {}, erc20Twins: 0, erc20Unmatched: 0, ignoredZero: 0, ignoredSelf: 0, rpcErrors: 0, aggregationFailures: 0, integrityFailures: 0, integrityReasons: {}, acceptedIntegrityRecords: 0, rateLimits: 0, rangeLimitHits: 0, whales: 0 };
  }

  async init() {
    const id = await this.rpc.chainId();
    if (id !== this.cfg.chainId) { this.status = "unavailable"; throw new FatalScannerError(`chain ID ${id} is not Arc mainnet (${this.cfg.chainId}); refusing to index`); }
    if (this.guard) await this.guard.ensureBaseline(this.store); // persisted BEFORE the first ingestion, never lazily afterwards
    let cp = await this.store.getCheckpoint();
    if (cp === null) {
      const head = await this.rpc.blockNumber();
      const start = this.cfg.startBlock !== null ? this.cfg.startBlock : Math.max(0, head - this.cfg.startLookbackBlocks);
      await this.store.setMeta("coverage_start_block", start);
      await this.store.setMeta("last_committed_block", start - 1);
      await this.store.setMeta("coverage_started_at", Math.floor(this.now() / 1000));
      cp = start - 1;
    }
    await this.drainAggregates(); // recover rows whose timestamps were persisted but whose aggregation never finished (crash, failure)
    return cp;
  }

  backoffMs(attempt) {
    const base = Math.min(this.cfg.backoffMaxMs, this.cfg.backoffMinMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(base * (0.75 + this.random() * 0.5)); // jitter +/- 25%
  }
  shrink(factor = 0.5) { this.batchCap = Math.max(this.cfg.batchMin, Math.floor(this.batchCap * factor)); }
  grow() { this.batchCap = Math.min(this.cfg.batchMax, Math.max(this.batchCap + 1, Math.ceil(this.batchCap * 1.25))); }

  // Enforced limits: free disk, database growth budget, and fail-closed disk measurement (see resource-guard.js).
  async resourceCheck() {
    if (!this.guard) return null;
    let g;
    try { g = await this.guard.check(this.store); }
    catch (e) { g = { ok: false, state: "paused", reasons: [{ code: "resource_check_failed", pause: true, message: `resource check failed (${String(e.message).slice(0, 100)}); ingestion stays paused`, hint: "Inspect the data directory and database." }], metrics: {} }; }
    this.resource = g;
    return g;
  }

  // One scan cycle. Returns { idle, progressed, delayMs }.
  async tick() {
    const t0 = this.now();
    const g = await this.resourceCheck();
    if (g && !g.ok) {
      const why = g.reasons.filter((r) => r.pause);
      this.status = "paused"; this.pausedReasons = why.map((r) => r.code); this.lastError = `paused: ${why[0].message}`;
      return { idle: true, paused: true, delayMs: this.cfg.pollMs * 6 };
    }
    if (this.status === "paused") { this.status = "starting"; this.pausedReasons = []; this.log.log && this.log.log("scanner: resource limits are back within bounds, resuming"); }
    let head;
    try { head = await this.rpc.blockNumber(); } catch (e) { return this.failure(e, null); }
    this.head = head; this.lastSuccessAt = this.now();
    const cp = await this.store.getCheckpoint();
    const lag = head - this.cfg.headMargin - cp;
    if (lag <= 0) { this.status = this.failStreak ? "degraded" : "healthy"; await this.postProcess(); this.lastTickMs = this.now() - t0; return { idle: true }; }

    let from = cp + 1, size = Math.min(this.batchCap, lag, this.cfg.batchMax), got = null, lastErr = null;
    for (let attempt = 1; attempt <= this.cfg.retryMax + 1; attempt++) {
      const to = from + size - 1;
      try { got = { ...(await this.rpc.getLogs({ fromBlock: from, toBlock: to, address: T.FILTER_ADDRESSES, topics: [T.TRANSFER_TOPIC] })), to }; break; }
      catch (e) {
        lastErr = e; this.m.rpcErrors += 1;
        if (e.kind === "aborted") return { idle: true };
        if (e.kind === "rate_limit") { this.m.rateLimits += 1; this.shrink(); size = Math.min(size, this.batchCap); await this.sleep(Math.max(e.retryAfterMs || 0, this.backoffMs(attempt))); }
        else if (e.kind === "range_limit") { this.m.rangeLimitHits += 1; if (size === 1) break; this.shrink(); size = Math.max(this.cfg.batchMin, Math.min(Math.floor(size / 2), this.batchCap)); }
        else if (e.kind === "head_lag") { await this.sleep(1000); }
        else if (e.kind === "timeout") { this.shrink(); size = Math.min(size, this.batchCap); await this.sleep(this.backoffMs(attempt)); }
        else { await this.sleep(this.backoffMs(attempt)); }
      }
    }
    if (!got) return this.failure(lastErr, { start: from, end: from + size - 1 });

    try {
      const outcome = await this.process(from, got.to, got.logs);
      this.afterSuccess(got, from, outcome);
    } catch (e) {
      if (e && e.kind === "integrity") return this.failure(e, { start: from, end: got.to });
      return this.failure(Object.assign(new Error(`database write failed: ${e.message}`), { kind: "db_write" }), { start: from, end: got.to });
    }
    await this.postProcess();
    this.lastTickMs = this.now() - t0;
    const remaining = head - this.cfg.headMargin - (await this.store.getCheckpoint());
    return { progressed: true, idle: false, delayMs: remaining > 0 ? 0 : undefined };
  }

  async process(start, end, logs, { advance = true } = {}) {
    // 1. Integrity first. Malformed, out-of-range or conflicting records are NOT dropped silently: the range is not
    //    committed (so the checkpoint cannot advance) unless the operator explicitly accepted that exact block.
    const check = validateLogs(logs, start, end, this.cfg.chainId);
    const accepted = this.acceptBlocks;
    const blocking = check.violations.filter((v) => !(v.acceptable && accepted.has(v.block)));
    if (blocking.length) {
      const sum = summarize(blocking);
      this.m.integrityFailures += 1;
      for (const [k, n] of Object.entries(sum.reasons)) this.m.integrityReasons[k] = (this.m.integrityReasons[k] || 0) + n;
      throw new IntegrityError(`range ${start}-${end}: ${sum.text}`, blocking);
    }
    const parsed = check.records;
    this.m.duplicates += check.benignDuplicates;
    for (const v of check.violations) { // accepted by the operator: recorded, excluded, and visible in coverage
      this.m.malformed += 1; this.m.acceptedIntegrityRecords += 1; this.m.malformedReasons[v.reason] = (this.m.malformedReasons[v.reason] || 0) + 1;
      await this.recordAccepted(v);
    }
    const { transfers, counters } = T.canonicalize(parsed);
    const res = await this.store.commitRange({ start, end, transfers, now: this.now(), advanceCheckpoint: advance });
    await this.store.db.run("UPDATE v2_scanner_gaps SET status='resolved', resolved_at=? WHERE status='open' AND end_block <= ?", [this.now(), end]);
    for (const k of ["erc20Twins", "erc20Unmatched", "ignoredZero", "ignoredSelf"]) this.m[k] += counters[k];
    this.m.duplicates += counters.duplicates + res.duplicates;
    this.m.transfers += res.inserted; this.m.whales += res.whales; this.m.ranges += 1;
    return res;
  }

  afterSuccess(got, from, outcome) {
    this.failStreak = 0; this.lastError = null;
    const size = got.to - from + 1;
    const slow = got.latencyMs > 2500, big = got.bytes > 4 * 1024 * 1024, mem = process.memoryUsage().rss > this.memoryHighBytes;
    if (slow || big || mem) this.shrink(0.7);
    else if (size >= this.batchCap) this.grow();
    this.status = "healthy";
  }

  async failure(err, range) {
    this.failStreak += 1; this.m.failedRanges += range ? 1 : 0; this.lastError = `${err.kind || "error"}: ${err.message}`;
    this.status = "degraded";
    this.log.error && this.log.error(`scanner: ${this.lastError}`);
    if (range) {
      const t = this.now();
      const open = await this.store.db.get("SELECT id FROM v2_scanner_gaps WHERE status='open' AND start_block=?", [range.start]);
      if (open) await this.store.db.run("UPDATE v2_scanner_gaps SET attempts=attempts+1, last_seen=?, end_block=?, reason=? WHERE id=?", [t, range.end, this.lastError.slice(0, 200), open.id]);
      else await this.store.db.run("INSERT INTO v2_scanner_gaps (start_block,end_block,reason,first_seen,last_seen) VALUES (?,?,?,?,?)", [range.start, range.end, this.lastError.slice(0, 200), t, t]);
    }
    return { idle: true, failed: true, delayMs: this.backoffMs(this.failStreak) };
  }

  // Two independent stages. Timestamp resolution needs the network; aggregation only needs the database, so it is
  // drained on every call and cannot be starved by "no new timestamps to resolve" or by an earlier failure.
  async postProcess() {
    await this.resolveTimestamps();
    await this.drainAggregates();
    if (this.aggFailing && this.status === "healthy") this.status = "degraded";
  }

  async resolveTimestamps() {
    for (let pass = 0; pass < 3; pass++) {
      const pending = await this.store.pendingTimestampBlocks(this.cfg.timestampBatch);
      const boundary = await this.store.pendingBoundaryBlocks(this.cfg.timestampBatch); // segment ends: evidence for day completeness
      const wanted = [...new Set([...pending, ...boundary])];
      if (!wanted.length) break;
      const need = wanted.filter((b) => !this.tsCache.has(b));
      if (need.length) {
        try {
          const blocks = await this.rpc.getBlocks(need);
          const problems = validateBlocks(blocks, { nowSec: Math.floor(this.now() / 1000), knownHashes: await this.store.knownBlockHashes(need) });
          if (problems.length) {
            this.m.integrityFailures += 1; this.integrityNote = `timestamps rejected: ${problems.slice(0, 3).map((p) => `${p.reason}@${p.block}`).join(", ")}`;
            this.log.error && this.log.error(`scanner: ${this.integrityNote}; no timestamp was stored`);
            break; // nothing from an inconsistent response is trusted or stored; the same blocks are requested again next tick
          }
          this.integrityNote = null;
          for (const [n, v] of blocks) { this.tsCache.set(n, v.timestamp); }
          while (this.tsCache.size > this.cfg.timestampCacheSize) this.tsCache.delete(this.tsCache.keys().next().value);
        } catch (e) { this.log.error && this.log.error(`scanner: timestamp lookup failed, will retry (${e.kind || "error"})`); break; }
      }
      const known = new Map(pending.filter((b) => this.tsCache.has(b)).map((b) => [b, this.tsCache.get(b)]));
      const knownBoundary = new Map(boundary.filter((b) => this.tsCache.has(b)).map((b) => [b, this.tsCache.get(b)]));
      if (!known.size && !knownBoundary.size) break; // timestamps stay unknown (not guessed) until they can be resolved
      if (known.size) await this.store.setBlockTimestamps(known);
      if (knownBoundary.size) await this.store.setLedgerTimestamps(knownBoundary);
      if (pending.length < this.cfg.timestampBatch && boundary.length < this.cfg.timestampBatch) break;
    }
  }

  async drainAggregates() {
    const batch = AGGREGATE_BATCH;
    for (let pass = 0; pass < AGGREGATE_MAX_PASSES; pass++) {
      let n;
      try { n = await this.store.applyAggregates(batch); }
      catch (e) {
        this.m.aggregationFailures += 1; this.aggFailing = true; this.aggError = String(e.message).slice(0, 200);
        this.log.error && this.log.error(`scanner: aggregation failed, rows stay pending and will be retried (${this.aggError})`);
        return;
      }
      this.aggFailing = false; this.aggError = null;
      if (n < batch) return;
    }
  }

  get acceptBlocks() { return this._accept || (this._accept = new Set(this.cfg.acceptIntegrityBlocks || [])); }

  async recordAccepted(v) {
    const t = this.now();
    await this.store.db.run("INSERT INTO v2_scanner_gaps (start_block,end_block,reason,status,first_seen,last_seen) VALUES (?,?,?,'accepted',?,?)", [v.block, v.block, `accepted integrity exception: ${v.reason}${v.detail ? ` (${v.detail})` : ""}`.slice(0, 200), t, t]);
    try { // the chain timestamp of that block pins the exception to its own UTC day (otherwise coverage stays conservative)
      const m = await this.rpc.getBlocks([v.block]);
      const problems = validateBlocks(m, { nowSec: Math.floor(this.now() / 1000) });
      if (!problems.length && m.has(v.block)) await this.store.setLedgerTimestamps(new Map([[v.block, m.get(v.block).timestamp]]));
    } catch (_) { /* unresolved: the exception then makes every day that may contain it incomplete */ }
  }

  sleep(ms) { return this.sleepImpl(ms); }

  snapshot() {
    return { mode: "adaptive", status: this.status, batchCap: this.batchCap, head: this.head, lastError: this.lastError, failStreak: this.failStreak, lastSuccessAt: this.lastSuccessAt, lastTickMs: this.lastTickMs, aggregation: { failing: !!this.aggFailing, lastError: this.aggError || null }, integrity: { note: this.integrityNote || null }, pausedReasons: this.pausedReasons, resource: this.resource ? { state: this.resource.state, hint: this.resource.hint || null, reasons: this.resource.reasons.map((r) => ({ code: r.code, message: r.message })), metrics: this.resource.metrics } : null, metrics: { ...this.m, malformedReasons: { ...this.m.malformedReasons }, integrityReasons: { ...this.m.integrityReasons } }, rpc: { ...this.rpc.stats } };
  }

  start() {
    if (this.running) return this.loop;
    this.running = true;
    this.loop = (async () => {
      let initDone = false;
      while (this.running) {
        try {
          if (!initDone) { await this.init(); initDone = true; }
          const r = await this.tick();
          const delay = r.delayMs !== undefined ? r.delayMs : this.cfg.pollMs;
          if (delay > 0 && this.running) await this.sleep(delay);
        } catch (e) {
          if (e instanceof FatalScannerError) { this.lastError = e.message; this.running = false; this.log.error && this.log.error(`scanner stopped: ${e.message}`); break; }
          this.status = "degraded"; this.lastError = `${e.kind || "error"}: ${e.message}`;
          if (this.running) await this.sleep(this.backoffMs(++this.failStreak));
        }
      }
      this.status = this.status === "unavailable" ? "unavailable" : "stopped";
    })();
    return this.loop;
  }

  async stop() {
    this.running = false;
    if (this.rpc.abort) this.rpc.abort();
    if (this._wake) this._wake();
    if (this.loop) await this.loop;
  }
}

module.exports = { AdaptiveScanner, FatalScannerError };
