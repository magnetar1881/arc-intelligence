"use strict";
// Uniswap (v4), KyberSwap, LI.FI, Synthra and UnitFlow are VERIFIED entries because each protocol publishes these Arc addresses in ITS OWN source
// (see docsUrl). Only contracts that execute swaps or custody liquidity are registered; read-only helpers, pools, Permit2 and fee wallets are not.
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
const { Sentinel } = require("../src/v2/security/sentinel");
const { loadConfig } = require("../src/v2/config");

const NOW = Math.floor(Date.now() / 1000);
const UDOC = "https://docs.uniswap.org/contracts/v4/deployments", KDOC = "https://docs.kyberswap.com/developer-guide/aggregator-api/contracts";
const LDOC = "https://github.com/lifinance/contracts/blob/main/deployments/arc.json", SDOC = "https://docs.synthra.org/docs/contract-addresses", FDOC = "https://docs.unitflow.finance/docs/dev/contracts";
const EXPECTED = {
  uniswap: { category: "dex", website: "https://uniswap.org/", doc: UDOC, addresses: {
    "PoolManager (v4)": "0x8366a39CC670B4001A1121B8F6A443A643e40951", "PositionManager (v4)": "0x6049c9a0e26405C0985f9E3685C87d0aE917f82B",
    "Universal Router (v4)": "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1", "Universal Router 2.1.2 (v4)": "0x8702463e73f74d0b6765aBceb314Ef07aCb92650" } },
  kyberswap: { category: "dex-aggregator", website: "https://kyberswap.com/", doc: KDOC, addresses: {
    "MetaAggregationRouterV2": "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", "KSAggregationRouterV3": "0x6868d319c8c9a78f7d39dc3602c5c917315132d7",
    "AggregationExecutorProxy": "0x8F10B468b06c6FD214B65F87778827F7D113f996" } },
  lifi: { category: "dex-aggregator", website: "https://li.fi/", doc: LDOC, addresses: {
    "LiFiDiamond": "0xA4072583658Fae592A3506A42431cb6316a8d40b", "ERC20Proxy": "0x0E76008a3C431BC818faF6b76a809bc285896D46", "Executor": "0x7cfA0f3A811AEb3aC454F344aacaBA16aaFe828c",
    "FeeCollector": "0x0604811F11863AA7904CF07c27875c80134744c7", "Permit2Proxy": "0x9048Ab4E896aF38E2C3d001Aa1D7FB7668739e1d" } },
  synthra: { category: "dex", website: "https://synthra.org/", doc: SDOC, addresses: {
    "V3.1 Factory": "0x84169F9aDF4F5F0e483BfC350498a85b1d7eC638", "V3.1 Universal Router": "0x800ffd3d737bf069d5ac62297b1f718776a18929", "V3.1 SwapRouter02": "0x0abd8A8F8c6188C55f7e817273FCb7d9c3699962",
    "V3.1 NonfungiblePositionManager": "0x41509704163f11406DEBE9C69dA1EEfab235F1f8", "LaunchPadV2": "0xd8e1943A7dE8d52Bf1aD0f3F83c697b4634897A2", "V3MigratorV2": "0xc7d35A3d61BC1FeDbadda7DC962D7aE2DC35969D",
    "V3 (legacy) Factory": "0x6307fc239C7964942c1BfFE51930E55606619c74", "V3 (legacy) Universal Router": "0xe4C51D643A7d6D94be2646e482C59CF681B7AcEB", "V3 (legacy) SwapRouter02": "0xa50eDe66a573eE5bB37E28AF5789B76aE5FEb828",
    "V3 (legacy) NonfungiblePositionManager": "0x2743b771659fD9CE13970d7367e7e84AF6a31049", "LaunchPad (V1)": "0x18D33De5eefB2F91B09385f35f6a1317659cc1F9", "Pool seeder (V3Migrator, legacy)": "0x27414AC278111c7f02aec2b82aFdD8575e53964f" } },
  unitflow: { category: "dex", website: "https://www.unitflow.finance/", doc: FDOC, addresses: {
    "UnitFlowV3Factory": "0x5bfBCeb73d39F722B1cB83fD2F11736b28c1Be6d", "UnitFlowV3Router": "0x6fD8351b9596C1F0b2f2479BfA6A171cb3d0f410",
    "UnitFlowV3PositionManager": "0x300F5f2861eF0d9D3c6B812797C0A4c8b15C86a8", "V3Migrator": "0x36E9b24b9CF39c4C7069B75f01FA0419547F977a",
    "V2.5 Factory": "0xFc1EC6761e246D5cb0c4C22669f8635098B22ba1", "V2.5 Liquidity Router": "0x0749AF0ec89347a1ea78e944c2Fb887C6CAbacCc", "V2.5 Swap Router": "0x6A7b2195d62F4ad9ac88bBEB8656c02E99fEd990" } },
};
const NOT_REGISTERED = { // documented by the same sources, but read-only helpers, wallets, unconfirmed v2/v3 or already-labelled contracts
  "Uniswap Quoter": "0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94", "Uniswap StateView": "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b", "Uniswap ReservesLens": "0x0000001b173C3bbF3984D417d8614E3eed34865B",
  "Uniswap PositionDescriptor": "0x516b8a945700D6bBfDeDaa6dcFc4586bA60B8707", "Uniswap v2 Factory (not in Uniswap's own Arc docs)": "0x89e5DB8B5aA49aA85AC63f691524311AEB649eba",
  "Uniswap v3 Factory (not in Uniswap's own Arc docs)": "0xf0db7b58379503491d857dB50AC9ece64c653918", "KyberSwap InputScalingHelperV2": "0x2f577A41BeC1BE1152AeEA12e73b7391d15f655D",
  "Synthra QuoterV2 (V3.1)": "0x849557f9b979013Fd31C0C61e3d1edAa7Ea59a8B", "Synthra TickLens (V3.1)": "0xD485C22cF20063532A0234d57F92a341C0a0e5e0", "Synthra Multicall2": "0x2619d7c51B74b271a657e7174f9283DC95852a46",
  "Synthra protocol fee recipient": "0x1CAB229e4D75E4DE0EC890bef0295a32BAaa1328", "UnitFlow Quoter": "0x5AF6E89F0960Ff375AF84d9911D8153ef6240E34", "UnitFlow TickLens": "0x20Df732207340234E490a1e686A3A8055AF59b4e",
  "UnitFlow CYFT private sale": "0x0906E1229AaBD5C1060402584E10994cc948B3A6", "UnitFlow CYFT public sale": "0x2271eAcE30aBe9C9F5a44405e244d92a0284B193", "UnitFlow Genesis Pass NFT": "0x423E09EaDdab2e2D6088435EB5988F340253B69A", "UnitFlow Normal Unit Factory V2.5 (token factory)": "0x777A744E822638308A97277FA3d903847635BCC9",
};
const origin = (h) => h.base.replace("/api/v2", "");

