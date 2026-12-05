#!/usr/bin/env node
"use strict";
// Read-only RPC diagnostics and scanner capacity analysis for Arc mainnet (chain ID 5042).
// Run explicitly:  npm run rpc:diagnostics   (see --help). Never started by the app, never scheduled.
//
// It does NOT touch the production scanner, the production database, or any wallet/signing path.
// It reads RPC_URL from the environment and never prints it.

const path = require("path");
const { createRpcClient, RpcError, StoppedError, HARD_CAPS } = require("./lib/rpc-client");
const L = require("./lib/log-analysis");
const { planWindows, DEFAULT_BENCH_SIZES } = require("./lib/plan");
const { measureStorage } = require("./lib/storage-estimate");
const { buildEstimates, projectStorage, buildRecommendation, SCANNER_SET } = require("./lib/summary");
const { renderReport, describeEndpoint } = require("./lib/report");

const DEFAULT_CONFIG = Object.freeze({
  expectedChainId: L.CHAIN_ID,
  windows: 8, windowSize: 500, lookback: 400_000, rateSpan: 3_000, margin: 20,
  threshold: 100_000, delayMs: 2_000, maxRequests: 60, maxSeconds: 180, timeoutMs: 10_000,
  maxResponseMb: 8, storageRecords: 5_000, storage: true, json: false, out: null, plan: false, help: false,
});

const USAGE = `Usage: npm run rpc:diagnostics -- [options]
  --windows N          historical sample windows (default ${DEFAULT_CONFIG.windows})
  --window-size N      blocks per sample window, max ${HARD_CAPS.maxBlockRange} (default ${DEFAULT_CONFIG.windowSize})
  --lookback N         blocks of history to spread windows over (default ${DEFAULT_CONFIG.lookback})
  --delay-ms N         minimum delay between requests (default ${DEFAULT_CONFIG.delayMs}, floor ${HARD_CAPS.minDelayMsFloor})
  --max-requests N     request budget (default ${DEFAULT_CONFIG.maxRequests}, cap ${HARD_CAPS.maxRequests})
  --max-seconds N      runtime budget in seconds (default ${DEFAULT_CONFIG.maxSeconds}, cap ${HARD_CAPS.maxRuntimeMs / 1000})
  --timeout-ms N       per-request timeout (default ${DEFAULT_CONFIG.timeoutMs})
  --margin N           stay N blocks behind the head (default ${DEFAULT_CONFIG.margin})
  --threshold N        whale threshold in whole units, report only (default ${DEFAULT_CONFIG.threshold})
  --storage-records N  records in the temporary SQLite test (default ${DEFAULT_CONFIG.storageRecords})
  --no-storage         skip the temporary SQLite measurement
  --plan               print the request plan and exit without any RPC call
  --json               print a JSON summary instead of the text report
  --out FILE           also write the JSON summary to FILE (do not commit it)
RPC_URL is read from the environment (.env). It is never printed.`;

function parseArgs(argv, env = process.env) {
  const cfg = { ...DEFAULT_CONFIG, url: env.RPC_URL || "" };
  const num = (name, v, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); i += 1; return argv[i]; };
    switch (a) {
      case "--windows": cfg.windows = num(a, next(), 0, 100); break;
      case "--window-size": cfg.windowSize = num(a, next(), 1, HARD_CAPS.maxBlockRange); break;
      case "--lookback": cfg.lookback = num(a, next(), 1000, 50_000_000); break;
      case "--delay-ms": cfg.delayMs = num(a, next(), HARD_CAPS.minDelayMsFloor, 60_000); break;
      case "--max-requests": cfg.maxRequests = num(a, next(), 1, HARD_CAPS.maxRequests); break;
      case "--max-seconds": cfg.maxSeconds = num(a, next(), 5, HARD_CAPS.maxRuntimeMs / 1000); break;
      case "--timeout-ms": cfg.timeoutMs = num(a, next(), 500, 60_000); break;
      case "--margin": cfg.margin = num(a, next(), 0, 10_000); break;
      case "--threshold": cfg.threshold = num(a, next(), 1, 1_000_000_000_000); break;
      case "--storage-records": cfg.storageRecords = num(a, next(), 100, 50_000); break;
      case "--rate-span": cfg.rateSpan = num(a, next(), 100, 100_000); break;
      case "--max-response-mb": cfg.maxResponseMb = num(a, next(), 1, 32); break;
      case "--out": cfg.out = next(); break;
      case "--no-storage": cfg.storage = false; break;
      case "--json": cfg.json = true; break;
      case "--plan": cfg.plan = true; break;
      case "--help": case "-h": cfg.help = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return cfg;
}

const hex = (n) => "0x" + n.toString(16);
const toInt = (h) => Number(BigInt(h));
const FIXED_REQUESTS = 4; // eth_chainId, eth_blockNumber, two block headers for the block rate

