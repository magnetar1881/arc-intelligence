#!/usr/bin/env node
"use strict";
// Regenerates src/v2/registry/official-arc.json from OFFICIAL documentation pages (mainnet rows only).
// Addresses are parsed from the pages, never typed by hand. Run manually; it is never run automatically.
//   node scripts/v2-registry-seed.js            (writes the JSON file)
//   node scripts/v2-registry-seed.js --check    (prints a summary, writes nothing)
// It refuses to run (in both modes) when a generated protocol parses to zero addresses or the Peach adapter count does not match the page.
// A write is also refused when a generated protocol would end up with fewer addresses than the file holds (--check reports it); accept it per protocol with --allow-shrink=<id>.

const fs = require("fs");
const path = require("path");

const ARC_DOC = "https://docs.arc.io/arc/references/contract-addresses.md";
const PEACH_DOC = "https://docs.peach.ag/documentation/arc/aggregator/contract-address.md";
const OUT = path.join(__dirname, "../src/v2/registry/official-arc.json");
const { preserveUnverified } = require("./lib/registry-preserve");
const { parsePeachMainnet, declaredAdapterCount } = require("./lib/peach-parse");
const { assertGeneratedNotEmpty, assertAdapterCountMatches, describeDrift, findShrink, shrinkMessage } = require("./lib/registry-guard");
const ADDR = /0x[0-9a-fA-F]{40}/;

