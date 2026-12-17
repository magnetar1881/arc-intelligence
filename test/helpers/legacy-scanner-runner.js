"use strict";
// Runs the REAL src/scanner/blockScanner.js (in a temporary copy of the sources) with a stand-in RPC provider and a stand-in
// model, then reports what it asked the model and what it wrote to intel.json. Used by the legacy threshold test; never in production.
const Module = require("module");
const fs = require("fs");
const path = require("path");

const ROOT = process.env.LEGACY_ROOT, OUT = process.env.LEGACY_OUT;
const scenario = JSON.parse(process.env.LEGACY_SCENARIO); // [{ block, address, from, to, valueHex, tx }]
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad = (a) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();

class FakeProvider {
  constructor() { this.handlers = []; FakeProvider.last = this; }
  on(ev, cb) { if (ev === "block") this.handlers.push(cb); return this; }
  removeAllListeners() {}
  async getLogs({ fromBlock }) {
    return scenario.filter((l) => l.block === fromBlock).map((l, i) => ({ address: l.address, topics: [TOPIC, pad(l.from), pad(l.to)], data: "0x" + BigInt(l.valueHex).toString(16).padStart(64, "0"), transactionHash: l.tx, index: i, blockNumber: l.block }));
  }
  async getTransactionReceipt() { return { logs: [] }; }
}

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const loaded = realLoad.apply(this, arguments);
  if (request === "ethers") {
    const inner = new Proxy(loaded.ethers, { get: (t, k) => (k === "JsonRpcProvider" ? FakeProvider : t[k]) });
    return new Proxy(loaded, { get: (t, k) => (k === "ethers" ? inner : t[k]) });
  }
  if (/appkit[\\/]askArc$/.test(request)) {
    return { askArc: async (question, who) => { fs.appendFileSync(OUT + ".ask", JSON.stringify({ who, amountLine: (String(question).match(/Amount: ([^\n]*)/) || [])[1] }) + "\n"); return { success: true, answer: "AI NOTE" }; } };
  }
  return loaded;
};
const realWrite = fs.writeFileSync;
fs.writeFileSync = function (file, data, ...rest) { if (String(file).endsWith("intel.json")) fs.appendFileSync(OUT + ".intel", String(data) + "\n"); return realWrite.call(this, file, data, ...rest); };

(async () => {
  process.env.RPC_URL = "http://stand-in.invalid";
  const { startScanner } = require(path.join(ROOT, "src/scanner/blockScanner"));
  await startScanner();
  for (const block of [...new Set(scenario.map((l) => l.block))].sort((a, b) => a - b)) await FakeProvider.last.handlers[0](block);
  process.exit(0);
})().catch((e) => { console.error("runner failed:", e && e.stack); process.exit(1); });
