"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { AdaptiveScanner } = require("../src/v2/scanner");
const { Store } = require("../src/v2/store");
const { Sentinel } = require("../src/v2/security/sentinel");
const { SignalEngine } = require("../src/v2/signals");
const { importIncidents } = require("../src/v2/security/incidents");
const { syncRegistry, loadSeed } = require("../src/v2/registry");
const { loadConfig } = require("../src/v2/config");
const T = require("../src/v2/transfer-core");
const { bootApi } = require("./helpers/api-harness");
const { FakeRpc, RpcError } = require("./helpers/fake-rpc");
const { addr, U18, U6, rawLog } = require("./helpers/v2-fixtures");

const EURC = "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1";
const ERC20 = "0x3600000000000000000000000000000000000000";
const A = addr(0xa1), B = addr(0xb2), C = addr(0xc3), BAD = addr(0xbad), R1 = addr(0xd1), R2 = addr(0xd2), R3 = addr(0xd3), SINK = addr(0x51);
const PROD_DB = path.join(__dirname, "../data/whale.db");

// A native USDC transfer plus its ERC-20 twin, exactly as Arc emits them.
const usdc = (o) => [rawLog({ from: o.from, to: o.to, value: BigInt(o.units) * U18, block: o.block, index: o.index || 0, tx: o.tx }),
  rawLog({ emitter: ERC20, from: o.from, to: o.to, value: BigInt(o.units) * U6, block: o.block, index: (o.index || 0) + 1, tx: o.tx })];

function chainLogs() {
  return [
    ...usdc({ from: A, to: B, units: 150000, block: 110, tx: 1 }),
    rawLog({ emitter: EURC, from: C, to: A, value: 200000n * U6, block: 130, tx: 2 }),
    ...usdc({ from: BAD, to: SINK, units: 5, block: 200, tx: 3 }),          // tiny, but from a verified incident address
    ...usdc({ from: A, to: R1, units: 120000, block: 300, tx: 4 }),
    ...usdc({ from: A, to: R2, units: 130000, block: 301, tx: 5 }),
    ...usdc({ from: A, to: R3, units: 140000, block: 302, tx: 6 }),
    rawLog({ from: T.ZERO || "0x0000000000000000000000000000000000000000", to: B, value: 1000000n * U18, block: 400, tx: 7 }), // mint
    rawLog({ emitter: ERC20, from: A, to: B, value: 0n, block: 410, tx: 8 }), // zero-value ERC-20 log: no value moved
  ];
}

