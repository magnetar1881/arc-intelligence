"use strict";
// Plain-text report. Aggregate numbers only: no wallet addresses, no transaction hashes, no RPC URL.

const { SOURCES, SYSTEM_EMITTER, USDC_ERC20, EURC } = require("./log-analysis");

const PUBLIC_HOSTS = new Set([
  "rpc.mainnet.arc.io", "rpc.blockdaemon.mainnet.arc.io", "rpc.drpc.mainnet.arc.io", "rpc.quicknode.mainnet.arc.io",
]);

// Only well-known public hosts (without path/query/credentials) are named; anything else is hidden.
function describeEndpoint(url) {
  try {
    const u = new URL(url);
    const plain = u.pathname === "/" && !u.search && !u.username && !u.password;
    return plain && PUBLIC_HOSTS.has(u.hostname) ? `public endpoint (${u.hostname})` : "custom endpoint (host hidden)";
  } catch (_) {
    return "unparseable endpoint (hidden)";
  }
}

const int = (n) => (n === null || n === undefined ? "n/a" : Math.round(n).toLocaleString("en-US"));
const ms = (n) => (n === null || n === undefined ? "n/a" : `${n.toFixed(0)} ms`);
function bytes(n) {
  if (n === null || n === undefined) return "n/a";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${u[i]}`;
}
const row = (cells, widths) => cells.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd();

const SOURCE_ORDER = ["USDC_SYSTEM", "USDC_ERC20", "EURC"];
const labelOf = (key) => Object.values(SOURCES).find((s) => s.key === key).label;

function renderReport(s) {
  const out = [];
  const h = (t) => out.push("", `== ${t} ==`);
  out.push("Lensora RPC diagnostics (read-only, nothing was written to production)");
  out.push(`Generated: ${s.generatedAt}`);

  h("Network");
  out.push(`Expected chain ID: ${s.network.expectedChainId} (Arc mainnet)`);
  out.push(`Reported chain ID: ${s.network.chainId === null ? "n/a" : s.network.chainId}`);
  out.push(`Endpoint: ${s.network.endpoint}`);
  if (s.fatal) out.push(`STOPPED: ${s.fatal.kind}: ${s.fatal.message}`);

  if (s.requests) {
    h("Requests (measured)");
    const r = s.requests;
    out.push(`Total: ${r.total}   successful: ${r.ok}   failed: ${r.failed}   budget: ${s.limits.maxRequests}`);
    out.push(`Latency  min ${ms(r.latency.min)}   median ${ms(r.latency.median)}   max ${ms(r.latency.max)}   (${r.latency.count} samples)`);
    out.push(`Response bytes received: ${bytes(r.responseBytes)}${s.logResponse && s.logResponse.perLogBytes ? ` (about ${Math.round(s.logResponse.perLogBytes)} bytes per log)` : ""}   min delay: ${s.limits.minDelayMs} ms   timeout: ${s.limits.timeoutMs} ms`);
    if (Object.keys(r.errorsByKind).length) out.push(`Errors by kind: ${JSON.stringify(r.errorsByKind)}`);
    if (s.stoppedReason) out.push(`Run stopped early: ${s.stoppedReason}`);
  }

  if (s.chain) {
    h("Chain and sampling (measured)");
    out.push(`Head block: ${int(s.chain.head)}   safe head (head - ${s.chain.margin}): ${int(s.chain.safeHead)}`);
    out.push(s.chain.rate
      ? `Block production: ${s.chain.rate.blocksPerSecond.toFixed(3)} blocks/s over ${int(s.chain.rate.spanBlocks)} blocks (${s.chain.rate.spanSeconds} s)`
      : "Block production: could not be measured (timestamps identical over the span)");
    out.push(`Sampled blocks: ${int(s.sampledBlocks)} in ${s.windowsOk} windows (${s.windowsFailed} failed), spread over ${int(s.plan && s.plan.lookbackBlocks)} blocks of history`);
    for (const n of (s.plan && s.plan.notes) || []) out.push(`  note: ${n}`);
  }

  if (s.benchmarks.length) {
    h("getLogs benchmark by range size (measured, one request each)");
    const w = [8, 6, 12, 12, 10];
    out.push(row(["blocks", "ok", "latency", "response", "raw logs"], w));
    for (const b of [...s.benchmarks].sort((a, c) => a.size - c.size)) {
      out.push(row([b.size, b.ok ? "yes" : `no (${b.error})`, ok(b) ? ms(b.latencyMs) : "-", ok(b) ? bytes(b.bytes) : "-", ok(b) ? int(b.rawLogs) : "-"], w));
    }
  }

  if (s.bySource) {
    h(`Logs in sampled blocks (measured; threshold ${int(s.thresholdUnits)} units)`);
    const w = [30, 8, 9, 6, 6, 11, 10, 11, 6, 6];
    out.push(row(["source", "total", "ordinary", "mint", "burn", "ord >= thr", "ord < thr", "mint/burn>=", "zero", "self"], w));
    for (const k of SOURCE_ORDER) {
      const x = s.bySource[k];
      out.push(row([labelOf(k), int(x.total), int(x.transfer), int(x.mint), int(x.burn), int(x.ordinaryAtOrAbove), int(x.ordinaryBelow), int(x.mintBurnAtOrAbove), int(x.zeroValue), int(x.selfTransfer)], w));
    }
    out.push(`Emitters: native ${SYSTEM_EMITTER}, ERC-20 USDC ${USDC_ERC20}, EURC ${EURC}`);
    out.push("USDC is counted from the native system emitter; the ERC-20 USDC row is shown for comparison only.");
    out.push("'ord' = ordinary transfers (mint and burn excluded, like the whale feed). zero / self = zero-value and self transfers.");
  }

  if (s.quality) {
    h("Data quality (measured)");
    out.push(`Raw logs: ${int(s.quality.rawLogs)}   malformed: ${int(s.quality.malformed)}   duplicate event identities: ${int(s.quality.duplicates)}`);
    if (s.quality.malformed) out.push(`Malformed by reason: ${JSON.stringify(s.quality.malformedReasons)}`);
  }

  if (s.nativeVsErc20) {
    const c = s.nativeVsErc20;
    h("Native USDC vs ERC-20 USDC (measured, matched by tx, from, to, value x 10^12)");
    out.push(`Native system logs: ${int(c.systemTotal)}   with an ERC-20 twin: ${int(c.systemWithErc20Twin)}   native-only: ${int(c.systemWithoutErc20Twin)}`);
    out.push(`ERC-20 logs: ${int(c.erc20Total)}   matched to a native log: ${int(c.erc20MatchedToSystem)}   unmatched: ${int(c.erc20Unmatched)}`);
    out.push(`Unmatched ERC-20 logs: zero-value ${int(c.unmatchedZeroValue)}, self-transfer ${int(c.unmatchedSelfTransfer)}, other ${int(c.unmatchedOther)}`);
  }

  h("ESTIMATES (extrapolated from the sample, not measured)");
  if (s.estimates) {
    const e = s.estimates;
    out.push(`Blocks per day: ${int(e.blocksPerDay)}`);
    out.push(`Records per day (native USDC + EURC logs): ${int(e.records)}   ordinary transfers: ${int(e.ordinaryTransfers)}   mint: ${int(e.mints)}   burn: ${int(e.burns)}`);
    out.push(`Ordinary transfers at or above threshold per day: ${int(e.ordinaryAtOrAboveThreshold)}   (mint/burn at or above: ${int(e.mintBurnAtOrAboveThreshold)}, excluded like the whale feed)`);
    out.push(`eth_getLogs response bandwidth to read every block: about ${bytes(e.getLogsResponseBytesPerDay)} per day`);
    out.push(`Ordinary transfer volume per day (units): ${Object.entries(e.transferVolumeUnits).map(([t, v]) => `${t} ${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`).join(", ")}`);
    const d = s.perWindowRecordsPerBlock;
    if (d && d.count) out.push(`Variation between sample windows (records per block): min ${d.min.toFixed(3)}, median ${d.median.toFixed(3)}, max ${d.max.toFixed(3)}. A wide spread means the daily figure is uncertain.`);
  } else {
    out.push("Not available (block rate or sampled blocks missing).");
  }

  h("Temporary SQLite storage");
  if (s.storage && s.storage.records) {
    out.push(`Measured on ${int(s.storage.records)} records (${int(s.storage.realRecords)} real from the sample, ${int(s.storage.syntheticRecords)} representative filler), temp files deleted afterwards.`);
    out.push(`Measured bytes per record: ${s.storage.withIndexes.bytesPerRecord.toFixed(1)} with primary key + ${s.storage.schemaIndexes} indexes, ${s.storage.tableOnly.bytesPerRecord.toFixed(1)} table + primary key only.`);
    if (s.storageProjection) {
      out.push("Extrapolated storage (bytes per record x estimated records per day; threshold = ordinary transfers at or above it):");
      const w = [8, 18, 22];
      out.push(row(["days", "all records", "at or above threshold"], w));
      for (const [d, v] of Object.entries(s.storageProjection.days)) out.push(row([d, bytes(v.allRecords), bytes(v.thresholdOnly)], w));
    } else out.push("No projection: daily estimate unavailable.");
  } else out.push(s.storage && s.storage.error ? `Not measured: ${s.storage.error}` : "Not measured (skipped).");

  if (s.recommendation) {
    h("Recommended initial adaptive scanner configuration");
    out.push(s.recommendation.basis);
    for (const [k, v] of Object.entries(s.recommendation.config)) out.push(`  ${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
    if (s.recommendation.coverage) {
      const c = s.recommendation.coverage;
      out.push(`Full coverage needs about ${int(c.requestsPerDayToCoverEveryBlock)} requests/day at this batch size; the minimum delay allows ${int(c.requestsPerDayAtMinDelay)}/day (headroom x${c.headroomFactor}).`);
    }
    out.push(`ERC-20 USDC stream: ${s.recommendation.erc20Policy}`);
    for (const n of s.recommendation.notes) out.push(`  note: ${n}`);
  }

  h("Known limitations and assumptions");
  for (const t of LIMITATIONS) out.push(`- ${t}`);
  h("Documentation used to verify event semantics");
  for (const t of DOCS) out.push(`- ${t}`);
  return out.join("\n");
}

