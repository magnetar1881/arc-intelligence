"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const P = require("../scripts/lib/ecosystem-parse");
const { merge } = require("../scripts/lib/ecosystem-merge");

const ROOT = path.join(__dirname, "..");
const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "ecosystem.json"), "utf8"));
const page = fs.readFileSync(path.join(ROOT, "public", "ecosystem.html"), "utf8");
const SOURCES = ["arc.io/ecosystem", "arc.io/ecosystem (earlier snapshot)", "docs.arc.io", "arc.io", "community"];
const sections = Object.entries(data).filter(([, v]) => Array.isArray(v));
const gitBase = (file) => { const r = spawnSync("git", ["show", `1f84cce:${file}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 24 }); return r.status === 0 ? r.stdout : null; };

test("every entry is well formed, https only, and unique inside its section", () => {
  let n = 0;
  for (const [key, list] of sections.filter(([k]) => k !== "contracts")) {
    const seen = new Set();
    for (const e of list) {
      n += 1;
      assert.ok(typeof e.name === "string" && e.name.trim(), `${key}: name`);
      assert.ok(!seen.has(e.name.toLowerCase()), `${key}: duplicate ${e.name}`); seen.add(e.name.toLowerCase());
      const u = new URL(e.url);
      assert.equal(u.protocol, "https:", `${key}/${e.name}: https only`);
      assert.ok(!u.username && !u.password, `${key}/${e.name}: no credentials in the URL`);
      assert.equal(e.status, "listed", `${key}/${e.name}: appearing in a directory is "listed", never "active"`);
      assert.ok(SOURCES.includes(e.source), `${key}/${e.name}: unknown source ${e.source}`);
      if (e.description !== undefined) assert.equal(typeof e.description, "string");
    }
  }
  assert.ok(n > 100, `expected the full official directory, found ${n} entries`);
});

test("the page has a heading for every section in the data, so none is silently hidden", () => {
  const labels = page.match(/const LABELS=\{([^}]*)\}/)[1];
  for (const [key, list] of sections) { if (key === "contracts" || !list.length) continue; assert.ok(new RegExp(`\\b${key}:'`).test(labels), `no label for section ${key}`); }
});

test("the page only renders https links, whatever the data says", () => {
  const fn = page.match(/function safeHref\(u\)\{[^\n]+\}/)[0];
  const safeHref = new Function(`${fn}; return safeHref;`)();
  assert.equal(safeHref("https://aave.com/"), "https://aave.com/");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "http://aave.com", "//aave.com", "", null, undefined]) assert.equal(safeHref(bad), "#", String(bad));
});

test("official-page parsing: names, tags, links, pagination; markup in a name stays text", () => {
  const html = `<div data-check="A &amp; B &lt;img src=x onerror=1&gt;" role="listitem" class="ecosystem-item w-dyn-item"><a href="/ecosystem/a-b" class="w-inline-block"></a><p class="u-hide">Desc &amp; more</p><p fs-list-field="issuers">Stablecoin Issuers</p><p fs-list-field="analytics">Analytics</p><a class="u-link-cover w-inline-block" href="https://a.example/" target="_blank"></a></div>
    <a href="?abc_page=2" aria-label="Next Page" class="w-pagination-next btn"></a>`;
  const [it] = P.parseListPage(html);
  assert.equal(it.name, "A & B <img src=x onerror=1>"); assert.equal(it.description, "Desc & more");
  assert.deepEqual(it.tags, ["Stablecoin Issuers", "Analytics"]); assert.equal(it.website, "https://a.example/"); assert.equal(it.slug, "a-b");
  assert.equal(P.nextPageHref(html), "?abc_page=2"); assert.equal(P.nextPageHref("<p>x</p>"), null);
  const d = P.parseDetail(`<h1>X</h1><p>Wallet Services</p><p>Invented Tag</p><p>DEXs</p><p>Home</p><p>Crosschain</p>`);
  assert.deepEqual(d.tags, ["Wallet Services", "DEXs"], "tags after the page header, or outside the official vocabulary, are ignored");
  assert.equal(d.site, undefined, "no project site is ever guessed from a detail page (its links point to Arc's own sites)");
});