function planFor(cfg, safeHead) {
  return planWindows({
    safeHead, lookback: cfg.lookback, benchSizes: DEFAULT_BENCH_SIZES, sampleWindows: cfg.windows,
    windowSize: cfg.windowSize, maxWindows: Math.max(0, Math.min(cfg.maxRequests, HARD_CAPS.maxRequests) - FIXED_REQUESTS),
  });
}

async function runDiagnostics(cfg, deps = {}) {
  const projectRoot = deps.projectRoot || path.resolve(__dirname, "..");
  const client = deps.client || createRpcClient({
    url: cfg.url, fetchImpl: deps.fetchImpl, now: deps.now, sleep: deps.sleep,
    timeoutMs: cfg.timeoutMs, minDelayMs: cfg.delayMs, maxRequests: cfg.maxRequests,
    maxRuntimeMs: cfg.maxSeconds * 1000, maxResponseBytes: cfg.maxResponseMb * 1024 * 1024,
  });
  const limits = client.limits();
  const thresholdUnits = BigInt(cfg.threshold);

  const summary = {
    generatedAt: new Date().toISOString(),
    network: { expectedChainId: cfg.expectedChainId, chainId: null, endpoint: describeEndpoint(cfg.url) },
    fatal: null, stoppedReason: null, limits, thresholdUnits: cfg.threshold,
    chain: null, plan: null, windows: [], benchmarks: [],
    quality: { rawLogs: 0, malformed: 0, malformedReasons: {}, duplicates: 0 },
    bySource: null, nativeVsErc20: null, perWindowRecordsPerBlock: null,
    sampledBlocks: 0, windowsOk: 0, windowsFailed: 0,
    estimates: null, storage: null, storageProjection: null, recommendation: null,
  };

  const acc = L.emptyAnalysis();
  const seen = new Set();
  const cmp = { systemTotal: 0, erc20Total: 0, erc20MatchedToSystem: 0, erc20Unmatched: 0, unmatchedZeroValue: 0, unmatchedSelfTransfer: 0, unmatchedOther: 0, systemWithErc20Twin: 0, systemWithoutErc20Twin: 0 };
  const reservoir = [];
  const rates = [];
  let blocksPerSecond = null;
  let logResponseBytes = 0;

  try {
    const cid = await client.call("eth_chainId", []);
    summary.network.chainId = toInt(cid.result);
    if (summary.network.chainId !== cfg.expectedChainId) {
      summary.fatal = { kind: "wrong_chain", message: `RPC reports chain ID ${summary.network.chainId}, expected ${cfg.expectedChainId}. Nothing else was requested.` };
      return finalize();
    }
    const head = toInt((await client.call("eth_blockNumber", [])).result);
    const safeHead = head - cfg.margin;
    summary.chain = { head, safeHead, margin: cfg.margin, rate: null };

    const span = Math.min(cfg.rateSpan, safeHead - 1);
    const newer = (await client.call("eth_getBlockByNumber", [hex(safeHead), false])).result;
    const older = (await client.call("eth_getBlockByNumber", [hex(safeHead - span), false])).result;
    const dt = newer && older ? toInt(newer.timestamp) - toInt(older.timestamp) : 0;
    if (dt > 0) {
      blocksPerSecond = span / dt;
      summary.chain.rate = { blocksPerSecond, spanBlocks: span, spanSeconds: dt };
    }

    const plan = planFor(cfg, safeHead);
    summary.plan = { lookbackBlocks: plan.lookbackUsed, windows: plan.windows.length, notes: plan.notes };

    for (const w of plan.windows) {
      if (client.stopped()) break;
      const entry = { kind: w.kind, size: w.size, ok: false };
      try {
        const r = await client.call("eth_getLogs", [{
          fromBlock: hex(w.fromBlock), toBlock: hex(w.toBlock),
          address: [L.SYSTEM_EMITTER, L.USDC_ERC20, L.EURC], topics: [L.TRANSFER_TOPIC],
        }]);
        if (!Array.isArray(r.result)) throw new RpcError("bad_json", "getLogs result was not an array");
        const sink = [];
        L.analyzeLogs(r.result, acc, seen, { chainId: cfg.expectedChainId, thresholdUnits, sink });
        const c = L.compareNativeVsErc20(sink);
        for (const k of Object.keys(cmp)) cmp[k] += c[k];
        for (const rec of sink) if (rec.source !== "USDC_ERC20" && reservoir.length < cfg.storageRecords) reservoir.push(rec);
        const scannerRecords = sink.filter((x) => x.source !== "USDC_ERC20").length;
        Object.assign(entry, { ok: true, latencyMs: r.latencyMs, bytes: r.bytes, rawLogs: r.result.length, records: scannerRecords });
        logResponseBytes += r.bytes;
        summary.sampledBlocks += w.size;
        summary.windowsOk += 1;
        if (w.kind === "sample") rates.push(scannerRecords / w.size);
      } catch (e) {
        entry.error = e && e.kind ? e.kind : "error";
        summary.windowsFailed += 1;
        if (e instanceof StoppedError) { summary.windows.push(entry); break; }
      }
      summary.windows.push(entry);
      if (w.kind === "bench") summary.benchmarks.push(entry);
    }
  } catch (e) {
    if (!(e instanceof StoppedError)) {
      summary.fatal = { kind: e && e.kind ? e.kind : "error", message: client.redact(e && e.message ? e.message : String(e)) };
    }
  }
  return finalize();

  async function finalize() {
    const st = client.stats();
    summary.requests = {
      total: st.requests, ok: st.ok, failed: st.failed, errorsByKind: st.errorsByKind,
      latency: L.describeNumbers(st.latencies), responseBytes: st.responseBytes,
    };
    summary.stoppedReason = client.stopped();
    summary.quality = { rawLogs: acc.rawLogs, malformed: acc.malformed, malformedReasons: acc.malformedReasons, duplicates: acc.duplicates };
    summary.bySource = acc.bySource;
    summary.nativeVsErc20 = cmp;
    summary.perWindowRecordsPerBlock = L.describeNumbers(rates);
    summary.logResponse = { bytes: logResponseBytes, perLogBytes: acc.rawLogs ? logResponseBytes / acc.rawLogs : null };
    summary.estimates = buildEstimates(acc.bySource, summary.sampledBlocks, blocksPerSecond, logResponseBytes);

    if (cfg.storage && summary.network.chainId === cfg.expectedChainId) {
      try {
        summary.storage = await measureStorage({ realRecords: reservoir, targetRecords: cfg.storageRecords, chainId: cfg.expectedChainId, projectRoot });
        summary.storageProjection = projectStorage(summary.storage, summary.estimates);
      } catch (e) {
        summary.storage = { error: client.redact(e.message) };
      }
    }
    if (!summary.fatal) {
      summary.recommendation = buildRecommendation({
        benchmarks: summary.benchmarks, estimates: summary.estimates, blocksPerSecond, limits,
        nativeVsErc20: cmp, lookbackBlocks: summary.plan ? summary.plan.lookbackBlocks : cfg.lookback, safeHeadMargin: cfg.margin,
      });
    }
    return summary;
  }
}