async function ingest(store, items) {
  const { transfers } = canonicalOf(items);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  await store.commitRange({ start: Math.min(...blocks), end: Math.max(...blocks), transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, NOW - 60])));
  await store.applyAggregates();
}

test("each protocol is verified with exactly the addresses its own source lists, once, in lowercase", () => {
  const reg = R.loadSeed(); const all = [...reg.protocols.flatMap((p) => p.addresses.map((a) => a.address)), ...reg.labels.map((l) => l.address)];
  for (const [id, e] of Object.entries(EXPECTED)) {
    const p = reg.protocols.find((x) => x.id === id);
    assert.deepEqual({ category: p.category, website: p.website, docsUrl: p.docsUrl, verificationStatus: p.verificationStatus, verifiedAt: p.verifiedAt }, { category: e.category, website: e.website, docsUrl: e.doc, verificationStatus: "verified", verifiedAt: "2026-12-10" }, id);
    assert.deepEqual(p.addresses.map((a) => [a.role, a.address]), Object.entries(e.addresses).map(([r, a]) => [r, a.toLowerCase()]), `${id} addresses and roles`);
    assert.ok(p.addresses.every((a) => a.sourceUrl === e.doc), `${id}: every address cites the project's own source`);
    for (const a of Object.values(e.addresses)) assert.equal(all.filter((x) => x === a.toLowerCase()).length, 1, `${a} appears exactly once in the whole registry`);
    assert.ok(p.coverageNote.length <= 400 && /not swap volume, TVL, liquidity or revenue/.test(p.coverageNote), id);
  }
  assert.match(reg.protocols.find((x) => x.id === "uniswap").coverageNote, /Only Uniswap v4/);
  assert.equal(reg.protocols.filter((p) => p.verificationStatus === "verified").length, 11);
  assert.equal(reg.protocols.find((p) => p.id === "pulserank").verificationStatus, "unverified");
});

