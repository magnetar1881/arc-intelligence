"use strict";
// Atomic persistence for the canonical transfer pipeline (spec sections 7, 9).
// One transaction per block range: transfer rows + wallet aggregates + whale evidence +
// range ledger + checkpoint. Replaying a committed range is a no-op, also after raw retention.

const { Db } = require("./sqlite");
const { migrate } = require("./migrations");
const { thresholdRaw, addRaw } = require("./amounts");
const { applyDailyAggregates } = require("./aggregates");
const { ConsumerHub } = require("./consumers");

const INSERT_TRANSFER = `INSERT OR IGNORE INTO v2_transfers
  (chain_id, tx_hash, log_index, block_number, block_hash, from_addr, to_addr, token_address, emitter, asset,
   raw_amount, decimals, kind, block_timestamp, indexed_at, provenance, agg_state)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,0)`;
const INSERT_WHALE = `INSERT OR IGNORE INTO v2_whales
  (chain_id, tx_hash, log_index, block_number, from_addr, to_addr, asset, asset_raw, kind, block_timestamp, provenance)
  VALUES (?,?,?,?,?,?,?,?,?,NULL,?)`;
const ZERO = "0x0000000000000000000000000000000000000000";

class Store {
  constructor(db, { whaleThresholdUnits = 100000 } = {}) {
    this.db = db;
    this.whaleThreshold = { USDC: thresholdRaw("USDC", whaleThresholdUnits), EURC: thresholdRaw("EURC", whaleThresholdUnits) };
    this.groupResolver = () => [];
    this.finalizeHooks = [];
    this.consumers = new ConsumerHub(this); // durable downstream processing (Sentinel, signals)
  }

  static async open(path, opts = {}) {
    const db = await Db.open(path, opts);
    if (!opts.readonly) {
      await migrate(db);
      if (path !== ":memory:" && opts.readers !== 0) await db.enableReaders(opts.readers || 2); // API reads never wait behind ingestion
    }
    return new Store(db, opts);
  }

  setGroupResolver(fn) { this.groupResolver = fn; }
  onFinalized(fn) { this.finalizeHooks.push(fn); }
  async close() { await this.db.close(); }

  // ---- meta -------------------------------------------------------------
  async getMeta(key, dflt = null) {
    const row = await this.db.get("SELECT v FROM v2_meta WHERE k = ?", [key]);
    return row ? row.v : dflt;
  }
  async setMeta(key, value, tx = this.db) {
    await tx.run(
      "INSERT INTO v2_meta (k, v, updated_at) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at",
      [key, String(value), Date.now()]
    );
  }
  async getCheckpoint() {
    const v = await this.getMeta("last_committed_block");
    return v === null ? null : Number(v);
  }

  // ---- ledger -----------------------------------------------------------
  async uncovered(tx, start, end) {
    const rows = await tx.all(
      "SELECT start_block, end_block FROM v2_range_ledger WHERE start_block <= ? AND end_block >= ? ORDER BY start_block",
      [end, start]
    );
    const gaps = [];
    let cursor = start;
    for (const r of rows) {
      if (r.start_block > cursor) gaps.push({ start: cursor, end: r.start_block - 1 });
      cursor = Math.max(cursor, r.end_block + 1);
    }
    if (cursor <= end) gaps.push({ start: cursor, end });
    return gaps;
  }

  async addToLedger(tx, start, end) {
    const near = await tx.all(
      "SELECT start_block, end_block FROM v2_range_ledger WHERE start_block <= ? AND end_block >= ?", [end + 1, start - 1]
    );
    let s = start, e = end;
    for (const r of near) { s = Math.min(s, r.start_block); e = Math.max(e, r.end_block); }
    for (const r of near) await tx.run("DELETE FROM v2_range_ledger WHERE start_block = ?", [r.start_block]);
    await tx.run("INSERT INTO v2_range_ledger (start_block, end_block) VALUES (?,?)", [s, e]);
  }

  async coverage() {
    const ranges = await this.db.all("SELECT start_block, end_block FROM v2_range_ledger ORDER BY start_block");
    return ranges;
  }

