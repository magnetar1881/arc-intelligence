"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Store } = require("../src/v2/store");
const { validateIncident, importIncidents, loadIncidentIndex } = require("../src/v2/security/incidents");
const { syncSources, readCurated, sourceStatus, CATALOG } = require("../src/v2/security/sources");
const { evaluateTransfer } = require("../src/v2/security/rules");
const { traceExposure } = require("../src/v2/security/graph");
const { compare } = require("../src/v2/security/anomalies");
const { addr, tmpDir, U18, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const BAD = addr(0xbad), VICTIM = addr(0x71c), USER = addr(0x5e1), BRIDGE = addr(0xb21d), MIXER = addr(0x31);
const record = (over = {}) => ({
  id: "TEST-INC-1", sourceUrl: "https://example.org/report", chainId: 5042, title: "Synthetic fixture incident", classification: "exploit", confidence: "confirmed", status: "verified",
  verifiedAt: "2026-11-01T00:00:00Z", addresses: [{ address: BAD, role: "exploiter" }, { address: VICTIM, role: "victim" }], evidenceTxs: [], ...over,
});
const transfer = (over = {}) => ({ chainId: 5042, txHash: "0x" + "ab".repeat(32), logIndex: 1, blockNumber: 100, from: BAD, to: USER, asset: "USDC", assetRaw: 1n * U18, kind: "TRANSFER", blockTimestamp: 1790000000, ...over });
const indexOf = (rec) => new Map([[BAD, [{ ...rec, address: BAD, role: "exploiter", id: rec.id, source_url: rec.sourceUrl, classification: rec.classification, confidence: rec.confidence, status: rec.status }]]]);

async function withStore(fn) {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "s.db"));
  try { await fn(store); } finally { await store.close(); t.cleanup(); }
}

test("incident validation is strict and sanitizes external text", () => {
  assert.throws(() => validateIncident(record({ sourceUrl: "http://insecure.example" }), "manual-verified"), /https/);
  assert.throws(() => validateIncident(record({ chainId: 1 }), "manual-verified"), /5042/);
  assert.throws(() => validateIncident(record({ addresses: [{ address: "0x123", role: "exploiter" }] }), "manual-verified"), /address/);
  assert.throws(() => validateIncident(record({ verifiedAt: undefined }), "manual-verified"), /verifiedAt/);
  assert.throws(() => validateIncident(record({ classification: "made_up" }), "manual-verified"), /classification/);
  const ok = validateIncident(record({ title: "<script>alert(1)</script>Report\u0000" }), "manual-verified");
  assert.ok(!/[<>\u0000]/.test(ok.title));
  assert.equal(validateIncident(record({ status: "weird" }), "manual-verified").status, "unverified", "unknown status never becomes verified");
});

test("external sources stay blocked and disabled, the shipped curated file has no incidents", async () => {
  assert.equal(readCurated().length, 0, "no incident is invented");
  await withStore(async (store) => {
    await syncSources(store, { externalEnabled: true, manualEnabled: true });
    const rows = await sourceStatus(store);
    for (const id of ["forta", "chainabuse", "scamsniffer", "blocksec", "defihacklabs"]) {
      const r = rows.find((x) => x.id === id);
      assert.equal(r.enabled, false, `${id} must stay disabled even if EXTERNAL_SECURITY_SOURCES_ENABLED is set`);
      assert.equal(r.status, "blocked");
      assert.ok(/Probed 2026-11-30/.test(r.note), "the verification evidence is recorded");
    }
    assert.equal(rows.find((x) => x.id === "manual-verified").enabled, true);
  });
  assert.ok(CATALOG.filter((c) => c.kind !== "manual").every((c) => c.enableable === false));
});

