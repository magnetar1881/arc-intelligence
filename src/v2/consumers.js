"use strict";
// Durable, bounded and replay-safe downstream processing (review finding R8).
//
// Before: Sentinel and the signal engine were in-memory callbacks invoked after aggregation. A crash between
// aggregation and the callback, or a transient failure inside it, lost that evaluation for good.
//
// Now: when the aggregation transaction finalizes a transfer, every consumer that wants it gets an entry in a
// durable queue (same transaction, so the queue can never disagree with agg_state). Each consumer owns a cursor that
// only advances after its handler succeeded. Handlers are idempotent (alert dedupe keys, signal fingerprints), so
// reprocessing after a crash is safe. A row that keeps failing is moved to a dead-letter table WITH its payload.

const { rowToTransfer } = require("./aggregates");

const CONSUMER_BITS = Object.freeze({ signals: 1, sentinel: 2, intel: 4 });

class ConsumerHub {
  constructor(store, { batch = 200, maxRowAttempts = 5, now = Date.now, log = console } = {}) {
    this.store = store; this.batch = batch; this.maxRowAttempts = maxRowAttempts; this.now = now; this.log = log;
    this.consumers = new Map(); // name -> { bit, interested, handle, nextRetryAt }
    this._running = Promise.resolve();
    this._regs = [];
  }

  // In-memory registration is immediate (so the very next aggregation already queues for this consumer);
  // the durable cursor row is written before the first run().
  register(name, { interested, handle }) {
    const bit = CONSUMER_BITS[name];
    if (!bit) throw new Error(`unknown consumer "${name}"`);
    this.consumers.set(name, { bit, interested, handle, nextRetryAt: 0 });
    const done = (async () => {
      await this.store.db.run("INSERT OR IGNORE INTO v2_consumers (name, bit) VALUES (?, ?)", [name, bit]);
      const row = await this.store.db.get("SELECT bit FROM v2_consumers WHERE name = ?", [name]);
      if (row.bit !== bit) throw new Error(`consumer "${name}" is registered with a different bit`);
    })();
    done.catch(() => {}); // surfaced by run()
    this._regs.push(done);
    return done;
  }

  // Resolves when every queued run() has finished (used for graceful shutdown).
  async idle() { await this._running; }

  // Synchronous relevance mask, evaluated inside the aggregation transaction.
  mask(t) {
    let m = 0;
    for (const c of this.consumers.values()) {
      try { if (c.interested(t)) m |= c.bit; } catch (_) { m |= c.bit; } // when unsure, queue it: never lose evidence
    }
    return m;
  }

  async enqueue(tx, t) {
    const m = this.mask(t);
    if (!m) return 0;
    await tx.run("INSERT INTO v2_consume_queue (chain_id, tx_hash, log_index, block_number, mask, queued_at) VALUES (?,?,?,?,?,?)", [t.chainId, t.txHash, t.logIndex, t.blockNumber, m, this.now()]);
    return 1;
  }

  // Processes every consumer until it is caught up or fails. Concurrent calls are serialized.
  run({ force = false, maxPasses = 20 } = {}) {
    const job = this._running.then(async () => {
      await Promise.all(this._regs);
      const out = {};
      for (const [name, c] of this.consumers) {
        if (!force && c.nextRetryAt > this.now()) { out[name] = { skipped: "backing off" }; continue; }
        try { out[name] = await this._runOne(name, c, maxPasses); }
        catch (e) { // an infrastructure failure of one consumer (for example the cursor update) must not stop the others
          const msg = String(e && e.message || e).slice(0, 300);
          c.nextRetryAt = this.now() + 5000;
          out[name] = { failed: msg };
          try { await this.store.db.run("UPDATE v2_consumers SET failures=failures+1, consecutive_failures=consecutive_failures+1, last_error=?, last_error_at=? WHERE name=?", [msg, this.now(), name]); } catch (_) { /* best effort */ }
          this.log.error && this.log.error(`consumer ${name}: ${msg}`);
        }
      }
      return out;
    });
    this._running = job.catch(() => {});
    return job;
  }

