"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { sanitizeErrorBodies, errorHandler, redact } = require("../src/v2/safe-errors");

async function boot(logs) {
  const app = express();
  const log = (m) => logs.push(m);
  app.use(sanitizeErrorBodies(log));
  app.use(express.json({ limit: "1kb" }));
  app.get("/leak", (_q, r) => r.status(500).json({ error: "connect ECONNREFUSED https://user:pass@rpc.example/key?token=abc123 at /home/app/src/x.js:10" }));
  app.get("/code", (_q, r) => r.status(502).json({ error: "token_list_unavailable", address: "0x1" }));
  app.get("/client", (_q, r) => r.status(400).json({ error: "Invalid address" }));
  app.get("/throw", () => { throw new Error("SQLITE_ERROR: no such table: secrets at /var/db/whale.db"); });
  app.get("/next", (_q, _r, next) => next(Object.assign(new Error("denied"), { status: 403 })));
  app.post("/body", (_q, r) => r.json({ ok: true }));
  app.use(errorHandler(log));
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("5xx free-text errors become internal_error and are logged without URLs or credentials", async () => {
  const logs = []; const h = await boot(logs);
  const r = await fetch(h.base + "/leak"); const j = await r.json();
  assert.equal(r.status, 500); assert.equal(j.error, "internal_error");
  assert.ok(!/rpc\.example|abc123|\/home\/app|ECONNREFUSED/.test(JSON.stringify(j)));
  assert.equal(logs.length, 1);
  assert.ok(!/rpc\.example|abc123|user:pass/.test(logs[0]), "logged text has the URL and token redacted");
  assert.match(logs[0], /\[url\]/);
  h.close();
});

test("existing short error codes and 4xx messages are untouched", async () => {
  const logs = []; const h = await boot(logs);
  assert.deepEqual(await (await fetch(h.base + "/code")).json(), { error: "token_list_unavailable", address: "0x1" });
  assert.deepEqual(await (await fetch(h.base + "/client")).json(), { error: "Invalid address" });
  assert.equal(logs.length, 0);
  h.close();
});

test("thrown exceptions never return a stack trace or exception text", async () => {
  const logs = []; const h = await boot(logs);
  const r = await fetch(h.base + "/throw"); const body = await r.text();
  assert.equal(r.status, 500); assert.deepEqual(JSON.parse(body), { error: "internal_error" });
  assert.ok(!/SQLITE|whale\.db|at .*\.js/.test(body));
  const r2 = await fetch(h.base + "/next"); assert.equal(r2.status, 403); assert.deepEqual(await r2.json(), { error: "request_error" });
  h.close();
});

test("an oversized or malformed JSON body gives a generic code", async () => {
  const logs = []; const h = await boot(logs);
  const big = await fetch(h.base + "/body", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x: "a".repeat(5000) }) });
  assert.equal(big.status, 413); assert.deepEqual(await big.json(), { error: "payload_too_large" });
  const bad = await fetch(h.base + "/body", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(bad.status, 400); assert.deepEqual(await bad.json(), { error: "bad_request" });
  h.close();
});

test("redact removes URLs, long hex strings and key=value secrets", () => {
  const r = redact("fetch https://a.b/c?key=1 failed 0x" + "ab".repeat(32) + " token=xyz");
  assert.ok(!/a\.b|abab|xyz/.test(r)); assert.match(r, /\[url\]/); assert.match(r, /\[hex\]/);
});
