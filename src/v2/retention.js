"use strict";
// Resource-aware retention (spec section 11). Small bounded batches, no VACUUM, never touches legacy
// tables, whale evidence, security evidence, aggregates or the range ledger (the ledger is what keeps
// deleted raw rows from ever being counted again).

const DAY_MS = 86400000;

async function runRetention(store, cfg, now = Date.now()) {
  const db = store.db;
  const out = { rawDeleted: 0, metricsDeleted: 0, activeDeleted: 0, groupActiveDeleted: 0, summaries: 0 };
  const rawCutoff = now - cfg.retention.rawDays * DAY_MS;

  // 1. Ordinary raw transfers: only rows already aggregated, never rows touching a security address.
  const raw = await db.run(
    `DELETE FROM v2_transfers WHERE (chain_id, tx_hash, log_index) IN (
       SELECT chain_id, tx_hash, log_index FROM v2_transfers
       WHERE indexed_at < ? AND agg_state = 1
         AND from_addr NOT IN (SELECT address FROM v2_sec_addresses)
         AND to_addr NOT IN (SELECT address FROM v2_sec_addresses)
       LIMIT ?)`,
    [rawCutoff, cfg.retention.batchRows]
  );
  out.rawDeleted = raw.changes;

  // 2. Operational metrics.
  const metricsCutoff = Math.floor((now - cfg.retention.metricsDays * DAY_MS) / 1000);
  const m = await db.run(
    `DELETE FROM v2_ops_metrics WHERE (ts, name) IN (SELECT ts, name FROM v2_ops_metrics WHERE ts < ? LIMIT ?)`,
    [metricsCutoff, cfg.retention.batchRows]
  );
  out.metricsDeleted = m.changes;

  // 3. Per-day active address sets: keep a permanent count, then drop the raw set.
  const activeDay = new Date(now - cfg.retention.activeDays * DAY_MS).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  if (activeDay < today) {
    const s = await db.run(
      `INSERT OR IGNORE INTO v2_daily_active_summary (day, asset, active_count)
       SELECT day, asset, COUNT(*) FROM v2_daily_active WHERE day < ? GROUP BY day, asset`, [activeDay]);
    const gs = await db.run(
      `INSERT OR IGNORE INTO v2_group_active_summary (group_key, day, active_count)
       SELECT group_key, day, COUNT(*) FROM v2_group_active WHERE day < ? GROUP BY group_key, day`, [activeDay]);
    out.summaries = s.changes + gs.changes;
    const a = await db.run(
      `DELETE FROM v2_daily_active WHERE (day, asset, address) IN (SELECT day, asset, address FROM v2_daily_active WHERE day < ? LIMIT ?)`,
      [activeDay, cfg.retention.batchRows]);
    out.activeDeleted = a.changes;
    const g = await db.run(
      `DELETE FROM v2_group_active WHERE (group_key, day, address) IN (SELECT group_key, day, address FROM v2_group_active WHERE day < ? LIMIT ?)`,
      [activeDay, cfg.retention.batchRows]);
    out.groupActiveDeleted = g.changes;
  }
  return out;
}

// Passive WAL checkpoint only. A full VACUUM is deliberately never run automatically.
async function passiveCheckpoint(store) {
  try { await store.db.get("PRAGMA wal_checkpoint(PASSIVE)"); } catch (_) { /* best effort */ }
}

module.exports = { runRetention, passiveCheckpoint };
