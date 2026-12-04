"use strict";
// Day based (UTC) aggregation, applied exactly once per canonical transfer.
// A row is only aggregated after its real block timestamp is known (never an ingestion time),
// and the agg_state flag is flipped in the same transaction, so replay cannot inflate any metric.

const { addRaw, thresholdRaw } = require("./amounts");

const LARGE = { USDC: thresholdRaw("USDC", 100000), EURC: thresholdRaw("EURC", 100000) };
const ZERO = "0x0000000000000000000000000000000000000000";

function utcDay(ts) { return new Date(ts * 1000).toISOString().slice(0, 10); }

// Canonical transfer object handed to downstream consumers (same shape the aggregation hooks always received).
function rowToTransfer(r) {
  const raw = BigInt(r.raw_amount);
  const assetRaw = r.decimals === 6 && r.asset === "USDC" ? raw * 10n ** 12n : raw;
  return { chainId: r.chain_id, txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, from: r.from_addr, to: r.to_addr, asset: r.asset, assetRaw,
    kind: r.kind, blockTimestamp: r.block_timestamp, day: utcDay(r.block_timestamp), provenance: r.provenance };
}

// Selection, computation, writes and the agg_state flip all happen in ONE transaction holding the write lock,
// so two concurrent callers can never aggregate the same row twice (the second one sees agg_state = 1).
async function applyDailyAggregates(store, limit) {
  return store.db.transaction((tx) => applyInTx(store, tx, limit));
}