test("severity and confidence are separate fields and follow the verification state", () => {
  const strong = evaluateTransfer(transfer(), indexOf(record()));
  assert.equal(strong.length, 1);
  assert.equal(strong[0].severity, "Critical");
  assert.equal(strong[0].confidence, "confirmed");
  assert.equal(strong[0].rule, "R1_incident_funds_moved");

  const medium = evaluateTransfer(transfer(), indexOf(record({ confidence: "medium" })))[0];
  assert.equal(medium.severity, "High", "verified but not high confidence is never Critical");
  assert.equal(medium.confidence, "medium");

  const unverified = evaluateTransfer(transfer(), indexOf(record({ status: "unverified" })))[0];
  assert.equal(unverified.severity, "Medium", "unverified intelligence is never presented as confirmed fact");
  assert.equal(unverified.confidence, "low");
  assert.ok(unverified.limitations.some((l) => /not verified/i.test(l)));
});

test("a one unit transfer from an incident address still alerts (independent of the 100,000 threshold)", () => {
  const d = evaluateTransfer(transfer({ assetRaw: 1n * U18 }), indexOf(record()));
  assert.equal(d.length, 1);
  assert.equal(d[0].severity, "Critical");
});

test("sending to an incident address does not classify the sender as malicious", () => {
  const idx = new Map([[BAD, [{ id: "TEST-INC-1", source_url: "https://example.org/report", classification: "exploit", confidence: "confirmed", status: "verified", role: "exploiter" }]]]);
  const big = evaluateTransfer(transfer({ from: USER, to: BAD, assetRaw: 500n * U18 }), idx)[0];
  assert.equal(big.rule, "R1_transfer_to_incident_address");
  assert.equal(big.severity, "Medium");
  assert.equal(big.confidence, "low");
  assert.ok(big.limitations.some((l) => /NOT classified as malicious/.test(l)));
  const dust = evaluateTransfer(transfer({ from: USER, to: BAD, assetRaw: 1n * U18 }), idx)[0];
  assert.equal(dust.severity, "Informational", "dust (address poisoning) is informational");
  const victim = new Map([[VICTIM, [{ id: "TEST-INC-1", source_url: "https://example.org/report", classification: "exploit", confidence: "confirmed", status: "verified", role: "victim" }]]]);
  assert.equal(evaluateTransfer(transfer({ from: VICTIM, to: USER }), victim)[0].severity, "Informational", "a victim moving funds is not a threat");
});

test("phishing and scam records use the known-malicious rule and stay below Critical", () => {
  const d = evaluateTransfer(transfer(), indexOf(record({ classification: "phishing" })))[0];
  assert.equal(d.rule, "R2_known_malicious_address_activity");
  assert.equal(d.severity, "High");
});

test("bridge and privacy contracts record where visibility ends and never raise risk on their own", () => {
  const boundaryOf = (a) => (a === BRIDGE ? { label: "Example bridge", category: "bridge" } : a === MIXER ? { label: "Example privacy contract", category: "privacy" } : null);
  const viaBridge = evaluateTransfer(transfer({ to: BRIDGE }), indexOf(record()), { boundaryOf })[0];
  assert.equal(viaBridge.severity, "Critical", "severity comes from the incident evidence, not from the bridge");
  assert.ok(/visibility|not known|not visible/i.test(viaBridge.explanation + viaBridge.limitations.join(" ")));
  assert.ok(viaBridge.evidence.some((e) => e.type === "visibility_boundary" && e.label === "Example bridge"));
  // an ordinary wallet using a privacy contract has no incident evidence, so nothing is produced
  assert.equal(evaluateTransfer(transfer({ from: USER, to: MIXER }), new Map(), { boundaryOf }).length, 0);
  assert.equal(evaluateTransfer(transfer({ from: USER, to: MIXER }), indexOf(record()), { boundaryOf }).length, 0, "the sender is not an incident address");
});

