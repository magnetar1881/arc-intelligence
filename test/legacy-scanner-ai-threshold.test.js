"use strict";
// The REAL legacy scanner (src/scanner/blockScanner.js, in a temporary copy) with a stand-in RPC provider and a stand-in model.
// The model must be asked at 10,000,000 USDC/EURC or more, never below, decided on the exact integer amount at every scale.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const sqlite3 = require("sqlite3");

const ROOT = path.join(__dirname, "..");
const NATIVE = "0xfffffffffffffffffffffffffffffffffffffffe", EURC = "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1";
const U18 = 10n ** 18n, U6 = 10n ** 6n;
const addr = (n) => "0x" + n.toString(16).padStart(40, "0");
const txh = (n) => "0x" + n.toString(16).padStart(64, "0");

// one transfer per block (the scanner looks at every 15th block), a different sender each so the per-sender cooldown never interferes
const CASES = [
  { id: 1, label: "native USDC, one unit (1e-18) below 10,000,000", emitter: NATIVE, value: 10000000n * U18 - 1n, asks: false, text: "10.00M USDC transfer recorded." },
  { id: 2, label: "native USDC, exactly 10,000,000", emitter: NATIVE, value: 10000000n * U18, asks: true, text: "AI NOTE" },
  { id: 3, label: "native USDC, 9,000,000", emitter: NATIVE, value: 9000000n * U18, asks: false, text: "9.00M USDC transfer recorded." },
  { id: 4, label: "EURC, one unit (1e-6) below 10,000,000", emitter: EURC, value: 10000000n * U6 - 1n, asks: false, text: "10.00M EURC transfer recorded." },
  { id: 5, label: "EURC, exactly 10,000,000", emitter: EURC, value: 10000000n * U6, asks: true, text: "AI NOTE" },
  { id: 6, label: "native USDC, 600,000 (intel.json yes, model no)", emitter: NATIVE, value: 600000n * U18, asks: false, text: "600.0K USDC transfer recorded." },
  { id: 7, label: "native USDC, 99,999 (below the whale threshold)", emitter: NATIVE, value: 99999n * U18, asks: false, text: null },
];

test("legacy scanner end to end: the model is asked only at 10,000,000 or more, exactly, and the whale feed is untouched", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-legacy-ai-"));
  try {
    fs.cpSync(path.join(ROOT, "src"), path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "data")); fs.copyFileSync(path.join(ROOT, "package.json"), path.join(tmp, "package.json")); fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmp, "node_modules"));
    const scenario = CASES.map((c) => ({ block: 15 * c.id, address: c.emitter, from: addr(0x100 + c.id), to: addr(0x200 + c.id), valueHex: "0x" + c.value.toString(16), tx: txh(c.id) }));
    const out = path.join(tmp, "out");
    const r = spawnSync(process.execPath, [path.join(ROOT, "test/helpers/legacy-scanner-runner.js")], { cwd: tmp, timeout: 60000, encoding: "utf8", env: { PATH: process.env.PATH, LEGACY_ROOT: tmp, LEGACY_OUT: out, LEGACY_SCENARIO: JSON.stringify(scenario), SCANNER_ENABLED: "true" } });
    assert.equal(r.status, 0, `the scanner run finished: ${(r.stderr || r.stdout || "").slice(-400)}`);
    const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const intel = lines(out + ".intel"), asked = lines(out + ".ask");

    const byTx = new Map(intel.map((x) => [x.txHash, x]));
    for (const c of CASES) {
      const rec = byTx.get(txh(c.id));
      if (c.text === null) { assert.equal(rec, undefined, `${c.label}: no intel.json record`); continue; }
      assert.ok(rec, `${c.label}: intel.json is written (>= 500,000)`);
      assert.equal(rec.text, c.text, `${c.label}: ${c.asks ? "the model's text" : "a plain note, no request"}`);
      assert.equal(rec.tier, "LARGE"); assert.ok("fromScore" in rec && "toLabel" in rec, `${c.label}: the record keeps every field`);
    }
    assert.deepEqual(asked.map((a) => a.amountLine), ["10,000,000 USDC (tier: LARGE)", "10,000,000 EURC (tier: LARGE)"], "the model is asked exactly twice: the two transfers of exactly 10,000,000");
    assert.ok(asked.every((a) => a.who === "whale-agent"));
    assert.equal(intel.length, 6, "intel.json is still written for every transfer from 500,000, nothing else");

    // the whale feed still has every whale-sized transfer (100,000 and above) with its data
    const db = new sqlite3.Database(path.join(tmp, "data", "whale.db"), sqlite3.OPEN_READONLY);
    const rows = await new Promise((res, rej) => db.all("SELECT DISTINCT txHash FROM whales", (e, x) => (e ? rej(e) : res(x))));
    await new Promise((res) => db.close(res));
    assert.deepEqual(rows.map((x) => x.txHash).sort(), CASES.filter((c) => c.text !== null).map((c) => txh(c.id)).sort(), "the six whale-sized transfers are in the whale feed, the 99,999 one is not");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
