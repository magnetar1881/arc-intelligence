"use strict";
// public/wallet.html: when only the token-transfer request fails, the page must not show "Tokens: 0",
// must not turn the story's token figures into zeros, and must not overwrite earlier successful data.
// The page's real script runs against a stand-in DOM and a stand-in fetch.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const HTML = fs.readFileSync(path.join(__dirname, "..", "public", "wallet.html"), "utf8");
const ADDR = "0x" + "ab".repeat(20);
const OTHER = "0x" + "cd".repeat(20);
const KEY = "lensora_wallet_history_" + ADDR;
const NOW_S = Math.floor(Date.now() / 1000);
const TX_ROWS = [
  { hash: "0x" + "01".repeat(32), from: OTHER, to: ADDR, value: "2000000000000000000", isError: "0", timeStamp: String(NOW_S - 60), input: "0x" },
  { hash: "0x" + "02".repeat(32), from: ADDR, to: OTHER, value: "1000000000000000000", isError: "0", timeStamp: String(NOW_S - 120), input: "0x" },
];
const TOK_ROWS = [1, 2, 3].map((i) => ({ hash: "0x" + String(i).repeat(64), from: OTHER, to: ADDR, contractAddress: "0x" + "ee".repeat(20), value: "1000000", timeStamp: String(NOW_S - i * 10) }));

class Elem {
  constructor(tag = "div") {
    this.tag = tag; this.children = []; this.style = {}; this.dataset = {}; this._text = "";
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); if (v === "" || v === null) this.children = []; }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { cs.forEach((c) => this.children.push(c)); }
  setAttribute() {} getAttribute() { return null; } addEventListener() {} removeEventListener() {}
  querySelector() { return new Elem(); } querySelectorAll() { return []; } insertBefore(c) { this.children.push(c); return c; }
  remove() {} focus() {} click() {} closest() { return null; } replaceChildren() { this.children = []; }
}
function textOf(e) { return [e._text, ...e.children.map(textOf)].join(" "); }

