"use strict";
// Canonical stablecoin transfer model (spec sections 5, 9).
//
// Verified Arc semantics (https://docs.arc.io/arc/references/usdc-system-events.md):
//  - The native system emitter logs every explicit USDC movement (native sends, the native leg of
//    ERC-20 transfers, mint, burn) at 18 decimals.
//  - ERC-20 USDC (0x3600...) logs its own 6 decimal Transfer for ERC-20 calls, so one ERC-20 transfer()
//    emits two logs. Zero-value and self transfers emit no system log.
// Canonicalization rule implemented here (no blind counting, no blind discarding):
//  - A native system log is the canonical record of a USDC movement.
//  - An ERC-20 USDC log with a matching native twin (same tx, from, to, value x 10^12) is a duplicate
//    representation: it is recorded as provenance on the native record, not stored again.
//  - An ERC-20 USDC log WITHOUT a twin is stored as its own canonical record (provenance
//    "erc20_unmatched") unless it is zero-value or a self transfer, which carry no value movement.
//  - EURC (6 decimals) has a single emitter and is canonical as is.

const { toAssetRaw, pow10 } = require("./amounts");

const CHAIN_ID = 5042;
const SYSTEM_EMITTER = "0xfffffffffffffffffffffffffffffffffffffffe";
const USDC_ERC20 = "0x3600000000000000000000000000000000000000";
const EURC = "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1";
const ZERO = "0x0000000000000000000000000000000000000000";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const SOURCES = {
  [SYSTEM_EMITTER]: { key: "USDC_SYSTEM", asset: "USDC", decimals: 18 },
  [USDC_ERC20]: { key: "USDC_ERC20", asset: "USDC", decimals: 6 },
  [EURC]: { key: "EURC", asset: "EURC", decimals: 6 },
};
const FILTER_ADDRESSES = [SYSTEM_EMITTER, USDC_ERC20, EURC];

const HASH = /^0x[0-9a-fA-F]{64}$/;
const HEXNUM = /^0x[0-9a-fA-F]{1,16}$/;
const TOPIC_ADDR = /^0x0{24}[0-9a-fA-F]{40}$/;

function parseLog(log, chainId = CHAIN_ID) {
  if (!log || typeof log !== "object") return { ok: false, reason: "not_object" };
  const emitter = typeof log.address === "string" ? log.address.toLowerCase() : "";
  const src = SOURCES[emitter];
  if (!src) return { ok: false, reason: "unexpected_emitter" };
  if (log.removed === true) return { ok: false, reason: "removed" };
  const topics = log.topics;
  if (!Array.isArray(topics) || topics.length !== 3) return { ok: false, reason: "topic_count" };
  if (String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) return { ok: false, reason: "topic0" };
  if (!TOPIC_ADDR.test(topics[1]) || !TOPIC_ADDR.test(topics[2])) return { ok: false, reason: "topic_address" };
  if (typeof log.data !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) return { ok: false, reason: "data_length" };
  if (!HASH.test(log.transactionHash || "")) return { ok: false, reason: "tx_hash" };
  if (!HEXNUM.test(log.blockNumber || "") || !HEXNUM.test(log.logIndex || "")) return { ok: false, reason: "numbers" };
  if (log.blockHash !== undefined && log.blockHash !== null && !HASH.test(log.blockHash)) return { ok: false, reason: "block_hash" };

  const from = "0x" + topics[1].slice(26).toLowerCase();
  const to = "0x" + topics[2].slice(26).toLowerCase();
  const value = BigInt(log.data);
  let kind = "TRANSFER";
  if (from === ZERO && to === ZERO) kind = "ZERO";
  else if (from === ZERO) kind = "MINT";
  else if (to === ZERO) kind = "BURN";
  else if (from === to) kind = "SELF";
  if (value === 0n) kind = "ZERO";

  return {
    ok: true,
    record: {
      chainId,
      txHash: log.transactionHash.toLowerCase(),
      logIndex: Number(BigInt(log.logIndex)),
      blockNumber: Number(BigInt(log.blockNumber)),
      blockHash: log.blockHash ? log.blockHash.toLowerCase() : null,
      from, to, emitter, source: src.key, asset: src.asset, decimals: src.decimals, value, kind,
      identity: `${chainId}:${log.transactionHash.toLowerCase()}:${Number(BigInt(log.logIndex))}`,
    },
  };
}

// Takes parsed records of ONE getLogs response (all logs of a transaction share a block, so they are
// always in the same response) and returns canonical transfers plus accounting counters.
function canonicalize(records) {
  const counters = { erc20Twins: 0, erc20Unmatched: 0, ignoredZero: 0, ignoredSelf: 0, duplicates: 0 };
  const seen = new Set();
  const byTx = new Map();
  for (const r of records) {
    if (seen.has(r.identity)) { counters.duplicates += 1; continue; }
    seen.add(r.identity);
    if (!byTx.has(r.txHash)) byTx.set(r.txHash, []);
    byTx.get(r.txHash).push(r);
  }

  const out = [];
  const scale = pow10(12);
  for (const group of byTx.values()) {
    const systems = group.filter((r) => r.source === "USDC_SYSTEM");
    const consumed = new Set();
    for (const r of group) {
      if (r.source === "USDC_SYSTEM") continue;
      if (r.source === "EURC") {
        if (r.kind === "ZERO") counters.ignoredZero += 1;
        else if (r.kind === "SELF") counters.ignoredSelf += 1;
        else out.push(toCanonical(r, "erc20_eurc"));
        continue;
      }
      // ERC-20 USDC: look for the native twin
      const twin = systems.find((s) => !consumed.has(s.identity) && s.from === r.from && s.to === r.to && s.value === r.value * scale);
      if (twin) { consumed.add(twin.identity); twin.twin = true; counters.erc20Twins += 1; continue; }
      if (r.kind === "ZERO") { counters.ignoredZero += 1; continue; }
      if (r.kind === "SELF") { counters.ignoredSelf += 1; continue; }
      counters.erc20Unmatched += 1;
      out.push(toCanonical(r, "erc20_unmatched"));
    }
    for (const s of systems) {
      if (s.kind === "ZERO") { counters.ignoredZero += 1; continue; }
      if (s.kind === "SELF") { counters.ignoredSelf += 1; continue; }
      out.push(toCanonical(s, s.twin ? "native_system+erc20_twin" : "native_system"));
    }
  }
  out.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  return { transfers: out, counters };
}

function toCanonical(r, provenance) {
  return {
    chainId: r.chainId, txHash: r.txHash, logIndex: r.logIndex, blockNumber: r.blockNumber, blockHash: r.blockHash,
    from: r.from, to: r.to, tokenAddress: r.asset === "USDC" ? USDC_ERC20 : EURC, emitter: r.emitter,
    asset: r.asset, rawAmount: r.value.toString(), decimals: r.decimals, kind: r.kind, provenance,
    assetRaw: toAssetRaw(r.value, r.decimals, r.asset), // canonical asset scale, BigInt
  };
}

module.exports = {
  CHAIN_ID, SYSTEM_EMITTER, USDC_ERC20, EURC, ZERO, TRANSFER_TOPIC, FILTER_ADDRESSES, SOURCES,
  parseLog, canonicalize,
};
