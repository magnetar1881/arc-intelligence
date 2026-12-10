"use strict";
// AchSwap is a VERIFIED registry entry: its own contracts, taken from its official contract-address documentation.
// Analytics are only the indexed USDC/EURC transfers of those nine addresses; pools, adapters and third-party targets are not registered.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const R = require("../src/v2/registry");
const T = require("../src/v2/transfer-core");
const { Store } = require("../src/v2/store");
const { preserveUnverified } = require("../scripts/lib/registry-preserve");
const { bootApi } = require("./helpers/api-harness");
const { makePage, settle } = require("./helpers/fake-dom");
const { addr, U18, U6, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const SEED = path.join(__dirname, "../src/v2/registry/official-arc.json");
const DOC = "https://docs.achswap.app/technical/contract-addresses/";
const EXPECTED = [ // [address as printed in the official documentation, role keyword]
  ["0xF69036De0e32566CfF7C79c29229D441cdE3e48E", "AchRouteExecutorV2"], ["0x5D5B486D032Da0B9d02651375CEe1107D40bef0b", "AchSponsoredExecutorV3"],
  ["0xb0C2B0acb9c13079dDd871eDaF43Aabf6e88C530", "V2 Factory"], ["0x52FE40c00530db2e43d01652f903870571A14AFD", "V2 Router"],
  ["0xaE54BF4C8078BaAAf7e17f8e01659Ea470a989FC", "V3 Factory"], ["0xEA0129203FBB99ebEea3f78B2d05b924f17FB556", "V3 SwapRouter"],
  ["0x96366824D9240209cD236F5396054255ad1f5AA2", "V3 NonfungiblePositionManager"], ["0x0dbd33291b0bc85e75465d0d7F261b4cF758BCf0", "Treasury Safe"],
  ["0x1B844738455b8060D12839331b35893526E9d314", "AchRouteExecutor (retired"],
];
const ROUTER = EXPECTED[3][0].toLowerCase(), FACTORY = EXPECTED[2][0].toLowerCase(), EXEC_V3 = EXPECTED[1][0].toLowerCase(), TREASURY = EXPECTED[7][0].toLowerCase();
const NOT_REGISTERED = { // documented on the same page, but third-party, a token, an adapter or a helper: none of them may be in the registry
  "USDC ERC-20": "0x3600000000000000000000000000000000000000", "EURC": "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", "cirBTC": "0x171A4217b86A807A64eB94757Db6849fb4bDbAA0",
  "zero address": "0x" + "0".repeat(40), "Permit2": "0x000000000022D473030F116dDEE9F6B43aC78BA3", "LI.FI diamond": "0xA4072583658Fae592A3506A42431cb6316a8d40b",
  "KyberSwap router": "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", "Uniswap V4 PoolManager": "0x8366a39CC670B4001A1121B8F6A443A643e40951",
  "relayer": "0x8bbB0990B9Ba9DeFDb10389e59955886F79B19cC", "owner": "0x5820cdcEE868F395eB26fA9b00123f4b7530DC11", "QuoterV2": "0x659Da32F3F10566bDB6B55Ad84c182f1D00Ba058",
  "AchV2PairAdapterV2": "0x7cd4a7379A818e7Cd3C1EBf268C61F2b1CB95036",
};
const origin = (h) => h.base.replace("/api/v2", "");
const NOW = Math.floor(Date.now() / 1000);

async function ingest(store, items) {
  const { transfers } = canonicalOf(items);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  await store.commitRange({ start: Math.min(...blocks), end: Math.max(...blocks), transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, NOW - 60])));
  await store.applyAggregates();
}

test("the AchSwap entry is verified and holds exactly the nine documented contracts, once, in lowercase", () => {
  const reg = R.loadSeed();
  const p = reg.protocols.find((x) => x.id === "achswap");
  assert.deepEqual({ name: p.name, category: p.category, website: p.website, docsUrl: p.docsUrl, verificationStatus: p.verificationStatus, verifiedAt: p.verifiedAt },
    { name: "AchSwap", category: "dex-aggregator", website: "https://trade.achswap.app/", docsUrl: DOC, verificationStatus: "verified", verifiedAt: "2026-12-10" });
  assert.equal(p.addresses.length, 9);
  EXPECTED.forEach(([address, role], i) => {
    const a = p.addresses[i];
    assert.equal(a.address, address.toLowerCase(), `address ${i}`); assert.ok(a.role.startsWith(role), `role of ${address}: ${a.role}`); assert.equal(a.sourceUrl, DOC);
  });
  const all = [...reg.protocols.flatMap((x) => x.addresses.map((a) => a.address)), ...reg.labels.map((l) => l.address)];
  for (const [address] of EXPECTED) assert.equal(all.filter((a) => a === address.toLowerCase()).length, 1, `${address} appears exactly once in the whole registry`);
  assert.ok(p.coverageNote.length <= 400 && /not registered/.test(p.coverageNote) && /not swap volume, TVL, liquidity or revenue/.test(p.coverageNote));
});