test("alert drafts carry every required field and a deterministic dedupe key", () => {
  const d = evaluateTransfer(transfer(), indexOf(record()))[0];
  for (const k of ["category", "severity", "confidence", "rule", "asset", "assetRaw", "txHash", "addresses", "blockTimestamp", "evidence", "explanation", "limitations", "dedupeKey"]) assert.ok(d[k] !== undefined && d[k] !== null, `missing ${k}`);
  assert.equal(d.dedupeKey, evaluateTransfer(transfer(), indexOf(record()))[0].dedupeKey);
  assert.ok(d.evidence.some((e) => e.type === "transaction" && /^https:/.test(e.explorerUrl)));
});

test("bounded graph traversal respects hop, node and edge limits and stops at bridges", async () => {
  await withStore(async (store) => {
    const N = (i) => addr(0x1000 + i);
    const mk = (from, to, i) => canonicalOf([rawLog({ from, to, value: 5n * U18, block: 100 + i, index: 0, tx: i })]).transfers[0];
    // chain N0 -> N1 -> N2 -> N3 -> N4, plus N1 -> BRIDGE
    const edges = [[N(0), N(1)], [N(1), N(2)], [N(2), N(3)], [N(3), N(4)], [N(1), BRIDGE]];
    await store.commitRange({ start: 100, end: 110, transfers: edges.map(([f, t], i) => mk(f, t, i + 1)) });
    const boundaryOf = (a) => (a === BRIDGE ? { label: "Example bridge", category: "bridge" } : null);
    const g = await traceExposure(store, N(0), { fromBlock: 0, maxHops: 2, boundaryOf });
    assert.ok(g.edges.every((e) => e.hop <= 2), "never exceeds the hop limit");
    assert.ok(!g.edges.some((e) => e.to === N(3) || e.to === N(4)), "hop 3 and 4 are not traversed");
    assert.equal(g.truncated, true, "the stop at the hop limit is reported");
    assert.equal(g.boundaries.length, 1);
    assert.ok(/not known|not visible/i.test(g.boundaries[0].visibility));
    assert.ok(!g.edges.some((e) => e.from === BRIDGE), "traversal stops at the bridge");
    const tiny = await traceExposure(store, N(0), { fromBlock: 0, maxHops: 4, maxNodes: 2, boundaryOf });
    assert.equal(tiny.truncated, true, "node limit is enforced and reported");
    const hard = await traceExposure(store, N(0), { maxHops: 99, maxNodes: 99999 });
    assert.ok(hard.bounds.maxHops <= 4 && hard.bounds.maxNodes <= 200, "hard caps cannot be bypassed by configuration");
    assert.match(g.interpretation, /does not identify owners/);
  });
});

test("baseline comparison needs enough history and a large multiple", () => {
  const day = (n) => BigInt(n) * 10n ** 18n;
  assert.equal(compare(day(900000), [day(100000), day(100000)], "USDC"), null, "fewer than 3 baseline days: no alert");
  assert.equal(compare(day(300000), [day(100000), day(100000), day(100000)], "USDC"), null, "3x is not unusual enough");
  const hit = compare(day(600000), [day(100000), day(100000), day(100000)], "USDC");
  assert.ok(hit && hit.strong === false);
  assert.equal(compare(day(50000), [day(1000), day(1000), day(1000)], "USDC"), null, "below the minimum amount: no alert");
  assert.ok(compare(day(2500000), [day(100000), day(100000), day(100000)], "USDC").strong);
});

test("incident import is idempotent and the index only holds non-revoked addresses", async () => {
  await withStore(async (store) => {
    await syncSources(store, {});
    await importIncidents(store, [record()], "manual-verified");
    await importIncidents(store, [record()], "manual-verified");
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_sec_incidents")).n, 1);
    assert.equal((await loadIncidentIndex(store)).has(BAD), true);
    await importIncidents(store, [record({ status: "revoked", correctionNote: "withdrawn by the source" })], "manual-verified");
    assert.equal((await loadIncidentIndex(store)).has(BAD), false, "revoked records stop matching");
  });
});
