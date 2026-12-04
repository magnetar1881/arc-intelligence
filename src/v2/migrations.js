"use strict";
// Versioned, additive, idempotent migrations (spec section 9).
// Only CREATE ... IF NOT EXISTS for v2_* objects is allowed. Existing legacy tables
// (whales, wallets, tokens, signals, ...) are never altered, dropped or rewritten.

const ALLOWED = [
  /^CREATE TABLE IF NOT EXISTS v2_[a-z0-9_]+\b/i,
  /^CREATE (UNIQUE )?INDEX IF NOT EXISTS v2_[a-z0-9_]+ ON v2_[a-z0-9_]+\b/i,
  /^INSERT OR IGNORE INTO v2_[a-z0-9_]+ \(/i, // idempotent copy of existing v2 data into a new v2 table
];

function assertAdditive(sql) {
  const s = sql.trim();
  if (!ALLOWED.some((re) => re.test(s))) throw new Error(`non-additive migration statement refused: ${s.slice(0, 60)}`);
}

const MIGRATIONS = [
  {
    id: 1,
    name: "core scanner, canonical transfers, aggregates",
    statements: [
      `CREATE TABLE IF NOT EXISTS v2_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
      // Compact coalesced ledger of committed block ranges. It survives raw-row retention, so a replayed
      // old range can never be ingested (and counted) twice after its raw rows were deleted.
      `CREATE TABLE IF NOT EXISTS v2_range_ledger (start_block INTEGER PRIMARY KEY, end_block INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS v2_scanner_gaps (
         id INTEGER PRIMARY KEY AUTOINCREMENT, start_block INTEGER NOT NULL, end_block INTEGER NOT NULL,
         reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'open',
         first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, resolved_at INTEGER)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_gaps_status ON v2_scanner_gaps(status, start_block)`,
      `CREATE TABLE IF NOT EXISTS v2_transfers (
         chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
         block_number INTEGER NOT NULL, block_hash TEXT,
         from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
         token_address TEXT NOT NULL, emitter TEXT NOT NULL, asset TEXT NOT NULL,
         raw_amount TEXT NOT NULL, decimals INTEGER NOT NULL, kind TEXT NOT NULL,
         block_timestamp INTEGER, indexed_at INTEGER NOT NULL, provenance TEXT NOT NULL,
         agg_state INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (chain_id, tx_hash, log_index)) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS v2_idx_t_block ON v2_transfers(block_number, log_index)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_t_from ON v2_transfers(from_addr, block_number)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_t_to ON v2_transfers(to_addr, block_number)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_t_indexed ON v2_transfers(indexed_at)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_t_pending ON v2_transfers(block_number) WHERE agg_state = 0`,
      // Long-term whale evidence (>= 100,000 units). One row per canonical transfer; the feed derives IN/OUT rows.
      `CREATE TABLE IF NOT EXISTS v2_whales (
         chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
         block_number INTEGER NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
         asset TEXT NOT NULL, asset_raw TEXT NOT NULL, kind TEXT NOT NULL,
         block_timestamp INTEGER, provenance TEXT NOT NULL,
         PRIMARY KEY (chain_id, tx_hash, log_index)) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS v2_idx_w_block ON v2_whales(block_number, log_index)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_w_from ON v2_whales(from_addr, block_number)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_w_to ON v2_whales(to_addr, block_number)`,
      `CREATE TABLE IF NOT EXISTS v2_wallet_stats (
         wallet TEXT NOT NULL, asset TEXT NOT NULL,
         in_raw TEXT NOT NULL DEFAULT '0', out_raw TEXT NOT NULL DEFAULT '0',
         in_count INTEGER NOT NULL DEFAULT 0, out_count INTEGER NOT NULL DEFAULT 0,
         mint_raw TEXT NOT NULL DEFAULT '0', burn_raw TEXT NOT NULL DEFAULT '0',
         first_block INTEGER NOT NULL, last_block INTEGER NOT NULL,
         first_ts INTEGER, last_ts INTEGER, PRIMARY KEY (wallet, asset)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_daily_metrics (
         day TEXT NOT NULL, asset TEXT NOT NULL, kind TEXT NOT NULL,
         transfer_count INTEGER NOT NULL DEFAULT 0, volume_raw TEXT NOT NULL DEFAULT '0',
         large_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, asset, kind)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_daily_active (
         day TEXT NOT NULL, asset TEXT NOT NULL, address TEXT NOT NULL,
         PRIMARY KEY (day, asset, address)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_daily_active_summary (
         day TEXT NOT NULL, asset TEXT NOT NULL, active_count INTEGER NOT NULL, PRIMARY KEY (day, asset)) WITHOUT ROWID`,
    ],
  },
  {
    id: 2,
    name: "protocol registry, labels, group flows",
    statements: [
      `CREATE TABLE IF NOT EXISTS v2_protocols (
         id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, website TEXT, docs_url TEXT,
         verification_status TEXT NOT NULL, verified_at TEXT, active INTEGER NOT NULL DEFAULT 1,
         coverage_note TEXT, updated_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS v2_protocol_addresses (
         address TEXT PRIMARY KEY, protocol_id TEXT NOT NULL, role TEXT NOT NULL, source_url TEXT NOT NULL,
         verification_status TEXT NOT NULL, verified_at TEXT) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS v2_idx_pa_protocol ON v2_protocol_addresses(protocol_id)`,
      `CREATE TABLE IF NOT EXISTS v2_labels (
         address TEXT PRIMARY KEY, label TEXT NOT NULL, category TEXT NOT NULL, source_url TEXT NOT NULL,
         verification_status TEXT NOT NULL, verified_at TEXT, updated_at INTEGER NOT NULL) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_group_daily (
         group_key TEXT NOT NULL, day TEXT NOT NULL, asset TEXT NOT NULL,
         in_raw TEXT NOT NULL DEFAULT '0', out_raw TEXT NOT NULL DEFAULT '0',
         in_count INTEGER NOT NULL DEFAULT 0, out_count INTEGER NOT NULL DEFAULT 0,
         large_count INTEGER NOT NULL DEFAULT 0, internal_count INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (group_key, day, asset)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_group_active (
         group_key TEXT NOT NULL, day TEXT NOT NULL, address TEXT NOT NULL,
         PRIMARY KEY (group_key, day, address)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_group_active_summary (
         group_key TEXT NOT NULL, day TEXT NOT NULL, active_count INTEGER NOT NULL, PRIMARY KEY (group_key, day)) WITHOUT ROWID`,
    ],
  },
  {
    id: 3,
    name: "security intelligence",
    statements: [
      `CREATE TABLE IF NOT EXISTS v2_sec_sources (
         id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
         status TEXT NOT NULL, status_note TEXT, last_success INTEGER, updated_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS v2_sec_incidents (
         id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_url TEXT NOT NULL, title TEXT NOT NULL,
         chain_id INTEGER NOT NULL, classification TEXT NOT NULL, confidence TEXT NOT NULL,
         status TEXT NOT NULL, verified_at INTEGER, updated_at INTEGER NOT NULL, revoked_at INTEGER,
         correction_note TEXT)`,
      `CREATE TABLE IF NOT EXISTS v2_sec_addresses (
         incident_id TEXT NOT NULL, address TEXT NOT NULL, role TEXT NOT NULL,
         PRIMARY KEY (incident_id, address)) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS v2_idx_secaddr_addr ON v2_sec_addresses(address)`,
      `CREATE TABLE IF NOT EXISTS v2_sec_evidence (
         id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id TEXT NOT NULL, tx_hash TEXT NOT NULL,
         chain_id INTEGER NOT NULL, note TEXT, source_url TEXT, created_at INTEGER NOT NULL,
         UNIQUE (incident_id, tx_hash))`,
      `CREATE TABLE IF NOT EXISTS v2_sec_alerts (
         id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT NOT NULL UNIQUE,
         category TEXT NOT NULL, severity TEXT NOT NULL, confidence TEXT NOT NULL, rule TEXT NOT NULL,
         asset TEXT, asset_raw TEXT, tx_hash TEXT, log_index INTEGER, addresses TEXT NOT NULL,
         protocol_id TEXT, incident_id TEXT, block_timestamp INTEGER, detected_at INTEGER NOT NULL,
         evidence TEXT NOT NULL, explanation TEXT NOT NULL, limitations TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'active', revoked_at INTEGER, correction_note TEXT)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_alerts_time ON v2_sec_alerts(detected_at DESC)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_alerts_incident ON v2_sec_alerts(incident_id)`,
      `CREATE TABLE IF NOT EXISTS v2_sec_alert_events (
         id INTEGER PRIMARY KEY AUTOINCREMENT, alert_id INTEGER NOT NULL, event TEXT NOT NULL,
         note TEXT, at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS v2_alert_state (k TEXT PRIMARY KEY, last_at INTEGER NOT NULL) WITHOUT ROWID`,
      // Transfers linked to incidents are copied here so ordinary raw retention can never delete evidence.
      `CREATE TABLE IF NOT EXISTS v2_sec_transfers (
         chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
         block_number INTEGER NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
         asset TEXT NOT NULL, asset_raw TEXT NOT NULL, kind TEXT NOT NULL, block_timestamp INTEGER,
         incident_id TEXT, PRIMARY KEY (chain_id, tx_hash, log_index)) WITHOUT ROWID`,
    ],
  },
  {
    id: 4,
    name: "signals, operational metrics, usage",
    statements: [
      `CREATE TABLE IF NOT EXISTS v2_signals (
         id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL UNIQUE, rule TEXT NOT NULL,
         asset TEXT NOT NULL, window_min INTEGER NOT NULL, confidence TEXT NOT NULL, score INTEGER NOT NULL,
         summary TEXT NOT NULL, evidence TEXT NOT NULL, baseline TEXT, limitations TEXT NOT NULL,
         created_at INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_signals_time ON v2_signals(created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS v2_ops_metrics (
         ts INTEGER NOT NULL, name TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY (ts, name)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_usage (
         day TEXT NOT NULL, sid TEXT NOT NULL, feature TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1,
         PRIMARY KEY (day, sid, feature)) WITHOUT ROWID`,
    ],
  },
  {
    id: 5,
    name: "durable downstream consumers (review R8)",
    statements: [
      // One row per finalized transfer that at least one consumer wants. seq is the replay order and the cursor space.
      `CREATE TABLE IF NOT EXISTS v2_consume_queue (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
         block_number INTEGER NOT NULL, mask INTEGER NOT NULL, queued_at INTEGER NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS v2_idx_queue_block ON v2_consume_queue(block_number)`,
      // Every consumer has its own durable cursor, failure state and counters.
      `CREATE TABLE IF NOT EXISTS v2_consumers (
         name TEXT PRIMARY KEY, bit INTEGER NOT NULL, cursor_seq INTEGER NOT NULL DEFAULT 0, processed INTEGER NOT NULL DEFAULT 0,
         expired INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, consecutive_failures INTEGER NOT NULL DEFAULT 0,
         last_ok_at INTEGER, last_error TEXT, last_error_at INTEGER) WITHOUT ROWID`,
      // A row that fails repeatedly is moved here WITH its payload, so nothing is lost and the consumer is not blocked forever.
      `CREATE TABLE IF NOT EXISTS v2_consume_dead (
         id INTEGER PRIMARY KEY AUTOINCREMENT, consumer TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
         error TEXT NOT NULL, attempts INTEGER NOT NULL, dead_at INTEGER NOT NULL)`,
    ],
  },
  {
    id: 6,
    name: "chain timestamps of committed range boundaries (review R2)",
    statements: [
      // A UTC day is only complete when a contiguous committed segment provably spans it. That needs the chain timestamp of
      // the first and last block of every committed segment (never an ingestion time). One small row per boundary block.
      `CREATE TABLE IF NOT EXISTS v2_ledger_ts (block_number INTEGER PRIMARY KEY, ts INTEGER NOT NULL)`,
    ],
  },
  {
    id: 7,
    name: "sealed per-day active address counts (review R6)",
    statements: [
      // The per-day address SET is large and is pruned after the active-set retention. Before pruning, its distinct count is SEALED
      // in one atomic step. A sealed count is authoritative: a partially pruned set can never override it, and late data for a sealed
      // day cannot be merged exactly, so it only flips exact to 0 (the count then is a lower bound).
      `CREATE TABLE IF NOT EXISTS v2_active_seals (
         day TEXT NOT NULL, asset TEXT NOT NULL, active_count INTEGER NOT NULL, exact INTEGER NOT NULL DEFAULT 1,
         late_rows INTEGER NOT NULL DEFAULT 0, sealed_at INTEGER NOT NULL, PRIMARY KEY (day, asset)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS v2_group_active_seals (
         group_key TEXT NOT NULL, day TEXT NOT NULL, active_count INTEGER NOT NULL, exact INTEGER NOT NULL DEFAULT 1,
         late_rows INTEGER NOT NULL DEFAULT 0, sealed_at INTEGER NOT NULL, PRIMARY KEY (group_key, day)) WITHOUT ROWID`,
      `INSERT OR IGNORE INTO v2_active_seals (day, asset, active_count, exact, late_rows, sealed_at) SELECT day, asset, active_count, 1, 0, 0 FROM v2_daily_active_summary`,
      `INSERT OR IGNORE INTO v2_group_active_seals (group_key, day, active_count, exact, late_rows, sealed_at) SELECT group_key, day, active_count, 1, 0, 0 FROM v2_group_active_summary`,
    ],
  },
  {
    id: 8,
    name: "durable processing-loss events (review R8 follow-up)",
    statements: [
      // Written whenever evidence a consumer (Sentinel, signals) had not processed yet can no longer be processed: its raw row was
      // released by retention after the maximum pin age, or was already gone when the consumer reached it. Permanent by design:
      // coverage stays marked incomplete for the affected consumer, so nothing is ever discarded silently.
      `CREATE TABLE IF NOT EXISTS v2_processing_loss (
         id INTEGER PRIMARY KEY AUTOINCREMENT, consumer TEXT NOT NULL, seq INTEGER NOT NULL, chain_id INTEGER NOT NULL, tx_hash TEXT NOT NULL,
         log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, reason TEXT NOT NULL, detected_at INTEGER NOT NULL, UNIQUE (consumer, seq))`,
      `CREATE INDEX IF NOT EXISTS v2_idx_loss_block ON v2_processing_loss(block_number)`,
    ],
  },
];

async function migrate(db) {
  await db.run(`CREATE TABLE IF NOT EXISTS v2_schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
  const applied = new Set((await db.all("SELECT id FROM v2_schema_migrations")).map((r) => r.id));
  const ran = [];
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    for (const sql of m.statements) assertAdditive(sql);
    await db.transaction(async (tx) => {
      for (const sql of m.statements) await tx.run(sql);
      await tx.run("INSERT INTO v2_schema_migrations (id, name, applied_at) VALUES (?, ?, ?)", [m.id, m.name, Date.now()]);
    });
    ran.push(m.id);
  }
  return { ran, latest: MIGRATIONS[MIGRATIONS.length - 1].id };
}

module.exports = { migrate, assertAdditive, MIGRATIONS };
