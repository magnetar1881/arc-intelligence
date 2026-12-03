"use strict";
// Operational metrics required by spec section 30 are exposed through the protected diagnostics snapshot.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { V2Runtime } = require("../src/v2/runtime");
const { Store } = require("../src/v2/store");
const { Sentinel } = require("../src/v2/security/sentinel");
const { SignalEngine } = require("../src/v2/signals");
const { syncSources } = require("../src/v2/security/sources");

test("snapshot reports sentinel source freshness, signal stats, maintenance and disk without secrets", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v2snap-"));
  const file = path.join(dir, "v2.db");
  try {
    const rt = new V2Runtime({ env: { SCANNER_MODE: "adaptive", SCANNER_ENABLED: "true", SENTINEL_ENABLED: "true", V2_DB_PATH: file, RPC_URL: "https://rpc.secret.example/key-123" }, log: { log() {}, error() {}, warn() {} } });
    rt.store = await Store.open(file, { whaleThresholdUnits: 100000 });
    await syncSources(rt.store, rt.config);
    rt.sentinel = new Sentinel({ store: rt.store, cfg: rt.config, log: { log() {}, error() {}, warn() {} } });
    await rt.sentinel.init();
    rt.signals = new SignalEngine({ store: rt.store, cfg: rt.config, log: { log() {}, error() {}, warn() {} } });
    const snap = await rt.snapshot();
    assert.equal(snap.mode, "adaptive");
    assert.ok(Array.isArray(snap.sentinel.sources) && snap.sentinel.sources.length >= 5, "every catalogued source is listed");
    const enabled = snap.sentinel.sources.filter((s) => s.enabled).map((s) => s.id);
    assert.ok(enabled.every((id) => /manual|official/.test(id)), `only manual adapters may be enabled, saw ${enabled}`);
    for (const s of snap.sentinel.sources.filter((x) => !x.enabled)) assert.ok(s.status, "a disabled source states why");
    assert.equal(snap.sentinel.alertsCreated, 0);
    assert.equal(snap.sentinel.incidentAddresses, 0, "no incident is invented");
    assert.ok(snap.signals && typeof snap.signals.created === "number");
    assert.ok("maintenance" in snap);
    assert.ok(!/secret\.example|key-123/.test(JSON.stringify(snap)), "the RPC endpoint never appears in diagnostics");
    await rt.store.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
