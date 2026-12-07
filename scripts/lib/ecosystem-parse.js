"use strict";
// Pure parsing and mapping for https://www.arc.io/ecosystem (no network here).
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&nbsp;": " " };
const decode = (s) => String(s).replace(/&(amp|lt|gt|quot|nbsp|#39|#x27);/g, (m) => ENTITIES[m] || m);
const stripTags = (s) => decode(String(s).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// Every tag the official filters offer. A tag outside this list is ignored, never invented.
const VOCAB = ["Stablecoin Issuers", "Tokenized Assets", "Analytics", "RPC Providers", "Validators", "Developer Tools", "Crosschain", "Oracles", "Tools", "Wallet Services", "CEXs", "DEXs", "Market Makers", "Enterprises", "Fintechs", "PSPs", "Banks", "Borrow/Lend", "Custodians", "Yield", "Infrastructure", "Trading", "Payments", "Financial Services", "Issuers"];

// official tag -> section key used by data/ecosystem.json and public/ecosystem.html
const SECTION_OF = {
  "DEXs": "dex", "Crosschain": "bridges", "Borrow/Lend": "borrow_lend", "Wallet Services": "wallets", "RPC Providers": "rpc_providers",
  "Analytics": "analytics", "Oracles": "oracles", "Stablecoin Issuers": "stablecoin_issuers", "Tokenized Assets": "tokenized_assets",
  "Validators": "validators", "Developer Tools": "developer_tools", "Tools": "developer_tools", "Infrastructure": "developer_tools",
  "CEXs": "trading", "Market Makers": "trading", "Trading": "trading",
  "Payments": "payments", "Enterprises": "payments", "Fintechs": "payments", "PSPs": "payments",
  "Banks": "financial_services", "Financial Services": "financial_services", "Custodians": "financial_services", "Yield": "financial_services", "Issuers": "stablecoin_issuers",
};

function parseListPage(html) {
  const items = [];
  for (const part of html.split(/(?=<div data-check=")/)) {
    const m = part.match(/^<div data-check="([^"]*)"/);
    if (!m) continue;
    const desc = part.match(/<p class="u-hide">([\s\S]*?)<\/p>/);
    const url = part.match(/<a class="u-link-cover[^>]*href="(https?:\/\/[^"]+)"/) || part.match(/href="(https?:\/\/[^"]+)"[^>]*aria-label="ecosystem link"[^>]*target="_blank"/);
    const slug = part.match(/href="\/ecosystem\/([^"]+)"/);
    const tags = [...part.matchAll(/fs-list-field="[a-z]+">([^<]+)<\/p>/g)].map((t) => decode(t[1]).trim());
    items.push({ name: decode(m[1]), description: desc ? stripTags(desc[1]) : "", website: url ? url[1] : null, slug: slug ? slug[1] : null, tags });
  }
  return items;
}

const nextPageHref = (html) => { const m = html.match(/<a[^>]*href="(\?[^"]*_page=\d+)"[^>]*w-pagination-next|<a[^>]*w-pagination-next[^>]*href="(\?[^"]*_page=\d+)"/); return m ? (m[1] || m[2]) : null; };

function parseDetail(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "\n");
  const lines = decode(text).split("\n").map((l) => l.trim()).filter(Boolean);
  const stop = lines.indexOf("Home");
  const head = stop > 0 ? lines.slice(0, stop) : lines.slice(0, 12);
  return { tags: head.filter((l) => VOCAB.includes(l)) }; // the page links to no project site, so none is guessed
}

// Only plain https URLs are ever stored or rendered; anything else is dropped.
function safeUrl(u) {
  try { const x = new URL(String(u)); return x.protocol === "https:" && x.hostname.includes(".") && !x.username && !x.password ? x.toString() : null; } catch (_) { return null; }
}
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (_) { return ""; } };
// Same project site: same host (without www) AND same path. Two products of one company (binance.com vs binance.com/en/web3wallet) stay distinct.
function sameSite(a, b) {
  try { const x = new URL(a), y = new URL(b); const h = (u) => u.hostname.replace(/^www\./, "").toLowerCase(); const pth = (u) => u.pathname.replace(/\/+$/, "").toLowerCase();
    return h(x) === h(y) && pth(x) === pth(y); } catch (_) { return false; }
}
const sectionsFor = (tags) => [...new Set(tags.map((t) => SECTION_OF[t]).filter(Boolean))];

module.exports = { sameSite, VOCAB, SECTION_OF, parseListPage, nextPageHref, parseDetail, safeUrl, hostOf, sectionsFor, decode };
