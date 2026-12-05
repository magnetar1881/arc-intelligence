#!/usr/bin/env node
"use strict";
// Builds docs/DEPENDENCY_AUDIT.md from saved npm output (review finding R11). It changes no dependency and runs no `npm audit fix`.
//   npm audit --json > all.json; npm audit --omit=dev --json > prod.json; npm ls --all --json > tree.json
//   npm audit fix --dry-run > fix-dry.txt          (dry run only: nothing is modified)
//   node scripts/v2-audit-report.js --all all.json --prod prod.json --tree tree.json --dry fix-dry.txt --out docs/DEPENDENCY_AUDIT.md
const fs = require("fs");
const { analyse, exclusiveTo, counts } = require("./lib/audit-analysis");
const { RUNTIME, noteFor, transactionRelated } = require("./lib/audit-notes");

const arg = (n) => { const i = process.argv.indexOf("--" + n); return i > -1 ? process.argv[i + 1] : null; };
const read = (n) => JSON.parse(fs.readFileSync(arg(n), "utf8"));
const all = read("all"), prod = read("prod"), tree = read("tree");
const dry = arg("dry") && fs.existsSync(arg("dry")) ? fs.readFileSync(arg("dry"), "utf8") : "";
const rows = analyse(all, prod, tree, { transactionRelated });
const c = counts(rows), cp = counts(rows.filter((r) => r.scope === "production"));
const md = [];
const esc = (s) => String(s).replace(/\|/g, "\\|");
const day = new Date().toISOString().slice(0, 10);

md.push(`# Dependency security investigation`, "", `Generated ${day} by \`scripts/v2-audit-report.js\` from \`npm audit --json\`, \`npm audit --omit=dev --json\` and \`npm ls --all --json\`. **No dependency was changed or upgraded.** \`npm audit fix --force\` was never run. The applicability notes come from reading Lensora's own code, not from exploit testing, and this is not a professional security audit.`, "");
md.push(`## Summary`, "", `| | critical | high | moderate | low | total |`, `|---|---|---|---|---|---|`,
  `| All installed packages | ${c.critical} | ${c.high} | ${c.moderate} | ${c.low} | ${c.total} |`, `| Production dependency tree (\`--omit=dev\`) | ${cp.critical} | ${cp.high} | ${cp.moderate} | ${cp.low} | ${cp.total} |`, "",
  `Development-only findings: ${rows.filter((r) => r.scope !== "production").length}. The \`devDependencies\` (esbuild, tsx, typescript, @types/node) have none.`, "",
  `Transaction-related packages (Circle SDKs, Peach SDK, viem, ethers, Solana and ethers v5 helpers): ${rows.filter((r) => r.transactionRelated).length} of ${rows.length}. Server-only packages: ${rows.filter((r) => !r.transactionRelated).length}.`, "");

md.push(`## Where each direct dependency runs, and what it brings`, "", `| Direct dependency | Runs as | Vulnerable packages reached through it | Only through it |`, `|---|---|---|---|`);
const roots = new Set(); for (const r of rows) for (const x of r.reachedFrom) roots.add(x);
for (const root of [...roots].sort()) {
  const through = rows.filter((r) => r.reachedFrom.includes(root)).length, only = exclusiveTo(rows, root).length;
  md.push(`| \`${root}\` | ${esc(RUNTIME[root] || "see package.json")} | ${through} | ${only} |`);
}
const tg = exclusiveTo(rows, "node-telegram-bot-api"), tgCrit = tg.filter((r) => r.severity === "critical").map((r) => r.name);
md.push("", `Removing \`node-telegram-bot-api\` would remove ${tg.length} findings that exist only because of it (${tg.map((r) => r.name).join(", ")}), including ${tgCrit.length} of the ${c.critical} critical ones (${tgCrit.join(", ") || "none"}). Packages such as \`qs\` and \`uuid\` are also reached through Express and the Circle SDKs, so they would remain. Telegram is not used by Lensora and nothing requires \`src/telegram/bot.js\`, so this is a product decision for you, not something done in this review.`, "");

