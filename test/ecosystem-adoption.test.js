"use strict";
// Real-World Adoption, Payment Infrastructure Map and On-chain Activity on the Ecosystem page.
// The page scripts run against the real V2 API (temp database) in a small DOM stand-in; the real app is started from a temp copy of the source tree.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const vm = require("vm");
const { spawn } = require("child_process");
const R = require("../src/v2/registry");
const { bootApi } = require("./helpers/api-harness");
const { makePage, settle, Node_ } = require("./helpers/fake-dom");
const { addr, U18, U6, rawLog, canonicalOf } = require("./helpers/v2-fixtures");
const T = require("../src/v2/transfer-core");

const ROOT = path.join(__dirname, "..");
const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, "data/real-world-adoption.json"), "utf8"));
const ECO = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ecosystem.json"), "utf8"));
const SCRIPT = fs.readFileSync(path.join(ROOT, "public/ecosystem-adoption.js"), "utf8");
const NOW = Math.floor(Date.now() / 1000);
const CCTP_MESSENGER = "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d";

// ---------- the data file
test("data: schema, referential integrity and https-only sources", () => {
  assert.equal(DATA.schema, 1);
  const kinds = new Set(Object.keys(DATA.statusKinds)), edgeKinds = new Set(Object.keys(DATA.edgeKinds));
  assert.deepEqual([...kinds].sort(), ["announced", "confirmed", "not_stated", "unverified"]); assert.deepEqual([...edgeKinds].sort(), ["announced", "conceptual", "verified_live"]);
  for (const [id, s] of Object.entries(DATA.sources)) assert.match(s.url, /^https:\/\//, `source ${id} is https`);
  const cats = new Set(DATA.categories.map((c) => c.id)); assert.equal(cats.size, 7, "the seven requested categories");
  assert.deepEqual([...cats].sort(), ["cash-in-cash-out", "cross-border-payments", "digital-wallets", "financial-infrastructure", "institutional-settlement", "merchant-payments", "remittances"]);
  const nodes = new Set(DATA.map.nodes.map((n) => n.id)), layers = new Set(DATA.map.layers.map((l) => l.id));
  assert.equal(nodes.size, DATA.map.nodes.length, "unique node ids"); assert.equal(new Set(DATA.map.edges.map((e) => e.id)).size, DATA.map.edges.length, "unique edge ids");
  assert.deepEqual(DATA.map.layers.map((l) => l.id), ["assets", "chain", "wallets", "apps", "remit", "cash", "people"], "the seven requested layers, in order");
  for (const n of DATA.map.nodes) assert.ok(layers.has(n.layer), `node ${n.id} layer`);
  for (const e of DATA.map.edges) { assert.ok(nodes.has(e.from) && nodes.has(e.to), `edge ${e.id} ends`); assert.ok(edgeKinds.has(e.status), e.id); e.sourceIds.forEach((s) => assert.ok(DATA.sources[s], `edge ${e.id} source ${s}`)); }
  const ids = new Set();
  for (const p of DATA.projects) {
    assert.ok(!ids.has(p.id) && ids.add(p.id)); p.categories.forEach((c) => assert.ok(cats.has(c), `${p.id} category ${c}`)); p.mapNodes.forEach((n) => assert.ok(nodes.has(n)));
    assert.match(p.website, /^https:\/\//); assert.match(p.docs, /^https:\/\//);
    for (const r of p.arcRelationships) { assert.ok(kinds.has(r.status)); assert.ok(r.sourceIds.length >= 1, `${p.id}/${r.id} cites a source`); r.sourceIds.forEach((s) => assert.ok(DATA.sources[s])); if (r.status === "not_stated") assert.ok(r.caveat, "a not_stated claim says what Lensora does"); }
    p.ownProduct.sourceIds.concat(p.statedAim.sourceIds, p.sourceIds).forEach((s) => assert.ok(DATA.sources[s]));
  }
});

test("data: nothing is claimed that no source supports (MoneyGram, Arc, Circle, adoption numbers)", () => {
  const mg = DATA.projects.find((p) => p.id === "moneygram"), rel = (id) => mg.arcRelationships.find((r) => r.id === id);
  assert.equal(rel("cohort-naming").status, "confirmed"); assert.ok(rel("cohort-naming").sourceIds.includes("circle-validators-release"), "the naming claim cites Circle's release");
  assert.match(rel("cohort-naming").caveat, /naming only/, "the confirmed claim is limited to the naming");
  assert.equal(rel("validator-operation").status, "announced", "running a validator is not confirmed by Lensora"); assert.match(rel("validator-operation").caveat, /has not verified validator operation onchain/);
  assert.ok(!mg.arcRelationships.some((r) => r.id === "founding-validator"), "no single claim that merges naming and operation");
  assert.equal(rel("stablecoin-settlement").status, "announced", "settlement is a plan, not a live flow");
  assert.equal(rel("wallet-network").status, "not_stated", "MoneyGram Wallet on Arc is not claimed"); assert.match(rel("wallet-network").statement, /does not name the network/);
  const walletArc = DATA.map.edges.find((e) => e.from === "moneygram-wallet" && e.to === "arc"); assert.equal(walletArc.status, "conceptual"); assert.match(walletArc.note, /No reviewed source/);
  assert.deepEqual(DATA.map.edges.filter((e) => e.status === "verified_live").map((e) => e.id).sort(), ["eurc-arc", "usdc-arc"], "only the asset-on-Arc edges are verified live");
  for (const e of DATA.map.edges.filter((x) => x.status === "verified_live")) assert.ok(e.sourceIds.length >= 1, "a verified edge cites evidence");
  const all = JSON.stringify(DATA);
  assert.ok(!/"(users|customers|volume|tvl|revenue|transactions|adoption|marketShare)[A-Za-z]*"\s*:/i.test(all), "no statistic-like fields");
  assert.ok(!/\b\d+(\.\d+)?\s*(million|billion|m|bn)\b/i.test(JSON.stringify(mg)), "no figures about MoneyGram's business or usage");
  // partnership or live-integration wording is allowed only inside a sentence that denies it
  const risky = /official partner|officially partner|Circle partner|live on Arc|runs on Arc/i, found = [];
  (function walk(v) { if (typeof v === "string") { if (risky.test(v)) found.push(v); } else if (v && typeof v === "object") Object.values(v).forEach(walk); })(DATA);
  assert.ok(found.length >= 1, "the negated statements exist"); for (const f of found) assert.match(f, /\b(none|no reviewed|does not|not)\b/i, `unsupported claim: ${f}`);
  assert.equal(mg.onchain.registryProtocolId, null); assert.equal(mg.onchain.state, "not_attributable");
  const reg = R.loadSeed(); for (const p of DATA.projects) if (p.onchain.registryProtocolId) assert.ok(reg.protocols.some((x) => x.id === p.onchain.registryProtocolId && x.verificationStatus === "verified"), "an attributable project must point at a verified registry entry");
  for (const id of DATA.onchain.protocolIds) assert.ok(reg.protocols.some((x) => x.id === id && x.verificationStatus === "verified"), `${id} is a verified registry protocol`);
});

test("data: a map relationship never claims more than the card relationship it is linked to, and naming and operation are separate lines", () => {
  const allowed = { confirmed: ["announced"], announced: ["announced"], not_stated: ["conceptual"], unverified: ["conceptual"] }; let linked = 0;
  for (const e of DATA.map.edges.filter((x) => x.card)) {
    const p = DATA.projects.find((x) => x.id === e.card.project), r = p && p.arcRelationships.find((x) => x.id === e.card.relationship); assert.ok(r, `edge ${e.id} points at a real card relationship`);
    assert.ok(allowed[r.status].includes(e.status), `edge ${e.id} is ${e.status} but its card relationship is ${r.status}`); linked++;
  }
  assert.ok(linked >= 3);
  const v = DATA.map.edges.filter((e) => e.from === "arc-validators" && e.to === "moneygram");
  assert.deepEqual(v.map((e) => e.card.relationship).sort(), ["cohort-naming", "validator-operation"], "naming and operation are two separate lines");
  assert.ok(v.every((e) => e.status !== "verified_live"), "neither is drawn as a verified live link");
  assert.match(v.find((e) => e.card.relationship === "cohort-naming").note, /Confirmed on MoneyGram's card.*Officially announced/s, "the note explains why the two views differ");
});

// ---------- the endpoint, in the real app (started from a temp copy: the repository's database is never touched)
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
test("endpoint: /api/ecosystem/adoption serves the file and /api/ecosystem keeps its shape", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-adoption-")); let child;
  try {
    fs.cpSync(path.join(ROOT, "src"), path.join(tmp, "src"), { recursive: true }); fs.mkdirSync(path.join(tmp, "public")); fs.mkdirSync(path.join(tmp, "data"));
    for (const f of ["ecosystem.html", "ecosystem-adoption.js"]) fs.copyFileSync(path.join(ROOT, "public", f), path.join(tmp, "public", f));
    for (const f of ["real-world-adoption.json", "ecosystem.json"]) fs.copyFileSync(path.join(ROOT, "data", f), path.join(tmp, "data", f));
    fs.writeFileSync(path.join(tmp, "package.json"), fs.readFileSync(path.join(ROOT, "package.json"))); fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmp, "node_modules"));
    const port = await freePort();
    child = spawn(process.execPath, ["src/app.js"], { cwd: tmp, env: { PATH: process.env.PATH, RPC_URL: "https://rpc.invalid.example", DASHBOARD_PORT: String(port), SCANNER_ENABLED: "false", TELEGRAM_ENABLED: "false" }, stdio: "ignore" });
    const t0 = Date.now(); for (;;) { try { if ((await fetch(`http://127.0.0.1:${port}/api/ecosystem`)).status) break; } catch (_) { /* not up yet */ } if (Date.now() - t0 > 15000) throw new Error("app did not start"); await new Promise((r) => setTimeout(r, 150)); }
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, type: r.headers.get("content-type") || "", text: await r.text() }; };
    const adoption = await get("/api/ecosystem/adoption"); assert.equal(adoption.status, 200); assert.deepEqual(JSON.parse(adoption.text), DATA);
    const eco = JSON.parse((await get("/api/ecosystem")).text); assert.deepEqual(eco, ECO, "the existing endpoint is unchanged"); assert.ok(!("projects" in eco) && !("map" in eco), "adoption data is not mixed into /api/ecosystem");
    const page = await get("/ecosystem"); assert.equal(page.status, 200); assert.match(page.text, /<script src="\/ecosystem-adoption\.js" defer><\/script>/); assert.match(page.text, /id="rw-root"/);
    const js = await get("/ecosystem-adoption.js"); assert.equal(js.status, 200); assert.match(js.type, /javascript/);
  } finally { if (child) { child.kill("SIGTERM"); await new Promise((r) => child.once("exit", r)); } fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---------- the page, with the real V2 API behind it
const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
Node_.prototype.removeChild = function (c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; };
// a believable layout: each node sits at its row (layer) and column (position in the layer); the map container is the whole canvas
Node_.prototype.getBoundingClientRect = function () {
  const id = this.attrs && this.attrs["data-node"]; if (!id) return { left: 0, top: 0, width: 1000, height: 500 };
  const n = DATA.map.nodes.find((x) => x.id === id), row = DATA.map.layers.findIndex((l) => l.id === n.layer), col = DATA.map.nodes.filter((x) => x.layer === n.layer).findIndex((x) => x.id === id);
  return { left: col * 160, top: row * 70, width: 120, height: 24 };
};

async function openPage({ origin, adoption = DATA, svg = true }) {
  const fetchImpl = async (u, init) => {
    const p = new URL(u).pathname;
    if (p === "/api/ecosystem/adoption") return json(adoption);
    if (p === "/api/ecosystem") return json(ECO);
    return origin ? fetch(u, init) : json({ error: { code: "data_unavailable" } }, 503);
  };
  const page = makePage("ecosystem.html", { origin: origin || "http://127.0.0.1:1", fetchImpl });
  if (svg) page.ctx.document.createElementNS = (ns, t) => new Node_(t);
  vm.runInContext(SCRIPT, page.ctx, { filename: "ecosystem-adoption.js" });
  await settle(600);
  return page;
}
async function withV2(fn) {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await R.syncRegistry(h.store, R.loadSeed()); h.store.setGroupResolver(await R.buildResolver(h.store));
    const { transfers } = canonicalOf([
      rawLog({ from: addr(0xa1), to: CCTP_MESSENGER, value: 250n * U18, block: 10, index: 0, tx: 1 }),
      rawLog({ emitter: T.EURC, from: addr(0xa2), to: addr(0xa3), value: 40n * U6, block: 10, index: 1, tx: 2 })]);
    await h.store.commitRange({ start: 10, end: 10, transfers }); await h.store.setBlockTimestamps(new Map([[10, NOW - 60]])); await h.store.applyAggregates();
    await fn(h, h.base.replace("/api/v2", ""));
  } finally { await h.cleanup(); }
}
const kindsOf = (page, cls) => page.all((n) => (n.className || "").split(" ").includes(cls));

