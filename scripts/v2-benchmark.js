#!/usr/bin/env node
"use strict";
// Offline, reproducible benchmark for the Lensora V2 pipeline (spec section 32). No RPC call is ever made.
// Usage: npm run v2:benchmark -- [--events 300000] [--burst 5] [--batch-blocks 50] [--api-requests 200] [--out benchmark-report.json]
// The 300,000 events/day density is an ILLUSTRATIVE assumption, not a measured Arc volume.

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");
const { performance } = require("perf_hooks");
const { Store } = require("../src/v2/store");
const T = require("../src/v2/transfer-core");
const { loadConfig } = require("../src/v2/config");
const { createApiRouter } = require("../src/v2/api");
const { whaleFeed } = require("../src/v2/queries-whales");
const { walletProfile } = require("../src/v2/queries-wallets");
const { dailyFlows } = require("../src/v2/queries-flows");
const { generateLogs, address } = require("./lib/bench-gen");

const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const BLOCKS = Number(arg("blocks", 170526)), EVENTS = Number(arg("events", 300000)), BURST = Number(arg("burst", 5)), BATCH = Number(arg("batch-blocks", 50)), API_N = Number(arg("api-requests", 200));
if (![BLOCKS, EVENTS, BURST, BATCH, API_N].every((n) => Number.isFinite(n) && n > 0)) { console.error("benchmark failed: every numeric argument must be a positive number"); process.exit(1); }
const BLOCKS_PER_DAY = 170526; // measured on Arc mainnet by the RPC diagnostics (about 1.97 blocks/s)
const TS0 = 1790000000;

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Number(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))].toFixed(2)); };
const lat = (a) => ({ n: a.length, p50Ms: pct(a, 50), p95Ms: pct(a, 95), p99Ms: pct(a, 99), maxMs: pct(a, 100) });

function sampler(dbFile) {
  const s = { rssMax: 0, heapMax: 0, walMax: 0, dbMax: 0 }; const t0 = process.cpuUsage(), w0 = performance.now();
  const size = (p) => { try { return fs.statSync(p).size; } catch (_) { return 0; } };
  const tick = () => { const m = process.memoryUsage(); s.rssMax = Math.max(s.rssMax, m.rss); s.heapMax = Math.max(s.heapMax, m.heapUsed);
    if (dbFile) { s.walMax = Math.max(s.walMax, size(dbFile + "-wal")); s.dbMax = Math.max(s.dbMax, size(dbFile)); } };
  const iv = setInterval(tick, 100); tick();
  return { stop() { clearInterval(iv); tick(); const c = process.cpuUsage(t0), wall = performance.now() - w0; return { wallSec: Number((wall / 1000).toFixed(2)), cpuSec: Number(((c.user + c.system) / 1e6).toFixed(2)), cpuCoreFraction: Number(((c.user + c.system) / 1000 / wall).toFixed(3)), peakRssMB: Math.round(s.rssMax / 1048576), peakHeapMB: Math.round(s.heapMax / 1048576), peakWalBytes: s.walMax, peakDbFileBytes: s.dbMax }; } };
}

async function ingest(store, { startBlock, blocks, perBlock, seed }) {
  const m = { logs: 0, canonical: 0, parseMs: 0, commitMs: 0, aggMs: 0, batches: 0, commitBatchMs: [] };
  for (let off = 0; off < blocks; off += BATCH) {
    const n = Math.min(BATCH, blocks - off), from = startBlock + off;
    const logs = generateLogs({ startBlock: from, blocks: n, eventsPerBlock: perBlock, seed: seed + off });
    let t = performance.now();
    const parsed = []; for (const l of logs) { const p = T.parseLog(l); if (p.ok) parsed.push(p.record); }
    const { transfers } = T.canonicalize(parsed);
    m.parseMs += performance.now() - t; m.logs += logs.length; m.canonical += transfers.length;
    t = performance.now(); await store.commitRange({ start: from, end: from + n - 1, transfers }); const d = performance.now() - t; m.commitMs += d; m.commitBatchMs.push(d); m.batches += 1;
    t = performance.now();
    await store.setBlockTimestamps(new Map(Array.from({ length: n }, (_, i) => [from + i, TS0 + Math.floor((from + i) / 1.974)])));
    await store.applyAggregates(100000);
    m.aggMs += performance.now() - t;
  }
  return m;
}

function sizes(file) { const f = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0); return { dbBytes: f(file), walBytes: f(file + "-wal") }; }

async function timeFn(n, fn) { const out = []; for (let i = 0; i < n; i++) { const t = performance.now(); await fn(i); out.push(performance.now() - t); } return out; }