md.push(`## Every finding`, "", `| Severity | Package (installed) | Scope | Dependency path (shortest) | Advisories | Fix | Transaction-related | Applicability |`, `|---|---|---|---|---|---|---|---|`);
for (const r of rows) {
  const adv = r.advisories.length ? [...new Map(r.advisories.map((a) => [a.id, a])).values()].map((a) => `${a.id} (${a.severity}): ${esc(a.title).slice(0, 80)}`).join("<br>") : `via ${r.throughPackages.slice(0, 3).map((x) => `\`${x}\``).join(", ")}`;
  md.push(`| ${r.severity} | \`${r.name}\` ${r.installed.join(", ")} | ${r.scope} | ${esc(r.path)} | ${adv} | ${esc(r.fix)} | ${r.transactionRelated ? "**yes**" : "no"} | ${esc(noteFor(r.name))} |`);
}
md.push("");

md.push(`## What \`npm audit fix --dry-run\` would change (not applied)`, "");
const lines = dry.split("\n").filter((l) => /^(change|add|remove) /.test(l));
if (lines.length) {
  md.push("| Change | Package | Kind |", "|---|---|---|");
  const ver = (v) => v.split(".").map((x) => parseInt(x, 10) || 0);
  const lower = (a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] < y[i]; } return false; };
  for (const l of lines) {
    const name = l.split(" ")[1], m = l.match(/(\S+) => (\S+)$/); const down = m && lower(m[2], m[1]);
    const tx = transactionRelated(name, []) || /^@circle-fin\//.test(name);
    md.push(`| ${l.split(" ")[0]} | \`${l.slice(l.indexOf(" ") + 1)}\` | ${tx ? "**transaction-related: needs approval**" : "server-only"}${down ? " (a DOWNGRADE: do not apply)" : ""} |`);
  }
} else md.push("The dry-run output was not supplied.");
md.push("", `## Compatibility impact of upgrading`, "",
  "- **Circle SDKs** (`@circle-fin/app-kit`, `swap-kit`, `adapter-viem-v2` and their providers): every fix is a major version of the kit, or a new provider version bundled into `public/swap-bundle.js`. Swap, Bridge and the Circle quote card would have to be re-bundled with `build-swap.mjs` and re-verified in a real browser with a wallet. Not done.",
  "- **Peach SDK** (`@masterpeach/arc-aggregator-sdk` 1.3.0, pinned on purpose) and **viem** (2.56.5, pinned): no update is proposed. The `ws` advisory does not apply to the browser bundle.",
  "- **ethers**: the direct dependency is v6 and is flagged only through `ws`. A major update is not needed to remove the warning in practice (HTTP providers only).",
  "- **Server-only packages** (express chain, tar, undici, ws 7.x, content-type): non-breaking patch or minor updates exist. They do not touch any wallet signing or transaction code.", "");
md.push(`## Recommended order (for the reviewer to approve; none of this was applied)`, "",
  "1. Update only the server-only packages with a non-breaking fix: `npm update body-parser content-type proxy-addr qs tar undici` (and `ws` if the 7.x copy is reachable only from server tooling), then run the full test suite, `npm audit`, and the real application smoke test. A scratch-copy trial of this is recorded in `docs/FINAL_REPORT.md`.",
  "2. Decide whether to drop `node-telegram-bot-api` and `src/telegram/bot.js` (unused). This removes the `request` chain.",
  "3. Plan a Circle SDK upgrade as a separate change with browser wallet testing of Swap, Bridge and Send. Do not combine it with the above.", "");
fs.writeFileSync(arg("out") || "docs/DEPENDENCY_AUDIT.md", md.join("\n") + "\n");
console.log(`wrote ${arg("out") || "docs/DEPENDENCY_AUDIT.md"}: ${rows.length} findings (${c.critical} critical, ${c.high} high)`);
