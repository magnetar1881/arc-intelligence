"use strict";
// The model is asked for whale commentary only from 10,000,000 USDC/EURC. The rule is decided before the request, in the legacy
// scanner and in the V2 intel writer, from one shared constant. Smaller transfers keep their whale feed row and their intel.json record.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { AI_COMMENTARY_MIN_UNITS, needsModelNote } = require("../src/appkit/ai-commentary");

const src = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const U = (dec) => 10n ** BigInt(dec);
const SCALES = [["native USDC", 18], ["ERC-20 USDC", 6], ["EURC", 6]];

test("the rule: 10,000,000 or more, decided on the exact integer at every scale", () => {
  assert.equal(AI_COMMENTARY_MIN_UNITS, 10000000);
  for (const [name, dec] of SCALES) {
    const ten = 10000000n * U(dec);
    assert.equal(needsModelNote(ten, dec), true, `${name}: exactly 10,000,000 asks`);
    assert.equal(needsModelNote(ten - 1n, dec), false, `${name}: one smallest unit below does not ask (a float would round the 18-decimal case up)`);
    assert.equal(needsModelNote(ten + 1n, dec), true, `${name}: just above asks`);
    for (const below of [0n, 100000n, 500000n, 9999999n]) assert.equal(needsModelNote(below * U(dec), dec), false, `${name}: ${below}`);
    assert.equal(needsModelNote(25000000n * U(dec), dec), true);
  }
  // the same 10,000,000 USDC written at the 18-decimal and at the 6-decimal scale is the same amount, so the same answer
  assert.equal(needsModelNote(10000000n * U(18), 18), needsModelNote(10000000n * U(6), 6));
  assert.equal(needsModelNote((10000000n * U(18)) / U(12) - 1n, 6), false, "10,000,000 minus one unit at 6 decimals is below");
  for (const bad of [undefined, null, "not a number", {}, NaN]) assert.equal(needsModelNote(bad, 6), false, `${String(bad)} never asks`);
  assert.equal(needsModelNote(10000000n * U(6), 6n), true, "a decimals value delivered as a BigInt (as a contract call returns it) works");
});

test("legacy scanner: the real code decides before the request, keeps the record, and says only what is true", async () => {
  const legacy = src("src/scanner/blockScanner.js");
  const from = legacy.indexOf("let analysisText = null;"), to = legacy.indexOf("intelBase.text = analysisText;");
  assert.ok(from > 0 && to > from, "found the AI step of the legacy scanner");
  const step = legacy.slice(from, to); // the exact code that runs in the scanner, nothing re-typed here
  assert.equal((step.match(/askArc\(/g) || []).length, 1, "one model call in the step");
  assert.ok(step.indexOf("if (wantsModelNote)") < step.indexOf("askArc("), "the call sits inside the threshold check");
  assert.match(step, /needsModelNote\(value, decimals\)/, "the decision uses the raw integer and its decimals, not the float amount");
  const run = async (human, dec, askArc) => {
    const calls = [], value = BigInt(human) * U(dec), amount = Number(human);
    const fn = new AsyncFunction("askArc", "needsModelNote", "value", "decimals", "amount", "symbol", "agentQuestion", "txHash", "console", `${step}\nreturn analysisText;`);
    const text = await fn(async (q, who) => { calls.push({ q, who }); return askArc(); }, needsModelNote, value, dec, amount, "USDC", "PROMPT", "0xabc", { error() {}, log() {} });
    return { text, calls };
  };
  const ok = async () => ({ success: true, answer: "  A very large move.  " });
  let r = await run(9999999, 18, ok);   assert.deepEqual([r.calls.length, r.text], [0, "10.00M USDC transfer recorded."], "below 10M: no request, plain note");
  r = await run(600000, 18, ok);        assert.deepEqual([r.calls.length, r.text], [0, "600.0K USDC transfer recorded."]);
  r = await run(500000, 18, ok);        assert.equal(r.calls.length, 0, "the intel threshold itself is unchanged and asks nothing");
  r = await run(10000000, 6, ok);       assert.deepEqual([r.calls.length, r.calls[0] && r.calls[0].who, r.text], [1, "whale-agent", "A very large move."]);
  r = await run(12000000, 18, async () => { throw new Error("boom"); }); assert.equal(r.text, "12.00M USDC transfer recorded. Model note unavailable.", "a real failure keeps its wording");
  r = await run(12000000, 6, async () => ({ success: false })); assert.equal(r.text, "12.00M USDC transfer recorded. Model note unavailable.");
});

test("both paths use the one shared constant, and no other whale trigger exists", () => {
  for (const f of ["src/scanner/blockScanner.js", "src/v2/intel-writer.js"]) {
    const t = src(f);
    assert.ok(/ai-commentary/.test(t), `${f} reads the shared rule`);
    assert.ok(!/10000000|10_000_000|1e7\b/.test(t.replace(/\/\/.*$/gm, "")), `${f} has no private copy of the threshold`);
  }
  // the whale-agent request exists in these two places only; the user's own questions (/api/ask, explain) are separate and unchanged
  const whaleAgent = ["src/scanner/blockScanner.js", "src/v2/intel-writer.js", "src/dashboard/server.js", "src/app.js", "src/v2/signals.js", "src/v2/ai.js"].filter((f) => /"whale-agent"/.test(src(f)));
  assert.deepEqual(whaleAgent.sort(), ["src/scanner/blockScanner.js", "src/v2/intel-writer.js"]);
  assert.equal((src("src/dashboard/server.js").match(/askArc\(/g) || []).length, 2, "the two user-question endpoints are untouched");
});

test("the whale feed thresholds are untouched: detection stays at 100,000 and intel.json at 500,000", () => {
  const legacy = src("src/scanner/blockScanner.js");
  assert.match(legacy, /if \(amount >= 500000\)/, "intel.json still starts at 500,000");
  assert.match(src("src/v2/intel-writer.js"), /const INTEL_THRESHOLD = 500000;/);
  assert.equal(require("../src/v2/config").loadConfig({}).scanner.whaleThreshold, 100000, "the whale detection threshold is still 100,000");
});