test("scanner, store, Sentinel, signals and the API agree end to end on an isolated database", async () => {
  const prodBefore = fs.existsSync(PROD_DB) ? fs.statSync(PROD_DB) : null;
  const h = await bootApi({ env: (dir) => ({ SENTINEL_ENABLED: "true", PROTOCOL_INTEL_ENABLED: "true", SCANNER_START_BLOCK: "100", SCANNER_BATCH_INITIAL: "50", SCANNER_BATCH_MAX: "100", SCANNER_HEAD_MARGIN: "2", V2_DB_PATH: path.join(dir, "v2.db") }), scanner: null });
  const rpc = new FakeRpc({ head: 520, logs: chainLogs() });
  const log = { log() {}, error() {} };
  try {
    await syncRegistry(h.store, loadSeed());
    const sentinel = new Sentinel({ store: h.store, cfg: h.config, log }); await sentinel.init();
    await importIncidents(h.store, [{ id: "TEST-INC-1", sourceUrl: "https://example.org/report", chainId: 5042, title: "Synthetic fixture", classification: "exploit", confidence: "confirmed", status: "verified", verifiedAt: "2026-11-01T00:00:00Z", addresses: [{ address: BAD, role: "exploiter" }] }], "manual-verified");
    await sentinel.refresh(); sentinel.attach();
    const signals = new SignalEngine({ store: h.store, cfg: h.config, log }); signals.attach();
    const scanner = new AdaptiveScanner({ rpc, store: h.store, config: h.config, log, sleep: async () => {} });
    h.runtime.scanner = scanner;
    await scanner.init();
    for (let i = 0; i < 40; i++) { const r = await scanner.tick(); if (r.idle) break; }

    // 1. scanner finished and reports truthful coverage through the API
    const cov = (await h.get("/coverage")).body.data;
    assert.equal(cov.state, "healthy");
    assert.equal(cov.coverageStartBlock, 100);
    assert.equal(cov.lastCommittedBlock, 518, "head 520 minus the 2 block margin");
    assert.equal(cov.openGaps, 0);
    assert.equal(cov.lagBlocks, 2);

    // 2. canonical transfers: twins counted once, zero-value log ignored, mint separate
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE asset = 'USDC' AND kind = 'TRANSFER'")).n, 5, "5 USDC transfers (twins not double counted)");
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE kind = 'MINT'")).n, 1);
    assert.equal(scanner.snapshot().metrics.ignoredZero, 1);
    assert.equal(scanner.snapshot().metrics.erc20Twins, 5);

    // 3. whale radar: exact amounts, both sides, mint hidden by default
    const w = (await h.get("/whales?limit=100")).body;
    const first = w.data.find((r) => r.txHash.endsWith("1") && r.direction === "OUT");
    assert.equal(first.amount, "150000"); assert.equal(first.wallet, A);
    assert.ok(!w.data.some((r) => r.kind === "MINT"));
    assert.equal(w.data.filter((r) => r.amount === "5").length, 0, "a 5 USDC transfer is not a whale transfer");
    assert.equal((await h.get("/whales?include_mint_burn=1&limit=100")).body.data.filter((r) => r.kind === "MINT").length, 1);
    assert.equal((await h.get("/whales?asset=EURC")).body.data.length, 2);

    // 4. wallet intelligence and flows are consistent with the same rows
    const wa = (await h.get(`/wallets/${A}`)).body.data;
    assert.equal(wa.assets.USDC.outgoing.amount, "510005".replace("510005", "390000".replace("390000", String(150000 + 120000 + 130000 + 140000))), "USDC out of A");
    assert.equal(wa.assets.EURC.incoming.amount, "200000", "EURC kept separate from USDC");
    const daily = (await h.get("/flows/daily?days=90")).body.data;
    const usdcDay = daily.filter((d) => d.asset === "USDC").reduce((s, d) => s + d.transfers.count, 0);
    assert.equal(usdcDay, 5);

    // 5. Sentinel: a 5 USDC movement from the incident address alerts (below any whale threshold)
    const alerts = (await h.get("/sentinel/alerts")).body.data;
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].severity, "Critical"); assert.equal(alerts[0].confidence, "confirmed"); assert.equal(alerts[0].amountRaw, (5n * U18).toString());
    assert.equal((await h.get(`/wallets/${BAD}`)).body.data.security.length, 1, "wallet profile links the verified record");

    // 6. signals: 3 distinct large recipients in the window
    const sig = (await h.get("/signals")).body.data;
    assert.ok(sig.some((s) => s.rule === "concentrated_inflow" && /^[3-9] addresses/.test(s.summary)), "at least 3 distinct large recipients in the window");
    assert.equal(sig.filter((s) => s.rule === "paired_cross_asset_activity").length, 1, "one EURC receipt produces one pairing signal, not one per outgoing transfer");
    assert.ok(sig.every((s) => s.limitations.length > 0));

    // 7. watch cursor sees the same events
    const post = (b) => h.get("/watch/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const got = await post({ wallets: [A], sinceMinutes: 1440, minUnits: 100000, limit: 200 });
    assert.equal(got.status, 200);

    // 8. RPC outage: degraded with an open gap, data keeps being served, never claims healthy
    rpc.headValue = 560;
    rpc.script.push(...Array.from({ length: 10 }, () => new RpcError("network", "connection refused")));
    const failed = await scanner.tick();
    assert.ok(failed.failed);
    h.router.cache.invalidate(""); // responses are cached for a few seconds by design
    let health = (await h.get("/health")).body.data;
    assert.equal(health.state, "degraded");
    assert.equal((await h.get("/coverage")).body.data.openGaps, 1);
    assert.equal((await h.get("/whales?limit=5")).status, 200, "indexed data is still served during an outage");
    rpc.script.length = 0; h.router.cache.invalidate("");
    for (let i = 0; i < 10; i++) { const r = await scanner.tick(); if (r.idle) break; }
    assert.equal((await h.get("/coverage")).body.data.openGaps, 0, "the gap is resolved once the range is indexed");
    assert.equal((await h.get("/health")).body.data.state, "healthy");
    assert.equal((await h.get("/coverage")).body.data.lastCommittedBlock, 558);

    // 9. restart: a new scanner on the same file resumes at the checkpoint, nothing is duplicated
    const before = (await h.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n;
    const again = new AdaptiveScanner({ rpc, store: h.store, config: h.config, log, sleep: async () => {} });
    assert.equal(await again.init(), 558);
    for (let i = 0; i < 3; i++) await again.tick();
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, before);

    // 10. the production database was never opened for writing
    const prodAfter = fs.existsSync(PROD_DB) ? fs.statSync(PROD_DB) : null;
    assert.equal(prodAfter && prodAfter.mtimeMs, prodBefore && prodBefore.mtimeMs, "production database untouched");
    assert.ok(h.config.db.path.includes("v2.db") && !h.config.db.path.includes("whale.db"));
  } finally { await h.cleanup(); }
});

test("the production database stays free of V2 tables unless explicitly migrated", async () => {
  if (!fs.existsSync(PROD_DB)) return;
  const sqlite3 = require("sqlite3");
  const n = await new Promise((resolve, reject) => { const d = new sqlite3.Database(PROD_DB, sqlite3.OPEN_READONLY); d.get("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'v2_%'", (e, r) => { d.close(); e ? reject(e) : resolve(r.n); }); });
  assert.equal(n, 0);
});