async function fetchText(url) {
  const res = await fetch(url, { headers: { "user-agent": "lensora-registry-seed/1.0" } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

// Returns [{ section, name, address }] for the Mainnet tab of every section of the Arc page.
function parseArcMainnet(md) {
  const rows = [];
  let section = "", inMainnet = false;
  for (const line of md.split("\n")) {
    const h = line.match(/^#{2,3}\s+(.*)$/);
    if (h) { section = h[1].trim(); inMainnet = false; continue; }
    if (/^>\s*\[tab\]\s*Mainnet/i.test(line)) { inMainnet = true; continue; }
    if (/^>\s*\[tab\]\s*Testnet/i.test(line)) { inMainnet = false; continue; }
    if (!inMainnet || !line.startsWith(">")) continue;
    const name = (line.match(/\*\*([^*]+)\*\*/) || [])[1];
    const addr = (line.match(ADDR) || [])[0];
    if (name && addr) rows.push({ section, name: name.trim(), address: addr.toLowerCase() });
  }
  // Non-tabbed table at the end of the page ("Common Ethereum contracts" mainnet is tabbed as well)
  return rows;
}

async function main() {
  const check = process.argv.includes("--check");
  const [arcMd, peachMd] = await Promise.all([fetchText(ARC_DOC), fetchText(PEACH_DOC)]);
  const arc = parseArcMainnet(arcMd);
  const peach = parsePeachMainnet(peachMd);
  const find = (section, name) => { const r = arc.find((x) => x.section.toLowerCase().includes(section) && x.name === name); if (!r) throw new Error(`missing in official page: ${section}/${name}`); return r.address; };
  const verifiedAt = new Date().toISOString().slice(0, 10);
  const A = (address, role, sourceUrl = ARC_DOC) => ({ address, role, sourceUrl });

  const protocols = [
    { id: "circle-cctp", name: "Circle CCTP", category: "bridge", website: "https://developers.circle.com/cctp", docsUrl: ARC_DOC,
      coverageNote: "Only the CCTP contracts listed by the official Arc contract page are registered. Mint and burn events are not interpreted as cross-chain flows without transaction-level evidence.",
      addresses: ["TokenMessengerV2", "TokenMessengerWithFees", "MessageTransmitterV2", "TokenMinterV2", "MessageV2", "CrossChainTokenService"].map((n) => A(find("cctp", n), n)) },
    { id: "circle-gateway", name: "Circle Gateway", category: "bridge", website: "https://developers.circle.com/gateway", docsUrl: ARC_DOC,
      coverageNote: "Gateway contracts as listed by the official Arc contract page.",
      addresses: ["GatewayWallet", "GatewayMinter"].map((n) => A(find("gateway", n), n)) },
    { id: "stablefx", name: "StableFX", category: "fx", website: "https://developers.circle.com/stablefx", docsUrl: ARC_DOC,
      coverageNote: "Only the FxEscrow contract is registered. Escrow movements are not a verified swap or conversion.",
      addresses: [A(find("stablefx", "FxEscrow"), "FxEscrow")] },
    { id: "usyc", name: "USYC", category: "tokenized-yield", website: "https://developers.circle.com/tokenized/usyc/overview", docsUrl: ARC_DOC,
      coverageNote: "Teller and Entitlements contracts only. Observed USDC movements are not fund NAV or TVL.",
      addresses: [A(find("usyc", "Teller"), "Teller"), A(find("usyc", "Entitlements"), "Entitlements")] },
    { id: "peach-aggregator", name: "Peach Arc Aggregator", category: "dex-aggregator", website: "https://docs.peach.ag", docsUrl: PEACH_DOC,
      coverageNote: "Execution router proxy, settlement module and adapters from Peach's own documentation. Liquidity pools are not registered, so this is transfer activity and not DEX liquidity.",
      addresses: peach.filter((r) => r.section === "v1" && /proxy|settlement|adapter/i.test(r.name) && !/implementation/i.test(r.name)).map((r) => A(r.address, r.name, PEACH_DOC)) },
  ];

  assertGeneratedNotEmpty(protocols); // a layout change must never turn into an empty entry
  assertAdapterCountMatches(peach.filter((r) => r.section === "adapter").length, declaredAdapterCount(peachMd));

  const labels = [
    ["USDC (ERC-20 interface)", find("usdc", "USDC"), "token"], ["EURC", find("eurc", "EURC"), "token"], ["USYC token", find("usyc", "USYC"), "token"],
    ["Memo", find("transaction extensions", "Memo"), "infrastructure"], ["Multicall3From", find("transaction extensions", "Multicall3From"), "infrastructure"],
    ["Multicall3", find("common ethereum", "Multicall3"), "infrastructure"], ["Permit2", find("common ethereum", "Permit2"), "infrastructure"],
    ["ERC-8004 IdentityRegistry", find("erc-8004", "IdentityRegistry"), "registry"], ["ERC-8004 ReputationRegistry", find("erc-8004", "ReputationRegistry"), "registry"], ["ERC-8004 ValidationRegistry", find("erc-8004", "ValidationRegistry"), "registry"],
  ].map(([label, address, category]) => ({ label, address, category, sourceUrl: ARC_DOC }));

  const doc = { generatedBy: "scripts/v2-registry-seed.js", verifiedAt, sources: [{ name: "Arc contract addresses (official)", url: ARC_DOC }, { name: "Peach Arc Aggregator contract addresses (protocol docs)", url: PEACH_DOC }], protocols: protocols.map((p) => ({ ...p, verificationStatus: "verified", verifiedAt })), labels: labels.map((l) => ({ ...l, verificationStatus: "verified", verifiedAt })) };
  // keep provisional entries that are not produced from the official pages (for example a project team's own submission)
  const existing = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : null;
  const merged = preserveUnverified(doc.protocols, existing);
  doc.protocols = merged.protocols;
  for (const line of describeDrift(protocols, existing)) console.log(line);
  // never replace a generated protocol by a smaller set unless the operator says so for that protocol
  const allow = ((process.argv.find((a) => a.startsWith("--allow-shrink=")) || "").split("=")[1] || "").split(",").filter(Boolean);
  const shrinks = findShrink(protocols, existing, allow);
  if (shrinks.length && !check) throw new Error(shrinkMessage(shrinks));
  if (shrinks.length) console.log(`WRITE WOULD BE REFUSED: ${shrinkMessage(shrinks)}`);
  if (merged.preserved.length) console.log(`preserved entries not produced from the official pages: ${merged.preserved.join(", ")}`);
  require("../src/v2/registry").validateRegistry(doc); // fail before writing if the merged document is invalid
  const count = doc.protocols.reduce((n, p) => n + p.addresses.length, 0);
  console.log(`protocols: ${doc.protocols.length}, protocol addresses: ${count}, labels: ${doc.labels.length}`);
  for (const p of doc.protocols) console.log(`  ${p.id}: ${p.addresses.map((a) => a.role).join(", ")}`);
  if (!check) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(doc, null, 2) + "\n"); console.log("written:", path.relative(process.cwd(), OUT)); }
}

main().catch((e) => { console.error("registry seed failed:", e.message); process.exit(1); });
