"use strict";
// Resource-aware retention (spec section 11). Small bounded batches, no VACUUM, never touches legacy
// tables, whale evidence, security evidence, aggregates or the range ledger (the ledger is what keeps
// deleted raw rows from ever being counted again).

const { dayCoverage } = require("./day-coverage");

const DAY_MS = 86400000;

async function runRetention(store, cfg, now = Date.now()) {
  const db = store.db;
  const out = { rawDeleted: 0, metricsDeleted: 0, activeDeleted: 0, groupActiveDeleted: 0, summaries: 0 };
  const rawCutoff = now - cfg.retention.rawDays * DAY_MS;
  // Rows a durable consumer (Sentinel, signals) has not processed yet are never deleted. A consumer that is stuck can pin raw rows for
  // at most twice the raw retention period; after that the entry is counted as expired by the consumer instead of filling the disk.
  const maxPin = 2 * cfg.retention.rawDays * DAY_MS;
  out.pinnedAtBlock = store.consumers ? await store.consumers.floorBlock(maxPin) : null;
  const pinSince = store.consumers ? store.consumers.pinSince(maxPin) : 0;

  // 1. Ordinary raw transfers: only rows already aggregated, never rows touching a security address, never rows a durable
  //    consumer still has to process. The highest deleted block is recorded so that cursor based readers (the Watch API) can
  //    tell explicitly that their cursor points into data that no longer exists.
  const candidates = `SELECT chain_id, tx_hash, log_index, block_number FROM v2_transfers
       WHERE indexed_at < ? AND agg_state = 1
         AND from_addr NOT IN (SELECT address FROM v2_sec_addresses)
         AND to_addr NOT IN (SELECT address FROM v2_sec_addresses)
         AND NOT EXISTS (SELECT 1 FROM v2_consume_queue q
                         WHERE q.block_number = v2_transfers.block_number AND q.tx_hash = v2_transfers.tx_hash AND q.log_index = v2_transfers.log_index
                           AND q.chain_id = v2_transfers.chain_id AND q.queued_at >= ?
                           AND EXISTS (SELECT 1 FROM v2_consumers c WHERE (q.mask & c.bit) != 0 AND q.seq > c.cursor_seq))
       ORDER BY block_number, log_index LIMIT ?`; // ordered: the loss record and the DELETE below must see the identical set
  const params = [rawCutoff, pinSince, cfg.retention.batchRows];
  out.rawDeleted = await db.transaction(async (tx) => {
    const top = await tx.get(`SELECT MAX(block_number) b FROM (${candidates})`, params);
    if (!top || top.b === null || top.b === undefined) return 0;
    // Rows about to be deleted that a consumer still has NOT processed (their pin exceeded the maximum age): record a durable
    // processing-loss event for each, in the same transaction as the deletion. Nothing unprocessed is ever discarded silently.
    await tx.run(
      `INSERT OR IGNORE INTO v2_processing_loss (consumer, seq, chain_id, tx_hash, log_index, block_number, reason, detected_at)
       SELECT c.name, q.seq, q.chain_id, q.tx_hash, q.log_index, q.block_number, 'retention_released_unprocessed_evidence_after_max_pin_age', ?
       FROM (${candidates}) t
       JOIN v2_consume_queue q ON q.block_number = t.block_number AND q.tx_hash = t.tx_hash AND q.log_index = t.log_index AND q.chain_id = t.chain_id
       JOIN v2_consumers c ON (q.mask & c.bit) != 0 AND q.seq > c.cursor_seq`, [now, ...params]);
    const del = await tx.run(`DELETE FROM v2_transfers WHERE (chain_id, tx_hash, log_index) IN (SELECT chain_id, tx_hash, log_index FROM (${candidates}))`, params);
    if (del.changes > 0) {
      const prev = Number((await tx.get("SELECT v FROM v2_meta WHERE k = 'raw_deleted_through_block'") || { v: -1 }).v);
      await store.setMeta("raw_deleted_through_block", Math.max(prev, top.b), tx);
    }
    return del.changes;
  });

  // 2. Operational metrics.
  const metricsCutoff = Math.floor((now - cfg.retention.metricsDays * DAY_MS) / 1000);
  const m = await db.run(
    `DELETE FROM v2_ops_metrics WHERE (ts, name) IN (SELECT ts, name FROM v2_ops_metrics WHERE ts < ? LIMIT ?)`,
    [metricsCutoff, cfg.retention.batchRows]
  );
  out.metricsDeleted = m.changes;

  // 3. Per-day active address sets: SEAL the distinct count, then prune the set. Both steps are crash safe and resumable.
  //    - sealing is one atomic transaction per (day, asset) / (group, day): the count and its exactness are written together;
  //    - the seal is authoritative: queries never read a partially pruned set, so a half-finished prune cannot change a reported number;
  //    - only sealed sets are pruned, in bounded batches, so a crash between the two steps just means the next run continues.
  //    exact = 1 only when the day was provably complete at sealing time (see day-coverage.js); otherwise the count is a lower bound.
  const activeDay = new Date(now - cfg.retention.activeDays * DAY_MS).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  out.sealed = 0;
  if (activeDay < today) {
    const pairs = await db.all(
      `SELECT DISTINCT day, asset FROM v2_daily_active a WHERE day < ? AND NOT EXISTS (SELECT 1 FROM v2_active_seals s WHERE s.day = a.day AND s.asset = a.asset) ORDER BY day LIMIT 20`, [activeDay]);
    if (pairs.length) {
      const cover = await dayCoverage(store, [...new Set(pairs.map((r) => r.day))]);
      for (const r of pairs) {
        await db.transaction(async (tx) => {
          const n = (await tx.get("SELECT COUNT(*) n FROM v2_daily_active WHERE day = ? AND asset = ?", [r.day, r.asset])).n;
          const res = await tx.run("INSERT OR IGNORE INTO v2_active_seals (day, asset, active_count, exact, late_rows, sealed_at) VALUES (?,?,?,?,0,?)", [r.day, r.asset, n, cover.get(r.day).complete ? 1 : 0, now]);
          out.sealed += res.changes;
        });
      }
    }
    const gpairs = await db.all(
      `SELECT DISTINCT group_key, day FROM v2_group_active a WHERE day < ? AND NOT EXISTS (SELECT 1 FROM v2_group_active_seals s WHERE s.group_key = a.group_key AND s.day = a.day) ORDER BY day LIMIT 20`, [activeDay]);
    if (gpairs.length) {
      const cover = await dayCoverage(store, [...new Set(gpairs.map((r) => r.day))]);
      for (const r of gpairs) {
        await db.transaction(async (tx) => {
          const n = (await tx.get("SELECT COUNT(*) n FROM v2_group_active WHERE group_key = ? AND day = ?", [r.group_key, r.day])).n;
          const res = await tx.run("INSERT OR IGNORE INTO v2_group_active_seals (group_key, day, active_count, exact, late_rows, sealed_at) VALUES (?,?,?,?,0,?)", [r.group_key, r.day, n, cover.get(r.day).complete ? 1 : 0, now]);
          out.sealed += res.changes;
        });
      }
    }
    out.summaries = out.sealed;
    out.activeDeleted = (await db.run(
      `DELETE FROM v2_daily_active WHERE (day, asset, address) IN (
         SELECT a.day, a.asset, a.address FROM v2_daily_active a JOIN v2_active_seals s ON s.day = a.day AND s.asset = a.asset LIMIT ?)`, [cfg.retention.batchRows])).changes;
    out.groupActiveDeleted = (await db.run(
      `DELETE FROM v2_group_active WHERE (group_key, day, address) IN (
         SELECT a.group_key, a.day, a.address FROM v2_group_active a JOIN v2_group_active_seals s ON s.group_key = a.group_key AND s.day = a.day LIMIT ?)`, [cfg.retention.batchRows])).changes;
  }
  // 4. Long-term growth control for derived tables that nothing else prunes (never evidence, aggregates or alerts).
  //    - boundary timestamps that no longer mark the start or end of a committed segment (the live end moves every tick);
  //    - evidence-based signals older than RETENTION_SIGNALS_DAYS. Whale rows, security evidence, alerts and aggregates are kept.
  out.boundariesDeleted = (await db.run(
    `DELETE FROM v2_ledger_ts WHERE block_number IN (
       SELECT t.block_number FROM v2_ledger_ts t
       WHERE t.block_number NOT IN (SELECT start_block FROM v2_range_ledger) AND t.block_number NOT IN (SELECT end_block FROM v2_range_ledger)
         AND t.block_number NOT IN (SELECT start_block FROM v2_scanner_gaps WHERE status = 'accepted') LIMIT ?)`, [cfg.retention.batchRows])).changes;
  out.signalsDeleted = (await db.run(
    "DELETE FROM v2_signals WHERE id IN (SELECT id FROM v2_signals WHERE created_at < ? LIMIT ?)", [now - cfg.retention.signalsDays * DAY_MS, cfg.retention.batchRows])).changes;
  return out;
}

// Passive WAL checkpoint only. A full VACUUM is deliberately never run automatically.
async function passiveCheckpoint(store) {
  try { await store.db.get("PRAGMA wal_checkpoint(PASSIVE)"); } catch (_) { /* best effort */ }
}

module.exports = { runRetention, passiveCheckpoint };