  async _runOne(name, c, maxPasses) {
    let processed = 0;
    for (let pass = 0; pass < maxPasses; pass++) {
      const st = await this.store.db.get("SELECT cursor_seq, consecutive_failures cf FROM v2_consumers WHERE name = ?", [name]);
      const limit = st.cf > 0 ? 1 : this.batch; // after a failure, isolate the poison row by retrying one at a time
      const scanned = await this.store.db.all("SELECT seq, chain_id, tx_hash, log_index, block_number, mask FROM v2_consume_queue WHERE seq > ? ORDER BY seq LIMIT ?", [st.cursor_seq, limit]);
      if (!scanned.length) break;
      const last = scanned[scanned.length - 1].seq;
      const mine = scanned.filter((r) => r.mask & c.bit);
      const transfers = []; let expired = 0; const lost = [];
      for (const r of mine) {
        const row = await this.store.db.get("SELECT * FROM v2_transfers WHERE chain_id=? AND tx_hash=? AND log_index=? AND agg_state=1", [r.chain_id, r.tx_hash, r.log_index]);
        if (row) transfers.push(rowToTransfer(row)); else { expired += 1; lost.push(r); } // raw row gone after the maximum pin age: a durable loss event, never silent
      }
      try {
        if (transfers.length) await c.handle(transfers);
      } catch (e) {
        const msg = String(e && e.message || e).slice(0, 300);
        const fails = st.cf + 1;
        if (limit === 1 && fails >= this.maxRowAttempts && mine.length === 1) {
          await this.store.db.transaction(async (tx) => {
            await tx.run("INSERT INTO v2_consume_dead (consumer, seq, payload, error, attempts, dead_at) VALUES (?,?,?,?,?,?)", [name, mine[0].seq, JSON.stringify(transfers[0], (_k, v) => (typeof v === "bigint" ? v.toString() : v)), msg, fails, this.now()]);
            await tx.run("UPDATE v2_consumers SET cursor_seq=?, failures=failures+1, consecutive_failures=0, last_error=?, last_error_at=? WHERE name=?", [last, `dead-lettered seq ${mine[0].seq}: ${msg}`, this.now(), name]);
          });
          this.log.error && this.log.error(`consumer ${name}: seq ${mine[0].seq} dead-lettered after ${fails} attempts (${msg})`);
          continue;
        }
        await this.store.db.run("UPDATE v2_consumers SET failures=failures+1, consecutive_failures=consecutive_failures+1, last_error=?, last_error_at=? WHERE name=?", [msg, this.now(), name]);
        c.nextRetryAt = this.now() + Math.min(60000, 1000 * 2 ** Math.min(fails, 6));
        this.log.error && this.log.error(`consumer ${name}: ${msg} (retry in ${Math.round((c.nextRetryAt - this.now()) / 1000)}s)`);
        return { processed, failed: msg };
      }
      await this.store.db.transaction(async (tx) => {
        for (const r of lost) await tx.run("INSERT OR IGNORE INTO v2_processing_loss (consumer, seq, chain_id, tx_hash, log_index, block_number, reason, detected_at) VALUES (?,?,?,?,?,?,?,?)",
          [name, r.seq, r.chain_id, r.tx_hash, r.log_index, r.block_number === undefined ? 0 : r.block_number, "raw_row_missing_when_consumer_reached_it", this.now()]);
        await tx.run("UPDATE v2_consumers SET cursor_seq=?, processed=processed+?, expired=expired+?, consecutive_failures=0, last_error=NULL, last_ok_at=? WHERE name=?", [last, transfers.length, expired, this.now(), name]);
      });
      c.nextRetryAt = 0; processed += transfers.length;
    }
    return { processed };
  }

  // Oldest queue time that still pins raw rows. Entries older than maxPinMs are not honoured any more: the consumer will
  // count them as expired instead of letting a stuck consumer fill the disk.
  pinSince(maxPinMs = Infinity) { return Number.isFinite(maxPinMs) ? this.now() - maxPinMs : 0; }

  // Lowest block of any entry that still pins a raw row (informational; retention itself matches exact identities).
  async floorBlock(maxPinMs = Infinity) {
    const r = await this.store.db.get(
      `SELECT MIN(q.block_number) b FROM v2_consume_queue q JOIN v2_consumers c ON (q.mask & c.bit) != 0 AND q.seq > c.cursor_seq WHERE q.queued_at >= ?`, [this.pinSince(maxPinMs)]);
    return r && r.b !== null && r.b !== undefined ? r.b : null;
  }

  async cleanup(limit = 5000) {
    const m = await this.store.db.get("SELECT MIN(cursor_seq) c, COUNT(*) n FROM v2_consumers");
    if (!m || !m.n) return 0;
    return (await this.store.db.run("DELETE FROM v2_consume_queue WHERE seq IN (SELECT seq FROM v2_consume_queue WHERE seq <= ? ORDER BY seq LIMIT ?)", [m.c, limit])).changes;
  }

  async status() {
    const out = { queueRows: (await this.store.db.get("SELECT COUNT(*) n FROM v2_consume_queue")).n, consumers: {} };
    const rows = await this.store.db.all("SELECT * FROM v2_consumers ORDER BY name");
    for (const c of rows) {
      const lag = await this.store.db.get("SELECT COUNT(*) n, MIN(block_number) b, MIN(queued_at) t FROM v2_consume_queue WHERE seq > ? AND (mask & ?) != 0", [c.cursor_seq, c.bit]);
      const dead = (await this.store.db.get("SELECT COUNT(*) n FROM v2_consume_dead WHERE consumer = ?", [c.name])).n;
      out.consumers[c.name] = { cursorSeq: c.cursor_seq, lagRows: lag.n, oldestPendingBlock: lag.b, oldestPendingAgeSec: lag.t ? Math.round((this.now() - lag.t) / 1000) : 0,
        processed: c.processed, expired: c.expired, failures: c.failures, consecutiveFailures: c.consecutive_failures, lastError: c.last_error, lastErrorAt: c.last_error_at, lastOkAt: c.last_ok_at, deadLetters: dead };
    }
    out.processingLoss = await this.lossSummary();
    return out;
  }

  // Durable loss events per consumer. Any loss makes that consumer's evaluation coverage incomplete, permanently.
  async lossSummary() {
    const rows = await this.store.db.all("SELECT consumer, COUNT(*) n, MIN(block_number) firstBlock, MAX(block_number) lastBlock, MIN(detected_at) firstAt FROM v2_processing_loss GROUP BY consumer");
    const byConsumer = {}; let total = 0;
    for (const r of rows) { byConsumer[r.consumer] = { events: r.n, firstBlock: r.firstBlock, lastBlock: r.lastBlock, firstDetectedAt: r.firstAt ? new Date(r.firstAt).toISOString() : null }; total += r.n; }
    const dead = (await this.store.db.get("SELECT COUNT(*) n FROM v2_consume_dead")).n;
    return { total, byConsumer, deadLettered: dead, evaluationComplete: total === 0 && dead === 0 };
  }
}

module.exports = { ConsumerHub, CONSUMER_BITS };
