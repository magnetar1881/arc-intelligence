"use strict";
// The real application is started from a COPY of the source tree in a temporary directory, so the
// repository's data/whale.db is never read or written by this test.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const sqlite3 = require("sqlite3");

const ROOT = path.join(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-visitors-"));
let child, port;

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const get = (p) => fetch(`http://127.0.0.1:${port}${p}`).then(async (r) => ({ status: r.status, body: await r.text(), headers: r.headers }));
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

test.before(async () => {
  fs.cpSync(path.join(ROOT, "src"), path.join(TMP, "src"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "public"));
  fs.mkdirSync(path.join(TMP, "data"));
  fs.writeFileSync(path.join(TMP, "package.json"), fs.readFileSync(path.join(ROOT, "package.json")));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(TMP, "node_modules"));
  port = await freePort();
  child = spawn(process.execPath, ["src/app.js"], { cwd: TMP, env: { PATH: process.env.PATH, RPC_URL: "https://rpc.invalid.example", DASHBOARD_PORT: String(port), SCANNER_ENABLED: "false", TMPDIR: TMP }, stdio: "ignore" });
  const t0 = Date.now();
  for (;;) { try { const r = await fetch(`http://127.0.0.1:${port}/api/v2/health`); if (r.status) break; } catch (_) { /* not up yet */ } if (Date.now() - t0 > 15000) throw new Error("app did not start"); await new Promise((r) => setTimeout(r, 100)); }
});
test.after(async () => { if (child) { child.kill("SIGTERM"); await new Promise((r) => child.once("exit", r)); } fs.rmSync(TMP, { recursive: true, force: true }); });

function seed(rows) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(path.join(TMP, "data/whale.db"));
    db.serialize(() => {
      for (const [day, ip, p] of rows) db.run("INSERT OR IGNORE INTO pageviews (day, ip, path) VALUES (?, ?, ?)", [day, ip, p]);
      db.close((e) => (e ? reject(e) : resolve()));
    });
  });
}

test("empty state returns zero counts and the privacy metadata", async () => {
  const r = await get("/api/stats/visitors");
  assert.equal(r.status, 200);
  const j = JSON.parse(r.body);
  assert.deepEqual([j.daily, j.weekly, j.monthly], [0, 0, 0], "no data is not turned into invented numbers");
  assert.match(j.unit, /distinct IP addresses/);
  assert.match(j.note, /not a verified unique person/);
  assert.match(j.note, /\/api\/v2\/usage\/summary/);
});

test("counts distinct IPs per window, keeps the original keys, and never exposes an IP", async () => {
  await seed([
    [today(), "203.0.113.10", "/"], [today(), "203.0.113.10", "/whales"], [today(), "203.0.113.11", "/"],
    [daysAgo(3), "203.0.113.12", "/"], [daysAgo(3), "203.0.113.10", "/"],
    [daysAgo(20), "198.51.100.7", "/"], [daysAgo(60), "198.51.100.99", "/"],
  ]);
  const r = await get("/api/stats/visitors");
  const j = JSON.parse(r.body);
  assert.equal(j.daily, 2, "two distinct IPs today even though one visited two paths");
  assert.equal(j.weekly, 3);
  assert.equal(j.monthly, 4, "the 60 day old IP is outside the 30 day window");
  for (const k of ["daily", "weekly", "monthly"]) assert.equal(typeof j[k], "number");
  assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(r.body), "no IP address appears anywhere in the response");
  assert.deepEqual(Object.keys(j).sort(), ["daily", "monthly", "note", "unit", "weekly"], "only additive metadata was introduced");
});

test("the usage summary refuses to claim unique humans and requires the ops token", async () => {
  const r = await get("/api/v2/usage/summary");
  assert.equal(r.status, 404, "aggregate adoption metrics are not public");
  assert.ok(!/unique (humans|people|users)/i.test((await get("/api/stats/visitors")).body.replace(/not a verified unique person/g, "")));
});

test("legacy mode is the default: the real app serves V2 endpoints truthfully without creating V2 tables", async () => {
  const j = JSON.parse((await get("/api/v2/coverage")).body);
  const state = (j.data && (j.data.state || j.data.health)) || j.state;
  assert.ok(["unavailable", "legacy"].includes(String(state)) || /legacy|not enabled|unavailable/i.test(JSON.stringify(j)));
  const db = new sqlite3.Database(path.join(TMP, "data/whale.db"), sqlite3.OPEN_READONLY);
  const n = await new Promise((res, rej) => db.get("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'v2\\_%' ESCAPE '\\'", (e, row) => (e ? rej(e) : res(row.n))));
  db.close();
  assert.equal(n, 0, "legacy mode never creates V2 tables");
});
