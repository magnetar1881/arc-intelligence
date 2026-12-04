"use strict";
// Per-table database size (tables plus their indexes) for long-term growth review (review finding R5).
// dbstat reads every page, so this is only computed on demand and at most once a day by maintenance, never per request.

const DAY_MS = 86400000;

async function tableSizes(store) {
  const owner = new Map((await store.db.all("SELECT name, tbl_name FROM sqlite_master")).map((r) => [r.name, r.tbl_name]));
  const rows = await store.db.all("SELECT name, SUM(pgsize) bytes FROM dbstat GROUP BY name");
  const by = new Map();
  for (const r of rows) { const t = owner.get(r.name) || r.name; by.set(t, (by.get(t) || 0) + Number(r.bytes)); }
  return [...by.entries()].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes);
}

async function recordTableSizes(store, now = Date.now(), { force = false } = {}) {
  const last = Number(await store.getMeta("table_sizes_at", "0"));
  if (!force && now - last < DAY_MS) return null;
  try {
    const tables = await tableSizes(store);
    const doc = { at: now, totalBytes: tables.reduce((a, t) => a + t.bytes, 0), tables: tables.slice(0, 40) };
    await store.setMeta("table_sizes", JSON.stringify(doc)); await store.setMeta("table_sizes_at", now);
    return doc;
  } catch (e) { // dbstat is not compiled into every SQLite build; say so instead of guessing
    await store.setMeta("table_sizes", JSON.stringify({ at: now, unavailable: String(e.message).slice(0, 120) })); await store.setMeta("table_sizes_at", now);
    return null;
  }
}

async function lastTableSizes(store) {
  const raw = await store.getMeta("table_sizes");
  try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
}

// How each table grows. Used by diagnostics and docs so an operator knows what is bounded and what is not.
const GROWTH_PROFILE = Object.freeze({
  v2_transfers: "bounded: raw ordinary transfers, RETENTION_RAW_DAYS (default 7), pinned only while a consumer has not processed a row (at most 2x)",
  v2_whales: "unbounded by design: 100,000+ unit evidence is long-term (about 1 MB per day at the benchmark density)",
  v2_wallet_stats: "unbounded: one row per wallet and asset ever seen (grows with distinct wallets, not with volume)",
  v2_daily_metrics: "unbounded, tiny: a few rows per day",
  v2_group_daily: "unbounded, tiny: rows per protocol and day",
  v2_daily_active: "bounded: per-day address sets are sealed and pruned after RETENTION_ACTIVE_DAYS",
  v2_active_seals: "unbounded, tiny: one row per day and asset",
  v2_ledger_ts: "bounded: only current segment boundaries are kept",
  v2_range_ledger: "bounded: coalesced committed ranges",
  v2_signals: "bounded: pruned after RETENTION_SIGNALS_DAYS (default 400)",
  v2_sec_alerts: "unbounded by design: security alerts and their history are evidence",
  v2_sec_transfers: "unbounded by design: evidence copies",
  v2_ops_metrics: "bounded: RETENTION_METRICS_DAYS (default 30)",
  v2_usage: "bounded: pruned after 120 days",
  v2_consume_queue: "bounded: only rows a consumer wants, removed once processed",
  v2_consume_dead: "unbounded, tiny: dead letters keep their payload and need operator review",
});

module.exports = { tableSizes, recordTableSizes, lastTableSizes, GROWTH_PROFILE };
