#!/usr/bin/env node
"use strict";
// Refresh data/ecosystem.json from the official https://www.arc.io/ecosystem page.
//   node scripts/ecosystem-sync.js            summary only (reads the site, writes nothing)
//   node scripts/ecosystem-sync.js --write    also writes data/ecosystem.json
// One request per second, descriptive User-Agent. Existing entries are never deleted.
const fs = require("fs");
const path = require("path");
const P = require("./lib/ecosystem-parse");
const { merge } = require("./lib/ecosystem-merge");

const BASE = "https://www.arc.io/ecosystem";
const UA = "lensora-ecosystem-sync/1.0 (+https://lensora.xyz)";
const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const DELAY = Number((args.find((a) => a.startsWith("--delay-ms=")) || "=1000").split("=")[1]);
const OUT = path.join(__dirname, "..", "data", "ecosystem.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

// A project's link: its https site; an http site only if the https version answers; with no site on the official page, the official listing page itself.
async function resolveLink(it) {
  const w = it.website;
  if (w && /^https:\/\//i.test(w)) return { url: P.safeUrl(w) };
  if (w && /^http:\/\//i.test(w)) {
    const https = P.safeUrl(w.replace(/^http:/i, "https:"));
    try { const r = await fetch(https, { method: "GET", redirect: "follow", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000) }); if (r.status < 500) return { url: https, note: "official link upgraded to https" }; } catch (_) { /* fall through */ }
  }
  return it.slug ? { url: `${BASE}/${it.slug}`, note: "the official page lists no website; this is the official Arc listing" } : { url: null };
}

async function crawl() {
  const items = []; let url = BASE, published = null;
  for (let page = 1; url && page <= 10; page += 1) {
    const html = await get(url);
    if (page === 1) { const m = html.match(/Last Published: ([^-]+?) GMT/); published = m ? m[1].trim() : null; }
    items.push(...P.parseListPage(html));
    const next = P.nextPageHref(html); url = next ? BASE + next : null; await sleep(DELAY);
  }
  const unique = [...new Map(items.map((i) => [i.name, i])).values()];
  for (const it of unique) {
    if (!it.slug) continue;
    try { const d = P.parseDetail(await get(`${BASE}/${it.slug}`)); it.detailTags = d.tags; }
    catch (e) { it.detailError = e.message; }
    await sleep(DELAY);
  }
  for (const it of unique) { const r = await resolveLink(it); it.resolvedUrl = r.url; it.linkNote = r.note; if (it.website && /^http:/i.test(it.website)) await sleep(DELAY); }
  return { unique, published };
}

const CACHE = (args.find((a) => a.startsWith("--cache=")) || "").split("=")[1];
(async () => {
  const existing = JSON.parse(fs.readFileSync(OUT, "utf8"));
  const cached = CACHE && fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, "utf8")) : null;
  const { unique, published } = cached || (await crawl());
  if (CACHE && !cached) fs.writeFileSync(CACHE, JSON.stringify({ unique, published }, null, 1));
  const { out, report } = merge(existing, unique, published);
  const counts = Object.fromEntries(Object.entries(out).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
  console.log(JSON.stringify({ officialEntries: unique.length, publishedAt: published, ...report, sections: counts }, null, 1));
  if (WRITE) { fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n"); console.log(`written: ${path.relative(process.cwd(), OUT)}`); }
  else console.log("dry run: nothing written (use --write)");
})().catch((e) => { console.error("ecosystem sync failed:", e.message); process.exit(1); });