test("URL safety and section mapping", () => {
  for (const bad of ["http://x.com", "javascript:1", "https://u:p@x.com", "https://nodot", "not a url", null]) assert.equal(P.safeUrl(bad), null, String(bad));
  assert.equal(P.safeUrl("https://x.com/path"), "https://x.com/path");
  assert.deepEqual(P.sectionsFor(["DEXs", "Crosschain", "Unknown", "DEXs"]), ["dex", "bridges"]);
  assert.deepEqual(P.sectionsFor([]), []);
});

test("one company's two products stay distinct; the same site matches across www, slash and case", () => {
  assert.equal(P.sameSite("https://www.curve.finance/", "https://curve.finance"), true);
  assert.equal(P.sameSite("https://www.binance.com/", "https://www.binance.com/en/web3wallet"), false);
  assert.equal(P.sameSite("https://a.example", "https://b.example"), false); assert.equal(P.sameSite("nope", "https://b.example"), false);
});

test("merge adds new projects, never deletes, never invents, and flags entries that left the official page", () => {
  const existing = { last_updated: "2026-01-01", dex: [{ name: "Old DEX", url: "https://old.example", status: "active", description: "", source: "arc.io/ecosystem" }, { name: "Comm", url: "https://comm.example", status: "active", description: "", source: "community" }], contracts: [{ name: "C", address: "0x1", status: "active" }], wallets: [{ name: "Ledgerish", url: "https://ledgerish.example", status: "active", source: "arc.io/ecosystem" }] };
  const official = [
    { name: "Old DEX", website: "https://old.example/", description: "back again", tags: [], detailTags: ["DEXs"] },
    { name: "Comm", website: "https://comm.example/", description: "now official", tags: [], detailTags: ["DEXs"] },
    { name: "Ledgerish", website: "https://ledgerish.example/", description: "", tags: [], detailTags: [] },
    { name: "Aave", website: "https://aave.com/", description: "lending", tags: [], detailTags: ["Borrow/Lend"] },
    { name: "NoUrl", website: null, tags: [], detailTags: [] },
    { name: "Listing Only", website: null, resolvedUrl: "https://www.arc.io/ecosystem/listing-only", linkNote: "the official page lists no website", tags: [], detailTags: ["Tools"] },
    { name: "Binance Wallet", website: "https://www.binance.com/en/web3wallet", tags: [], detailTags: ["Wallet Services"] },
    { name: "Binance", website: "https://www.binance.com/", tags: [], detailTags: ["CEXs"] },
    { name: "Bad", website: "http://insecure.example", tags: [], detailTags: ["Oracles"] },
    { name: "Plain", website: "https://plain.example", description: "", tags: ["Analytics"], detailTags: [] },
    { name: "Untagged", website: "https://untagged.example", description: "u", tags: [], detailTags: [] },
  ];
  const { out, report } = merge(existing, official, "Dec 01 2026", new Date("2026-12-07T00:00:00Z"));
  assert.equal(out.dex.length, 2); assert.equal(out.dex.find((e) => e.name === "Old DEX").description, "back again");
  const comm = out.dex.find((e) => e.name === "Comm"); assert.equal(comm.source, "arc.io/ecosystem"); assert.equal(comm.previous_source, "community", "an overwritten source is remembered, not erased");
  assert.ok(!(out.other || []).some((e) => e.name === "Ledgerish"), "an entry already placed keeps its placement and is not duplicated in 'other'");
  assert.ok(Object.entries(out).filter(([k, v]) => Array.isArray(v) && k !== "contracts").every(([, l]) => l.every((e) => e.status === "listed")), "every project becomes 'listed'");
  assert.equal(out.contracts[0].status, "active", "contract records are left exactly as they were");
  assert.deepEqual(out.borrow_lend.map((e) => e.name), ["Aave"]); assert.deepEqual(out.analytics.map((e) => e.name), ["Plain"]); assert.deepEqual(out.other.map((e) => e.name), ["Untagged"]);
  assert.deepEqual(out.wallets.map((e) => e.name), ["Binance Wallet", "Ledgerish"]); assert.deepEqual(out.trading.map((e) => e.name), ["Binance"], "two products on one host are both kept");
  assert.equal(out.developer_tools[0].link_note, "the official page lists no website"); assert.equal(out.developer_tools[0].url, "https://www.arc.io/ecosystem/listing-only");
  assert.deepEqual(report.skippedNoUrl.sort(), ["Bad", "NoUrl"]); assert.deepEqual(out.contracts, existing.contracts);
  assert.equal(out.last_updated, "2026-12-07"); assert.equal(out.official_entries, 11); assert.equal(out.contract_records, 1); assert.equal(out.category_placements, Object.entries(out).filter(([k, v]) => Array.isArray(v) && k !== "contracts").reduce((n, [, l]) => n + l.length, 0), "placements are counted from the lists, not guessed"); assert.equal(out.official_page_last_published, "Dec 01 2026");
  const gone = merge({ dex: [{ name: "Gone", url: "https://gone.example", status: "active", source: "arc.io/ecosystem" }] }, [], null);
  assert.equal(gone.out.dex[0].source, "arc.io/ecosystem (earlier snapshot)"); assert.deepEqual(gone.report.notOnOfficialPage, ["dex:Gone"]);
});

