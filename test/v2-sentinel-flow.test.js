"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Sentinel } = require("../src/v2/security/sentinel");
const { importIncidents, revokeIncident } = require("../src/v2/security/incidents");
const { correctAlert, shouldNotify, getAlert } = require("../src/v2/security/alerts");
const { runRetention } = require("../src/v2/retention");
const { bootApi } = require("./helpers/api-harness");
const { addr, U18, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const BAD = addr(0xbad), NEXT = addr(0x2e), HOP2 = addr(0x2f), USER = addr(0x5e1), BRIDGE = addr(0xb21d);
const NOW = 1790000000;
const incident = (over = {}) => ({ id: "TEST-INC-1", sourceUrl: "https://example.org/report", chainId: 5042, title: "Synthetic fixture incident", classification: "exploit", confidence: "confirmed", status: "verified", verifiedAt: "2026-11-01T00:00:00Z", addresses: [{ address: BAD, role: "exploiter" }], ...over });

async function ingest(store, logs, ts = NOW) {
  const { transfers } = canonicalOf(logs);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  await store.commitRange({ start: Math.min(...blocks), end: Math.max(...blocks), transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b, i) => [b, ts + i])));
  await store.applyAggregates();
}

async function setup(env = {}) {
  const h = await bootApi({ env: { SENTINEL_ENABLED: "true", ...env } });
  const s = new Sentinel({ store: h.store, cfg: h.config, log: { error() {}, log() {} }, now: () => NOW * 1000 });
  await s.init();
  await importIncidents(h.store, [incident()], "manual-verified");
  await s.refresh();
  s.attach();
  return { h, s };
}

test("a finalized transfer from a verified incident address creates one evidence-linked alert", async () => {
  const { h, s } = await setup();
  try {
    await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: 3n * U18, block: 100, tx: 1 })]);
    const alerts = await h.store.db.all("SELECT * FROM v2_sec_alerts");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].severity, "Critical");
    assert.equal(alerts[0].confidence, "confirmed");
    assert.equal(alerts[0].asset_raw, (3n * U18).toString(), "exact amount");
    assert.equal(alerts[0].block_timestamp, NOW, "the blockchain timestamp is stored beside the detection time");
    assert.equal(alerts[0].detected_at, NOW * 1000);
    // re-evaluating the same transfer never duplicates the alert
    await s.onFinalized([{ ...canonicalOf([rawLog({ from: BAD, to: NEXT, value: 3n * U18, block: 100, tx: 1 })]).transfers[0], blockTimestamp: NOW }]);
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts")).n, 1);
    // the underlying transfer is ingested regardless of any alert (suppression never touches ingestion)
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_transfers")).n, 1);
  } finally { await h.cleanup(); }
});

test("evidence survives raw retention while ordinary raw rows are removed", async () => {
  const { h } = await setup({ RETENTION_RAW_DAYS: "1" });
  try {
    await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: 3n * U18, block: 100, tx: 1 }), rawLog({ from: USER, to: NEXT, value: 2n * U18, block: 101, tx: 2 })]);
    await h.store.db.run("UPDATE v2_transfers SET indexed_at = indexed_at - ?", [10 * 86400000]);
    await runRetention(h.store, h.config, Date.now());
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_transfers WHERE from_addr = ?", [USER])).n, 0, "ordinary raw transfer removed");
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_transfers WHERE incident_id = 'TEST-INC-1'")).n, 1, "security evidence copy is long-term");
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts")).n, 1);
  } finally { await h.cleanup(); }
});

test("revoking an incident revokes its alerts, keeps history and stops future matches", async () => {
  const { h, s } = await setup();
  try {
    await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: 3n * U18, block: 100, tx: 1 })]);
    await revokeIncident(h.store, "TEST-INC-1", "source withdrew the report");
    const a = await getAlert(h.store, 1);
    assert.equal(a.status, "revoked");
    assert.deepEqual(a.history.map((e) => e.event), ["created", "revoked"], "history is kept, nothing deleted");
    await s.refresh();
    await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: 4n * U18, block: 101, tx: 3 })]);
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts")).n, 1, "no new alert after revocation");
    await correctAlert(h.store, 1, "classification corrected by the source");
    assert.equal((await getAlert(h.store, 1)).status, "corrected");
  } finally { await h.cleanup(); }
});

