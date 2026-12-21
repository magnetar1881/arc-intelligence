"use strict";
// Ask Arc, adaptive mode: the 24-hour figures are the canonical V2 ones (the same source as the home page). The real askArc runs in a
// temporary copy of the sources with a stand-in model client, and the system prompt it sends is inspected. Legacy mode is pinned unchanged.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sqlite3 = require("sqlite3");
const T = require("../src/v2/transfer-core");
const { addr, U18, U6, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const ROOT = path.join(__dirname, "..");
const NOW = Math.floor(Date.now() / 1000);
const LEGACY_HEADERS = ["TOP 20 WALLETS BY VOLUME:", "RECENT WHALE TRANSACTIONS:", "TOP TOKENS BY ACTIVITY:", "TRENDING (last 1 hour):", "TRENDING (last 24 hours):", "Total whale transactions", "Tracked wallets", "Tokens seen"];

let tmp, ask, setRuntime, home, Store, loadConfig, prompts, legacyQueries, ipN = 0, saved;
const db = (file, sql) => new Promise((res, rej) => { const d = new sqlite3.Database(file); d.exec(sql, (e) => d.close(() => (e ? rej(e) : res()))); });

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-askarc-"));
  fs.cpSync(path.join(ROOT, "src"), path.join(tmp, "src"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "data")); fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmp, "node_modules"));
  // a legacy database with 3 real transfers stored the legacy way: two rows (sender, recipient) each
  const rows = [["0xA", "USDC", 1000000], ["0xB", "USDC", 500000], ["0xC", "EURC", 200000]];
  const ins = rows.flatMap(([tx, tok, amt], i) => [["WHALE_OUT", `0xlegacysender${i}`], ["WHALE_IN", `0xlegacyrecipient${i}`]].map(([ty, w]) => `INSERT INTO whales (txHash,wallet,token,amount,type,timestamp) VALUES ('${tx}','${w}','${tok}',${amt},'${ty}',datetime('now','-2 hours'));`)).join("\n");
  await db(path.join(tmp, "data", "whale.db"), `CREATE TABLE whales (id INTEGER PRIMARY KEY AUTOINCREMENT, txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, source TEXT, direction TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(txHash, wallet));
    CREATE TABLE wallets (wallet TEXT, total_volume REAL, transfer_count INT, whale_score REAL);
    CREATE TABLE tokens (token TEXT, symbol TEXT, transfer_count INT, unique_wallets INT);
    INSERT INTO wallets VALUES ('0xlegacytopwallet', 123456.5, 9, 0.5), ('0xlegacysecond', 100.25, 2, 0.1);
    INSERT INTO tokens VALUES ('USDC', 'USDC', 6, 4);
    ${ins}`);
  // a stand-in for the model client: it records the system prompt it is sent
  prompts = [];
  const gp = require.resolve("groq-sdk", { paths: [tmp] });
  require.cache[gp] = { id: gp, filename: gp, loaded: true, exports: class { constructor() { this.chat = { completions: { create: async (req) => { prompts.push(req.messages[0].content); return { choices: [{ message: { content: "A neutral answer." } }] }; } } }; } } };
  // count queries against the legacy tables
  legacyQueries = [];
  for (const m of ["all", "get"]) { const real = sqlite3.Database.prototype[m]; sqlite3.Database.prototype[m] = function (sql, ...a) { if (/FROM (whales|wallets|tokens)\b/.test(String(sql))) legacyQueries.push(m); return real.call(this, sql, ...a); }; }
  saved = { key: process.env.GROQ_API_KEY, proto: { all: sqlite3.Database.prototype.all, get: sqlite3.Database.prototype.get } };
  process.env.GROQ_API_KEY = "test-key";
  ({ askArc: ask } = require(path.join(tmp, "src/appkit/askArc")));
  ({ setRuntime } = require(path.join(tmp, "src/v2/instance")));
  home = require(path.join(tmp, "src/v2/home-stats"));
  ({ Store } = require(path.join(tmp, "src/v2/store"))); ({ loadConfig } = require(path.join(tmp, "src/v2/config")));
});
test.after(() => { if (saved.key === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = saved.key; setRuntime && setRuntime(null); fs.rmSync(tmp, { recursive: true, force: true }); });

// V2 store with the same 3 transfers (plus one small one), 1 to 3 hours old; the coverage start decides ok or partial
async function v2(startedAgoSec, { transfers = true } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, "v2-")); const store = await Store.open(path.join(dir, "v2.db"), { whaleThresholdUnits: 100000 });
  let block = 100; const put = async (log, ts) => { const b = block++; const { transfers: t } = canonicalOf([{ ...log, blockNumber: "0x" + b.toString(16) }]); await store.commitRange({ start: b, end: b, transfers: t }); await store.setBlockTimestamps(new Map([[b, ts]])); };
  if (transfers) {
    await put(rawLog({ from: addr(1), to: addr(2), value: 1000000n * U18, block: 1, index: 0, tx: 1 }), NOW - 3600);
    await put(rawLog({ from: addr(3), to: addr(4), value: 500000n * U18, block: 1, index: 0, tx: 2 }), NOW - 3000);
    await put(rawLog({ emitter: T.EURC, from: addr(5), to: addr(6), value: 200000n * U6, block: 1, index: 0, tx: 3 }), NOW - 2400);
    await put(rawLog({ from: addr(7), to: addr(8), value: 50n * U18, block: 1, index: 0, tx: 4 }), NOW - 1800); // not whale-sized
  }
  await store.applyAggregates(); // finalizes the rows, as the live indexer does on every tick
  await store.setMeta("coverage_started_at", String(NOW - startedAgoSec));
  return { store, runtime: { mode: "adaptive", config: loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true" }), readStore: async () => store, scanner: { snapshot: () => ({ status: "healthy", head: block - 1, lastSuccessAt: Date.now(), failStreak: 0 }) } } };
}
async function prompt(runtime, question = "What happened in the last 24 hours?") {
  home._cache.invalidate(""); setRuntime(runtime); prompts.length = 0; legacyQueries.length = 0;
  const r = await ask(question, "10.0.0." + ++ipN);
  assert.equal(r.success, true, JSON.stringify(r)); assert.equal(prompts.length, 1);
  return prompts[0];
}

test("adaptive, complete window: canonical V2 figures, assets kept apart, nothing from the legacy tables", async () => {
  const s = await v2(48 * 3600);
  try {
    const p = await prompt(s.runtime);
    assert.match(p, /Data status: OK \(the last 24 hours are fully indexed\)/);
    assert.match(p, /Whale-sized transfers \(100,000 USDC or EURC or more, each transaction counted once\): 3\n/, "3 transfers, not 6 sender and recipient rows");
    assert.match(p, /Whale-sized volume: USDC 1,500,000\.00 \(2 transactions\); EURC 200,000\.00 \(1 transactions\)\. USDC and EURC are never added together\./);
    assert.match(p, /All indexed transfers \(any size\): USDC: 3 transfers, volume 1,500,050\.00; EURC: 1 transfers, volume 200,000\.00\./);
    assert.ok(!p.includes("1,700,000") && !p.includes("1700000"), "USDC and EURC are not summed");
    for (const h of LEGACY_HEADERS) assert.ok(!p.includes(h), `legacy section left out: ${h}`);
    for (const w of ["0xlegacytopwallet", "0xlegacysender", "0xlegacyrecipient"]) assert.ok(!p.includes(w), `no stale legacy wallet: ${w}`);
    assert.deepEqual(legacyQueries, [], "the legacy tables are not read in adaptive mode");
    assert.match(p, /Not provided in this mode: wallet rankings, the recent whale list, token rankings and trending lists/);
    assert.match(p, /ADAPTIVE-MODE DATA RULES/); assert.ok(p.includes("LENSORA V2 EVIDENCE"), "the existing V2 evidence block is still appended");
    assert.ok(p.indexOf("ADAPTIVE-MODE DATA RULES") < p.indexOf("LENSORA V2 EVIDENCE"));
  } finally { await s.store.close(); }
});

test("a true zero in a complete window is reported as zero; the same window can still list small transfers", async () => {
  const s = await v2(48 * 3600, { transfers: false });
  try {
    const { store } = s; // one small transfer only
    const b = 100; const { transfers: t } = canonicalOf([rawLog({ from: addr(7), to: addr(8), value: 50n * U18, block: b, index: 0, tx: 9 })]);
    await store.commitRange({ start: b, end: b, transfers: t }); await store.setBlockTimestamps(new Map([[b, NOW - 600]])); await store.applyAggregates();
    s.runtime.scanner.snapshot = () => ({ status: "healthy", head: b, lastSuccessAt: Date.now(), failStreak: 0 });
    const p = await prompt(s.runtime);
    assert.match(p, /Data status: OK/); assert.match(p, /each transaction counted once\): 0\n/, "a complete window with no whale transfer says 0");
    assert.match(p, /USDC: 1 transfers, volume 50\.00; EURC: 0 transfers, volume 0\.00/);
  } finally { await s.store.close(); }
});