async function apiLatency(store, cfg, hotWallet) {
  const runtime = { config: cfg, mode: "adaptive", store, scanner: { snapshot: () => ({ status: "healthy", head: 1e9, lastSuccessAt: Date.now(), failStreak: 0 }) }, readStore: async () => store, snapshot: async () => ({}) };
  const app = express(); const router = createApiRouter({ runtime }); app.use("/api/v2", router);
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v2`;
  const res = {};
  const paths = { "/whales?limit=25": "whales", [`/wallets/${hotWallet}`]: "wallet_hot", "/flows/daily?days=7": "flows_daily", "/coverage": "coverage" };
  for (const [p, name] of Object.entries(paths)) {
    router.cache.invalidate("");
    const cold = await timeFn(Math.max(5, Math.floor(API_N / 20)), async () => { router.cache.invalidate(""); const r = await fetch(base + p); await r.arrayBuffer(); });
    const warm = await timeFn(API_N, async () => { const r = await fetch(base + p); await r.arrayBuffer(); });
    const t0 = performance.now(); await Promise.all(Array.from({ length: 8 }, async () => { for (let i = 0; i < API_N / 8; i++) { const r = await fetch(base + p); await r.arrayBuffer(); } }));
    res[name] = { uncached: lat(cold), cached: lat(warm), concurrent8: { requests: API_N, throughputPerSec: Math.round(API_N / ((performance.now() - t0) / 1000)) } };
  }
  await new Promise((r) => server.close(r)); await router.close();
  return res;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-bench-"));
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ } };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { cleanup(); process.exit(130); });
  const file = path.join(dir, "bench.db");
  try {
    const cfg = loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", V2_DB_PATH: file, API_RATE_LIMIT_PER_MIN: "100000" });
    const store = await Store.open(file, { whaleThresholdUnits: 100000 });
    const blocks = BLOCKS, perBlock = EVENTS / blocks, scaled = blocks !== BLOCKS_PER_DAY, burstBlocks = Math.min(2000, Math.max(50, Math.floor(blocks / 10)));
    const report = { generatedAt: new Date().toISOString(), environment: { node: process.version, platform: `${os.platform()} ${os.arch()}`, cpu: `${os.cpus()[0] && os.cpus()[0].model} x${os.cpus().length}`, totalMemMB: Math.round(os.totalmem() / 1048576), note: "Measured in the development sandbox, not on the production VPS." },
      assumptions: { eventsPerDay: EVENTS, blocksPerDay: BLOCKS_PER_DAY, simulatedBlocks: blocks, scaledDownSmokeRun: scaled, eventsPerBlock: Number(perBlock.toFixed(3)), batchBlocks: BATCH, walletPool: 60000, whaleShare: 0.004, eurcShare: 0.1, erc20TwinShare: 0.3, note: "Illustrative density, not a verified Arc volume. Heavy testing uses offline replay; no RPC is called." } };

    const s1 = sampler(file); const base = await ingest(store, { startBlock: 1, blocks, perBlock, seed: 7 }); const r1 = s1.stop();
    await store.db.run("PRAGMA wal_checkpoint(TRUNCATE)"); // measure the database file, not un-checkpointed WAL
    const dbAfterDay = sizes(file);
    const rows = (await store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n;
    report.baseline = { scenario: "one illustrative day", resource: r1, logsGenerated: base.logs, canonicalTransfers: base.canonical, rowsStored: rows,
      scannerPathLogsPerSec: Math.round(base.logs / (base.parseMs / 1000)), insertRowsPerSec: Math.round(rows / (base.commitMs / 1000)), aggregateRowsPerSec: Math.round(rows / (base.aggMs / 1000)),
      commitBatchLatency: lat(base.commitBatchMs), requiredRealtimeEventsPerSec: Number((EVENTS / 86400).toFixed(2)),
      endToEndRowsPerSec: Math.round(rows / ((base.parseMs + base.commitMs + base.aggMs) / 1000)),
      estimatedCpuCoreFractionAtRealtimeRate: Number(((EVENTS / 86400) / (rows / ((base.parseMs + base.commitMs + base.aggMs) / 1000))).toPrecision(3)),
      estimateNote: "Extrapolation, not a measurement: the run above is CPU-bound at full speed (cpuCoreFraction near 1). Assuming cost scales linearly with row rate, the real-time rate would need roughly this fraction of one core for ingestion alone; it excludes the scanner RPC wait, the API, and Sentinel.", headroomFactor: Number(((rows / ((base.parseMs + base.commitMs + base.aggMs) / 1000)) / (EVENTS / 86400)).toFixed(1)) };
    report.database = { ...dbAfterDay, totalBytesPerStoredRow: Math.round((dbAfterDay.dbBytes + dbAfterDay.walBytes) / rows), note: "total covers every V2 table (aggregates, wallet stats, active-address sets) divided by stored transfers" };
    try { report.database.perObject = (await store.db.all("SELECT name, SUM(pgsize) bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 12")).map((r) => ({ name: r.name, bytes: r.bytes }));
      const raw = await store.db.get("SELECT SUM(pgsize) b FROM dbstat WHERE name = 'v2_transfers' OR name LIKE 'v2_idx_t_%' OR name LIKE 'sqlite_autoindex_v2_transfers%'");
      report.database.rawTransferBytesPerRow = Math.round(raw.b / rows); report.database.rawTransferTableAndIndexBytes = raw.b; } catch (_) { report.database.perObject = null; report.database.perObjectNote = "dbstat is not compiled into this SQLite build"; }

    const s2 = sampler(file); const burst = await ingest(store, { startBlock: blocks + 1, blocks: burstBlocks, perBlock: perBlock * BURST, seed: 99 }); const r2 = s2.stop();
    const burstRows = burst.canonical;
    report.burst = { scenario: `${BURST}x density for ${burstBlocks} blocks (about ${Math.round(burstBlocks / 1.974)} s of chain time)`, resource: r2, canonicalTransfers: burstRows, sustainedRowsPerSec: Math.round(burstRows / ((burst.parseMs + burst.commitMs + burst.aggMs) / 1000)), requiredRealtimeEventsPerSec: Number(((EVENTS * BURST) / 86400).toFixed(2)), commitBatchLatency: lat(burst.commitBatchMs) };

    const hot = address(0), cold = address(59000);
    report.queries = {
      whaleFeed25: lat(await timeFn(100, () => whaleFeed(store, { limit: 25, cursor: null, asset: null, direction: null, includeMintBurn: false, wallet: null }))),
      walletProfileHot: lat(await timeFn(50, () => walletProfile(store, hot))), walletProfileCold: lat(await timeFn(50, () => walletProfile(store, cold))), dailyFlows14: lat(await timeFn(100, () => dailyFlows(store, { days: 14 }))),
    };
    report.api = await apiLatency(store, cfg, hot);
    const finalRows = (await store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n;
    let steady = null;
    if (report.database.perObject) {
      const by = Object.fromEntries(report.database.perObject.map((o) => [o.name, o.bytes]));
      const activePerDay = by.v2_daily_active || 0, whalesPerDay = (by.v2_whales || 0) + (by.v2_idx_w_from || 0) + (by.v2_idx_w_to || 0) + (by.v2_idx_w_block || 0), walletStats = by.v2_wallet_stats || 0;
      steady = { basis: "per-object bytes measured after one illustrative day; daily_active is kept 35 days, whale rows long term, wallet_stats grows with distinct wallets (bounded here by the synthetic pool)",
        rawSevenDayGB: Number((report.database.rawTransferBytesPerRow * EVENTS * 7 / 1e9).toFixed(2)), dailyActive35DayGB: Number((activePerDay * 35 / 1e9).toFixed(2)),
        whalesPerYearGB: Number((whalesPerDay * 365 / 1e9).toFixed(2)), walletStatsAtSyntheticPoolGB: Number((walletStats / 1e9).toFixed(3)),
        steadyStateTotalGB: Number(((report.database.rawTransferBytesPerRow * EVENTS * 7 + activePerDay * 35 + walletStats) / 1e9).toFixed(2)),
        note: "Excludes legacy tables, protocol/group aggregates, signals, alerts and usage rows, which were not exercised here. Compare with the 5 GiB growth budget; real wallet cardinality is unknown." };
    }
    report.projections = { basis: "measured raw-transfer bytes per row (table plus indexes) scaled to the assumed daily density; raw rows are kept 7 days by default", rawSevenDayGB: Number((((report.database.rawTransferBytesPerRow || report.database.totalBytesPerStoredRow) * EVENTS * 7) / 1e9).toFixed(2)), steadyState: steady, note: "Aggregates and whale rows grow far slower than raw rows. Retention never runs VACUUM; free space is not returned to the OS until the operator vacuums.", finalRows };
    report.limitations = ["Single process on a development sandbox; the production VPS (2 vCPU, 3.7 GiB) was not measured, so no VPS target is claimed as met.", "SQLite writes are serialized; the figures include JSON/log parsing in the same process.", "The synthetic address distribution is an assumption."];
    await store.close();
    const out = arg("out", path.join(__dirname, "../benchmark-report.json"));
    fs.writeFileSync(out, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ baseline: report.baseline, burst: report.burst, database: report.database, queries: report.queries, api: report.api, projections: report.projections }, null, 2));
    console.log(`report written to ${path.relative(process.cwd(), out)}`);
  } finally { cleanup(); }
}

main().catch((e) => { console.error("benchmark failed:", e.message); process.exit(1); });
