"use strict";
// Smoke test of the REAL application, started from a copy of the source tree in a temporary directory.
// No transaction is created, no wallet signature is requested, and no external network endpoint is called.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const BASE_COMMIT = "1f84cce";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-smoke-"));
let child, port;

const git = (args) => spawnSync("git", args, { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 });
const haveBase = git(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]).status === 0;
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const get = async (p, init) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, init); return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) }; };
const text = (r) => r.buf.toString("utf8");

test.before(async () => {
  fs.cpSync(path.join(ROOT, "src"), path.join(TMP, "src"), { recursive: true });
  fs.cpSync(path.join(ROOT, "public"), path.join(TMP, "public"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "data"));
  fs.writeFileSync(path.join(TMP, "package.json"), fs.readFileSync(path.join(ROOT, "package.json")));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(TMP, "node_modules"));
  port = await freePort();
  child = spawn(process.execPath, ["src/app.js"], { cwd: TMP, env: { PATH: process.env.PATH, RPC_URL: "https://rpc.invalid.example", DASHBOARD_PORT: String(port), SCANNER_ENABLED: "false", TMPDIR: TMP }, stdio: "ignore" });
  const t0 = Date.now();
  for (;;) { try { if ((await fetch(`http://127.0.0.1:${port}/api/v2/health`)).status) break; } catch (_) { /* not up */ } if (Date.now() - t0 > 15000) throw new Error("app did not start"); await new Promise((r) => setTimeout(r, 100)); }
});
test.after(async () => { if (child) { child.kill("SIGTERM"); await new Promise((r) => child.once("exit", r)); } fs.rmSync(TMP, { recursive: true, force: true }); });

const EXISTING_PAGES = ["/", "/whales", "/wallets", "/wallets/0x0000000000000000000000000000000000000001", "/swap", "/bridge", "/send", "/daily", "/stablecoins", "/smart-money", "/anomalies", "/portfolio", "/dex", "/ecosystem"];
const NEW_PAGES = ["/whale-radar", "/capital-flows", "/wallet-intelligence", "/protocols", "/sentinel", "/watch", "/developers", "/methodology"];

test("every existing page still serves HTML (Swap, Bridge, Send, Daily included)", async () => {
  for (const p of EXISTING_PAGES) { const r = await get(p); assert.equal(r.status, 200, p); assert.match(r.headers.get("content-type"), /text\/html/, p); assert.ok(r.buf.length > 500, `${p} is not empty`); }
});

test("every new V2 page is served as HTML with a title, description and canonical URL", async () => {
  for (const p of NEW_PAGES) {
    const r = await get(p); assert.equal(r.status, 200, p);
    const h = text(r);
    assert.match(h, /<title>[^<]{10,70}<\/title>/, `${p} title`);
    assert.match(h, /<meta name="description" content="[^"]{40,}/, `${p} description`);
    assert.match(h, new RegExp(`<link rel="canonical" href="https://lensora\\.xyz${p}"`), `${p} canonical`);
  }
});

// The only intended difference from the base commit in the page files: the floating chat-app button (its style rules and its link) was removed.
const BTN = ["tg", "btn"].join("-");
const withoutChatButton = (buf, file) => !file.endsWith(".html") ? buf : Buffer.from(buf.toString("utf8").replace(new RegExp(`<a class="${BTN}"[\\s\\S]*?</a>\\n?`), "").replace(new RegExp(`^\\.${BTN}[^\\n]*\\n`, "gm"), ""));

test("transaction code is byte-identical to the base commit (Swap, Peach, Bridge, Send, wallet signing)", { skip: !haveBase && `base commit ${BASE_COMMIT} is not available` }, async () => {
  const files = ["public/swap.html", "public/bridge.html", "public/send.html", "public/wallet.js", "public/swap-bundle.js", "public/peach-bundle.js", "src/peach-client.js", "src/swap-client.js", "src/appkit/circleKit.js", "public/daily.html"];
  for (const f of files) {
    const base = git(["show", `${BASE_COMMIT}:${f}`]);
    assert.equal(base.status, 0, `${f} exists at base`);
    assert.ok(withoutChatButton(base.stdout, f).equals(fs.readFileSync(path.join(ROOT, f))), `${f} changed since ${BASE_COMMIT}`);
  }
  for (const f of ["wallet.js", "swap-bundle.js", "peach-bundle.js"]) {
    assert.ok((await get("/" + f)).buf.equals(fs.readFileSync(path.join(ROOT, "public", f))), `/${f} is served unchanged`);
  }
});

