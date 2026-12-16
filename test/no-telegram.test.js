"use strict";
// Lensora has no chat-bot integration: no link, icon, button, script, setting or dependency for it anywhere.
// The forbidden words are assembled from parts so that this file does not match its own check.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const WORD = ["tele", "gram"].join("");
const PATTERN = new RegExp(`${WORD}|(^|[^a-z0-9])t\\.me\\b|tg://|tg-btn|node-${WORD}-bot-api`, "i"); // also a bare host and the app-scheme link
const ENV_NAMES = /BOT_TOKEN|process\.env\.CHAT_ID|^CHAT_ID=/m; // setting names, case-sensitive (the database schema keeps its chat_id columns)
const SKIP_DIRS = new Set(["node_modules", ".git", "test"]);
const GENERATED = /^(intel\.json|.*report.*\.json)$/; // written at run time and git-ignored: not part of the shipped data
const OWN_SPEC = path.join("docs", "LENSORA_V2_SPEC.md"); // the owner's requirements text, kept verbatim

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name) && dir === ROOT) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out); else if (!GENERATED.test(e.name) && /\.(js|mjs|html|json|md|css|example|txt)$|^\.env\.example$/.test(e.name)) out.push(p);
  }
  return out;
}

test("no source, page, setting, script or document refers to the removed chat integration", () => {
  const all = [...files(ROOT).filter((p) => !p.endsWith(OWN_SPEC) && !/\.zip$/.test(p)), ...fs.readdirSync(__dirname).filter((f) => f.endsWith(".js") && f !== "no-telegram.test.js").map((f) => path.join(__dirname, f))];
  const hits = [];
  for (const p of all) { const text = fs.readFileSync(p, "utf8"); text.split("\n").forEach((line, i) => { if (PATTERN.test(line) || ENV_NAMES.test(line)) hits.push(`${path.relative(ROOT, p)}:${i + 1}: ${line.trim().slice(0, 100)}`); }); }
  assert.deepEqual(hits, [], "no references remain");
});

