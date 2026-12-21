"use strict";
// The Intel note request: the focused transaction prompt on its own through createGroqLlm(), not through the full Ask Arc prompt
// (which was larger than Groq's 8,000 tokens-per-minute request limit). A stand-in replaces the model client; nothing leaves the process.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Store } = require("../src/v2/store");
const { IntelWriter, buildPrompt, sanitizeError, INTEL_SYSTEM } = require("../src/v2/intel-writer");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const NOWS = () => Math.floor(Date.now() / 1000);
const FAKE_KEY = "gsk_TESTONLYabcdefghijklmnop123456", FAKE_ORG = "org_01TESTONLY000000000000000000";

// a stand-in for groq-sdk: records every request, behaves as the test says
const requests = []; let behavior;
const gp = require.resolve("groq-sdk");
require.cache[gp] = { id: gp, filename: gp, loaded: true, exports: class { constructor(o) { this.opts = o; this.chat = { completions: { create: async (req) => { requests.push(req); return behavior(req); } } }; } } };
const answer = (text) => () => ({ choices: [{ message: { content: text } }] });
const GOOD = "A very large move between two wallets, the sender looks more active than the receiver. One caution: the purpose is unknown.";
let savedKey;
test.before(() => { savedKey = process.env.GROQ_API_KEY; process.env.GROQ_API_KEY = FAKE_KEY; });
test.after(() => { if (savedKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = savedKey; });
test.beforeEach(() => { requests.length = 0; behavior = answer(GOOD); process.env.GROQ_API_KEY = FAKE_KEY; });

async function setup(opts = {}) {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"), { whaleThresholdUnits: 100000 });
  const logs = [], errors = [], file = path.join(t.dir, "intel.json");
  const writer = new IntelWriter({ store, intelPath: file, lookupLabel: () => null, log: { log: (m) => logs.push(m), error: (...a) => errors.push(a) }, ...opts });
  writer.attach();
  let tx = 1000;
  const send = async (units, n = ++tx) => {
    const { transfers } = canonicalOf([rawLog({ from: addr(1), to: addr(2), value: units * U18, block: 10 + (n % 1000), index: 0, tx: n })]);
    const blocks = [...new Set(transfers.map((x) => x.blockNumber))], cp = await store.getCheckpoint();
    await store.commitRange({ start: cp === null ? Math.min(...blocks) : cp + 1, end: Math.max(...blocks), transfers });
    await store.setBlockTimestamps(new Map(blocks.map((b) => [b, NOWS()]))); await store.applyAggregates();
    return transfers[0].txHash;
  };
  return { store, writer, logs, errors, file, send, read: () => JSON.parse(fs.readFileSync(file, "utf8")), close: async () => { await store.close(); t.cleanup(); } };
}

test("the note is requested on its own: the focused prompt, a short system text, max_tokens 700, nothing of Ask Arc", async () => {
  const s = await setup();
  try {
    await s.send(12000000n);
    assert.equal(requests.length, 1);
    const r = requests[0];
    assert.deepEqual(r.messages.map((m) => m.role), ["system", "user"]);
    assert.equal(r.messages[0].content, INTEL_SYSTEM); assert.ok(INTEL_SYSTEM.length < 400);
    assert.equal(r.messages[1].content, buildPrompt({ symbol: "USDC", amount: 12000000, sizeTier: "LARGE" }), "the writer's own transaction prompt, unchanged");
    assert.equal(r.max_tokens, 700);
    const chars = r.messages.reduce((n, m) => n + m.content.length, 0);
    assert.ok(chars < 3500, `the whole request is ${chars} characters (about 1,000 tokens), far below the 8,000-token limit; the Ask Arc request was about 28,000 characters`);
    assert.ok(!/You are Ask Arc|TOP 20 WALLETS|ARC ECOSYSTEM|LENSORA V2 EVIDENCE/.test(JSON.stringify(r.messages)), "no Ask Arc template, lists or evidence block");
    assert.ok(!Object.keys(require.cache).some((k) => /appkit[\\/]askArc/.test(k)), "the Ask Arc module is not even loaded");
    assert.equal(s.read().text, GOOD); assert.deepEqual(s.errors, []);
  } finally { await s.close(); }
});

test("the 10,000,000 threshold is unchanged: below it no request is made, the record is still written", async () => {
  const s = await setup();
  try {
    await s.send(9999999n); await s.send(600000n);
    assert.equal(requests.length, 0, "no model request below 10,000,000");
    assert.equal(s.read().text, "600.0K USDC transfer recorded."); assert.deepEqual(s.errors, []);
    await s.send(10000000n);
    assert.equal(requests.length, 1, "exactly 10,000,000 asks");
  } finally { await s.close(); }
});

test("dependency injection is preserved: an injected askArc is used as before and the model client is not touched", async () => {
  const calls = [];
  const s = await setup({ askArc: async (q, who) => { calls.push({ q, who }); return { success: true, answer: "Injected note." }; } });
  try {
    await s.send(15000000n);
    assert.equal(calls.length, 1); assert.equal(calls[0].who, "whale-agent"); assert.equal(calls[0].q, buildPrompt({ symbol: "USDC", amount: 15000000, sizeTier: "LARGE" }));
    assert.equal(requests.length, 0); assert.equal(s.read().text, "Injected note.");
  } finally { await s.close(); }
  const llmCalls = [];
  const t = await setup({ llm: async (system, user) => { llmCalls.push({ system, user }); return GOOD; } }); // a stand-in for createGroqLlm()
  try { await t.send(15000000n); assert.equal(llmCalls.length, 1); assert.equal(llmCalls[0].system, INTEL_SYSTEM); assert.equal(requests.length, 0); } finally { await t.close(); }
});

test("a failed note is logged with the transaction hash and a sanitized reason, and the fallback text is written", async () => {
  const hugeError = Object.assign(new Error("413 " + JSON.stringify({ error: { message: `Request too large for model \`openai/gpt-oss-20b\` in organization \`${FAKE_ORG}\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Requested 8617, please reduce your message size and try again. Authorization: Bearer abc.def-ghi key ${FAKE_KEY} ${"x".repeat(900)}`, type: "tokens" } })), { status: 413 });
  const cases = [
    ["the provider rejects the request (413)", () => { behavior = () => { throw hugeError; }; }, {}, /Limit 8000, Requested 8617/],
    ["the model returns nothing", () => { behavior = answer(""); }, {}, /output guard \(empty\)/],
    ["the model claims an incident that no record supports", () => { behavior = answer("The protocol was hacked and the funds were stolen by an attacker."); }, {}, /output guard \(unsupported_incident_claim\)/],
    ["no model key is configured", () => { delete process.env.GROQ_API_KEY; }, {}, /no model key is configured/],
    ["an injected request reports an error", () => {}, { askArc: async () => ({ success: false, error: `Yanıt alınamadı: ${FAKE_ORG} ${FAKE_KEY}` }) }, /Yanıt alınamadı/],
    ["an injected request throws", () => {}, { askArc: async () => { throw new Error(`boom ${FAKE_ORG}`); } }, /boom/],
  ];
  for (const [name, arrange, opts, expected] of cases) {
    requests.length = 0; behavior = answer(GOOD); process.env.GROQ_API_KEY = FAKE_KEY; arrange();
    const s = await setup(opts);
    try {
      const tx = await s.send(25000000n);
      assert.equal(s.errors.length, 1, `${name}: exactly one error line`);
      const [message, hash, reason] = s.errors[0];
      assert.equal(message, "intel model note failed", name); assert.equal(hash, tx, `${name}: the transaction hash`);
      assert.match(reason, expected, name);
      assert.ok(reason.length <= 300, `${name}: truncated (${reason.length})`);
      const everything = JSON.stringify(s.errors) + s.logs.join("\n");
      assert.ok(!everything.includes(FAKE_KEY) && !/gsk_[A-Za-z0-9]{6,}/.test(everything), `${name}: no key`);
      assert.ok(!everything.includes(FAKE_ORG) && !/org_(?!<id>)[A-Za-z0-9]+/.test(everything), `${name}: no organization identifier`);
      assert.ok(!/Bearer abc/.test(everything), `${name}: no bearer token`);
      assert.equal(s.read().text, "25.00M USDC transfer recorded. Model note unavailable.", `${name}: the fallback record is still written`);
    } finally { await s.close(); }
  }
});

test("sanitizeError: identifiers and keys replaced, whitespace collapsed, text cut, any input accepted", () => {
  assert.equal(sanitizeError(new Error(`in organization \`${FAKE_ORG}\` x`)), "in organization `org_<id>` x");
  assert.equal(sanitizeError(`a ${FAKE_KEY} b sk-ABCDEFGHIJKLMNOPQRST c`), "a <key> b <key> c");
  assert.equal(sanitizeError("Authorization: Bearer abc.DEF-123=="), "Authorization: <redacted> <token>");
  assert.equal(sanitizeError("api_key=SECRETVALUE and token: HIDDEN"), "api_key=<redacted> and token: <redacted>");
  assert.equal(sanitizeError("line one\n\n   line   two\t!"), "line one line two !");
  assert.equal(sanitizeError("y".repeat(1000)).length, 300); assert.ok(sanitizeError("y".repeat(1000)).endsWith("…"));
  assert.equal(sanitizeError("z".repeat(50), 20).length, 20);
  for (const x of [undefined, null, 0, {}, [], new Error("")]) assert.equal(typeof sanitizeError(x), "string");
  assert.equal(sanitizeError("413 Request too large: Limit 8000, Requested 8617"), "413 Request too large: Limit 8000, Requested 8617", "ordinary diagnostics are kept");
});
