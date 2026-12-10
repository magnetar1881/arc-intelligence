"use strict";
// PulseRank is registered as a provisional, UNVERIFIED, team-submitted entry. These tests pin the boundary:
// it is visible and inspectable, it never forms a flow group, and nothing presents it as verified or as "zero activity".
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const R = require("../src/v2/registry");
const { Store } = require("../src/v2/store");
const { preserveUnverified } = require("../scripts/lib/registry-preserve");
const { bootApi } = require("./helpers/api-harness");
const { makePage, settle } = require("./helpers/fake-dom");
const { addr, U18, rawLog, canonicalOf, tmpDir } = require("./helpers/v2-fixtures");

const SEED = path.join(__dirname, "../src/v2/registry/official-arc.json");
const REGISTRY = "0x43d74ece631598746e137cc43a81dfe5c8565ad1", STREAM = "0xf2abae8d8d070d94f948bd86474dfdd5158b87f9";
const ZERO = "0x" + "0".repeat(40), SITE = "https://www.pulserank.tech/";
const CCTP_MESSENGER = "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d";
const VERIFIED_IDS = ["circle-cctp", "circle-gateway", "stablefx", "usyc", "peach-aggregator", "achswap", "uniswap", "kyberswap", "lifi", "synthra", "unitflow"];
const origin = (h) => h.base.replace("/api/v2", "");
const text = (p) => p.texts();
const NOW = Math.floor(Date.now() / 1000);

async function ingest(store, items) {
  const { transfers } = canonicalOf(items);
  const blocks = [...new Set(transfers.map((t) => t.blockNumber))];
  await store.commitRange({ start: Math.min(...blocks), end: Math.max(...blocks), transfers });
  await store.setBlockTimestamps(new Map(blocks.map((b) => [b, NOW - 60])));
  await store.applyAggregates();
}

test("registry validation accepts the PulseRank entry with exactly the values the team supplied", () => {
  const raw = JSON.parse(fs.readFileSync(SEED, "utf8")).protocols.find((p) => p.id === "pulserank");
  const reg = R.loadSeed(); // throws on any invalid field
  const p = reg.protocols.find((x) => x.id === "pulserank");
  assert.ok(p, "present after validation");
  assert.deepEqual({ id: p.id, name: p.name, category: p.category, website: p.website, docsUrl: p.docsUrl, verificationStatus: p.verificationStatus, verifiedAt: p.verifiedAt },
    { id: "pulserank", name: "PulseRank", category: "infrastructure", website: SITE, docsUrl: null, verificationStatus: "unverified", verifiedAt: null });
  assert.deepEqual(p.addresses, [{ address: REGISTRY, role: "PulseRegistry", sourceUrl: SITE }, { address: STREAM, role: "PulseStreamV2", sourceUrl: SITE }]);
  assert.equal(p.coverageNote, raw.coverageNote, "the note fits the validator's length limit and is not truncated");
  for (const phrase of ["supplied directly by the PulseRank team", "not yet supplied", "Unverified", "excluded from flow aggregation", "USDC", "treasury is unset", "zero address is not a registered contract", "V3 is not included"]) assert.ok(p.coverageNote.includes(phrase), `coverageNote should say: ${phrase}`);
});

test("both supplied addresses appear exactly once, the zero address and agent wallets are not registered", () => {
  const rawText = fs.readFileSync(SEED, "utf8").toLowerCase();
  assert.equal(rawText.split(REGISTRY).length - 1, 1); assert.equal(rawText.split(STREAM).length - 1, 1);
  assert.ok(!rawText.includes(ZERO), "the unset treasury (zero address) is not in the registry file at all");
  const reg = R.loadSeed();
  const all = [...reg.protocols.flatMap((p) => p.addresses.map((a) => a.address)), ...reg.labels.map((l) => l.address)];
  assert.equal(all.filter((a) => a === REGISTRY).length, 1); assert.equal(all.filter((a) => a === STREAM).length, 1); assert.ok(!all.includes(ZERO));
  assert.equal(reg.protocols.find((p) => p.id === "pulserank").addresses.length, 2, "no agent wallet or other address was invented");
});

test("the verified protocols and the labels are untouched, and nothing but PulseRank is provisional", () => {
  const reg = R.loadSeed();
  assert.deepEqual(reg.protocols.filter((p) => p.verificationStatus === "verified").map((p) => p.id), VERIFIED_IDS);
  assert.deepEqual(reg.protocols.filter((p) => p.verificationStatus !== "verified").map((p) => p.id), ["pulserank"]);
  assert.equal(reg.protocols.filter((p) => p.verificationStatus === "verified").reduce((n, p) => n + p.addresses.length, 0), 57); // 17 from Arc and Peach documentation + 9 AchSwap + 31 from the Uniswap, KyberSwap, LI.FI, Synthra and UnitFlow sources
  assert.equal(reg.labels.length, 10); assert.ok(reg.labels.every((l) => l.verificationStatus === "verified"));
});

