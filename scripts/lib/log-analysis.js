"use strict";
// Pure functions: validate, decode (BigInt) and classify Transfer logs; no network, no database.
// Sources mirror src/scanner/blockScanner.js (checked by a test so they cannot drift silently).
// Semantics verified against https://docs.arc.io/arc/references/usdc-system-events.md

const { ethers } = require("ethers");

const CHAIN_ID = 5042;
const ZERO = "0x0000000000000000000000000000000000000000";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
if (ethers.id("Transfer(address,address,uint256)") !== TRANSFER_TOPIC) {
  throw new Error("Transfer topic constant does not match the event signature");
}

const SYSTEM_EMITTER = "0xfffffffffffffffffffffffffffffffffffffffe"; // native USDC, 18 decimals
const USDC_ERC20 = "0x3600000000000000000000000000000000000000"; //     ERC-20 USDC, 6 decimals
const EURC = "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1"; //            EURC, 6 decimals

const SOURCES = Object.freeze({
  [SYSTEM_EMITTER]: { key: "USDC_SYSTEM", token: "USDC", decimals: 18, label: "USDC native (system emitter)" },
  [USDC_ERC20]: { key: "USDC_ERC20", token: "USDC", decimals: 6, label: "USDC ERC-20" },
  [EURC]: { key: "EURC", token: "EURC", decimals: 6, label: "EURC" },
});
const SOURCE_KEYS = ["USDC_SYSTEM", "USDC_ERC20", "EURC"];
const DECIMAL_SCALE = 10n ** 12n; // 18-decimal native value = ERC-20 (6 decimals) value * 10^12

const HASH32 = /^0x[0-9a-fA-F]{64}$/;
const TOPIC_ADDR = /^0x0{24}[0-9a-fA-F]{40}$/;
const HEXNUM = /^0x[0-9a-fA-F]{1,16}$/;

const topicAddr = (t) => "0x" + t.slice(26).toLowerCase();

// Returns { ok: true, record } or { ok: false, reason }.
function parseTransferLog(log) {
  if (!log || typeof log !== "object") return { ok: false, reason: "not_an_object" };
  if (log.removed === true) return { ok: false, reason: "removed" };
  const emitter = typeof log.address === "string" ? log.address.toLowerCase() : "";
  const src = SOURCES[emitter];
  if (!src) return { ok: false, reason: "unexpected_emitter" };
  if (!Array.isArray(log.topics)) return { ok: false, reason: "missing_topics" };
  if (String(log.topics[0] || "").toLowerCase() !== TRANSFER_TOPIC) return { ok: false, reason: "wrong_topic0" };
  if (log.topics.length !== 3) return { ok: false, reason: "topic_count" }; // 4 topics = ERC-721 style
  if (!TOPIC_ADDR.test(String(log.topics[1])) || !TOPIC_ADDR.test(String(log.topics[2]))) {
    return { ok: false, reason: "bad_address_topic" };
  }
  if (typeof log.data !== "string" || !HASH32.test(log.data)) return { ok: false, reason: "bad_data" };
  if (typeof log.transactionHash !== "string" || !HASH32.test(log.transactionHash)) {
    return { ok: false, reason: "bad_tx_hash" };
  }
  if (!HEXNUM.test(String(log.blockNumber)) || !HEXNUM.test(String(log.logIndex))) {
    return { ok: false, reason: "bad_position" };
  }
  const from = topicAddr(log.topics[1]);
  const to = topicAddr(log.topics[2]);
  const kind = from === ZERO ? "MINT" : to === ZERO ? "BURN" : "TRANSFER"; // same precedence as the scanner
  return {
    ok: true,
    record: {
      blockNumber: Number(BigInt(log.blockNumber)),
      txHash: log.transactionHash.toLowerCase(),
      logIndex: Number(BigInt(log.logIndex)),
      emitter,
      source: src.key,
      token: src.token,
      decimals: src.decimals,
      from,
      to,
      value: BigInt(log.data),
      kind,
    },
  };
}

const identityOf = (chainId, r) => `${chainId}:${r.txHash}:${r.logIndex}`;

function emptySourceStats() {
  return { total: 0, transfer: 0, mint: 0, burn: 0, atOrAboveThreshold: 0, belowThreshold: 0, zeroValue: 0, selfTransfer: 0, ordinaryAtOrAbove: 0, ordinaryBelow: 0, mintBurnAtOrAbove: 0, transferVolumeRaw: 0n };
}

