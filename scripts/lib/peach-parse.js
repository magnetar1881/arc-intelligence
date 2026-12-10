"use strict";
// Parses Peach's Arc contract-address page (Markdown). Rows carry the section they came from, so a caller can decide which ones to register.
//   section "v1"      Markdown table "V1 Protocol Contracts"
//   section "v2"      Markdown table "V2 Protocol Contracts"
//   section "adapter" HTML table "Arc Mainnet Router V2 Adapters" (provider -> adapter)
// The older layout (one HTML table under "Protocol Contracts") is still understood and is reported as section "v1".
const ADDR = "(0x[0-9a-fA-F]{40})";

function sectionOf(block, title) {
  const i = block.indexOf(`#### ${title}`);
  if (i < 0) return "";
  const j = block.indexOf("\n#### ", i + 5);
  return j < 0 ? block.slice(i) : block.slice(i, j);
}

function parsePeachMainnet(md) {
  const start = md.indexOf("### Arc Mainnet Configuration");
  if (start < 0) return [];
  const block = md.slice(start);
  const rows = [];
  const mdRow = new RegExp("^\\|\\s*([^|\\n]+?)\\s*\\|\\s*\\[`" + ADDR + "`\\]\\([^)]*\\)\\s*\\|\\s*([^|\\n]*?)\\s*\\|", "gm");
  for (const [title, section] of [["V1 Protocol Contracts", "v1"], ["V2 Protocol Contracts", "v2"]]) {
    for (const m of sectionOf(block, title).matchAll(mdRow)) rows.push({ name: m[1].trim(), address: m[2].toLowerCase(), purpose: m[3].trim(), section });
  }
  const adapter = new RegExp("<tr><td><code>([A-Z0-9_]+)</code></td><td><a [^>]*><code>" + ADDR + "</code></a></td></tr>", "g");
  for (const m of sectionOf(block, "Arc Mainnet Router V2 Adapters").matchAll(adapter)) {
    rows.push({ name: `${m[1]} adapter`, provider: m[1], address: m[2].toLowerCase(), purpose: `V2 adapter for provider ${m[1]}`, section: "adapter" });
  }
  if (!rows.length) { // previous layout
    const proto = block.slice(block.indexOf("Protocol Contracts"), block.indexOf("Protocol Dependencies") > 0 ? block.indexOf("Protocol Dependencies") : undefined);
    for (const m of proto.matchAll(new RegExp("<tr><td>([^<]+)</td><td><code>" + ADDR + "</code></td><td>(.*?)</td></tr>", "g"))) {
      rows.push({ name: m[1].trim(), address: m[2].toLowerCase(), purpose: m[3].replace(/<[^>]+>/g, "").trim(), section: "v1" });
    }
  }
  return rows;
}

// "These are the adapters returned by the production V2 transaction builder for the 21 active providers."
function declaredAdapterCount(md) {
  const m = md.match(/adapters[^.\n]*?for the (\d+) active providers/i);
  return m ? Number(m[1]) : null;
}

module.exports = { parsePeachMainnet, declaredAdapterCount };
