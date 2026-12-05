"use strict";
// Turns measured sample data into labelled estimates, storage projections and a starting configuration.
// Everything computed here from samples is an ESTIMATE; direct observations stay under `measured`.

const { ethers } = require("ethers");
const { SOURCES, SYSTEM_EMITTER, EURC } = require("./log-analysis");

const SCANNER_SET = ["USDC_SYSTEM", "EURC"]; // the de-duplicated set the scanner counts (ERC-20 USDC is a twin stream)
const DAY_SECONDS = 86_400;

// Heuristic limits used only to pick a recommended batch size. They are NOT RPC provider limits.
const REC_MAX_LATENCY_MS = 3_000;
const REC_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const FALLBACK_BATCH = 50;

function sumSet(bySource, field) {
  return SCANNER_SET.reduce((n, k) => n + bySource[k][field], 0);
}

function buildEstimates(bySource, sampledBlocks, blocksPerSecond, logResponseBytes = 0) {
  if (!blocksPerSecond || !sampledBlocks) return null;
  const blocksPerDay = blocksPerSecond * DAY_SECONDS;
  const perDay = (field) => Math.round((sumSet(bySource, field) / sampledBlocks) * blocksPerDay);
  const volume = {};
  for (const k of SCANNER_SET) {
    const src = Object.values(SOURCES).find((s) => s.key === k);
    const raw = bySource[k].transferVolumeRaw;
    const perDayRaw = (raw * BigInt(Math.round(blocksPerDay))) / BigInt(sampledBlocks);
    volume[src.token] = ethers.formatUnits(perDayRaw, src.decimals);
  }
  return {
    blocksPerDay: Math.round(blocksPerDay),
    records: perDay("total"),
    ordinaryTransfers: perDay("transfer"),
    mints: perDay("mint"),
    burns: perDay("burn"),
    ordinaryAtOrAboveThreshold: perDay("ordinaryAtOrAbove"),
    mintBurnAtOrAboveThreshold: perDay("mintBurnAtOrAbove"),
    transferVolumeUnits: volume,
    getLogsResponseBytesPerDay: Math.round((logResponseBytes / sampledBlocks) * blocksPerDay),
  };
}

function projectStorage(storage, estimates, days = [7, 30, 90]) {
  if (!storage || !estimates) return null;
  const bpr = storage.withIndexes.bytesPerRecord;
  const rows = {};
  for (const d of days) {
    rows[d] = {
      allRecords: Math.round(bpr * estimates.records * d),
      thresholdOnly: Math.round(bpr * estimates.ordinaryAtOrAboveThreshold * d),
    };
  }
  return { bytesPerRecordWithIndexes: bpr, bytesPerRecordTableOnly: storage.tableOnly.bytesPerRecord, days: rows };
}

function groupBenchmarks(benchmarks) {
  const bySize = new Map();
  for (const b of benchmarks) {
    if (!bySize.has(b.size)) bySize.set(b.size, []);
    bySize.get(b.size).push(b);
  }
  return bySize;
}

function buildRecommendation({ benchmarks, estimates, blocksPerSecond, limits, nativeVsErc20, lookbackBlocks, safeHeadMargin }) {
  const bySize = groupBenchmarks(benchmarks);
  const failedSizes = [...bySize.entries()].filter(([, v]) => v.some((x) => !x.ok)).map(([s]) => s);
  const smallestFailure = failedSizes.length ? Math.min(...failedSizes) : Infinity;
  const goodSizes = [...bySize.entries()]
    .filter(([size, v]) => size < smallestFailure && v.every((x) => x.ok && x.latencyMs <= REC_MAX_LATENCY_MS && x.bytes <= REC_MAX_RESPONSE_BYTES))
    .map(([s]) => s);
  const measured = goodSizes.length > 0;
  const maxBlocksPerRequest = measured ? Math.max(...goodSizes) : FALLBACK_BATCH;

  const notes = [];
  if (!measured) notes.push(`no benchmark size passed the selection heuristic, so ${FALLBACK_BATCH} is a conservative default, not a measurement`);
  if (failedSizes.length) notes.push(`range sizes with errors during the benchmark: ${failedSizes.sort((a, b) => a - b).join(", ")}`);

  let coverage = null;
  if (estimates) {
    const requestsPerDay = Math.ceil(estimates.blocksPerDay / maxBlocksPerRequest);
    const capacity = Math.floor(DAY_SECONDS * 1000 / limits.minDelayMs);
    coverage = { blocksPerDay: estimates.blocksPerDay, requestsPerDayToCoverEveryBlock: requestsPerDay, requestsPerDayAtMinDelay: capacity, headroomFactor: Number((capacity / requestsPerDay).toFixed(2)) };
    if (requestsPerDay > capacity) notes.push("covering every block would need more requests per day than the minimum delay allows; raise batch size only after measuring it");
  } else {
    notes.push("block rate unknown, so request volume for full coverage could not be estimated");
  }

  let erc20Policy = "not evaluated (no ERC-20 USDC logs in the sample)";
  if (nativeVsErc20 && nativeVsErc20.erc20Total > 0) {
    erc20Policy = nativeVsErc20.unmatchedOther === 0
      ? "ERC-20 USDC logs in the sample all had a native twin, or were zero-value/self transfers: indexing the native system emitter alone is sufficient"
      : "some ERC-20 USDC logs had no native twin: review before dropping the ERC-20 USDC stream";
  }

  return {
    basis: "derived from this run's samples; re-run before relying on it",
    config: {
      chainId: 5042,
      addresses: [SYSTEM_EMITTER, EURC],
      maxBlocksPerRequest,
      maxConcurrentRequests: 1,
      minDelayMs: Math.max(limits.minDelayMs, 2000),
      requestTimeoutMs: limits.timeoutMs,
      stopOnRateLimit: true,
      maxConsecutiveFailures: 3,
      safeHeadMarginBlocks: safeHeadMargin,
      startBlock: `chain head minus a bounded lookback (this run used ${lookbackBlocks}); never block 0`,
      blockTimestamps: "one lookup per distinct block that has transfers, never per transfer",
      recordIdentity: "(chainId, txHash, logIndex)",
      blockRateBlocksPerSecond: blocksPerSecond ? Number(blocksPerSecond.toFixed(3)) : null,
    },
    coverage,
    erc20Policy,
    notes,
  };
}

module.exports = { buildEstimates, projectStorage, buildRecommendation, SCANNER_SET, DAY_SECONDS };
