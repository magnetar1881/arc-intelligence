"use strict";
// RPC response integrity checks (review finding R7).
//
// Two very different things must never be confused:
//   1. INTENTIONALLY IGNORED records: zero-value and self ERC-20 transfers carry no value movement and emit no
//      native USDC log. They are counted (ignoredZero / ignoredSelf) and the range is still complete.
//   2. INTEGRITY VIOLATIONS: anything that is not a well formed Transfer log of the requested range from the
//      expected emitters. The range must NOT be committed, because dropping the record would make coverage
//      incomplete while claiming it is complete.

const T = require("./transfer-core");

class IntegrityError extends Error {
  constructor(message, violations = []) { super(message); this.name = "IntegrityError"; this.kind = "integrity"; this.violations = violations; }
}

const toBlock = (log) => {
  try { return typeof log.blockNumber === "string" && /^0x[0-9a-fA-F]{1,16}$/.test(log.blockNumber) ? Number(BigInt(log.blockNumber)) : null; } catch (_) { return null; }
};

// Returns { records, violations, benignDuplicates }. Violations carry { reason, block, acceptable, detail }.
// `acceptable` is true only for malformed records whose block is known: an operator may explicitly accept those blocks.
function validateLogs(logs, from, to, chainId = T.CHAIN_ID) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) throw new IntegrityError(`invalid requested range ${from}-${to}`, [{ reason: "bad_request_range", block: null, acceptable: false }]);
  const records = [], violations = [], seen = new Map();
  let benignDuplicates = 0;
  for (const log of logs) {
    const block = log && typeof log === "object" ? toBlock(log) : null;
    const parsed = T.parseLog(log, chainId);
    if (!parsed.ok) { violations.push({ reason: `malformed:${parsed.reason}`, block, acceptable: block !== null, detail: log && log.transactionHash ? String(log.transactionHash).slice(0, 66) : null }); continue; }
    const rec = parsed.record;
    if (rec.blockNumber < from || rec.blockNumber > to) { violations.push({ reason: "out_of_range", block: rec.blockNumber, acceptable: false, detail: `requested ${from}-${to}` }); continue; }
    const id = rec.identity;
    const prev = seen.get(id);
    if (prev) {
      const same = prev.emitter === rec.emitter && prev.from === rec.from && prev.to === rec.to && prev.value === rec.value && prev.blockNumber === rec.blockNumber;
      if (same) { benignDuplicates += 1; continue; } // an exact repeat of the same event is harmless and is counted
      violations.push({ reason: "conflicting_duplicate", block: rec.blockNumber, acceptable: false, detail: id.slice(0, 80) });
      continue;
    }
    seen.set(id, rec);
    records.push(rec);
  }
  return { records, violations, benignDuplicates };
}

function summarize(violations, max = 5) {
  const reasons = {}; for (const v of violations) reasons[v.reason] = (reasons[v.reason] || 0) + 1;
  const blocks = [...new Set(violations.map((v) => v.block).filter((b) => b !== null))].slice(0, max);
  return { reasons, blocks, text: `${violations.length} integrity violation(s): ${Object.entries(reasons).map(([k, n]) => `${k} x${n}`).join(", ")}${blocks.length ? ` (blocks ${blocks.join(", ")})` : ""}` };
}

// Block responses: number, timestamp and hash must be consistent with what was requested and with each other.
function validateBlocks(entries, { nowSec, maxFutureSkewSec = 300, knownHashes = new Map() } = {}) {
  const problems = [];
  const sorted = [...entries].sort((a, b) => a[0] - b[0]);
  let prev = null;
  for (const [n, v] of sorted) {
    if (!Number.isInteger(v.timestamp) || v.timestamp <= 0) { problems.push({ block: n, reason: "bad_timestamp" }); continue; }
    if (nowSec && v.timestamp > nowSec + maxFutureSkewSec) problems.push({ block: n, reason: "timestamp_in_future" });
    if (prev && v.timestamp < prev.timestamp) problems.push({ block: n, reason: "timestamp_decreases", detail: `block ${prev.n} has a later timestamp` });
    const known = knownHashes.get(n);
    if (known && v.hash && String(known).toLowerCase() !== String(v.hash).toLowerCase()) problems.push({ block: n, reason: "block_hash_mismatch" });
    prev = { n, timestamp: v.timestamp };
  }
  return problems;
}

module.exports = { IntegrityError, validateLogs, validateBlocks, summarize };
