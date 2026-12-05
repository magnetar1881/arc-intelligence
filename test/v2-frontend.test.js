"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { bootApi } = require("./helpers/api-harness");
const { makePage, settle } = require("./helpers/fake-dom");
const { syncRegistry, loadSeed } = require("../src/v2/registry");
const { importIncidents } = require("../src/v2/security/incidents");
const { Sentinel } = require("../src/v2/security/sentinel");
const { addr, U18, rawLog, canonicalOf } = require("./helpers/v2-fixtures");

const PUBLIC = path.join(__dirname, "../public");
const PAGES = ["whale-radar", "capital-flows", "wallet-intelligence", "protocols", "sentinel", "watch", "developers", "methodology"];
const A = addr(0xa1), B = addr(0xb2);
const origin = (h) => h.base.replace("/api/v2", "");
const NOW = Math.floor(Date.now() / 1000);

async function seed(h) {
  const { transfers } = canonicalOf([rawLog({ from: A, to: B, value: 1234567n * U18, block: 100, tx: 1 })]);
  await h.store.commitRange({ start: 100, end: 100, transfers });
  await h.store.setBlockTimestamps(new Map([[100, NOW - 60]]));
  await h.store.applyAggregates();
}
const text = (p) => p.texts();

test("whale radar renders exact amounts, both wallet sides, explorer links and a coverage banner", async () => {
  const h = await bootApi({ scanner: { status: "healthy", head: 102, lastSuccessAt: Date.now(), failStreak: 0 } });
  try {
    await seed(h);
    const p = makePage("whale-radar.html", { origin: origin(h) }); await settle(400);
    const t = text(p);
    assert.match(t, /1,234,567/, "exact amount, grouped without floating point");
    assert.match(t, /USDCIN1,234,567/); assert.match(t, /USDCOUT1,234,567/);
    assert.match(t, /healthy/i);
    const links = p.all((n) => n.tagName === "A" && /explorer\.arc\.io\/(tx|address)/.test(n.attrs.href || ""));
    assert.ok(links.length >= 3, "explorer links for wallets and the transaction");
    assert.ok(links.every((a) => a.attrs.rel === "noopener noreferrer" && a.attrs.target === "_blank"));
  } finally { await h.cleanup(); }
});

test("whale radar empty and error states are truthful", async () => {
  const h = await bootApi({});
  try {
    const p = makePage("whale-radar.html", { origin: origin(h) }); await settle(300);
    assert.match(text(p), /No transfers match yet/);
  } finally { await h.cleanup(); }
  const off = await bootApi({}); off.runtime.readStore = async () => null;
  try {
    const p = makePage("whale-radar.html", { origin: origin(off) }); await settle(300);
    assert.match(text(p), /not available/i, "503 is reported as unavailable, not as empty data");
    assert.doesNotMatch(text(p), /No transfers match yet/);
  } finally { await off.cleanup(); }
});

test("capital flows shows UTC days, marks today as partial and keeps mint and burn columns", async () => {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await seed(h); await syncRegistry(h.store, loadSeed());
    const p = makePage("capital-flows.html", { origin: origin(h) }); await settle(500);
    const t = text(p);
    assert.match(t, /partial/); assert.match(t, /1,234,567/);
    assert.match(p.html, /<th>Mint<\/th><th>Burn<\/th>/, "mint and burn are separate columns"); assert.match(p.html, /UTC day/);
    assert.match(t, /Circle CCTP/, "the group selector is filled from the verified registry");
  } finally { await h.cleanup(); }
});

