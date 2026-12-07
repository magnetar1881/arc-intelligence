"use strict";
// Merge the official Arc ecosystem entries into data/ecosystem.json without deleting anything.
const P = require("./ecosystem-parse");
const BASE = "https://www.arc.io/ecosystem";

function merge(existing, official, published, now) {
  const out = JSON.parse(JSON.stringify(existing));
  const addedNames = new Set();
  const report = { added: 0, enriched: 0, skippedNoUrl: [], untagged: 0, notOnOfficialPage: [], detailErrors: [] };
  const all = Object.values(out).filter(Array.isArray).flat();
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const find = (name, url) => all.find((e) => e.url && (P.sameSite(e.url, url) || norm(e.name) === norm(name)));
  const officialNames = new Set();
  for (const it of official) {
    const url = P.safeUrl(it.resolvedUrl || it.website);
    if (it.detailError) report.detailErrors.push(it.name);
    if (!url) { report.skippedNoUrl.push(it.name); continue; }
    officialNames.add(norm(it.name)); officialNames.add(url.replace(/^https:\/\/(www\.)?/, "").replace(/\/+$/, ""));
    // The list page carries some tags (issuers, analytics, RPC...), the detail page the rest (wallets, DEXs...): use both.
    const tags = [...new Set([...(it.tags || []), ...(it.detailTags || [])])];
    const sections = P.sectionsFor(tags);
    const hit = find(it.name, url);
    if (!sections.length) { report.untagged += 1; if (!hit) sections.push("other"); } // an entry already placed by an earlier snapshot keeps its placement
    if (hit) { if (!hit.description && it.description) { hit.description = it.description; report.enriched += 1; } if (hit.source && hit.source !== "arc.io/ecosystem" && !/earlier snapshot/.test(hit.source) && !hit.previous_source) hit.previous_source = hit.source; hit.source = "arc.io/ecosystem"; }
    for (const key of sections) {
      out[key] = out[key] || [];
      if (out[key].some((e) => norm(e.name) === norm(it.name) || P.sameSite(e.url || "", url))) continue;
      const entry = hit ? { ...hit } : { name: it.name, url, status: "active", description: it.description, source: "arc.io/ecosystem" };
      if (tags.length) entry.tags = tags;
      if (it.linkNote && !hit) entry.link_note = it.linkNote;
      out[key].push(entry); if (!hit) { all.push(entry); addedNames.add(it.name); report.added = addedNames.size; }
    }
  }
  for (const [k, v] of Object.entries(out)) {
    if (!Array.isArray(v) || k === "contracts") continue;
    for (const e of v) if (e.source === "arc.io/ecosystem" && !officialNames.has(norm(e.name)) && !officialNames.has((e.url || "").replace(/^https:\/\/(www\.)?/, "").replace(/\/+$/, ""))) { e.source = "arc.io/ecosystem (earlier snapshot)"; report.notOnOfficialPage.push(`${k}:${e.name}`); }
    if (k !== "explorers") v.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  }
  for (const [k, v] of Object.entries(out)) if (Array.isArray(v) && k !== "contracts") for (const e of v) e.status = "listed"; // listed in a directory, not a claim that the project is live
  out.last_updated = (now || new Date()).toISOString().slice(0, 10);
  out.source = BASE;
  out.official_page_last_published = published;
  out.official_entries = official.length; // distinct projects on the official page, not category placements
  out.category_placements = Object.entries(out).filter(([k, v]) => Array.isArray(v) && k !== "contracts").reduce((n, [, v]) => n + v.length, 0);
  out.contract_records = (out.contracts || []).length;
  out.note = "Most entries come from the official Arc ecosystem page (arc.io/ecosystem). A few are Arc first-party links or documentation references, and an entry that has left the official page is marked as an earlier snapshot; each entry's source field says which. Being listed here does not mean Lensora has verified a project, its contracts, or that it is live on Arc mainnet. The contracts list is separate, comes from docs.arc.io, and is not part of the project directory. For reference only: always verify before transacting.";
  return { out, report };
}


module.exports = { merge };