test("nothing third-party, no token, no zero address and no helper contract is an AchSwap address; PulseRank is untouched", () => {
  const text = fs.readFileSync(SEED, "utf8").toLowerCase();
  const ach = R.loadSeed().protocols.find((x) => x.id === "achswap").addresses.map((a) => a.address);
  const registeredElsewhere = new Set(["LI.FI diamond", "KyberSwap router", "Uniswap V4 PoolManager"]); // their own protocols now (see v2-dex-protocols.test.js)
  for (const [name, address] of Object.entries(NOT_REGISTERED)) {
    assert.ok(!ach.includes(address.toLowerCase()), `${name} must not be an AchSwap address`);
    if (["USDC ERC-20", "EURC", "Permit2"].includes(name) || registeredElsewhere.has(name)) continue; // existing token/Permit2 labels, or registered under their own protocol
    assert.ok(!text.includes(address.toLowerCase()), `${name} must not be in the registry at all`);
  }
  const pulse = R.loadSeed().protocols.find((x) => x.id === "pulserank");
  assert.deepEqual([pulse.verificationStatus, pulse.verifiedAt, pulse.addresses.length], ["unverified", null, 2], "PulseRank stays unverified");
});

test("the resolver puts exactly the nine AchSwap addresses in its groups and leaves Peach and PulseRank alone", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    await R.syncRegistry(store, R.loadSeed());
    const resolve = await R.buildResolver(store);
    for (const [address] of EXPECTED) assert.deepEqual(resolve(address.toLowerCase()), ["protocol:achswap", "label:dex-aggregator"], address);
    assert.deepEqual(resolve("0x2528f3190603b85a155d48c31946703d71f921ed"), ["protocol:peach-aggregator", "label:dex-aggregator"], "Peach unchanged");
    assert.deepEqual(resolve("0x43d74ece631598746e137cc43a81dfe5c8565ad1"), [], "PulseRank still in no group");
    const own = { "LI.FI diamond": ["protocol:lifi", "label:dex-aggregator"], "KyberSwap router": ["protocol:kyberswap", "label:dex-aggregator"], "Uniswap V4 PoolManager": ["protocol:uniswap", "label:dex"] };
    for (const [name, a] of Object.entries(NOT_REGISTERED)) {
      if (["USDC ERC-20", "EURC", "Permit2"].includes(name)) continue;
      assert.deepEqual(resolve(a.toLowerCase()), own[name] || [], `${name} resolves to its own protocol (or to nothing), never to AchSwap`);
    }
  } finally { await store.close(); t.cleanup(); }
});

test("analytics are only the indexed USDC/EURC transfers of the registered addresses, never volume, TVL, liquidity or revenue", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  const user = addr(0xa1), pool = addr(0x9999);
  try {
    await R.syncRegistry(s.store, R.loadSeed()); s.store.setGroupResolver(await R.buildResolver(s.store));
    await ingest(s.store, [
      rawLog({ from: user, to: ROUTER, value: 100n * U18, block: 10, index: 0, tx: 1 }),          // inflow 100 USDC
      rawLog({ from: ROUTER, to: FACTORY, value: 999n * U18, block: 10, index: 1, tx: 2 }),       // between two AchSwap contracts: excluded
      rawLog({ from: TREASURY, to: user, value: 3n * U18, block: 10, index: 2, tx: 3 }),          // outflow 3 USDC
      rawLog({ emitter: T.EURC, from: user, to: EXEC_V3, value: 7n * U6, block: 11, index: 0, tx: 4 }), // EURC inflow
      rawLog({ from: user, to: pool, value: 5000n * U18, block: 11, index: 1, tx: 5 }),           // an unregistered pool: not observed
      rawLog({ from: T.ZERO, to: ROUTER, value: 4000n * U18, block: 11, index: 2, tx: 6 }),       // a mint is not a flow
    ]);
    const d = (await s.get("/protocols/achswap?days=7")).body.data;
    assert.equal(d.activityAvailable, true);
    assert.equal(d.totals.USDC.incoming.amount, "100"); assert.equal(d.totals.USDC.outgoing.amount, "3"); assert.equal(d.totals.USDC.internalTransfersExcluded, 1);
    assert.equal(d.totals.EURC.incoming.amount, "7"); assert.equal(d.totals.EURC.outgoing.amount, "0");
    assert.ok(!/tvl|volume|liquidityUsd|revenue/i.test(Object.keys(JSON.parse(JSON.stringify(d))).concat(Object.keys(d.totals.USDC), Object.keys(d.coverage)).join(",")), "no TVL, volume or revenue fields");
    assert.ok(d.coverage.limitations.some((l) => /not TVL/i.test(l)));
    assert.match(d.coverage.coverageNote, /not swap volume, TVL, liquidity or revenue/);
    assert.ok(d.registeredAddresses.every((a) => a.verificationStatus === "verified" && a.sourceUrl === DOC && a.role), "each address is verified, has a role and the documentation as its source");
    assert.equal(d.registeredAddresses.length, 9);
    assert.deepEqual([...d.registeredAddresses].map((a) => a.address).sort(), EXPECTED.map(([a]) => a.toLowerCase()).sort());
  } finally { await s.cleanup(); }
});