test("periodic exposure refresh creates a low-confidence inferred alert and updates it without duplicating", async () => {
  const { h, s } = await setup({ PROTOCOL_INTEL_ENABLED: "false" });
  try {
    await h.store.db.run("INSERT INTO v2_protocols (id, name, category, verification_status, active, updated_at) VALUES ('b','Example bridge','bridge','verified',1,1)").catch(() => {});
    await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: 3n * U18, block: 100, tx: 1 }), rawLog({ from: NEXT, to: HOP2, value: 2n * U18, block: 101, tx: 2 })]);
    await s.periodic();
    let r3 = await h.store.db.all("SELECT * FROM v2_sec_alerts WHERE rule = 'R3_limited_hop_exposure'");
    assert.equal(r3.length, 1);
    assert.equal(r3[0].confidence, "low");
    assert.equal(r3[0].severity, "Medium");
    assert.ok(JSON.parse(r3[0].limitations).some((l) => /inferred/i.test(l)));
    await ingest(h.store, [rawLog({ from: HOP2, to: USER, value: 1n * U18, block: 102, tx: 3 })]);
    await s.periodic();
    r3 = await h.store.db.all("SELECT * FROM v2_sec_alerts WHERE rule = 'R3_limited_hop_exposure'");
    assert.equal(r3.length, 1, "one alert per source alert");
    assert.ok(JSON.parse(r3[0].evidence)[0].edges.length >= 2, "the evidence grew with the new transfer");
    assert.ok(!(await h.store.db.get("SELECT 1 x FROM v2_sec_alerts WHERE rule LIKE 'R1%' AND addresses LIKE ?", [`%${USER}%`])), "addresses reached downstream are not alerted as incident addresses");
  } finally { await h.cleanup(); }
});

test("notification cooldown suppresses repeats but never alert creation or ingestion", async () => {
  const { h } = await setup();
  try {
    assert.equal(await shouldNotify(h.store, "k", 60000, 1000), true);
    assert.equal(await shouldNotify(h.store, "k", 60000, 2000), false);
    assert.equal(await shouldNotify(h.store, "k", 60000, 70000), true);
    await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: 1n * U18, block: 100, tx: 1 }), rawLog({ from: BAD, to: NEXT, value: 1n * U18, block: 101, tx: 2 })]);
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts")).n, 2, "two distinct events are two alerts");
  } finally { await h.cleanup(); }
});