  // ---- the atomic commit -------------------------------------------------
  // advanceCheckpoint=true is for the live scanner and requires contiguity with the checkpoint.
  async commitRange({ start, end, transfers, advanceCheckpoint = true, now = Date.now() }) {
    if (!(Number.isInteger(start) && Number.isInteger(end) && start <= end)) throw new Error("invalid block range");
    return this.db.transaction(async (tx) => {
      const prev = await this.getCheckpoint();
      if (advanceCheckpoint && prev !== null && start > prev + 1) {
        throw new Error(`refusing to advance checkpoint past an uncommitted range (checkpoint ${prev}, range starts ${start})`);
      }
      const segs = await this.uncovered(tx, start, end);
      if (!segs.length) return { skipped: true, inserted: 0, duplicates: 0, whales: 0 };
      const inSeg = (b) => segs.some((s) => b >= s.start && b <= s.end);

      let inserted = 0, duplicates = 0, whales = 0;
      const deltas = new Map();
      for (const t of transfers) {
        if (!inSeg(t.blockNumber)) continue;
        const r = await tx.run(INSERT_TRANSFER, [
          t.chainId, t.txHash, t.logIndex, t.blockNumber, t.blockHash, t.from, t.to, t.tokenAddress, t.emitter,
          t.asset, t.rawAmount, t.decimals, t.kind, now, t.provenance,
        ]);
        if (r.changes !== 1) { duplicates += 1; continue; }
        inserted += 1;
        this._delta(deltas, t);
        if (t.assetRaw >= this.whaleThreshold[t.asset]) {
          const w = await tx.run(INSERT_WHALE, [t.chainId, t.txHash, t.logIndex, t.blockNumber, t.from, t.to, t.asset, t.assetRaw.toString(), t.kind, t.provenance]);
          whales += w.changes;
        }
      }
      await this._applyWalletDeltas(tx, deltas);
      for (const s of segs) await this.addToLedger(tx, s.start, s.end);
      if (advanceCheckpoint) {
        await this.setMeta("last_committed_block", prev === null ? end : Math.max(prev, end), tx);
        if (prev === null) await this.setMeta("coverage_start_block", start, tx);
      }
      return { skipped: false, inserted, duplicates, whales };
    });
  }

  _delta(map, t) {
    const touch = (wallet, asset) => {
      const key = wallet + "|" + asset;
      if (!map.has(key)) map.set(key, { wallet, asset, inRaw: 0n, outRaw: 0n, inCount: 0, outCount: 0, mintRaw: 0n, burnRaw: 0n, firstBlock: t.blockNumber, lastBlock: t.blockNumber });
      const d = map.get(key);
      d.firstBlock = Math.min(d.firstBlock, t.blockNumber);
      d.lastBlock = Math.max(d.lastBlock, t.blockNumber);
      return d;
    };
    if (t.kind === "TRANSFER") {
      const a = touch(t.from, t.asset); a.outRaw += t.assetRaw; a.outCount += 1;
      const b = touch(t.to, t.asset); b.inRaw += t.assetRaw; b.inCount += 1;
    } else if (t.kind === "MINT" && t.to !== ZERO) {
      touch(t.to, t.asset).mintRaw += t.assetRaw;
    } else if (t.kind === "BURN" && t.from !== ZERO) {
      touch(t.from, t.asset).burnRaw += t.assetRaw;
    }
  }