test("the user-facing JSON under data/ has no link, name or text that points at it", () => {
  const dir = path.join(ROOT, "data");
  const names = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !GENERATED.test(f));
  assert.ok(names.includes("ecosystem.json") && names.includes("real-world-adoption.json") && names.includes("labels.json"), "the project directory, the adoption data and the labels are all checked");
  const bad = [];
  const hostOf = (v) => { try { return new URL(v).hostname.toLowerCase(); } catch (_) { return ""; } };
  const walk = (o, where, f) => {
    if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${where}[${i}]`, f));
    if (o && typeof o === "object") return Object.entries(o).forEach(([k, v]) => { if (PATTERN.test(k)) bad.push(`${f} key ${where}.${k}`); walk(v, `${where}.${k}`, f); });
    if (typeof o !== "string") return;
    const host = hostOf(o); // a link to the chat service, however it is written (t.me, telegram.me, telegram.org, tg://)
    if (PATTERN.test(o) || /(^|\.)t\.me$/.test(host) || o.toLowerCase().startsWith("tg:")) bad.push(`${f} ${where}: ${o.slice(0, 80)}`);
  };
  for (const f of names) walk(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")), "", f);
  assert.deepEqual(bad, [], "no key, value or link in the data files refers to it");
});

test("its code, dependency and settings are gone, not just hidden", () => {
  assert.ok(!fs.existsSync(path.join(ROOT, "src", WORD)), "the module directory is removed");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(!Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((d) => new RegExp(WORD, "i").test(d)), "no dependency in package.json");
  assert.ok(!(pkg.keywords || []).some((k) => new RegExp(WORD, "i").test(k)), "no keyword in package.json");
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8")).packages;
  assert.ok(!Object.keys(lock).some((k) => new RegExp(WORD, "i").test(k)), "no package in the lockfile");
  assert.ok(!Object.keys(lock).some((k) => /(^|\/)(request|request-promise|request-promise-core|@cypress\/request)$/.test(k)), "the HTTP client chain that only it needed is gone too");
  const env = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8"); assert.ok(!ENV_NAMES.test(env) && !/^CHAT_ID/m.test(env) && !new RegExp(WORD, "i").test(env), "no setting in .env.example");
});

test("the pages have no leftover floating button, empty link or orphan style, and still link to the real app pages", () => {
  const dir = path.join(ROOT, "public");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".html"))) {
    const html = fs.readFileSync(path.join(dir, f), "utf8");
    // links filled by a script carry an id, a labelled one carries aria-label: both are intentional
    const emptyAnchors = [...html.matchAll(/<a\b([^>]*)>\s*<\/a>/g)].filter((m) => !/aria-label=|\bid="/.test(m[1]));
    assert.equal(emptyAnchors.length, 0, `${f}: no empty link`);
    assert.ok(!/<a\b[^>]*\bhref=""/.test(html), `${f}: no link with an empty href`);
    assert.ok(!/<a\b[^>]*class="(tg|social)[^"]*"/.test(html), `${f}: no social-style floating link`);
  }
  const index = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  assert.match(index, /\.github-btn\{display:none\}/, "the mobile rule keeps hiding the remaining floating GitHub button");
  assert.ok(!/wallet-track-btn/.test(index), "the helper ids that existed only for the removed link are gone");
  for (const f of ["bridge", "swap", "wallets", "whales", "ecosystem"]) { const h = fs.readFileSync(path.join(dir, `${f}.html`), "utf8"); assert.ok(h.includes("</footer>") && h.includes('class="logo"'), `${f}: header and footer are intact`); }
});

test("the app starts and serves the pages without the removed module", async () => {
  const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "lensora-nochat-")); let child;
  try {
    fs.cpSync(path.join(ROOT, "src"), path.join(tmp, "src"), { recursive: true }); fs.cpSync(path.join(ROOT, "public"), path.join(tmp, "public"), { recursive: true }); fs.mkdirSync(path.join(tmp, "data"));
    for (const f of ["ecosystem.json", "real-world-adoption.json"]) fs.copyFileSync(path.join(ROOT, "data", f), path.join(tmp, "data", f));
    fs.writeFileSync(path.join(tmp, "package.json"), fs.readFileSync(path.join(ROOT, "package.json"))); fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmp, "node_modules"));
    const port = await new Promise((res) => { const s = require("net").createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
    child = require("child_process").spawn(process.execPath, ["src/app.js"], { cwd: tmp, env: { PATH: process.env.PATH, RPC_URL: "https://rpc.invalid.example", DASHBOARD_PORT: String(port), SCANNER_ENABLED: "false" }, stdio: "ignore" });
    const t0 = Date.now(); for (;;) { try { if ((await fetch(`http://127.0.0.1:${port}/api/ecosystem`)).status) break; } catch (_) { /* not up yet */ } if (Date.now() - t0 > 15000) throw new Error("app did not start"); await new Promise((r) => setTimeout(r, 150)); }
    for (const p of ["/", "/ecosystem", "/bridge", "/swap", "/wallets", "/whales", "/api/ecosystem", "/api/ecosystem/adoption"]) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`); const body = await r.text(); assert.equal(r.status, 200, p); assert.ok(!PATTERN.test(body), `${p}: nothing about the removed integration is served`);
    }
  } finally { if (child) { child.kill("SIGTERM"); await new Promise((r) => child.once("exit", r)); } fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("the database keeps its schema and data: only the dead functions that served the removed integration are gone", () => {
  const db = fs.readFileSync(path.join(ROOT, "src", "database", "db.js"), "utf8");
  assert.match(db, /CREATE TABLE IF NOT EXISTS subscriptions/); assert.match(db, /CREATE TABLE IF NOT EXISTS watchlist/); assert.match(db, /UNIQUE\(chat_id, token\)/);
  const api = require(path.join(ROOT, "src", "database", "db.js"));
  for (const gone of ["addSubscription", "removeSubscription", "removeAllSubscriptionsForChat", "getSubscribersForToken", "getSubscriptionsForChat", "addWatch", "removeWatch", "getWatchlistForChat", "getWatchers", "getStrategyWatchers"]) assert.equal(api[gone], undefined, `${gone} is gone`);
  for (const kept of ["insertWhale", "getTopWhales", "getWalletStats", "getAnomalies", "getRecentSignals", "getDigestByToken", "getStablecoinFlow", "getRecentWhaleCluster"]) assert.equal(typeof api[kept], "function", `${kept} stays`);
  setTimeout(() => {}, 0);
});