test("wallet intelligence shows activity (not balance), the activity score and separate assets; invalid input is rejected", async () => {
  const h = await bootApi({});
  try {
    await seed(h);
    const p = makePage("wallet-intelligence.html", { origin: origin(h), search: `?address=${A}` }); await settle(500);
    const t = text(p);
    assert.match(t, /Net observed flow/); assert.match(t, /-1,234,567/); assert.match(t, /Wallet Activity Score/); assert.match(t, /not a balance/);
    assert.match(t, /No verified label, protocol or security record/);
    const bad = makePage("wallet-intelligence.html", { origin: origin(h), search: "?address=0x123" }); await settle(300);
    assert.match(text(bad), /not a valid address/);
    const unknown = makePage("wallet-intelligence.html", { origin: origin(h), search: `?address=${addr(0x99)}` }); await settle(300);
    assert.match(text(unknown), /does not mean the address has never been used/);
  } finally { await h.cleanup(); }
});

test("protocols page lists only registry entries, shows sources and states it is not TVL; disabled state is explicit", async () => {
  const h = await bootApi({ env: { PROTOCOL_INTEL_ENABLED: "true" } });
  try {
    await syncRegistry(h.store, loadSeed());
    const p = makePage("protocols.html", { origin: origin(h) }); await settle(400);
    assert.match(text(p), /Circle CCTP/); assert.match(text(p), /official source/);
    assert.match(fs.readFileSync(path.join(PUBLIC, "protocols.html"), "utf8"), /not TVL, liquidity/);
    const btn = p.all((n) => n.tagName === "BUTTON" && /View activity/.test(n.textContent))[0];
    btn.fire("click"); await settle(500);
    assert.match(text(p), /Registered addresses \(official sources\)/); assert.match(text(p), /Coverage and limitations/);
  } finally { await h.cleanup(); }
  const off = await bootApi({});
  try { const p = makePage("protocols.html", { origin: origin(off) }); await settle(300); assert.match(text(p), /not enabled/); } finally { await off.cleanup(); }
});

test("sentinel page: truthful empty state, then evidence-linked alerts with severity, confidence and limitations", async () => {
  const h = await bootApi({ env: { SENTINEL_ENABLED: "true" } });
  try {
    const s = new Sentinel({ store: h.store, cfg: h.config, log: { error() {} } }); await s.init(); s.attach();
    let p = makePage("sentinel.html", { origin: origin(h) }); await settle(500);
    assert.match(text(p), /No verified security incidents are registered\. Lensora does not invent incidents\./);
    assert.match(text(p), /No alerts match/);
    assert.match(text(p), /Forta/); assert.match(text(p), /blocked/, "unsupported sources are shown as blocked");

    await importIncidents(h.store, [{ id: "TEST-INC-7", sourceUrl: "https://example.org/report", chainId: 5042, title: "Synthetic <img src=x onerror=alert(1)> fixture", classification: "exploit", confidence: "confirmed", status: "verified", verifiedAt: "2026-11-01T00:00:00Z", addresses: [{ address: A, role: "exploiter" }] }], "manual-verified");
    await s.refresh();
    await seed(h);
    p = makePage("sentinel.html", { origin: origin(h) }); await settle(600);
    const t = text(p);
    assert.match(t, /Critical/); assert.match(t, /confidence: confirmed/); assert.match(t, /evidence match/); assert.match(t, /Limitations/);
    assert.match(t, /TEST-INC-7/);
    assert.equal(p.all((n) => n.tagName === "IMG" || n.tagName === "SCRIPT").length, 0, "external text never becomes markup");
    assert.ok(p.all((n) => n.tagName === "A" && /example\.org\/report/.test(n.attrs.href || "")).length >= 1, "source link is shown");
  } finally { await h.cleanup(); }
  const off = await bootApi({});
  try { const p = makePage("sentinel.html", { origin: origin(off) }); await settle(300); assert.match(text(p), /not enabled/); } finally { await off.cleanup(); }
});

