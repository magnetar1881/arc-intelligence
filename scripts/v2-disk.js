#!/usr/bin/env node
"use strict";
// Operator tool for resource limits (review finding R5). Read-only unless "rebaseline --confirm" is given.
//   node scripts/v2-disk.js status [--tables]
//   node scripts/v2-disk.js rebaseline --confirm     (after a backup and a manual VACUUM, accept the current size as the new baseline)
// Lensora never vacuums and never deletes long-term evidence on its own.

const { loadConfig } = require("../src/v2/config");
const { Store } = require("../src/v2/store");
const { ResourceGuard, GIB } = require("../src/v2/resource-guard");
const { recordTableSizes, lastTableSizes, GROWTH_PROFILE } = require("../src/v2/table-sizes");

const gib = (n) => (n === null || n === undefined ? "n/a" : (n / GIB).toFixed(3) + " GiB");

async function main() {
  const cmd = process.argv[2] || "status";
  const cfg = loadConfig(process.env);
  const store = await Store.open(cfg.db.path, { readers: 0 });
  try {
    const guard = new ResourceGuard({ dbPath: cfg.db.path, cfg });
    if (cmd === "rebaseline") {
      if (!process.argv.includes("--confirm")) { console.error("Refusing: this changes the growth baseline. Re-run with --confirm after a backup and a manual VACUUM."); process.exit(2); }
      const b = await guard.rebaseline(store);
      console.log(`growth baseline set to ${gib(b)}`);
      return;
    }
    if (cmd !== "status") { console.error("usage: node scripts/v2-disk.js status [--tables] | rebaseline --confirm"); process.exit(2); }
    await guard.ensureBaseline(store).catch(() => {});
    const c = await guard.check(store);
    const m = c.metrics;
    console.log(`state: ${c.state}`);
    console.log(`free disk:   ${gib(m.freeBytes)} (minimum ${gib(m.minFreeBytes)})`);
    console.log(`database:    file ${gib(m.fileBytes)}, WAL ${gib(m.walBytes)}, SHM ${gib(m.shmBytes)}, free pages ${gib(m.freelistBytes)}, used ${gib(m.usedBytes)}`);
    console.log(`growth:      ${gib(m.growthBytes)} of ${gib(m.budgetBytes)} budget (baseline ${gib(m.baselineBytes)})`);
    for (const r of c.reasons) console.log(`- ${r.code}: ${r.message}\n  ${r.hint}`);
    if (process.argv.includes("--tables")) {
      const doc = (await recordTableSizes(store, Date.now(), { force: true })) || (await lastTableSizes(store));
      if (!doc || doc.unavailable) console.log("table sizes unavailable: " + (doc && doc.unavailable));
      else for (const t of doc.tables) console.log(`${t.name.padEnd(28)} ${gib(t.bytes).padStart(12)}  ${GROWTH_PROFILE[t.name] || ""}`);
    }
    process.exit(c.ok ? 0 : 3);
  } finally { await store.close(); }
}
main().catch((e) => { console.error("v2-disk failed:", e.message); process.exit(1); });