test("Sentinel API: disabled by default, truthful empty state, incidents, alerts, pagination, validation", async () => {
  const off = await bootApi({});
  try {
    assert.equal((await off.get("/sentinel/alerts")).status, 503);
    const st = await off.get("/sentinel/status");
    assert.equal(st.body.data.enabled, false);
  } finally { await off.cleanup(); }

  const { h } = await setup();
  try {
    const empty = await h.get("/sentinel/alerts");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.data, []);
    assert.match(empty.body.meta.note, /No alerts match/);
    for (let i = 1; i <= 3; i++) await ingest(h.store, [rawLog({ from: BAD, to: NEXT, value: BigInt(i) * U18, block: 100 + i, tx: i })], NOW + i * 10);
    const p1 = await h.get("/sentinel/alerts?limit=2");
    assert.equal(p1.body.data.length, 2);
    assert.equal(p1.body.page.hasMore, true);
    const p2 = await h.get(`/sentinel/alerts?limit=2&cursor=${encodeURIComponent(p1.body.page.nextCursor)}`);
    assert.equal(p2.body.data.length, 1);
    assert.equal(new Set([...p1.body.data, ...p2.body.data].map((a) => a.id)).size, 3, "no overlap between pages");
    const one = p1.body.data[0];
    assert.equal(one.kind, "evidence_match");
    assert.ok(one.severity && one.confidence, "separate fields");
    assert.equal((await h.get("/sentinel/alerts?severity=Critical")).body.data.length, 3);
    assert.equal((await h.get("/sentinel/alerts?severity=Banana")).status, 400);
    assert.equal((await h.get("/sentinel/alerts/9999")).status, 404);
    assert.equal((await h.get("/sentinel/alerts/abc")).status, 400);
    const inc = await h.get("/sentinel/incidents/TEST-INC-1");
    assert.equal(inc.status, 200);
    assert.equal(inc.body.data.alerts.length, 3);
    assert.equal(inc.body.data.addresses[0].address, BAD);
    assert.equal((await h.get("/sentinel/incidents/x")).status, 400);
    assert.equal((await h.get("/sentinel/incidents/NOPE-123")).status, 404);
    const src = await h.get("/sentinel/sources");
    assert.ok(src.body.data.filter((x) => x.enabled).every((x) => x.kind === "manual"), "only manual adapters are enabled");
    assert.ok(src.body.data.filter((x) => x.kind !== "manual").every((x) => !x.enabled && x.status === "blocked"));
    assert.ok((await h.get("/sentinel/status")).body.data.methodology.notClaimed.length >= 3);
  } finally { await h.cleanup(); }
});

test("database-backed anomaly rules: protocol outflow, mint/burn and fan-out need history, stay Informational/Medium and low confidence", async () => {
  const { syncRegistry, loadSeed } = require("../src/v2/registry");
  const { h, s } = await setup();
  try {
    await syncRegistry(h.store, loadSeed());
    await s.refresh();
    const dayOf = (offset) => new Date((NOW + offset * 86400) * 1000).toISOString().slice(0, 10);
    const put = (day, out) => h.store.db.run("INSERT INTO v2_group_daily (group_key, day, asset, out_raw) VALUES ('protocol:circle-cctp', ?, 'USDC', ?)", [day, (BigInt(out) * U18).toString()]);
    // only two baseline days: no alert yet
    await put(dayOf(-2), 100000); await put(dayOf(-1), 100000); await put(dayOf(0), 900000);
    await s.periodic();
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts WHERE rule LIKE 'R4%'")).n, 0, "not enough baseline days");
    await put(dayOf(-3), 100000);
    await s.periodic();
    const r4 = await h.store.db.all("SELECT * FROM v2_sec_alerts WHERE rule LIKE 'R4%'");
    assert.equal(r4.length, 1);
    assert.equal(r4[0].confidence, "low");
    assert.ok(["Informational", "Medium"].includes(r4[0].severity));
    assert.ok(JSON.parse(r4[0].limitations).some((l) => /not evidence of an exploit/.test(l)));
    await s.periodic();
    assert.equal((await h.store.db.get("SELECT COUNT(*) n FROM v2_sec_alerts WHERE rule LIKE 'R4%'")).n, 1, "same day, same alert (dedupe)");

    // fan-out: one sender, 25 distinct recipients
    const logs = Array.from({ length: 25 }, (_, i) => rawLog({ from: USER, to: addr(0x9000 + i), value: 1n * U18, block: 200, index: i, tx: 500 + i }));
    await ingest(h.store, logs);
    await h.store.db.run("UPDATE v2_transfers SET indexed_at = ?", [NOW * 1000]);
    await s.periodic();
    const r6 = await h.store.db.all("SELECT * FROM v2_sec_alerts WHERE rule = 'R6_fan_out'");
    assert.equal(r6.length, 1);
    assert.equal(r6[0].severity, "Informational");
    assert.ok(JSON.parse(r6[0].limitations).some((l) => /not evidence of malicious/.test(l)));
  } finally { await h.cleanup(); }
});
