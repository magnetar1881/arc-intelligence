"use strict";
// Signal engine v2 (spec section 21). Works on canonical transfers, never on legacy rows.
// A signal states what was OBSERVED. It never claims buying, selling, intent, profit or confirmed conversion.
// Fingerprints make emission idempotent: unchanged evidence never produces a new signal on a later poll.

const crypto = require("crypto");
const { formatUnits, thresholdRaw, ASSET_DECIMALS } = require("./amounts");

const sha = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
const units = (asset, raw) => formatUnits(raw.toString(), ASSET_DECIMALS[asset]);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

class SignalEngine {
  constructor({ store, cfg, log = console, now = Date.now }) { this.store = store; this.cfg = cfg; this.log = log; this.now = now; this.stats = { created: 0, lastError: null }; }
  attach() {
    this.store.consumers.register("signals", {
      interested: (t) => t.kind === "TRANSFER" && t.assetRaw >= this.min(t.asset),
      handle: (rows) => this.onFinalized(rows),
    });
  }

  min(asset) { return thresholdRaw(asset, this.cfg.scanner.whaleThreshold); }

  async emit(d) {
    const r = await this.store.db.run(
      "INSERT OR IGNORE INTO v2_signals (fingerprint, rule, asset, window_min, confidence, score, summary, evidence, baseline, limitations, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      [d.fingerprint, d.rule, d.asset, d.windowMin, d.confidence, d.evidence.length, d.summary, JSON.stringify(d.evidence.slice(0, this.cfg.signals.maxEvidence)), d.baseline ? JSON.stringify(d.baseline) : null, JSON.stringify(d.limitations), this.now()]);
    if (r.changes === 1) this.stats.created += 1;
    return r.changes === 1;
  }

  async onFinalized(rows) {
    try {
      const big = rows.filter((t) => t.kind === "TRANSFER" && t.assetRaw >= this.min(t.asset)).slice(0, 200); // bounded per batch
      for (const t of big) {
        await this.emit(this.largeTransfer(t));
        const fresh = await this.firstSeen(t); if (fresh) await this.emit(fresh);
        const pair = await this.paired(t); if (pair) await this.emit(pair);
      }
      for (const asset of new Set(big.map((t) => t.asset))) {
        const c = await this.concentrated(asset, Math.max(...big.filter((t) => t.asset === asset).map((t) => t.blockTimestamp)));
        if (c) await this.emit(c);
      }
    } catch (e) { this.stats.lastError = e.message; this.log.error(`signals failed: ${e.message}`); throw e; } // the durable consumer retries
  }

  largeTransfer(t) {
    return { fingerprint: `lt:${t.txHash}:${t.logIndex}`, rule: "large_transfer_observed", asset: t.asset, windowMin: 0, confidence: "high",
      summary: `${units(t.asset, t.assetRaw)} ${t.asset} moved from ${short(t.from)} to ${short(t.to)}.`,
      evidence: [{ txHash: t.txHash, logIndex: t.logIndex, from: t.from, to: t.to, amountRaw: t.assetRaw.toString(), blockTimestamp: t.blockTimestamp }],
      limitations: ["A single transfer does not show intent, accumulation, buying or selling.", "The same owner may control both addresses."] };
  }

  async firstSeen(t) {
    const started = Number(await this.store.getMeta("coverage_started_at", "0"));
    if (!started || this.now() / 1000 - started < 24 * 3600) return null; // false-positive control: coverage must be older than 24 hours
    const w = await this.store.db.get("SELECT in_count, out_count FROM v2_wallet_stats WHERE wallet = ? AND asset = ?", [t.to, t.asset]);
    if (!w || w.in_count !== 1 || w.out_count !== 0) return null;
    return { fingerprint: `fs:${t.to}:${t.asset}`, rule: "first_seen_receiver", asset: t.asset, windowMin: 0, confidence: "low",
      summary: `${short(t.to)} received ${units(t.asset, t.assetRaw)} ${t.asset} and has no earlier activity in Lensora's indexed coverage.`,
      evidence: [{ txHash: t.txHash, logIndex: t.logIndex, to: t.to, amountRaw: t.assetRaw.toString() }],
      limitations: ["Not seen in indexed coverage does not mean the wallet is new on Arc or elsewhere.", "Coverage starts at the indexer start block; earlier history is not included."] };
  }

  async concentrated(asset, ts) {
    const win = this.cfg.signals.windowMin;
    const rows = await this.store.db.all("SELECT to_addr, tx_hash, log_index, asset_raw FROM v2_whales WHERE kind = 'TRANSFER' AND asset = ? AND block_timestamp >= ? AND block_timestamp <= ? LIMIT 500", [asset, ts - win * 60, ts]);
    const by = new Map();
    for (const r of rows) { const raw = BigInt(r.asset_raw); const e = by.get(r.to_addr) || { raw: 0n, tx: [] }; e.raw += raw; e.tx.push(r.tx_hash); by.set(r.to_addr, e); }
    if (by.size < 3) return null; // minimum evidence: 3 distinct recipients
    const wallets = [...by.keys()].sort();
    const total = [...by.values()].reduce((s, e) => s + e.raw, 0n);
    return { fingerprint: `ci:${asset}:${sha(wallets.join(","))}`, rule: "concentrated_inflow", asset, windowMin: win, confidence: by.size >= 5 ? "medium" : "low",
      summary: `${by.size} addresses each received at least ${this.cfg.scanner.whaleThreshold.toLocaleString("en-US")} ${asset} in ${win} minutes (${units(asset, total)} ${asset} in total).`,
      evidence: wallets.map((w) => ({ wallet: w, amountRaw: by.get(w).raw.toString(), txHash: by.get(w).tx[0] })),
      baseline: { note: "No baseline comparison is claimed; the signal only reports co-occurrence in the window." },
      limitations: ["Co-occurring transfers are not evidence of coordination.", "Addresses may share an owner; recipients may be exchange or protocol addresses."] };
  }

  async paired(t) {
    const other = t.asset === "USDC" ? "EURC" : "USDC";
    const hour = 3600;
    const row = await this.store.db.get("SELECT tx_hash, log_index, asset_raw, to_addr, from_addr, block_timestamp FROM v2_whales WHERE kind = 'TRANSFER' AND asset = ? AND to_addr = ? AND block_timestamp BETWEEN ? AND ? ORDER BY block_timestamp LIMIT 1", [other, t.from, t.blockTimestamp - hour, t.blockTimestamp + hour]);
    if (!row) return null;
    return { fingerprint: `pc:${t.from}:${row.tx_hash}:${t.asset}` /* one signal per receipt, not per outgoing transfer */, rule: "paired_cross_asset_activity", asset: `${t.asset}/${other}`, windowMin: 60, confidence: "low",
      summary: `${short(t.from)} sent ${units(t.asset, t.assetRaw)} ${t.asset} and received at least ${this.cfg.scanner.whaleThreshold.toLocaleString("en-US")} ${other} within one hour (separate transfers).`,
      evidence: [{ txHash: t.txHash, asset: t.asset, direction: "OUT", wallet: t.from }, { txHash: row.tx_hash, asset: other, direction: "IN", wallet: t.from }],
      limitations: ["These are two separate transfers. Lensora does not confirm a swap or conversion.", "The counterparties and prices are unknown."] };
  }
}

module.exports = { SignalEngine };
