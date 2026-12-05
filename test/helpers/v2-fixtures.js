"use strict";
// Shared fixtures for Lensora V2 tests. These build raw RPC-shaped logs; the production modules do all parsing.

const fs = require("fs");
const os = require("os");
const path = require("path");
const T = require("../../src/v2/transfer-core");

const pad = (a) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
const addr = (n) => "0x" + n.toString(16).padStart(40, "0");
const txh = (n) => "0x" + n.toString(16).padStart(64, "0");
const U18 = 10n ** 18n;
const U6 = 10n ** 6n;

function rawLog({ emitter = T.SYSTEM_EMITTER, from, to, value, block = 100, index = 0, tx = 1 }) {
  return {
    address: emitter,
    topics: [T.TRANSFER_TOPIC, pad(from), pad(to)],
    data: "0x" + BigInt(value).toString(16).padStart(64, "0"),
    transactionHash: txh(tx),
    blockNumber: "0x" + block.toString(16),
    logIndex: "0x" + index.toString(16),
    removed: false,
  };
}

function canonicalOf(logs) {
  const parsed = logs.map((l) => T.parseLog(l)).filter((p) => p.ok).map((p) => p.record);
  return T.canonicalize(parsed);
}

function tmpDir(prefix = "lensora-v2-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

module.exports = { pad, addr, txh, U18, U6, rawLog, canonicalOf, tmpDir };