test("list and detail API show AchSwap as verified with its documentation link; PulseRank stays unverified", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(s.store, R.loadSeed());
    const list = (await s.get("/protocols")).body.data;
    const a = list.find((x) => x.id === "achswap");
    assert.deepEqual({ name: a.name, category: a.category, website: a.website, docsUrl: a.docsUrl, verificationStatus: a.verificationStatus, verifiedAt: a.verifiedAt, registeredAddresses: a.registeredAddresses, activityAvailable: a.activityAvailable },
      { name: "AchSwap", category: "dex-aggregator", website: "https://trade.achswap.app/", docsUrl: DOC, verificationStatus: "verified", verifiedAt: "2026-12-10", registeredAddresses: 9, activityAvailable: true });
    assert.equal(list.find((x) => x.id === "pulserank").verificationStatus, "unverified");
    assert.equal(list.filter((x) => x.verificationStatus === "verified").length, 11);
    const d = (await s.get("/protocols/achswap")).body.data;
    assert.equal(d.registeredAddresses.length, 9); assert.ok(d.registeredAddresses.every((x) => x.verificationStatus === "verified" && x.sourceUrl === DOC && x.role));
  } finally { await s.cleanup(); }
});

test("Protocols page lists AchSwap as verified with its addresses, roles and documentation link", async () => {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(h.store, R.loadSeed());
    const p = makePage("protocols.html", { origin: origin(h) }); await settle(400);
    const t = p.texts();
    assert.match(t, /AchSwap/); assert.match(t, /9 registered addresses · verified 2026-12-10/);
    assert.ok(p.all((n) => n.tagName === "A" && n.attrs.href === DOC).length >= 1, "the documentation link is shown");
    p.all((n) => n.tagName === "BUTTON" && /Show activity of AchSwap/.test(n.attrs["aria-label"] || ""))[0].fire("click"); await settle(500);
    const d = p.texts();
    assert.match(d, /AchSwap · last 14 UTC days/); assert.match(d, /Registered addresses \(official sources\)/); assert.match(d, /observed in \/ out/);
    for (const [address, role] of EXPECTED) { assert.ok(d.includes(address.toLowerCase()), `shows ${address}`); assert.ok(d.includes(role), `shows ${role}`); }
    assert.ok(!/Activity analytics will become available/.test(d), "AchSwap is verified: it has analytics");
  } finally { await h.cleanup(); }
});

test("a registry regeneration keeps AchSwap, and the methodology names its documentation", () => {
  const existing = { protocols: [{ id: "achswap", verificationStatus: "verified" }, { id: "pulserank", verificationStatus: "unverified" }, { id: "old-official", verificationStatus: "verified" }] };
  assert.deepEqual(preserveUnverified([{ id: "circle-cctp", verificationStatus: "verified" }], existing).protocols.map((p) => p.id), ["circle-cctp", "achswap", "pulserank"], "unknown verified entries are still dropped");
  assert.match(fs.readFileSync(path.join(__dirname, "../docs/METHODOLOGY.md"), "utf8"), /AchSwap, Uniswap v4, KyberSwap, Synthra and UnitFlow their own documentation/);
});