function emptyAnalysis() {
  const bySource = {};
  for (const k of SOURCE_KEYS) bySource[k] = emptySourceStats();
  return { rawLogs: 0, malformed: 0, malformedReasons: {}, duplicates: 0, bySource };
}

// Folds one getLogs response into `acc` (created by emptyAnalysis). `seen` is shared across windows.
// Valid, de-duplicated records are also pushed to `sink` (an array) when one is given, so the caller
// can compare per window and keep only a bounded sample instead of every record.
function analyzeLogs(rawLogs, acc, seen, { chainId = CHAIN_ID, thresholdUnits = 100000n, sink = null } = {}) {
  for (const log of rawLogs) {
    acc.rawLogs += 1;
    const parsed = parseTransferLog(log);
    if (!parsed.ok) {
      acc.malformed += 1;
      acc.malformedReasons[parsed.reason] = (acc.malformedReasons[parsed.reason] || 0) + 1;
      continue;
    }
    const r = parsed.record;
    const id = identityOf(chainId, r);
    if (seen.has(id)) { acc.duplicates += 1; continue; }
    seen.add(id);

    const s = acc.bySource[r.source];
    s.total += 1;
    if (r.kind === "MINT") s.mint += 1;
    else if (r.kind === "BURN") s.burn += 1;
    else { s.transfer += 1; s.transferVolumeRaw += r.value; }
    if (r.value === 0n) s.zeroValue += 1;
    if (r.from === r.to) s.selfTransfer += 1;
    const atOrAbove = r.value >= thresholdUnits * 10n ** BigInt(r.decimals);
    if (atOrAbove) s.atOrAboveThreshold += 1;
    else s.belowThreshold += 1;
    if (r.kind === "TRANSFER") { if (atOrAbove) s.ordinaryAtOrAbove += 1; else s.ordinaryBelow += 1; }
    else if (atOrAbove) s.mintBurnAtOrAbove += 1;
    if (sink) sink.push(r);
  }
  return acc;
}

// Does every ERC-20 USDC log have a native system twin (same tx, from, to, value * 10^12)?
// The docs say an ERC-20 transfer() emits both, but zero-value / self transfers emit no system log,
// so this is measured, not assumed.
function compareNativeVsErc20(records) {
  const byTx = new Map();
  for (const r of records) {
    if (r.source !== "USDC_SYSTEM" && r.source !== "USDC_ERC20") continue;
    if (!byTx.has(r.txHash)) byTx.set(r.txHash, { sys: [], erc: [] });
    byTx.get(r.txHash)[r.source === "USDC_SYSTEM" ? "sys" : "erc"].push(r);
  }
  const out = {
    systemTotal: 0, erc20Total: 0, erc20MatchedToSystem: 0, erc20Unmatched: 0,
    unmatchedZeroValue: 0, unmatchedSelfTransfer: 0, unmatchedOther: 0,
    systemWithErc20Twin: 0, systemWithoutErc20Twin: 0,
  };
  for (const { sys, erc } of byTx.values()) {
    out.systemTotal += sys.length;
    out.erc20Total += erc.length;
    const used = new Set();
    for (const e of erc) {
      const idx = sys.findIndex((s, i) => !used.has(i) && s.from === e.from && s.to === e.to && s.value === e.value * DECIMAL_SCALE);
      if (idx >= 0) {
        used.add(idx);
        out.erc20MatchedToSystem += 1;
      } else {
        out.erc20Unmatched += 1;
        if (e.value === 0n) out.unmatchedZeroValue += 1;
        else if (e.from === e.to) out.unmatchedSelfTransfer += 1;
        else out.unmatchedOther += 1;
      }
    }
    out.systemWithErc20Twin += used.size;
    out.systemWithoutErc20Twin += sys.length - used.size;
  }
  return out;
}

function describeNumbers(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { count: 0, min: null, median: null, max: null };
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return { count: v.length, min: v[0], median, max: v[v.length - 1] };
}

module.exports = {
  CHAIN_ID, ZERO, TRANSFER_TOPIC, SYSTEM_EMITTER, USDC_ERC20, EURC, SOURCES, SOURCE_KEYS, DECIMAL_SCALE,
  parseTransferLog, identityOf, emptyAnalysis, emptySourceStats, analyzeLogs, compareNativeVsErc20, describeNumbers,
};
