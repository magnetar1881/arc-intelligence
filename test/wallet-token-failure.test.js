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
async function runPage({ net, session = {}, wait = true }) {
  const ids = new Set([...HTML.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const els = new Map();
  const storage = new Map(Object.entries(session));
  const calls = [];
  const document = {
    getElementById: (id) => (ids.has(id) ? (els.get(id) || els.set(id, new Elem()).get(id)) : null),
    createElement: (t) => new Elem(t), createTextNode: (t) => { const e = new Elem("#text"); e.textContent = t; return e; },
    querySelector: () => new Elem(), querySelectorAll: () => [], addEventListener() {}, body: new Elem("body"), title: "",
  };
  const fetch = async (url, opts = {}) => {
    const u = String(url); calls.push(u);
    const key = Object.keys(net).find((k) => u.startsWith(k));
    const r = key ? net[key] : { ok: false, body: {} };
    // hang: the request never answers. By default it ends when the page aborts it, hang: "ignore-abort" never ends.
    if (r.hang) {
      return new Promise((_, reject) => {
        if (r.hang !== "ignore-abort" && opts.signal) opts.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return { ok: r.ok, status: r.ok ? 200 : 503, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  };
  const script = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("async function init"));
  const patched = script.replace(/\ninit\(\);\s*$/, "\nwindow.__initDone = init();");
  assert.notEqual(patched, script, "the page's init() call was found");
  const ctx = vm.createContext({
    document, fetch, console, URL, Intl, BigInt, Date, Math, JSON, Promise, Number, String, Array, Object, parseInt, parseFloat, isFinite, clearTimeout, AbortController,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 25)),   // the page's 8 s and 20 s limits, shortened for the test
    window: { location: { pathname: "/wallets/" + ADDR, search: "", origin: "https://lensora.test", href: "https://lensora.test/wallets/" + ADDR }, addEventListener() {} },
    location: { pathname: "/wallets/" + ADDR, search: "" },
    sessionStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { clipboard: { writeText: async () => {} } },
  });
  vm.runInContext(patched, ctx);
  const done = ctx.window.__initDone;
  if (wait) await done;
  const text = (id) => (els.get(id) ? els.get(id).textContent : null);
  return { text, textOf: (id) => (els.get(id) ? textOf(els.get(id)) : ""), display: (id) => els.get(id) && els.get(id).style.display, storage, calls, done };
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

// ── the wallet summary call (/api/wallet/:addr) must not hold the page in its loading state ──
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOK_OK = { "/api/explorer/tokentx": { ok: true, body: { status: "1", message: "OK", result: TOK_ROWS } } };

test("a summary request that never answers does not block the history, token and story sections", async () => {
  const p = await runPage({ wait: false, net: { "/api/wallet/": { hang: "ignore-abort" }, ...TX_OK, ...TOK_OK } });
  await sleep(120);                                         // the rest of the page must not wait for the summary
  assert.equal(p.text("s-txs"), "2", "transactions rendered while the summary is still pending");
  assert.equal(p.text("s-tok"), "3");
  assert.match(p.textOf("story-body"), /USDC in \(window\)\s+2\.00 USDC/);
  assert.ok(p.textOf("tx-list").length > 0 && !/skeleton/.test(p.textOf("tx-list")), "the transaction list left its placeholder");
  assert.equal(p.text("s-sent"), null, "the summary figure is left alone: the static dash of the page stays, never a 0");
});

test("a summary request that outlives its limit is aborted: dashes, and the page still finishes", async () => {
  const p = await runPage({ net: { "/api/wallet/": { hang: true }, ...TX_OK, ...TOK_OK } });   // runPage waits for init to finish
  assert.equal(p.text("s-score"), "—"); assert.equal(p.text("s-sent"), null, "left at the page's static dash, not 0");
  assert.equal(p.text("s-txs"), "2"); assert.equal(p.text("s-tok"), "3");
});

test("an unknown nonce (null) is a dash, a real zero stays 0", async () => {
  const show = async (txCountFrom) => (await runPage({ net: { "/api/wallet/": { ok: true, body: { wallet: ADDR, chainId: 5042, txCountFrom, whaleScore: 1.5, inWhaleIndex: true } }, ...TX_OK, ...TOK_OK } })).text("s-sent");
  assert.equal(await show(null), "—", "unknown is not 0");
  assert.equal(await show(0), "0", "a wallet that really sent nothing");
  assert.equal(await show(12345), "12,345");
  const p = await runPage({ net: { "/api/wallet/": { ok: true, body: { txCountFrom: 3, whaleScore: 1.5, inWhaleIndex: true } }, ...TX_OK, ...TOK_OK } });
  assert.equal(p.text("s-score"), "1.50"); assert.equal(p.text("s-whale"), "Yes");
});

test("every data request of the pages is time-limited, and the home page treats null as unknown", () => {
  const page = HTML;
  for (const call of ["fetchT('/api/wallet/'", "fetchT(PROXY_TX_URL(address)", "fetchT(PROXY_TOK_URL(address)", "fetchT(ARCSCAN_TX_URL(address)",
    "fetchT('/api/explorer/tokens?address='", "fetchT('/api/wallets/'"]) assert.ok(page.includes(call), call);
  assert.ok(!/\bawait fetch\('\/api\/(wallet|wallets|explorer|arcscan)/.test(page), "no unbounded data request is left in init()");
  const home = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(home.includes("txCountFrom!=null") && !home.includes("(d.txCountFrom||0)"), "the home page no longer turns an unknown nonce into 0");
  assert.ok(/AbortController\(\); setTimeout\(\(\)=>ctl\.abort\(\),8000\)/.test(home), "and its wallet call is bounded");
});