test("read-only helpers, wallets, unconfirmed Uniswap v2/v3 and tokens are not registered", () => {
  const text = fs.readFileSync(path.join(__dirname, "../src/v2/registry/official-arc.json"), "utf8").toLowerCase();
  for (const [name, a] of Object.entries(NOT_REGISTERED)) assert.ok(!text.includes(a.toLowerCase()), `${name} must not be registered`);
  assert.ok(!text.includes("0x" + "0".repeat(40)), "no zero address");
});

test("the resolver groups every registered address under its protocol and category", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    await R.syncRegistry(store, R.loadSeed()); const resolve = await R.buildResolver(store);
    for (const [id, e] of Object.entries(EXPECTED)) for (const a of Object.values(e.addresses)) assert.deepEqual(resolve(a.toLowerCase()), [`protocol:${id}`, `label:${e.category}`], `${id} ${a}`);
    for (const a of Object.values(NOT_REGISTERED)) assert.deepEqual(resolve(a.toLowerCase()), [], "unregistered helpers are in no group");
    assert.deepEqual(resolve("0x43d74ece631598746e137cc43a81dfe5c8565ad1"), [], "PulseRank still in no group");
  } finally { await store.close(); t.cleanup(); }
});

test("analytics are only indexed USDC/EURC transfers of the registered addresses, per protocol, never TVL or volume", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  const user = addr(0xa1), pool = addr(0x7777);
  const UNI_POOL = EXPECTED.uniswap.addresses["PoolManager (v4)"].toLowerCase(), UNI_POS = EXPECTED.uniswap.addresses["PositionManager (v4)"].toLowerCase();
  const DIAMOND = EXPECTED.lifi.addresses["LiFiDiamond"].toLowerCase(), KYBER = EXPECTED.kyberswap.addresses["AggregationExecutorProxy"].toLowerCase();
  try {
    await R.syncRegistry(s.store, R.loadSeed()); s.store.setGroupResolver(await R.buildResolver(s.store));
    await ingest(s.store, [
      rawLog({ from: user, to: UNI_POOL, value: 250n * U18, block: 10, index: 0, tx: 1 }),
      rawLog({ from: UNI_POOL, to: user, value: 90n * U18, block: 10, index: 1, tx: 2 }),
      rawLog({ from: UNI_POS, to: UNI_POOL, value: 777n * U18, block: 10, index: 2, tx: 3 }),   // between two Uniswap contracts: excluded
      rawLog({ emitter: T.EURC, from: user, to: DIAMOND, value: 40n * U6, block: 11, index: 0, tx: 4 }),
      rawLog({ from: user, to: KYBER, value: 12n * U18, block: 11, index: 1, tx: 5 }),
      rawLog({ from: user, to: pool, value: 5000n * U18, block: 11, index: 2, tx: 6 }),          // an unregistered pool: not observed
    ]);
    const uni = (await s.get("/protocols/uniswap?days=7")).body.data;
    assert.equal(uni.activityAvailable, true);
    assert.equal(uni.totals.USDC.incoming.amount, "250"); assert.equal(uni.totals.USDC.outgoing.amount, "90"); assert.equal(uni.totals.USDC.internalTransfersExcluded, 1);
    assert.equal((await s.get("/protocols/lifi?days=7")).body.data.totals.EURC.incoming.amount, "40");
    assert.equal((await s.get("/protocols/kyberswap?days=7")).body.data.totals.USDC.incoming.amount, "12");
    assert.equal((await s.get("/protocols/synthra?days=7")).body.data.totals.USDC.incoming.amount, "0", "no Synthra address was involved");
    assert.ok(!/tvl|volume|revenue/i.test(Object.keys(uni).concat(Object.keys(uni.totals.USDC)).join(",")));
    const list = (await s.get("/protocols")).body.data;
    assert.deepEqual(list.filter((p) => p.verificationStatus === "verified").map((p) => p.id).sort(), ["achswap", "circle-cctp", "circle-gateway", "kyberswap", "lifi", "peach-aggregator", "stablefx", "synthra", "uniswap", "unitflow", "usyc"]);
    assert.ok(list.filter((p) => p.verificationStatus === "verified").every((p) => p.activityAvailable === true && p.docsUrl));
  } finally { await s.cleanup(); }
});