test("server-side execute routes stay disabled (403) and nothing is signed or sent", async () => {
  for (const p of ["/api/swap/execute", "/api/bridge/execute"]) {
    const r = await get(p, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 403, p);
    const j = JSON.parse(text(r)); assert.equal(j.success, false); assert.match(j.error, /client-only/);
  }
});

test("existing local JSON APIs still answer", async () => {
  for (const p of ["/api/whales", "/api/top", "/api/stats", "/api/intel", "/api/daily", "/api/tokens", "/api/stats/visitors", "/api/v1/signals", "/api/indexed?address=0x0000000000000000000000000000000000000001"]) {
    const r = await get(p); assert.equal(r.status, 200, p); assert.match(r.headers.get("content-type"), /json/, p); JSON.parse(text(r));
  }
});

test("security headers keep the connect-src needed by Circle, LI.FI and the Arc RPC", { skip: !haveBase && "no base commit" }, async () => {
  const csp = (await get("/")).headers.get("content-security-policy") || "";
  const m = csp.match(/connect-src [^;]*/); assert.ok(m, "connect-src present");
  const baseSrc = git(["show", `${BASE_COMMIT}:src/dashboard/server.js`]).stdout.toString();
  const baseM = baseSrc.match(/connect-src [^"]*/);
  assert.equal(m[0], baseM[0].trim(), "connect-src is identical to the base commit");
  assert.ok(m[0].includes("https://api.circle.com"));
});

test("secure headers are present on pages and APIs", async () => {
  for (const p of ["/", "/swap", "/send", "/whale-radar", "/api/whales", "/api/v2/health"]) {
    const h = (await get(p)).headers;
    assert.equal(h.get("x-content-type-options"), "nosniff", p);
    assert.equal(h.get("referrer-policy"), "strict-origin-when-cross-origin", p);
    assert.equal(h.get("x-frame-options"), "SAMEORIGIN", p);
    assert.ok(h.get("content-security-policy"), p);
  }
});

test("unknown API routes and malformed JSON do not leak internals", async () => {
  const bad = await get("/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.ok([400, 413].includes(bad.status), `status ${bad.status}`);
  assert.ok(!/SyntaxError|at .*\.js|node_modules|\/home\//.test(text(bad)), "no stack trace or path in the body");
});

test("the V2 API is mounted, read-only and honest in legacy mode", async () => {
  const cov = JSON.parse(text(await get("/api/v2/coverage")));
  assert.match(JSON.stringify(cov), /unavailable|legacy|not enabled/i);
  assert.equal((await get("/api/v2/whales")).status, 503);
  assert.equal((await get("/api/v2/whales", { method: "DELETE" })).status, 405);
  assert.equal((await get("/api/v2/ops/diagnostics")).status, 404);
  const spec = JSON.parse(text(await get("/api/v2/openapi.json")));
  assert.ok(spec.paths && Object.keys(spec.paths).length >= 20);
});

test("sitemap, robots and llms.txt list the new pages and never claim unsupported things", async () => {
  const sm = text(await get("/sitemap.xml")), rb = text(await get("/robots.txt")), ll = text(await get("/llms.txt"));
  for (const p of NEW_PAGES) assert.ok(sm.includes(`https://lensora.xyz${p}`), `sitemap lists ${p}`);
  assert.match(rb, /Sitemap: https:\/\/lensora\.xyz\/sitemap\.xml/);
  assert.match(ll, /Lensora/);
  assert.ok(!/guarantee|partner(ed|ship)? with|trusted by|real-time security|TVL of/i.test(ll + sm), "no unsupported claims");
});

test("new pages load only same-origin scripts and use no raw HTML injection", async () => {
  for (const p of NEW_PAGES) {
    const h = text(await get(p));
    for (const m of h.matchAll(/<script[^>]+src="([^"]+)"/g)) assert.ok(m[1].startsWith("/"), `${p} loads external script ${m[1]}`);
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(h), `${p} uses unsafe DOM injection`);
  }
  const v2 = text(await get("/v2.js"));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(v2));
});
