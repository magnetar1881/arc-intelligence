"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { Store } = require("../src/v2/store");
const R = require("../src/v2/registry");
const T = require("../src/v2/transfer-core");
const { loadConfig } = require("../src/v2/config");
const { bootApi } = require("./helpers/api-harness");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const A = addr(0xa1), B = addr(0xb2);
const P1 = addr(0x901), P2 = addr(0x902), Q1 = addr(0x911);
const TS = Math.floor(Date.UTC(2026, 10, 29, 12) / 1000);

const doc = (extra = {}) => ({
  protocols: [
    { id: "demo-bridge", name: "Demo Bridge", category: "bridge", website: "https://example.com", docsUrl: "https://example.com/docs", verificationStatus: "verified", verifiedAt: "2026-11-30", coverageNote: "test", addresses: [{ address: P1, role: "router", sourceUrl: "https://example.com/a" }, { address: P2, role: "vault", sourceUrl: "https://example.com/b" }] },
    { id: "other-bridge", name: "Other Bridge", category: "bridge", verificationStatus: "verified", verifiedAt: "2026-11-30", addresses: [{ address: Q1, role: "router", sourceUrl: "https://example.com/c" }] },
  ],
  labels: [{ address: addr(0x7001), label: "USDC token", category: "token", sourceUrl: "https://example.com/t", verificationStatus: "verified", verifiedAt: "2026-11-30" }],
  ...extra,
});

async function ingest(store, items, ts = TS) {
  const { transfers } = canonicalOf(items);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  await store.commitRange({ start: Math.min(...blocks), end: Math.max(...blocks), transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, ts])));
  await store.applyAggregates();
}

test("the committed registry seed is valid, verified, sourced from https pages and has no duplicate addresses", () => {
  const reg = R.loadSeed();
  const verified = reg.protocols.filter((p) => p.verificationStatus === "verified");
  assert.equal(verified.length, 11, "the five Arc and Peach protocols are unchanged, plus six DEX and aggregator entries from their own documentation");
  assert.deepEqual(reg.protocols.filter((p) => p.verificationStatus !== "verified").map((p) => p.id), ["pulserank"], "the only provisional entry is the team-submitted PulseRank record");
  const all = [...reg.protocols.flatMap((p) => p.addresses.map((a) => a.address)), ...reg.labels.map((l) => l.address)];
  assert.equal(new Set(all).size, all.length);
  for (const p of verified) {
    assert.equal(p.verificationStatus, "verified");
    assert.match(p.verifiedAt, /^\d{4}-\d{2}-\d{2}$/);
    for (const a of p.addresses) { assert.match(a.address, /^0x[0-9a-f]{40}$/); assert.match(a.sourceUrl, /^https:\/\/((docs\.arc\.io|docs\.peach\.ag|docs\.achswap\.app|docs\.uniswap\.org|docs\.kyberswap\.com|docs\.synthra\.org|docs\.unitflow\.finance)\/|github\.com\/lifinance\/contracts\/blob\/main\/deployments\/arc\.json$)/); }
  }
  const peach = reg.protocols.find((p) => p.id === "peach-aggregator");
  assert.ok(peach.addresses.some((a) => a.address === "0x2528f3190603b85a155d48c31946703d71f921ed")); // router proxy documented by Peach
  assert.ok(!reg.protocols.some((p) => Object.keys(p).some((k) => /tvl|liquidity/i.test(k)))); // no TVL / liquidity fields, notes may only disclaim them
});

test("registry validation rejects bad addresses, insecure urls, unknown categories and duplicates, and sanitizes text", () => {
  const bad = (mut) => { const d = doc(); mut(d); return () => R.validateRegistry(d); };
  assert.throws(bad((d) => { d.protocols[0].addresses[0].address = "0x123"; }), /invalid address/);
  assert.throws(bad((d) => { d.protocols[0].addresses[0].sourceUrl = "http://insecure.example"; }), /invalid https url/);
  assert.throws(bad((d) => { d.protocols[0].category = "casino"; }), /invalid category/);
  assert.throws(bad((d) => { d.protocols[1].addresses[0].address = P1; }), /listed twice/);
  assert.throws(bad((d) => { d.labels[0].address = P2; }), /listed twice/);
  assert.throws(bad((d) => { d.protocols[0].id = "Bad Id!"; }), /invalid protocol id/);
  const d = doc();
  d.protocols[0].name = "<script>alert(1)</script>Demo\u0000";
  d.protocols[0].coverageNote = "line\u0007break";
  const reg = R.validateRegistry(d);
  assert.ok(!/[<>\u0000-\u001f]/.test(reg.protocols[0].name + reg.protocols[0].coverageNote));
  d.protocols[0].verificationStatus = "maybe";
  assert.equal(R.validateRegistry(d).protocols[0].verificationStatus, "unverified"); // unknown status never counts as verified
});

