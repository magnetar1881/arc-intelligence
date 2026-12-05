"use strict";
// Deterministic synthetic Arc-shaped logs for offline benchmarks. The density is an ILLUSTRATIVE assumption
// (about 300,000 stablecoin events per day), not a measured Arc daily volume.

const T = require("../../src/v2/transfer-core");

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const hex = (n, len) => n.toString(16).padStart(len, "0");
const address = (i) => "0x" + hex(i + 1, 40);
const pad32 = (a) => "0x" + "0".repeat(24) + a.slice(2);
const EURC = "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1";

// Returns an array of RPC-shaped logs covering [startBlock, startBlock + blocks).
function generateLogs({ startBlock, blocks, eventsPerBlock, wallets = 60000, seed = 1, whaleRate = 0.004, eurcRate = 0.1, twinRate = 0.3 }) {
  const r = rng(seed), logs = [];
  let tx = startBlock * 1000;
  const pick = () => Math.floor(wallets * r() ** 3); // skewed: a few hot addresses, a long tail
  const mk = (emitter, from, to, value, block, index, txh) => ({ address: emitter, topics: [T.TRANSFER_TOPIC, pad32(from), pad32(to)], data: "0x" + value.toString(16).padStart(64, "0"), transactionHash: "0x" + hex(txh, 64), blockNumber: "0x" + block.toString(16), logIndex: "0x" + index.toString(16) });
  for (let b = 0; b < blocks; b++) {
    const block = startBlock + b;
    const n = Math.floor(eventsPerBlock) + (r() < eventsPerBlock % 1 ? 1 : 0);
    let idx = 0;
    for (let e = 0; e < n; e++) {
      tx += 1;
      const from = address(pick()), to = address(pick());
      if (from === to) continue;
      const whale = r() < whaleRate;
      const units = whale ? 100000 + Math.floor(r() * 4900000) : Math.max(1, Math.floor(10 ** (r() * 4.7)));
      const eurc = r() < eurcRate;
      if (eurc) { logs.push(mk(EURC, from, to, BigInt(units) * 10n ** 6n, block, idx++, tx)); continue; }
      logs.push(mk(T.SYSTEM_EMITTER, from, to, BigInt(units) * 10n ** 18n, block, idx++, tx));
      if (r() < twinRate) logs.push(mk(T.USDC_ERC20, from, to, BigInt(units) * 10n ** 6n, block, idx++, tx));
    }
  }
  return logs;
}

module.exports = { generateLogs, address, rng };