async function applyInTx(store, tx, limit) {
  const rows = await tx.all(
    `SELECT chain_id, tx_hash, log_index, block_number, from_addr, to_addr, asset, raw_amount, decimals, kind, block_timestamp, provenance
     FROM v2_transfers WHERE agg_state = 0 AND block_timestamp IS NOT NULL ORDER BY block_number, log_index LIMIT ?`,
    [limit]
  );
  if (!rows.length) return [];

  const metrics = new Map();   // day|asset|kind
  const active = new Set();    // day|asset|address
  const groupFlow = new Map(); // group|day|asset
  const groupActive = new Set();
  const walletTs = new Map();  // wallet|asset -> {min,max}
  const finalized = [];

  for (const r of rows) {
    const raw = BigInt(r.raw_amount);
    const assetRaw = r.decimals === 6 && r.asset === "USDC" ? raw * 10n ** 12n : raw;
    const day = utcDay(r.block_timestamp);
    const large = assetRaw >= LARGE[r.asset];
    const t = rowToTransfer(r);
    finalized.push(t);

    const mk = `${day}|${r.asset}|${r.kind}`;
    const m = metrics.get(mk) || { count: 0, volume: 0n, large: 0 };
    m.count += 1; m.volume += assetRaw; if (large) m.large += 1;
    metrics.set(mk, m);

    for (const addr of [r.from_addr, r.to_addr]) {
      if (addr === ZERO) continue;
      active.add(`${day}|${r.asset}|${addr}`);
      const wk = `${addr}|${r.asset}`;
      const w = walletTs.get(wk) || { min: r.block_timestamp, max: r.block_timestamp };
      w.min = Math.min(w.min, r.block_timestamp); w.max = Math.max(w.max, r.block_timestamp);
      walletTs.set(wk, w);
    }

    if (r.kind === "TRANSFER") {
      const fromGroups = store.groupResolver(r.from_addr) || [];
      const toGroups = store.groupResolver(r.to_addr) || [];
      const bump = (group, field, countField) => {
        const k = `${group}|${day}|${r.asset}`;
        const g = groupFlow.get(k) || { inRaw: 0n, outRaw: 0n, inCount: 0, outCount: 0, large: 0, internal: 0 };
        if (field) { g[field] += assetRaw; g[countField] += 1; if (large) g.large += 1; } else g.internal += 1;
        groupFlow.set(k, g);
      };
      for (const g of fromGroups) {
        if (toGroups.includes(g)) { bump(g, null); continue; } // transfer inside one group is not a flow
        bump(g, "outRaw", "outCount"); groupActive.add(`${g}|${day}|${r.to_addr}`); // interacting address = the outside counterparty
      }
      for (const g of toGroups) {
        if (fromGroups.includes(g)) continue;
        bump(g, "inRaw", "inCount"); groupActive.add(`${g}|${day}|${r.from_addr}`);
      }
    }
  }

  {
    for (const [k, m] of metrics) {
      const [day, asset, kind] = k.split("|");
      const cur = await tx.get("SELECT transfer_count, volume_raw, large_count FROM v2_daily_metrics WHERE day=? AND asset=? AND kind=?", [day, asset, kind]);
      if (!cur) await tx.run("INSERT INTO v2_daily_metrics (day, asset, kind, transfer_count, volume_raw, large_count) VALUES (?,?,?,?,?,?)", [day, asset, kind, m.count, m.volume.toString(), m.large]);
      else await tx.run("UPDATE v2_daily_metrics SET transfer_count=?, volume_raw=?, large_count=? WHERE day=? AND asset=? AND kind=?",
        [cur.transfer_count + m.count, addRaw(cur.volume_raw, m.volume), cur.large_count + m.large, day, asset, kind]);
    }
    // A sealed day (its address set was already compacted into a count) cannot take more addresses without corrupting the
    // distinct count, so late data only marks the sealed count as not exact.
    const sealed = new Map(), late = new Map();
    for (const a of active) {
      const [day, asset, address] = a.split("|"), key = `${day}|${asset}`;
      if (!sealed.has(key)) sealed.set(key, Boolean(await tx.get("SELECT 1 x FROM v2_active_seals WHERE day = ? AND asset = ?", [day, asset])));
      if (sealed.get(key)) { late.set(key, (late.get(key) || 0) + 1); continue; }
      await tx.run("INSERT OR IGNORE INTO v2_daily_active (day, asset, address) VALUES (?,?,?)", [day, asset, address]);
    }
    for (const [key, n] of late) { const [day, asset] = key.split("|"); await tx.run("UPDATE v2_active_seals SET exact = 0, late_rows = late_rows + ? WHERE day = ? AND asset = ?", [n, day, asset]); }
    for (const [k, g] of groupFlow) {
      const [group, day, asset] = k.split("|");
      const cur = await tx.get("SELECT * FROM v2_group_daily WHERE group_key=? AND day=? AND asset=?", [group, day, asset]);
      if (!cur) await tx.run("INSERT INTO v2_group_daily (group_key, day, asset, in_raw, out_raw, in_count, out_count, large_count, internal_count) VALUES (?,?,?,?,?,?,?,?,?)",
        [group, day, asset, g.inRaw.toString(), g.outRaw.toString(), g.inCount, g.outCount, g.large, g.internal]);
      else await tx.run("UPDATE v2_group_daily SET in_raw=?, out_raw=?, in_count=?, out_count=?, large_count=?, internal_count=? WHERE group_key=? AND day=? AND asset=?",
        [addRaw(cur.in_raw, g.inRaw), addRaw(cur.out_raw, g.outRaw), cur.in_count + g.inCount, cur.out_count + g.outCount, cur.large_count + g.large, cur.internal_count + g.internal, group, day, asset]);
    }
    const gSealed = new Map(), gLate = new Map();
    for (const a of groupActive) {
      const [group, day, address] = a.split("|"), key = `${group}|${day}`;
      if (!gSealed.has(key)) gSealed.set(key, Boolean(await tx.get("SELECT 1 x FROM v2_group_active_seals WHERE group_key = ? AND day = ?", [group, day])));
      if (gSealed.get(key)) { gLate.set(key, (gLate.get(key) || 0) + 1); continue; }
      await tx.run("INSERT OR IGNORE INTO v2_group_active (group_key, day, address) VALUES (?,?,?)", [group, day, address]);
    }
    for (const [key, n] of gLate) { const i = key.lastIndexOf("|"); await tx.run("UPDATE v2_group_active_seals SET exact = 0, late_rows = late_rows + ? WHERE group_key = ? AND day = ?", [n, key.slice(0, i), key.slice(i + 1)]); }
    for (const [k, w] of walletTs) {
      const [wallet, asset] = k.split("|");
      await tx.run("UPDATE v2_wallet_stats SET first_ts = CASE WHEN first_ts IS NULL OR ? < first_ts THEN ? ELSE first_ts END, last_ts = CASE WHEN last_ts IS NULL OR ? > last_ts THEN ? ELSE last_ts END WHERE wallet=? AND asset=?",
        [w.min, w.min, w.max, w.max, wallet, asset]);
    }
    for (const r of rows) {
      const res = await tx.run("UPDATE v2_transfers SET agg_state = 1 WHERE chain_id=? AND tx_hash=? AND log_index=? AND agg_state = 0", [r.chain_id, r.tx_hash, r.log_index]);
      if (res.changes !== 1) throw new Error(`aggregation integrity: row ${r.tx_hash}:${r.log_index} was not pending (rolled back)`);
    }
    // Same transaction: a row is finalized if and only if every interested consumer has a durable queue entry for it.
    if (store.consumers) for (const t of finalized) await store.consumers.enqueue(tx, t);
  }
  return finalized;
}

module.exports = { applyDailyAggregates, utcDay, rowToTransfer };
