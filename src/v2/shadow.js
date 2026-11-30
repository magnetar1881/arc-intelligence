"use strict";
// Shadow mode (spec section 8). The adaptive scanner writes ONLY to an isolated database file,
// never to production tables, never to notifications. It runs for a bounded duration and then
// compares itself with what the legacy scanner recorded for the same period.

const fs = require("fs");
const { Store } = require("./store");
const { AdaptiveScanner } = require("./scanner");
const { Db } = require("./sqlite");
const { legacyIso } = require("./legacy");
const { formatUnits } = require("./amounts");

function assertIsolated(shadowPath, productionPath) {
  if (require("path").resolve(shadowPath) === require("path").resolve(productionPath)) {
    throw new Error("shadow database must not be the production database");
  }
}

// Compares adaptive (shadow) whale evidence with legacy whale rows for the shadow coverage window.
async function compareShadowToLegacy({ shadowStore, legacyDbPath, windowStartTs, windowEndTs }) {
  const legacy = await Db.open(legacyDbPath, { readonly: true });
  try {
    const fmt = (ts) => new Date(ts * 1000).toISOString().slice(0, 19).replace("T", " ");
    const lrows = await legacy.all(
      `SELECT txHash, wallet, token, amount, type FROM whales WHERE type IN ('WHALE_OUT','WHALE_IN') AND timestamp >= ? AND timestamp <= ?`,
      [fmt(windowStartTs), fmt(windowEndTs)]);
    const srows = await shadowStore.db.all(
      `SELECT tx_hash, from_addr, to_addr, asset, asset_raw, kind FROM v2_whales WHERE kind='TRANSFER' AND block_timestamp >= ? AND block_timestamp <= ?`,
      [windowStartTs, windowEndTs]);
    const legacyByTx = new Map();
    for (const r of lrows) {
      if (!legacyByTx.has(r.txHash.toLowerCase())) legacyByTx.set(r.txHash.toLowerCase(), []);
      legacyByTx.get(r.txHash.toLowerCase()).push(r);
    }
    const shadowByTx = new Map();
    for (const r of srows) {
      if (!shadowByTx.has(r.tx_hash)) shadowByTx.set(r.tx_hash, []);
      shadowByTx.get(r.tx_hash).push(r);
    }
    let matched = 0, amountMismatch = 0, directionMismatch = 0;
    const missingInShadow = [];
    for (const [tx, rows] of legacyByTx) {
      const srs = shadowByTx.get(tx);
      if (!srs) { missingInShadow.push(tx); continue; }
      matched += 1;
      const out = rows.find((r) => r.type === "WHALE_OUT");
      const inn = rows.find((r) => r.type === "WHALE_IN");
      const exact = srs.some((s) => {
        const units = Number(formatUnits(s.asset_raw, s.asset === "USDC" ? 18 : 6));
        return Math.abs(units - rows[0].amount) <= Math.max(0.01, units * 1e-9);
      });
      if (!exact) amountMismatch += 1;
      const dirOk = srs.some((s) => (!out || s.from_addr === String(out.wallet).toLowerCase()) && (!inn || s.to_addr === String(inn.wallet).toLowerCase()));
      if (!dirOk) directionMismatch += 1;
    }
    const extraInShadow = [...shadowByTx.keys()].filter((t) => !legacyByTx.has(t)).length;
    return {
      window: { start: legacyIso(fmt(windowStartTs)), end: legacyIso(fmt(windowEndTs)) },
      legacyTransactions: legacyByTx.size, adaptiveTransactions: shadowByTx.size, matched,
      missingInAdaptive: missingInShadow.length, missingSample: missingInShadow.slice(0, 5),
      onlyInAdaptive: extraInShadow, amountMismatches: amountMismatch, directionMismatches: directionMismatch,
      note: "The legacy scanner samples one block in 15 and applies a sender cooldown, so adaptive-only transactions are expected. Missing-in-adaptive should be 0.",
    };
  } finally { await legacy.close(); }
}

async function resourceSample(shadowPath) {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  let dbBytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) { try { dbBytes += fs.statSync(shadowPath + suffix).size; } catch (_) { /* not present */ } }
  return { at: Date.now(), rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000), shadowDbBytes: dbBytes };
}

// Runs the shadow scanner for config.shadow.durationMin (or opts.durationMs), then reports.
async function runShadow({ config, rpc, legacyDbPath, productionDbPath, log = console, durationMs = null, sampleEveryMs = 30000 }) {
  assertIsolated(config.shadow.dbPath, productionDbPath || config.db.path);
  const store = await Store.open(config.shadow.dbPath);
  const scanner = new AdaptiveScanner({ rpc, store, config, log });
  const started = Date.now();
  const first = await resourceSample(config.shadow.dbPath);
  const samples = [first];
  const timer = setInterval(async () => { samples.push(await resourceSample(config.shadow.dbPath)); if (samples.length > 200) samples.shift(); }, sampleEveryMs);
  scanner.start();
  const limit = durationMs !== null ? durationMs : config.shadow.durationMin * 60000;
  await new Promise((resolve) => { scanner._shadowStop = resolve; setTimeout(resolve, limit); });
  clearInterval(timer);
  await scanner.stop();
  const last = await resourceSample(config.shadow.dbPath);
  samples.push(last);
  const ended = Date.now();
  const cov = await store.db.get("SELECT MIN(block_timestamp) a, MAX(block_timestamp) b FROM v2_transfers WHERE block_timestamp IS NOT NULL");
  let comparison = null;
  if (legacyDbPath && cov && cov.a) comparison = await compareShadowToLegacy({ shadowStore: store, legacyDbPath, windowStartTs: cov.a, windowEndTs: cov.b });
  const snap = scanner.snapshot();
  const report = {
    startedAt: new Date(started).toISOString(), endedAt: new Date(ended).toISOString(), durationMs: ended - started,
    scanner: { status: snap.status, metrics: snap.metrics, rpc: snap.rpc, batchCap: snap.batchCap, lastError: snap.lastError },
    processingLatencyMs: snap.lastTickMs,
    resources: { rssBytesStart: first.rssBytes, rssBytesEnd: last.rssBytes, shadowDbGrowthBytes: last.shadowDbBytes - first.shadowDbBytes, cpuMsUsedByProcess: (last.cpuUserMs + last.cpuSystemMs) - (first.cpuUserMs + first.cpuSystemMs) },
    comparison,
    productionWrites: 0, // shadow mode has no code path to the production database
  };
  await store.close();
  return report;
}

module.exports = { runShadow, compareShadowToLegacy, resourceSample, assertIsolated };