test("page: the three connected sections render, with MoneyGram's relationship split into confirmed, announced and not stated", async () => {
  await withV2(async (h, origin) => {
    const page = await openPage({ origin }); const t = page.texts();
    for (const title of ["Real-World Adoption", "Payment Infrastructure Map", "On-chain Activity", "Project directory"]) assert.ok(t.includes(title), title);
    assert.equal(page.all((n) => n.className === "rw-step").length, 4, "the stepper links the three sections and the directory");
    const card = page.ids["rw-root"] && kindsOf(page, "rw-card")[0]; assert.ok(card, "the MoneyGram card");
    const rels = kindsOf(page, "rw-rel").map((n) => n.textContent);
    const find = (label) => rels.find((x) => x.includes(label));
    assert.match(find("Named in the founding validator cohort"), /^Confirmed/); assert.match(find("Named in the founding validator cohort"), /naming only/);
    assert.match(find("Operating as a validator"), /^Announced/); assert.match(find("Operating as a validator"), /has not verified validator operation onchain/);
    assert.match(find("Stablecoin settlement and payments"), /^Announced/); assert.match(find("MoneyGram Wallet on Arc"), /^Not stated/);
    assert.match(find("MoneyGram Wallet on Arc"), /does not name the network/);
    assert.match(find("Onchain activity"), /Not yet attributable.*No verified MoneyGram wallet or contract address/s);
    assert.ok(!/Wallet on Arc.*Confirmed|runs on Arc/.test(find("MoneyGram Wallet on Arc").replace(/does not claim|none of the reviewed|not say|Not stated|says the wallet runs on Arc/gi, "")));
    const hrefs = page.all((n) => n.tagName === "A").map((a) => a.attrs.href).filter(Boolean);
    assert.ok(hrefs.includes("https://www.moneygram.com/us/en/help-center/faq/services/moneygram-wallet") && hrefs.includes("https://www.circle.com/pressroom/circle-announces-founding-validator-cohort-and-major-integrations-for-arc-ahead-of-september-16-mainnet-launch"), "official sources are linked");
    assert.ok(hrefs.filter((x) => !x.startsWith("#")).every((x) => /^https:\/\//.test(x)), "every external link is https");
    assert.ok(page.all((n) => n.tagName === "A" && n.attrs.target === "_blank").every((a) => /noopener/.test(a.attrs.rel)), "external links open with noopener");
  });
});

test("page: seven requested categories, empty ones are disabled and say so, filtering works", async () => {
  await withV2(async (h, origin) => {
    const page = await openPage({ origin }); const chips = kindsOf(page, "rw-chip");
    assert.equal(chips.length, 8, "All + the seven categories");
    const byText = (s) => chips.find((c) => c.textContent.startsWith(s));
    assert.equal(byText("Remittances").textContent, "Remittances (1)"); assert.equal(byText("Merchant payments").textContent, "Merchant payments (0)");
    for (const empty of ["Merchant payments", "Institutional settlement"]) { assert.equal(byText(empty).attrs.disabled, "disabled"); assert.equal(byText(empty).attrs.title, "No documented entries yet"); }
    byText("Cash-in / cash-out").fire("click"); assert.equal(kindsOf(page, "rw-card").length, 1);
  });
});

test("page: the map separates verified live, officially announced and conceptual, and never draws the wallet-on-Arc link as live", async () => {
  await withV2(async (h, origin) => {
    const page = await openPage({ origin }); const t = page.texts();
    for (const layer of DATA.map.layers) assert.ok(t.includes(layer.label), layer.label);
    for (const k of Object.values(DATA.edgeKinds)) assert.ok(t.includes(k.label), k.label);
    const count = (s) => DATA.map.edges.filter((e) => e.status === s).length, paths = (s) => page.all((n) => n.tagName === "PATH" && (n.attrs.class || "").includes("rw-path-" + s)).length;
    assert.deepEqual(["verified_live", "announced", "conceptual"].map(paths), ["verified_live", "announced", "conceptual"].map(count), "one line per relationship, styled by its kind");
    assert.equal(paths("verified_live"), 2);
    // hide conceptual flows: their lines disappear and the list shrinks
    kindsOf(page, "rw-kind").find((b) => b.textContent.trim().startsWith("Conceptual")).fire("click");
    assert.equal(paths("conceptual"), 0); assert.equal(paths("announced"), count("announced"));
    // select MoneyGram Wallet: the unconfirmed link to Arc is shown as conceptual with its caveat
    const node = page.all((n) => n.tagName === "BUTTON" && n.attrs["data-node"] === "moneygram-wallet")[0]; node.fire("click");
    kindsOf(page, "rw-kind").find((b) => b.textContent.trim().startsWith("Conceptual")).fire("click");
    const detail = kindsOf(page, "rw-detail")[0].textContent;
    assert.match(detail, /MoneyGram Wallet → Arc: Not confirmed/); assert.match(detail, /No reviewed source says MoneyGram Wallet runs on Arc/); assert.match(detail, /Conceptual flow/);
    assert.match(detail, /MoneyGram Wallet:.*The wallet holds USDC|USDC → MoneyGram Wallet: The wallet holds USDC/); assert.match(detail, /network is not named/);
    // the show-on-map button on the card focuses MoneyGram's nodes
    kindsOf(page, "rw-btn")[0].fire("click"); assert.ok(page.all((n) => n.tagName === "BUTTON" && (n.className || "").includes("focus")).length >= 3);
  });
});

test("page: the map keeps 'named in the cohort' and 'operating as a validator' apart and shows each one's card status", async () => {
  await withV2(async (h, origin) => {
    const page = await openPage({ origin });
    page.all((n) => n.tagName === "BUTTON" && n.attrs["data-node"] === "moneygram")[0].fire("click");
    const detail = kindsOf(page, "rw-detail")[0].textContent;
    assert.match(detail, /Founding validator cohort → MoneyGram: Named in the founding validator cohort/); assert.match(detail, /Founding validator cohort → MoneyGram: Operating as a validator/);
    assert.match(detail, /On MoneyGram's card: Confirmed \(Named in the founding validator cohort\)\. On the map: Officially announced\./);
    assert.match(detail, /On MoneyGram's card: Announced \(Operating as a validator\)\. On the map: Officially announced\./);
    assert.match(detail, /Not verified onchain: Lensora does not index validator sets/);
    // two lines between the same nodes are drawn apart, not on top of each other
    const paths = page.all((n) => n.tagName === "PATH"), pathOf = (id) => paths.find((n) => n.attrs["data-edge"] === id).attrs.d;
    assert.equal(new Set(paths.map((n) => n.attrs.d)).size, paths.length, "no two relationships share the same path");
    assert.notEqual(pathOf("validators-moneygram"), pathOf("validators-moneygram-operation"), "the two lines between the same nodes are drawn apart");
    // the wallet edge shows the card status "Not stated" next to the map's "Conceptual flow"
    page.all((n) => n.tagName === "BUTTON" && n.attrs["data-node"] === "moneygram-wallet")[0].fire("click");
    assert.match(kindsOf(page, "rw-detail")[0].textContent, /On MoneyGram's card: Not stated \(MoneyGram Wallet on Arc\)\. On the map: Conceptual flow\./);
  });
});

test("page: onchain activity shows only indexed data with its limits, '—' for missing days, and no company attribution", async () => {
  await withV2(async (h, origin) => {
    const page = await openPage({ origin }); const t = page.texts();
    assert.match(t, /Indexer: /); assert.match(t, /It is not payment volume, TVL, liquidity, revenue or an adoption statistic/); assert.match(t, /Transfers are not attributed to any company without verified wallet or contract ownership/);
    assert.match(t, /Native and ERC-20 USDC are counted once; EURC is kept separate/);
    const tables = page.all((n) => n.tagName === "TABLE"); assert.equal(tables.length, 3, "daily transfers, verified protocols, company attribution");
    const daily = tables[0].textContent; assert.match(daily, /UTC dayUSDC coverageUSDC transfersUSDC amountEURC coverageEURC transfersEURC amount/);
    assert.match(daily, /partial1250partial140/, "today: USDC partial with 1 transfer of 250, EURC partial with 1 transfer of 40");
    assert.match(daily, /no indexed data——no indexed data——/, "days without indexed data show dashes, never zeros");
    const proto = tables[1].textContent; assert.match(proto, /Circle CCTP/); assert.match(proto, /Verified/); assert.match(proto, /in 1 · 250 \/ out 0 · 0/, "USDC into the CCTP TokenMessenger");
    assert.match(t, /Windows marked partial may be missing indexed days/);
    const attrib = tables[2].textContent; assert.match(attrib, /MoneyGramNot yet attributable/); assert.ok(!/MoneyGram.*\b[1-9]\d* (transfers|USDC)/.test(attrib), "no numbers next to MoneyGram");
  });
});

test("page: when the indexer is unavailable it says so and shows no numbers", async () => {
  const fetchOnly = async () => {
    const page = await openPage({ origin: null }); const t = page.texts();
    assert.match(t, /Indexed onchain data is not available on this deployment/); assert.match(t, /Nothing is shown rather than showing zeros/);
    assert.equal(page.all((n) => n.tagName === "TABLE").length, 0, "no tables, so no zeros");
    assert.match(t, /Not yet attributable/, "the MoneyGram card still states what is and is not known");
  };
  await fetchOnly();
  // the legacy deployment answers /coverage with state "unavailable": same outcome
  const page = makePage("ecosystem.html", { origin: "http://x", fetchImpl: async (u) => { const p = new URL(u).pathname; return p.includes("adoption") ? json(DATA) : p === "/api/v2/coverage" ? json({ data: { state: "unavailable", reason: "the adaptive scanner is not enabled (legacy mode)" } }) : json(ECO); } });
  vm.runInContext(SCRIPT, page.ctx); await settle(400);
  assert.match(page.texts(), /not available on this deployment \(the adaptive scanner is not enabled \(legacy mode\)\)/); assert.equal(page.all((n) => n.tagName === "TABLE").length, 0);
});

test("page: API text is never interpreted as HTML and unsafe links are not rendered as links; a new project needs no code change", async () => {
  const evil = JSON.parse(JSON.stringify(DATA));
  const p2 = JSON.parse(JSON.stringify(evil.projects[0])); p2.id = "acme"; p2.name = "<img src=x onerror=alert(1)>Acme"; p2.categories = ["merchant-payments"]; p2.website = "javascript:alert(1)"; p2.docs = "http://insecure.example/";
  p2.arcRelationships = [{ id: "x", label: "Pilot", status: "unverified", statement: "<script>alert(1)</script>", sourceIds: ["moneygram-site"] }]; p2.mapNodes = []; p2.onchain = { registryProtocolId: null, state: "not_attributable", reason: "n/a" };
  evil.projects.push(p2); evil.sources["moneygram-site"] = { label: "Site", url: "javascript:alert(1)" };
  const page = await openPage({ adoption: evil });
  assert.equal(page.all((n) => ["IMG", "SCRIPT"].includes(n.tagName)).length, 0, "no element is created from API text");
  assert.ok(page.texts().includes("<img src=x onerror=alert(1)>Acme") && page.texts().includes("<script>alert(1)</script>"), "shown literally as text");
  const anchors = page.all((n) => n.tagName === "A").map((a) => a.attrs.href).filter((h) => h && !h.startsWith("#"));
  assert.ok(anchors.every((h) => /^https:\/\//.test(h)), "only https anchors"); assert.ok(!anchors.some((h) => /javascript:|insecure\.example/.test(h)));
  const chips = kindsOf(page, "rw-chip"); assert.equal(chips.find((c) => c.textContent.startsWith("Merchant payments")).textContent, "Merchant payments (1)", "the new project fills its category");
  assert.equal(kindsOf(page, "rw-card").length, 2, "both projects are listed with no page change");
  assert.match(kindsOf(page, "rw-rel").find((n) => n.textContent.includes("Pilot")).textContent, /^Unverified/);
});

test("page: the existing project directory still renders next to the new sections", async () => {
  await withV2(async (h, origin) => {
    const page = await openPage({ origin }); const content = page.ids["eco-content"];
    const expected = Object.entries(ECO).filter(([k, v]) => Array.isArray(v) && k !== "contracts").reduce((n, [, v]) => n + v.filter((i) => i.status === "listed").length, 0);
    assert.equal((content.innerHTML.match(/class="eco-card"/g) || []).length, expected, "every listed directory entry is still a card");
    assert.match(page.html, /Projects are copied from arc\.io\/ecosystem/); assert.match(page.html, /does not mean Lensora has verified a project/); assert.ok(page.html.indexOf("Projects are copied") < page.html.indexOf('id="rw-root"'), "the disclaimer stays above everything");
    assert.ok(content.innerHTML.length > 1000);
  });
});

test("page: the daily table shows coverage per asset, so a gap in one asset is not hidden by the other", async () => {
  const row = (day, asset, status, count, volume, reason) => ({ day, asset, status, complete: status === "complete", coverageReason: reason || null, transfers: { count, volume, volumeRaw: volume } });
  const rows = [row("2026-12-09", "USDC", "complete", 10, "1000"), row("2026-12-09", "EURC", "partial", 2, "5", "pending_timestamps"),
                row("2026-12-08", "USDC", "missing", null, null, "no_coverage"), row("2026-12-08", "EURC", "complete", 7, "70")];
  const fetchImpl = async (u) => { const p = new URL(u).pathname; return p === "/api/ecosystem/adoption" ? json(DATA) : p === "/api/ecosystem" ? json(ECO) : p === "/api/v2/coverage" ? json({ data: { state: "healthy", reason: "indexing is current", completeFromCoverageStart: false } })
    : p === "/api/v2/flows/daily" ? json({ data: rows }) : json({ error: { code: "feature_disabled" } }, 503); };
  const page = makePage("ecosystem.html", { origin: "http://x", fetchImpl }); page.ctx.document.createElementNS = (ns, t) => new Node_(t); vm.runInContext(SCRIPT, page.ctx); await settle(500);
  const daily = page.all((n) => n.tagName === "TABLE")[0], text = daily.textContent;
  assert.match(text, /2026-12-09complete101,000partial25/, "same day: USDC complete, EURC partial");
  assert.match(text, /2026-12-08no indexed data——complete770/, "same day: USDC has no data, EURC complete");
  const tagsIn = (cls) => { const out = []; (function walk(n) { if (!n || n.isText) return; if ((n.className || "").includes(cls)) out.push(n); (n.children || []).forEach(walk); })(daily); return out; };
  assert.equal(tagsIn("rw-confirmed").length, 2, "two complete cells"); assert.equal(tagsIn("rw-announced").length, 1, "one partial cell"); assert.equal(tagsIn("rw-not_stated").length, 1, "one no-data cell");
  assert.equal(tagsIn("rw-announced")[0].attrs.title, "Reason: pending_timestamps", "the reason for the gap is available on the cell");
  assert.ok(!/Coverage/.test(text.replace(/USDC coverage|EURC coverage/g, "")), "no merged per-day coverage column remains");
});