test("partial window: the figures are marked as lower bounds; with nothing indexed yet they are 'not available', never zero", async () => {
  const young = await v2(2 * 3600);
  try {
    const p = await prompt(young.runtime);
    assert.match(p, /Data status: PARTIAL \(indexing started 2h \d+m ago/); assert.match(p, /PARTIAL: the 24-hour window is not fully indexed, so every figure below is a lower bound\. Say so whenever you quote one\./);
    assert.match(p, /each transaction counted once\): 3\n/, "the lower bounds are still given");
  } finally { await young.store.close(); }
  const empty = await v2(2 * 3600, { transfers: false });
  try {
    const p = await prompt(empty.runtime);
    assert.match(p, /Data status: PARTIAL/); assert.match(p, /Whale-sized transfers \(100,000 or more\): NOT AVAILABLE yet \(nothing is indexed in the window so far; this is not zero\)\./);
    assert.match(p, /USDC: NOT AVAILABLE yet \(not zero\); EURC: NOT AVAILABLE yet \(not zero\)/);
    assert.ok(!/: 0 transfers|volume 0\.00|each transaction counted once\): 0/.test(p), "no zero is presented for unknown data");
  } finally { await empty.store.close(); }
});

test("unavailable (no V2 store, or the figures cannot be computed): the model is told so and is given no number", async () => {
  for (const runtime of [
    { mode: "adaptive", config: loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true" }), readStore: async () => null, scanner: null },
    { mode: "adaptive", config: loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true" }), readStore: async () => { throw new Error("db gone"); }, scanner: null },
  ]) {
    const p = await prompt(runtime);
    assert.match(p, /Data status: UNAVAILABLE/); assert.match(p, /NOT AVAILABLE right now\. Do not state, estimate or infer any 24-hour count or volume, and never present them as zero\./);
    assert.ok(!/Whale-sized|All indexed transfers|volume \d/.test(p), "no figure of any kind");
    for (const h of LEGACY_HEADERS) assert.ok(!p.includes(h)); assert.ok(!p.includes("0xlegacy")); assert.deepEqual(legacyQueries, []);
  }
});

test("legacy and shadow modes are unchanged: the original statistics block, byte for byte, and the legacy lists", async () => {
  for (const runtime of [null, { mode: "legacy", readStore: async () => null }, { mode: "shadow", readStore: async () => null }]) {
    const p = await prompt(runtime);
    assert.ok(p.includes("CURRENT NETWORK STATS:\n- Total whale transactions: 6\n- Tracked wallets: 2\n- Tokens seen: 1\n- Whale transactions (last 24h): 6\n- Volume (last 24h): 3400000.00\n"), "the original block (its row counting is deliberately left as it was)");
    assert.ok(p.includes("TOP 20 WALLETS BY VOLUME:\n1. 0xlegacytopwallet | volume: 123456.50 | txs: 9 | score: 0.5\n2. 0xlegacysecond | volume: 100.25 | txs: 2 | score: 0.1\n"));
    assert.ok(p.includes("TRENDING (last 24 hours):\n1. USDC | txs: 4 | volume: 3000000.00\n2. EURC | txs: 2 | volume: 400000.00\n"));
    assert.ok(p.includes("RECENT WHALE TRANSACTIONS:\n0x") && p.includes("TOP TOKENS BY ACTIVITY:\n1. USDC | transfers: 6 | wallets: 4"));
    assert.ok(!/Data status|ADAPTIVE-MODE DATA RULES|LENSORA V2 EVIDENCE/.test(p), "nothing of the adaptive block");
    assert.ok(legacyQueries.length >= 6, "the legacy queries still run");
  }
});

test("the Ask Arc interface is unchanged", async () => {
  assert.deepEqual(Object.keys(require(path.join(tmp, "src/appkit/askArc"))), ["askArc"]);
  assert.equal(ask.length, 1, "askArc(question, ip = \"unknown\"), as before");
  assert.deepEqual(await ask("x", "10.9.9.9"), { success: false, error: "Lütfen geçerli bir soru girin." });
  const server = fs.readFileSync(path.join(ROOT, "src/dashboard/server.js"), "utf8");
  assert.equal((server.match(/await askArc\(question, ip\)/g) || []).length, 2, "/api/ask and /api/explain-tx call it exactly as before");
});