test("registry sync is idempotent and only unverified entries are excluded from flow groups", async () => {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const reg = R.validateRegistry(doc());
    const first = await R.syncRegistry(store, reg);
    const second = await R.syncRegistry(store, reg);
    assert.deepEqual(first, second);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_protocol_addresses")).n, 3);
    const resolve = await R.buildResolver(store);
    assert.deepEqual(resolve(P1).sort(), ["label:bridge", "protocol:demo-bridge"]);
    assert.deepEqual(resolve(addr(0x7001)), []); // token labels never form groups
    assert.deepEqual(resolve(A), []);
    await store.db.run("UPDATE v2_protocol_addresses SET verification_status='unverified' WHERE address=?", [P2]);
    assert.deepEqual((await R.buildResolver(store))(P2), []);
  } finally { await store.close(); t.cleanup(); }
});

test("activation is gated by the feature flag and writes nothing when disabled", async () => {
  const t = tmpDir();
  const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    const off = await R.activateRegistry(store, loadConfig({}), { log() {} });
    assert.equal(off.enabled, false);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_protocols")).n, 0);
    const on = await R.activateRegistry(store, loadConfig({ PROTOCOL_INTEL_ENABLED: "true" }), { log() {} });
    assert.equal(on.enabled, true);
    assert.equal(on.protocols, 12);
    assert.equal((await store.db.get("SELECT COUNT(*) n FROM v2_protocols")).n, 12);
  } finally { await store.close(); t.cleanup(); }
});

test("protocol flows exclude internal transfers and mint/burn, keep USDC and EURC separate, and never claim TVL", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(s.store, R.validateRegistry(doc()));
    s.store.setGroupResolver(await R.buildResolver(s.store));
    await ingest(s.store, [
      rawLog({ from: A, to: P1, value: 100n * U18, block: 10, index: 0, tx: 1 }), //                inflow 100 USDC
      rawLog({ from: P1, to: P2, value: 999n * U18, block: 10, index: 1, tx: 2 }), //               internal, excluded
      rawLog({ from: P2, to: B, value: 40n * U18, block: 10, index: 2, tx: 3 }), //                 outflow 40 USDC
      rawLog({ emitter: T.EURC, from: A, to: P1, value: 7n * U6, block: 11, index: 0, tx: 4 }), //  EURC inflow
      rawLog({ from: T.ZERO, to: P1, value: 5000n * U18, block: 11, index: 1, tx: 5 }), //          mint to a protocol: not a flow
      rawLog({ from: P1, to: Q1, value: 3n * U18, block: 11, index: 2, tx: 6 }), //                 between two different protocols: a real flow of each
    ]);
    const r = await s.get("/protocols/demo-bridge?days=7");
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.totals.USDC.incoming.amount, "100");
    assert.equal(d.totals.USDC.outgoing.amount, "43"); // 40 + 3, the internal 999 is excluded
    assert.equal(d.totals.USDC.netObservedFlow, "57");
    assert.equal(d.totals.USDC.internalTransfersExcluded, 1);
    assert.equal(d.totals.EURC.incoming.amount, "7");
    assert.equal(d.totals.EURC.outgoing.amount, "0");
    assert.ok(!JSON.stringify(d).match(/"tvl"|liquidity":/i));
    assert.ok(d.coverage.limitations.some((l) => /not TVL/i.test(l)));
    assert.ok(d.coverage.limitations.some((l) => /mint and burn/i.test(l)));
    assert.equal(d.uniqueInteractingAddresses.count, 3); // outside counterparties only: A (in), B (out), Q1 (out)
  } finally { await s.cleanup(); }
});

test("label groups treat transfers inside the same label as internal, other flows stay visible", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(s.store, R.validateRegistry(doc()));
    s.store.setGroupResolver(await R.buildResolver(s.store));
    await ingest(s.store, [
      rawLog({ from: A, to: P1, value: 10n * U18, block: 20, index: 0, tx: 1 }),
      rawLog({ from: P1, to: Q1, value: 500n * U18, block: 20, index: 1, tx: 2 }), // bridge -> bridge: internal to label:bridge
    ]);
    const r = await s.get("/flows/groups/label:bridge?days=7");
    assert.equal(r.status, 200);
    const row = r.body.data.find((x) => x.asset === "USDC");
    assert.equal(row.incoming.amount, "10");
    assert.equal(row.outgoing.amount, "0");
    assert.equal(row.internalTransfersExcluded, 1);
    assert.match(r.body.meta.note, /not TVL/i);
  } finally { await s.cleanup(); }
});

test("protocol routes: disabled by default, validated, 404 for unknown ids", async () => {
  const off = await bootApi();
  try {
    const r = await off.get("/protocols");
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "feature_disabled");
  } finally { await off.cleanup(); }
  const on = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(on.store, R.validateRegistry(doc()));
    const list = await on.get("/protocols");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.data.map((p) => p.id).sort(), ["demo-bridge", "other-bridge"]);
    assert.equal(list.body.data[0].verificationStatus, "verified");
    assert.equal((await on.get("/protocols/does-not-exist")).status, 404);
    assert.equal((await on.get("/protocols/Bad_Id")).status, 400);
    assert.equal((await on.get("/protocols/demo-bridge?days=500")).status, 400);
    const empty = await on.get("/protocols/demo-bridge");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.data.daily, []); // truthful empty state, no invented activity
  } finally { await on.cleanup(); }
});