test("buildResolver never puts a PulseRank address in any verified or label group", async () => {
  const t = tmpDir(); const store = await Store.open(path.join(t.dir, "v2.db"));
  try {
    await R.syncRegistry(store, R.loadSeed());
    const rows = await store.db.all("SELECT address, verification_status FROM v2_protocol_addresses WHERE protocol_id = 'pulserank' ORDER BY role");
    assert.deepEqual(rows.map((r) => [r.address, r.verification_status]), [[REGISTRY, "unverified"], [STREAM, "unverified"]]);
    const resolve = await R.buildResolver(store);
    assert.deepEqual(resolve(REGISTRY), []); assert.deepEqual(resolve(STREAM), []);
    assert.deepEqual(resolve(ZERO), []);
    assert.deepEqual(resolve(CCTP_MESSENGER), ["protocol:circle-cctp", "label:bridge"], "verified addresses still resolve exactly as before");
  } finally { await store.close(); t.cleanup(); }
});

test("transfers touching PulseRank addresses create no flow aggregate, while verified protocols keep theirs", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(s.store, R.loadSeed()); s.store.setGroupResolver(await R.buildResolver(s.store));
    await ingest(s.store, [
      rawLog({ from: addr(0xa1), to: REGISTRY, value: 100n * U18, block: 10, index: 0, tx: 1 }),
      rawLog({ from: STREAM, to: addr(0xb2), value: 50n * U18, block: 10, index: 1, tx: 2 }),
      rawLog({ from: addr(0xa1), to: CCTP_MESSENGER, value: 7n * U18, block: 10, index: 2, tx: 3 }),
    ]);
    const groups = (await s.store.db.all("SELECT DISTINCT group_key FROM v2_group_daily")).map((r) => r.group_key).sort();
    assert.deepEqual(groups, ["label:bridge", "protocol:circle-cctp"], "only the verified protocol produced a group");
    assert.equal((await s.store.db.get("SELECT COUNT(*) n FROM v2_group_active WHERE group_key LIKE '%pulserank%' OR group_key = 'label:infrastructure'")).n, 0);
    // the API still reports "not available" even though real transfers exist: never zero, never a number
    const d = (await s.get("/protocols/pulserank?days=14")).body.data;
    assert.equal(d.activityAvailable, false); assert.equal(d.totals, null); assert.equal(d.daily, null);
    assert.ok(!/"incoming"|"outgoing"|netObservedFlow/.test(JSON.stringify(d)), "no flow figures at all for an unverified entry");
    assert.equal((await s.get("/protocols/circle-cctp?days=14")).body.data.totals.USDC.incoming.amount, "7", "verified analytics are unchanged");
  } finally { await s.cleanup(); }
});

test("protocol list API exposes PulseRank as unverified with an explicit activityAvailable:false", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(s.store, R.loadSeed());
    const list = (await s.get("/protocols")).body.data;
    const p = list.find((x) => x.id === "pulserank");
    assert.equal(p.name, "PulseRank"); assert.equal(p.category, "infrastructure"); assert.equal(p.website, SITE);
    assert.equal(p.verificationStatus, "unverified"); assert.equal(p.verifiedAt, null); assert.equal(p.registeredAddresses, 2);
    assert.equal(p.activityAvailable, false); assert.match(p.activityUnavailableReason, /unavailable until the contract addresses are verified/);
    for (const id of VERIFIED_IDS) { const v = list.find((x) => x.id === id); assert.equal(v.verificationStatus, "verified"); assert.equal(v.activityAvailable, true); assert.equal(v.activityUnavailableReason, null); }
  } finally { await s.cleanup(); }
});

test("PulseRank detail API lists both addresses, roles, status and source, and no metrics", async () => {
  const s = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(s.store, R.loadSeed());
    const r = await s.get("/protocols/pulserank?days=14"); assert.equal(r.status, 200);
    const d = r.body.data;
    assert.deepEqual(d.registeredAddresses.map((a) => [a.address, a.role, a.verificationStatus, a.sourceUrl, a.verifiedAt]),
      [[REGISTRY, "PulseRegistry", "unverified", SITE, null], [STREAM, "PulseStreamV2", "unverified", SITE, null]]);
    assert.equal(d.activityAvailable, false); assert.match(d.activityUnavailableReason, /unverified|not yet independently verified/);
    assert.deepEqual([d.window, d.totals, d.daily, d.uniqueInteractingAddresses], [null, null, null, null], "absent, not zero");
    assert.deepEqual(d.securityAlerts, []);
    assert.match(d.coverage.limitations[0], /unavailable until the contract addresses are verified/);
    assert.ok(d.coverage.limitations.some((l) => /not TVL/i.test(l)), "the standing limitations are kept");
    assert.equal((await s.get("/protocols/does-not-exist")).status, 404);
    const cctp = (await s.get("/protocols/circle-cctp?days=14")).body.data;
    assert.equal(cctp.activityAvailable, true); for (const k of ["protocol", "registeredAddresses", "window", "totals", "daily", "uniqueInteractingAddresses", "securityAlerts", "coverage"]) assert.ok(k in cctp, `verified profile keeps ${k}`);
    assert.deepEqual(Object.keys(cctp.totals), ["USDC", "EURC"]);
  } finally { await s.cleanup(); }
});