  async _applyWalletDeltas(tx, deltas) {
    for (const d of deltas.values()) {
      const cur = await tx.get("SELECT * FROM v2_wallet_stats WHERE wallet = ? AND asset = ?", [d.wallet, d.asset]);
      if (!cur) {
        await tx.run(
          `INSERT INTO v2_wallet_stats (wallet, asset, in_raw, out_raw, in_count, out_count, mint_raw, burn_raw, first_block, last_block)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [d.wallet, d.asset, d.inRaw.toString(), d.outRaw.toString(), d.inCount, d.outCount, d.mintRaw.toString(), d.burnRaw.toString(), d.firstBlock, d.lastBlock]
        );
      } else {
        await tx.run(
          `UPDATE v2_wallet_stats SET in_raw=?, out_raw=?, in_count=in_count+?, out_count=out_count+?, mint_raw=?, burn_raw=?,
             first_block=MIN(first_block, ?), last_block=MAX(last_block, ?) WHERE wallet=? AND asset=?`,
          [addRaw(cur.in_raw, d.inRaw), addRaw(cur.out_raw, d.outRaw), d.inCount, d.outCount, addRaw(cur.mint_raw, d.mintRaw), addRaw(cur.burn_raw, d.burnRaw), d.firstBlock, d.lastBlock, d.wallet, d.asset]
        );
      }
    }
  }

  // ---- timestamps and derived (day based) aggregation ------------------------
  async pendingTimestampBlocks(limit) {
    const rows = await this.db.all(
      "SELECT DISTINCT block_number FROM v2_transfers WHERE agg_state = 0 AND block_timestamp IS NULL ORDER BY block_number LIMIT ?", [limit]
    );
    return rows.map((r) => r.block_number);
  }

  // ---- chain timestamps of committed segment boundaries (day completeness evidence) ------------------
  async pendingBoundaryBlocks(limit) {
    const rows = await this.db.all("SELECT start_block s, end_block e FROM v2_range_ledger ORDER BY start_block");
    const need = [];
    for (const r of rows) {
      for (const b of r.s === r.e ? [r.s] : [r.s, r.e]) {
        if (need.length >= limit) return need;
        if (!(await this.db.get("SELECT 1 x FROM v2_ledger_ts WHERE block_number = ?", [b]))) need.push(b);
      }
    }
    return need;
  }

  async setLedgerTimestamps(map) {
    await this.db.transaction(async (tx) => { for (const [b, ts] of map) await tx.run("INSERT OR REPLACE INTO v2_ledger_ts (block_number, ts) VALUES (?, ?)", [b, ts]); });
  }

  // Rows that are stored but not yet part of the aggregates: waiting for a chain timestamp, or waiting to be aggregated.
  async pendingStats() {
    const r = await this.db.get(`SELECT COALESCE(SUM(block_timestamp IS NULL), 0) awaitingTimestamp, COALESCE(SUM(block_timestamp IS NOT NULL), 0) awaitingAggregation, MIN(block_number) oldestPendingBlock
                                 FROM v2_transfers WHERE agg_state = 0`);
    return { awaitingTimestamp: r.awaitingTimestamp, awaitingAggregation: r.awaitingAggregation, oldestPendingBlock: r.oldestPendingBlock };
  }

  // Block hashes seen in logs, used to cross-check the hashes returned with block timestamps.
  async knownBlockHashes(blocks) {
    const out = new Map();
    for (const b of blocks) {
      const r = await this.db.get("SELECT block_hash h FROM v2_transfers WHERE block_number = ? AND block_hash IS NOT NULL LIMIT 1", [b]);
      if (r && r.h) out.set(b, r.h);
    }
    return out;
  }

  async setBlockTimestamps(map) {
    await this.db.transaction(async (tx) => {
      for (const [block, ts] of map) {
        for (const table of ["v2_transfers", "v2_whales", "v2_sec_transfers"]) {
          await tx.run(`UPDATE ${table} SET block_timestamp = ? WHERE block_number = ? AND block_timestamp IS NULL`, [ts, block]);
        }
      }
    });
  }

  async applyAggregates(limit = 2000) {
    const rows = await applyDailyAggregates(this, limit);
    for (const hook of this.finalizeHooks) {
      try { await hook(rows); } catch (e) { /* non-critical hooks (cache invalidation) must never break ingestion */ }
    }
    // Durable consumers: failures are recorded in v2_consumers and retried; they never break ingestion.
    if (rows.length) { try { await this.consumers.run(); } catch (e) { /* recorded by the hub */ } }
    return rows.length;
  }
}

module.exports = { Store, ZERO };