function jsonSafe(summary) {
  const bySource = {};
  for (const [k, v] of Object.entries(summary.bySource || {})) {
    const { transferVolumeRaw, ...rest } = v;
    bySource[k] = rest;
  }
  return { ...summary, bySource };
}

async function main(argv = process.argv.slice(2)) {
  let cfg;
  try { cfg = parseArgs(argv); } catch (e) { console.error(`error: ${e.message}\n\n${USAGE}`); return 2; }
  if (cfg.help) { console.log(USAGE); return 0; }
  if (cfg.plan) {
    const fake = planFor(cfg, Math.max(cfg.lookback * 2, 1_000_000));
    console.log(`Plan (no RPC calls made): ${FIXED_REQUESTS} fixed requests + ${fake.windows.length} getLogs windows, ` +
      `min delay ${cfg.delayMs} ms, budget ${cfg.maxRequests} requests / ${cfg.maxSeconds} s.`);
    for (const w of fake.windows) console.log(`  ${w.kind.padEnd(6)} ${String(w.size).padStart(3)} blocks`);
    for (const n of fake.notes) console.log(`  note: ${n}`);
    return 0;
  }
  require("dotenv").config({ quiet: true });
  cfg.url = cfg.url || process.env.RPC_URL || "";
  if (!cfg.url) { console.error("error: RPC_URL is not set (put it in .env)."); return 2; }
  if (cfg.delayMs < 2000) console.error("warning: delay below the 2000 ms default; keep this low-impact on shared infrastructure.");

  const summary = await runDiagnostics(cfg);
  const safe = jsonSafe(summary);
  if (cfg.out) require("fs").writeFileSync(path.resolve(cfg.out), JSON.stringify(safe, null, 2));
  console.log(cfg.json ? JSON.stringify(safe, null, 2) : renderReport(summary));
  if (summary.fatal) return 1;
  return summary.stoppedReason && summary.stoppedReason !== "request_budget" ? 3 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error("unexpected error:", String(e && e.message).replace(/https?:\/\/\S+/g, "[url]")); process.exit(1); });
}

module.exports = { parseArgs, runDiagnostics, planFor, jsonSafe, main, DEFAULT_CONFIG, FIXED_REQUESTS };