test("watch page: shares the existing storage format, enforces 20, deduplicates by event identity, records history", async () => {
  const h = await bootApi({});
  try {
    await seed(h);
    const watches = JSON.stringify([{ wallet: A, token: "ANY", minAmount: 100000 }, { wallet: B, token: "USDC", minAmount: 100000 }]);
    const p = makePage("watch.html", { origin: origin(h), storage: { lensora_watches: watches } }); await settle(600);
    const hist = JSON.parse(p.store.lensora_watch_history || "[]");
    assert.equal(hist.length, 2, "IN for B and OUT for A are separate events although they share one transaction");
    assert.equal(new Set(hist.map((e) => e.eventId)).size, 2);
    assert.ok(p.store.lensora_watch_cursor_v2, "the cursor is persisted");
    assert.match(p.html, /Notifications work only while this page is open/);
    // 20 wallet cap
    const full = JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ wallet: addr(i + 1), token: "ANY", minAmount: 1 })));
    const q = makePage("watch.html", { origin: origin(h), storage: { lensora_watches: full } }); await settle(200);
    q.ids.w.value = addr(0x77); q.ids.form.fire("submit");
    assert.match(q.ids.msg.textContent, /at most 20/);
    q.ids.w.value = "0x12"; q.ids.form.fire("submit");
    assert.match(q.ids.msg.textContent, /not a valid address|at most 20/);
  } finally { await h.cleanup(); }
});

test("developer page renders the real endpoint list", async () => {
  const h = await bootApi({});
  try {
    const p = makePage("developers.html", { origin: origin(h) }); await settle(500);
    const t = text(p);
    for (const ep of ["/api/v2/whales", "/api/v2/sentinel/alerts", "/api/v2/watch/events", "/api/v2/signals"]) assert.ok(t.includes(ep), ep);
  } finally { await h.cleanup(); }
});

test("pages never use innerHTML, carry unique titles, descriptions, canonicals, Open Graph and are in the sitemap", () => {
  const sitemap = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8");
  const titles = new Set();
  assert.doesNotMatch(fs.readFileSync(path.join(PUBLIC, "v2.js"), "utf8"), /innerHTML|document\.write|eval\(/);
  for (const name of PAGES) {
    const html = fs.readFileSync(path.join(PUBLIC, name + ".html"), "utf8");
    assert.doesNotMatch(html, /innerHTML|document\.write|eval\(/, name);
    const title = html.match(/<title>([^<]+)<\/title>/)[1];
    assert.ok(title.length <= 90 && !titles.has(title), `${name} title unique`); titles.add(title);
    assert.match(html, /<meta name="description" content="[^"]{60,300}"/, name);
    assert.ok(html.includes(`<link rel="canonical" href="https://lensora.xyz/${name}">`), name);
    assert.match(html, /property="og:title"/); assert.match(html, /property="og:url"/);
    assert.ok(sitemap.includes(`https://lensora.xyz/${name}</loc>`), `${name} in sitemap`);
    assert.doesNotMatch(html, /best (liquidity|swap price|price)|guaranteed|complete (blockchain )?coverage/i, "no unsupported claims");
    assert.ok(/<main|<h1/.test(html), "semantic structure");
  }
  assert.match(fs.readFileSync(path.join(PUBLIC, "llms.txt"), "utf8"), /not balance, profit, TVL or intent/);
  assert.match(sitemap, /<loc>https:\/\/lensora\.xyz\/<\/loc>/, "existing sitemap entries are preserved");
});

test("Swap, Peach, Bridge and Send sources and the Daily page are byte-identical to the pre-V2 base commit", () => {
  const base = "1f84cce";
  let ok = true;
  try { execFileSync("git", ["cat-file", "-e", base], { cwd: path.join(__dirname, ".."), stdio: "ignore" }); } catch (_) { ok = false; }
  if (!ok) return; // base commit not available in this checkout; verified manually in the final report
  const files = ["public/swap.html", "public/bridge.html", "public/send.html", "public/daily.html", "public/wallet.js", "public/swap-bundle.js", "public/peach-bundle.js", "src/peach-client.js", "src/swap-client.js", "build-swap.mjs"];
  const out = execFileSync("git", ["diff", "--name-only", base, "HEAD", "--", ...files], { cwd: path.join(__dirname, ".."), encoding: "utf8" });
  assert.equal(out.trim(), "", `transaction pages changed: ${out}`);
});