function ok(b) { return b.ok; }

const LIMITATIONS = [
  "Logs cover explicit USDC transfers (native sends, ERC-20 transfers, mint, burn). Gas deductions and block rewards emit no Transfer log, so they are not visible to a log scanner.",
  "Zero-value transfers and self-transfers emit no native system log. Native sends to or from the zero address revert; mint and burn go through the precompile as Transfers with the zero address.",
  "Other native balance movements that are not Transfer logs are out of scope: fees (receipt gasUsed x effectiveGasPrice) and rewards (block.miner).",
  "Only USDC (native + ERC-20) and EURC are analysed. Other tokens, and any ERC-20 that does not emit Transfer, are not covered.",
  "Estimates assume the sampled windows represent a typical day. Short lookbacks miss daily cycles and bursts; raise --lookback and --windows for a better picture.",
  "Block rate is measured over one span using block timestamps (sub-second blocks can share a timestamp), so it is approximate.",
  "Latency and response sizes are from this machine and this endpoint at this moment; they are not provider limits.",
  "Storage uses a representative schema in a temporary database; real bytes per record depend on the final schema and indexes. Synthetic filler is used when the sample has fewer records than requested.",
  "A single run uses a small request budget by design; it does not scan the whole chain.",
];

const DOCS = [
  "https://docs.arc.io/arc/references/usdc-system-events.md (two event streams, emitters, decimals, mint/burn, gas and rewards out of scope)",
  "https://docs.arc.io/integrate/infrastructure/indexing-events.md (index the system emitter, avoid double counting ERC-20 USDC, no reorg handling needed)",
  "https://docs.arc.io/arc/references/rpc-endpoints.md (chain ID 5042, -32014 near-head behaviour on the load-balanced endpoint)",
];

module.exports = { renderReport, describeEndpoint, LIMITATIONS, DOCS };