// Runs the page script once. `net` maps a proxy path to { ok, body } (anything missing answers 503).
async function runPage({ net, session = {} }) {
  const ids = new Set([...HTML.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const els = new Map();
  const storage = new Map(Object.entries(session));
  const calls = [];
  const document = {
    getElementById: (id) => (ids.has(id) ? (els.get(id) || els.set(id, new Elem()).get(id)) : null),
    createElement: (t) => new Elem(t), createTextNode: (t) => { const e = new Elem("#text"); e.textContent = t; return e; },
    querySelector: () => new Elem(), querySelectorAll: () => [], addEventListener() {}, body: new Elem("body"), title: "",
  };
  const fetch = async (url) => {
    const u = String(url); calls.push(u);
    const key = Object.keys(net).find((k) => u.startsWith(k));
    const r = key ? net[key] : { ok: false, body: {} };
    return { ok: r.ok, status: r.ok ? 200 : 503, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  };
  const script = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("async function init"));
  const patched = script.replace(/\ninit\(\);\s*$/, "\nwindow.__initDone = init();");
  assert.notEqual(patched, script, "the page's init() call was found");
  const ctx = vm.createContext({
    document, fetch, console, URL, Intl, BigInt, Date, Math, JSON, Promise, Number, String, Array, Object, parseInt, parseFloat, isFinite, setTimeout, clearTimeout,
    window: { location: { pathname: "/wallets/" + ADDR, search: "", origin: "https://lensora.test", href: "https://lensora.test/wallets/" + ADDR }, addEventListener() {} },
    location: { pathname: "/wallets/" + ADDR, search: "" },
    sessionStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { clipboard: { writeText: async () => {} } },
  });
  vm.runInContext(patched, ctx);
  await ctx.window.__initDone;
  const text = (id) => (els.get(id) ? els.get(id).textContent : null);
  return { text, textOf: (id) => (els.get(id) ? textOf(els.get(id)) : ""), display: (id) => els.get(id) && els.get(id).style.display, storage, calls };
}

const TX_OK = { "/api/explorer/txlist": { ok: true, body: { status: "1", message: "OK", result: TX_ROWS } } };

test("tokentx fails, nothing cached: Tokens shows a dash, the story says unavailable, and nothing misleading is stored", async () => {
  const p = await runPage({ net: { ...TX_OK, "/api/explorer/tokentx": { ok: false, body: { error: "explorer_rate_limited" } } } });
  assert.equal(p.text("s-tok"), "—", "not 0");
  assert.match(p.textOf("story-body"), /Token transfers\s+unavailable/);
  assert.match(p.textOf("story-body"), /EURC in \(window\)\s+unavailable/);
  assert.match(p.textOf("story-body"), /USDC in \(window\)\s+2\.00 USDC/, "the native USDC figures still come from txlist");
  assert.equal(p.text("s-partial-note"), "Token transfers are temporarily unavailable.");
  assert.equal(p.display("s-partial-note"), "block");
  const saved = JSON.parse(p.storage.get(KEY));
  assert.equal(saved.tokRows, null); assert.equal(saved.tokCount, null);
  assert.equal(saved.txRows.length, 2, "the transactions that did load are kept");
});

test("tokentx fails with earlier successful data cached: the cached token data is kept, not overwritten with zero", async () => {
  const session = { [KEY]: JSON.stringify({ txRows: [], tokRows: TOK_ROWS, tokCount: 3, behavior: "Active", nativeIn: "0", nativeOut: "0" }) };
  const p = await runPage({ session, net: { ...TX_OK, "/api/explorer/tokentx": { ok: false, body: {} } } });
  assert.equal(p.text("s-tok"), "3");
  assert.equal(p.text("s-partial-note"), "Token transfers are temporarily unavailable. Showing the last loaded token data.");
  const saved = JSON.parse(p.storage.get(KEY));
  assert.equal(saved.tokRows.length, 3, "earlier successful token data survives");
  assert.equal(saved.tokCount, 3);
  assert.equal(saved.txRows.length, 2, "while the fresh transactions replace the old ones");
});

test("a successful token request with no transfers is a real zero", async () => {
  const empty = { status: "0", message: "No token transfers found", result: [] };
  const p = await runPage({ net: { ...TX_OK, "/api/explorer/tokentx": { ok: true, body: empty } } });
  assert.equal(p.text("s-tok"), "0");
  assert.match(p.textOf("story-body"), /Token transfers\s+0/);
  assert.equal(JSON.parse(p.storage.get(KEY)).tokRows.length, 0);
  assert.equal(p.display("s-partial-note"), "none");
});

test("a successful token request shows its count and stores it", async () => {
  const p = await runPage({ net: { ...TX_OK, "/api/explorer/tokentx": { ok: true, body: { status: "1", message: "OK", result: TOK_ROWS } } } });
  assert.equal(p.text("s-tok"), "3");
  assert.equal(JSON.parse(p.storage.get(KEY)).tokCount, 3);
  assert.equal(p.display("s-partial-note"), "none");
});

test("the transaction fallback and the last-loaded path are unchanged", async () => {
  // txlist down, arc-scan up: history comes from the fallback
  const viaScan = await runPage({ net: {
    "/api/explorer/txlist": { ok: false, body: {} }, "/api/explorer/tokentx": { ok: true, body: { status: "1", result: TOK_ROWS } },
    "/api/arcscan/txlist": { ok: true, body: { status: "1", message: "OK", result: TX_ROWS } } } });
  assert.equal(viaScan.text("s-txs"), "2");
  // both down, nothing cached: the page says so instead of showing zeros
  const none = await runPage({ net: {} });
  assert.match(none.textOf("tx-list") + none.text("s-partial-note"), /History temporarily unavailable/);
  // both down, an older payload with unknown tokens: still unknown, never zero
  const session = { [KEY]: JSON.stringify({ txRows: TX_ROWS, tokRows: null, tokCount: null, behavior: "Active", nativeIn: "0", nativeOut: "0" }) };
  const cached = await runPage({ net: {}, session });
  assert.equal(cached.text("s-tok"), "—");
  assert.equal(cached.text("s-partial-note"), "Showing last loaded history.");
  assert.match(cached.textOf("story-body"), /Token transfers\s+unavailable/);
});