test("the pre-existing entries and the contract list are preserved", (t) => {
  const base = gitBase("data/ecosystem.json"); if (!base) return t.skip("base commit 1f84cce is not available");
  const old = JSON.parse(base);
  for (const [key, list] of Object.entries(old).filter(([, v]) => Array.isArray(v))) {
    const now = data[key] || [];
    for (const e of list) assert.ok(now.some((x) => x.name === e.name && x.url === e.url), `${key}/${e.name} must still be listed`);
  }
  assert.deepEqual(data.contracts, old.contracts, "the verified contract list is unchanged");
});

test("the real page script renders every section and project from the real data, with safe links and escaped text", async () => {
  const vm = require("vm");
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[0].replace(/^<script>|<\/script>$/g, "");
  const nodes = { "eco-content": { innerHTML: "" }, "eco-meta": { textContent: "" } };
  const hostile = JSON.parse(JSON.stringify(data));
  hostile.dex = [...hostile.dex, { name: "<img src=x onerror=alert(1)>", url: "javascript:alert(1)", status: "listed", description: "<b>d</b>", source: "arc.io/ecosystem" }];
  const ctx = { document: { getElementById: (id) => nodes[id] }, fetch: async () => ({ json: async () => hostile }), URL, console };
  vm.createContext(ctx); vm.runInContext(script, ctx);
  await new Promise((r) => setTimeout(r, 30));
  const html = nodes["eco-content"].innerHTML;
  const shown = Object.keys(hostile).filter((k) => Array.isArray(hostile[k]) && k !== "contracts" && hostile[k].length);
  assert.equal((html.match(/class="section-title"/g) || []).length, shown.length, "one heading per non-empty section");
  assert.equal((html.match(/class="eco-card"/g) || []).length, shown.reduce((n, k) => n + hostile[k].length, 0), "one card per entry");
  assert.ok(!/<img src=x/.test(html) && html.includes("&lt;img src=x"), "project names are escaped");
  assert.ok(!/href="javascript:/i.test(html), "a non-https link is never rendered as a link");
  assert.ok([...html.matchAll(/href="([^"]*)"/g)].every((m) => m[1].startsWith("https://") || m[1] === "#"));
  assert.match(nodes["eco-meta"].textContent, /220 projects on the official page/);
});

test("counts are honest: official entries are projects, not category placements; contracts are separate", () => {
  const projects = sections.filter(([k]) => k !== "contracts");
  const placements = projects.reduce((n, [, l]) => n + l.length, 0);
  const official = new Set(projects.flatMap(([, l]) => l).filter((e) => e.source === "arc.io/ecosystem").map((e) => e.name));
  assert.equal(data.official_entries, official.size, "official_entries counts distinct projects on the official page");
  assert.ok(placements > data.official_entries, "multi-category projects make placements larger, and they must not be the headline number");
  assert.equal(data.category_placements, placements); assert.equal(data.contract_records, data.contracts.length); assert.equal(data.contracts.length, 7);
  assert.ok(data.contracts.every((c) => /^0x[0-9a-fA-F]{40}$/.test(c.address) && c.source === "docs.arc.io"), "contracts stay a documentation-sourced list");
  const names = new Set(projects.flatMap(([, l]) => l).map((e) => e.name.toLowerCase())); assert.ok(![...data.contracts].some((c) => names.has(c.name.toLowerCase())), "no contract record is also listed as a project");
});

test("the top-level note does not claim that every entry is an official listing, and the source of each kind is named", () => {
  assert.doesNotMatch(data.note, /all (entries|resources) (come|are)/i); assert.doesNotMatch(data.note, /^Entries come from the official/);
  for (const w of ["Most entries", "first-party", "documentation", "earlier snapshot", "not mean Lensora has verified"]) assert.ok(data.note.includes(w), `note should mention: ${w}`);
  const kinds = new Set(sections.flatMap(([, l]) => l).map((e) => e.source)); for (const k of ["arc.io/ecosystem", "docs.arc.io"]) assert.ok(kinds.has(k));
  for (const e of sections.flatMap(([, l]) => l).filter((x) => x.source.includes("earlier snapshot"))) assert.ok(e.source === "arc.io/ecosystem (earlier snapshot)");
});

test("an entry that was only placed by an earlier snapshot is not placed a second time in 'other'", () => {
  const where = new Map(); for (const [k, l] of sections) if (k !== "contracts") for (const e of l) where.set(e.name, [...(where.get(e.name) || []), k]);
  assert.deepEqual(where.get("Ledger"), ["wallets"]);
  for (const e of data.other) assert.deepEqual(where.get(e.name), ["other"], `${e.name} is only in 'other' when nothing else places it`);
});

test("the page labels every kind of source and hides entries that are not 'listed'", async () => {
  const vm = require("vm");
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[0].replace(/^<script>|<\/script>$/g, "");
  const mk = (name, source, status = "listed") => ({ name, url: "https://x.example/" + name, status, description: "d", source });
  const fake = { dex: [mk("A", "arc.io/ecosystem"), mk("B", "arc.io/ecosystem (earlier snapshot)"), mk("C", "docs.arc.io"), mk("D", "arc.io"), mk("E", "community"), mk("F", "weird<script>"), mk("G", "arc.io/ecosystem", "active")], official_entries: 220, last_updated: "x" };
  const nodes = { "eco-content": { innerHTML: "" }, "eco-meta": { textContent: "" } };
  const ctx = { document: { getElementById: (id) => nodes[id] }, fetch: async () => ({ json: async () => fake }), URL, console };
  vm.createContext(ctx); vm.runInContext(script, ctx); await new Promise((r) => setTimeout(r, 30));
  const html = nodes["eco-content"].innerHTML;
  for (const t of ["Official Arc listing", "Earlier Arc listing", "Arc documentation reference", "Arc first-party link", "Community entry", "Source not stated"]) assert.ok(html.includes(t), t);
  assert.equal((html.match(/class="eco-card"/g) || []).length, 6, "the entry with status 'active' (not 'listed') is not shown");
  assert.ok(!html.includes("weird<script>"), "an unknown source string is escaped or not shown");
});

// ── The Overview "Arc Ecosystem" card and Ask Arc read the same file as /ecosystem ──
const indexHtml = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
async function runOverviewCard(payload) {
  const vm = require("vm");
  const esc = indexHtml.match(/function escHtml\(s\)\{[^\n]+\}/)[0];
  const body = indexHtml.slice(indexHtml.indexOf("// ── ECOSYSTEM ──"), indexHtml.indexOf("// ── CHART"));
  const nodes = { "eco-grid": { innerHTML: "" }, "eco-tabs": { innerHTML: "" } };
  const ctx = { document: { getElementById: (id) => nodes[id], querySelectorAll: () => [], querySelector: () => null }, fetch: async () => ({ ok: true, json: async () => payload }), URL, console };
  vm.createContext(ctx); vm.runInContext(`${esc}\n${body}\nglobalThis.__load = loadEcosystem; globalThis.__tab = renderEcoTab;`, ctx);
  await ctx.__load(); await new Promise((r) => setTimeout(r, 10));
  const keys = [...nodes["eco-tabs"].innerHTML.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
  const tabs = {};
  for (const k of keys) { ctx.__tab(k); tabs[k] = nodes["eco-grid"].innerHTML; }
  return { keys, tabs, first: null };
}

test("Overview card: every section of the data gets a tab, with its cards; listed projects and active contract records are shown", async () => {
  const { keys, tabs } = await runOverviewCard(data);
  const expected = sections.filter(([, l]) => l.length).map(([k]) => k);
  assert.deepEqual([...keys].sort(), [...expected].sort(), "a tab for each section that has entries, none missing and none empty");
  for (const [k, l] of sections) {
    if (!l.length) continue;
    const want = l.filter((e) => e.status === (k === "contracts" ? "active" : "listed")).length;
    assert.ok(want > 0);
    assert.equal((tabs[k].match(/class="eco-card"/g) || []).length, want, `${k}: one card per entry`);
    assert.ok(!tabs[k].includes("No entries"), `${k}: must not claim there are no entries`);
  }
  assert.equal((tabs.contracts.match(/class="eco-card"/g) || []).length, data.contract_records, "the 7 contract records stay in their own tab");
  assert.equal(keys.length, expected.length); assert.ok(keys.includes("tokenized_assets") && keys.includes("trading") && keys.includes("other"), "the new categories are shown");
});

test("Overview card: no tab for a category with nothing to show, https-only links, escaped text", async () => {
  const mk = (n, status, url = "https://x.example/" + n) => ({ name: n, url, status, description: "d", source: "arc.io/ecosystem" });
  const payload = { dex: [mk("A", "listed"), mk("<img src=x onerror=1>", "listed", "javascript:alert(1)"), mk("OldActive", "active")], wallets: [mk("W", "removed")], trading: [], contracts: [mk("C", "active")] };
  const { keys, tabs } = await runOverviewCard(payload);
  assert.deepEqual(keys, ["dex", "contracts"], "wallets (only a non-listed entry) and trading (empty) get no tab");
  assert.equal((tabs.dex.match(/class="eco-card"/g) || []).length, 2, "an 'active' project is not a listed project");
  assert.ok(!/href="javascript:/i.test(tabs.dex) && tabs.dex.includes('href="#"'), "a non-https link is never rendered as a link");
  assert.ok(tabs.dex.includes("&lt;img src=x") && !tabs.dex.includes("<img src=x"), "names are escaped");
  assert.equal((await runOverviewCard({})).keys.length, 0, "an empty file shows the empty state, not tabs");
});

test("Ask Arc receives the listed projects (not just the contract records)", () => {
  const Module = require("module"); const file = path.join(ROOT, "src", "appkit", "askArc.js");
  const m = new Module(file); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(fs.readFileSync(file, "utf8") + "\nmodule.exports.__t = { buildSystemPrompt };", file);
  const ctx = { topWallets: [], recentWhales: [], topTokens: [], stats: {}, trending1h: [], trending24h: [] };
  const prompt = m.exports.__t.buildSystemPrompt(ctx, { ...data, dex: [...data.dex, { name: "GoneDex", url: "https://gone.example", status: "removed" }] });
  for (const n of ["Aave", "OpenSea", "Safe", "Binance Wallet"]) assert.ok(prompt.includes(n), `${n} must reach the prompt`);
  assert.ok(prompt.includes("CCTP TokenMessengerV2"), "contract records still reach the prompt");
  assert.ok(!prompt.includes("GoneDex"), "an entry that is neither listed nor active is left out");
  assert.ok(!/official_entries|category_placements|contract_records/.test(prompt), "numeric metadata is not turned into categories");
});