test("Protocols page lists the new verified protocols with their documentation link", async () => {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(h.store, R.loadSeed());
    const p = makePage("protocols.html", { origin: origin(h) }); await settle(400); const t = p.texts();
    for (const [id, name, n] of [["uniswap", "Uniswap", 4], ["kyberswap", "KyberSwap", 3], ["lifi", "LI.FI", 5], ["synthra", "Synthra", 12], ["unitflow", "UnitFlow", 7]]) {
      assert.ok(t.includes(name), name); assert.ok(t.includes(`${n} registered addresses · verified 2026-12-10`), `${name}: ${n} registered addresses`);
      assert.ok(p.all((x) => x.tagName === "A" && x.attrs.href === EXPECTED[id].doc).length >= 1, `${name}: documentation link`);
    }
    assert.equal(p.all((n) => n.tagName === "BUTTON" && /View activity/.test(n.textContent)).length, 11);
  } finally { await h.cleanup(); }
});

test("a registry regeneration keeps every project-sourced entry but still drops unknown verified ones", () => {
  const ids = ["achswap", "uniswap", "kyberswap", "lifi", "synthra", "unitflow"];
  const existing = { protocols: [...ids.map((id) => ({ id, verificationStatus: "verified" })), { id: "pulserank", verificationStatus: "unverified" }, { id: "gone", verificationStatus: "verified" }] };
  assert.deepEqual(preserveUnverified([{ id: "circle-cctp", verificationStatus: "verified" }], existing).protocols.map((p) => p.id), ["circle-cctp", ...ids, "pulserank"]);
});

test("LI.FI stays dex-aggregator, its note explains the bridge role, and Sentinel's bridge boundary is unchanged", async () => {
  const reg = R.loadSeed(); const lifi = reg.protocols.find((p) => p.id === "lifi");
  assert.equal(lifi.category, "dex-aggregator");
  assert.ok(lifi.coverageNote.length <= 400 && /cross-chain aggregator/.test(lifi.coverageNote) && /bridge modules/.test(lifi.coverageNote) && /not as a bridge boundary/.test(lifi.coverageNote));
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    await R.syncRegistry(store, reg);
    const sentinel = new Sentinel({ store, cfg: loadConfig({}), log: { log() {}, error() {} } }); await sentinel.refresh();
    const bridgeAddresses = reg.protocols.filter((p) => p.category === "bridge" && p.verificationStatus === "verified").flatMap((p) => p.addresses.map((a) => a.address));
    assert.deepEqual([...sentinel.boundary.keys()].sort(), bridgeAddresses.sort(), "the boundary map holds exactly the verified bridge-category addresses (Circle CCTP and Gateway)");
    for (const a of lifi.addresses) assert.equal(sentinel.boundaryOf(a.address), null, `LI.FI ${a.role} is not a Sentinel boundary`);
    assert.equal(sentinel.boundary.size, 8);
  } finally { await store.close(); t.cleanup(); }
});
