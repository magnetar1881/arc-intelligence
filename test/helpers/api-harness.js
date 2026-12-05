"use strict";
// Boots the real V2 API router over HTTP against a real temporary store. The caller seeds data through `store`.

const path = require("path");
const express = require("express");
const { Store } = require("../../src/v2/store");
const { createApiRouter } = require("../../src/v2/api");
const { loadConfig } = require("../../src/v2/config");
const { tmpDir } = require("./v2-fixtures");

async function bootApi({ env = {}, scanner, aiLlm, legacy = false } = {}) {
  const t = tmpDir();
  if (typeof env === "function") env = env(t.dir);
  const store = await Store.open(path.join(t.dir, "v2.db"));
  if (legacy) await store.db.exec("CREATE TABLE IF NOT EXISTS whales (id INTEGER PRIMARY KEY, txHash TEXT, wallet TEXT, token TEXT, amount REAL, type TEXT, source TEXT, direction TEXT, timestamp TEXT); CREATE TABLE IF NOT EXISTS signals (id INTEGER PRIMARY KEY, type TEXT, asset TEXT, confidence TEXT, explanation TEXT, created_at TEXT); INSERT INTO signals (type, asset, confidence, explanation, created_at) VALUES ('smart_cluster', 'USDC', 'high', 'old heuristic', '2026-01-01 00:00:00');");
  const dbPath = path.join(t.dir, "v2.db");
  const config = loadConfig({ SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", API_RATE_LIMIT_PER_MIN: "10000", V2_DB_PATH: dbPath, ...env });
  const snap = scanner === undefined ? { status: "healthy", head: 5002, lastSuccessAt: Date.now(), failStreak: 0 } : scanner;
  const runtime = { config, mode: "adaptive", store, scanner: snap ? { snapshot: () => snap } : null, aiLlm, readStore: async () => store, snapshot: async () => ({ mode: "adaptive", scanner: snap }) };
  const app = express();
  const router = createApiRouter({ runtime });
  app.use("/api/v2", router);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v2`;
  const get = async (p, init) => { const r = await fetch(base + p, init); let body = null; try { body = await r.json(); } catch (_) { /* no body */ } return { status: r.status, headers: r.headers, body }; };
  return { base, get, router, store, runtime, config, cleanup: async () => { await new Promise((r) => server.close(r)); await router.close(); await store.close(); t.cleanup(); } };
}

module.exports = { bootApi };