test("Protocols page: Unverified badge, team-supplied explanation, addresses, and no false zero analytics", async () => {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(h.store, R.loadSeed());
    const p = makePage("protocols.html", { origin: origin(h) }); await settle(400);
    const t = text(p);
    assert.match(t, /PulseRank/); assert.match(t, /Unverified/); assert.match(t, /supplied by the project team, awaiting public documentation and verification/);
    assert.match(t, /project website/);
    // verified cards render exactly as before
    assert.match(t, /Circle CCTP/); assert.match(t, /6 registered addresses · verified 2026-11-30/); assert.match(t, /official source/);
    const btns = p.all((n) => n.tagName === "BUTTON");
    assert.equal(btns.filter((n) => /View activity/.test(n.textContent)).length, 11, "every verified protocol keeps 'View activity'");
    const pulse = btns.find((n) => /View addresses/.test(n.textContent)); assert.ok(pulse, "PulseRank offers addresses, not activity");
    assert.ok(!/View activity/.test(pulse.textContent));
    pulse.fire("click"); await settle(500);
    const d = text(p);
    assert.match(d, /Activity analytics will become available after contract address verification\./);
    assert.match(d, /supplied by the project team and are awaiting public documentation and independent verification/);
    assert.match(d, /not an official Arc or Circle listing/);
    assert.match(d, /Registered addresses \(supplied by the project team\)/);
    for (const x of [REGISTRY, STREAM, "PulseRegistry", "PulseStreamV2"]) assert.ok(d.includes(x), `shows ${x}`);
    assert.ok(!/observed in \/ out|Interacting addresses|Security alerts linked|0 in, 0 out|net observed/.test(d), "no stat blocks, no zero in or out, no alert section");
    assert.ok(!/Registered addresses \(official sources\)/.test(d));
    const pulseCard = p.all((n) => /Show addresses of PulseRank/.test(n.attrs["aria-label"] || ""));
    assert.equal(pulseCard.length, 1);
    // a verified protocol still shows its analytics
    p.all((n) => n.tagName === "BUTTON" && /View activity/.test(n.textContent))[0].fire("click"); await settle(500);
    assert.match(text(p), /observed in \/ out/); assert.match(text(p), /Registered addresses \(official sources\)/);
  } finally { await h.cleanup(); }
});

test("wallet intelligence does not present a PulseRank address as a verified protocol fact", async () => {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(h.store, R.loadSeed());
    await ingest(h.store, [rawLog({ from: addr(0xa1), to: REGISTRY, value: 5n * U18, block: 20, index: 0, tx: 9 })]);
    const api = (await h.get(`/wallets/${REGISTRY}`)).body.data;
    assert.equal(api.protocol.verification_status, "unverified");
    const p = makePage("wallet-intelligence.html", { origin: origin(h), search: `?address=${REGISTRY}` }); await settle(500);
    const t = text(p);
    assert.match(t, /PulseRank/); assert.match(t, /unverified/i); assert.match(t, /not independently verified/);
    assert.ok(!p.all((n) => /\bfact\b/.test(n.attrs.class || "") && /^protocol$/.test(n.textContent)).length, "no green 'protocol' fact tag");
  } finally { await h.cleanup(); }
});

test("the seed generator keeps provisional entries when it regenerates the file", () => {
  const generated = [{ id: "circle-cctp", verificationStatus: "verified" }];
  const existing = { protocols: [{ id: "circle-cctp", verificationStatus: "verified" }, { id: "pulserank", verificationStatus: "unverified" }, { id: "old-official", verificationStatus: "verified" }] };
  const out = preserveUnverified(generated, existing);
  assert.deepEqual(out.protocols.map((p) => p.id), ["circle-cctp", "pulserank"], "an unverified entry survives; a verified entry the pages no longer list is not kept");
  assert.deepEqual(out.preserved, ["pulserank"]);
  assert.deepEqual(preserveUnverified([{ id: "pulserank", verificationStatus: "verified" }], existing).protocols.map((p) => p.verificationStatus), ["verified"], "a generated entry always wins");
  assert.deepEqual(preserveUnverified(generated, null).protocols, generated);
});

test("documentation and pages no longer claim that every listed protocol is official or verified", () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
  const meth = read("docs/METHODOLOGY.md");
  assert.match(meth, /Unverified, team-submitted entries/); assert.match(meth, /excluded from flow aggregation/); assert.match(meth, /activityAvailable: false/);
  for (const f of ["public/protocols.html", "public/methodology.html"]) { assert.doesNotMatch(read(f), /Only protocols whose (contract )?addresses are published in official documentation are listed/, f); assert.match(read(f), /Unverified/, f); }
  for (const standing of ["not TVL", "liquidity", "unique users", "indexed USDC and EURC"]) assert.ok(meth.includes(standing), `methodology keeps: ${standing}`);
  assert.match(read("src/v2/routes-protocols.js"), /unverified, team-submitted entries/);
});
