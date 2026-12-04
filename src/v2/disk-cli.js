"use strict";
// Logic of scripts/v2-disk.js, separated so it can be tested with an injected free-space probe (no dependence on the machine's real disk).
const { loadConfig } = require("./config");
const { Store } = require("./store");
const { ResourceGuard, GIB } = require("./resource-guard");
const { recordTableSizes, lastTableSizes, GROWTH_PROFILE } = require("./table-sizes");

const gib = (n) => (n === null || n === undefined ? "n/a" : (n / GIB).toFixed(3) + " GiB");

async function diskCli({ argv, env, statfs, out = console.log, err = console.error }) {
  const cmd = argv[0] || "status";
  const cfg = loadConfig(env);
  const store = await Store.open(cfg.db.path, { readers: 0 });
  try {
    const guard = new ResourceGuard({ dbPath: cfg.db.path, cfg, ...(statfs ? { statfs } : {}) });
    if (cmd === "rebaseline") {
      if (!argv.includes("--confirm")) { err("Refusing: this changes the growth baseline. Re-run with --confirm after a backup and a manual VACUUM."); return 2; }
      out(`growth baseline set to ${gib(await guard.rebaseline(store))}`);
      return 0;
    }
    if (cmd !== "status") { err("usage: node scripts/v2-disk.js status [--tables] | rebaseline --confirm"); return 2; }
    await guard.ensureBaseline(store).catch(() => {});
    const c = await guard.check(store), m = c.metrics;
    out(`state: ${c.state}`);
    out(`free disk:   ${gib(m.freeBytes)} (minimum ${gib(m.minFreeBytes)})`);
    out(`database:    file ${gib(m.fileBytes)}, WAL ${gib(m.walBytes)}, SHM ${gib(m.shmBytes)}, free pages ${gib(m.freelistBytes)}, used ${gib(m.usedBytes)}`);
    out(`growth:      ${gib(m.growthBytes)} of ${gib(m.budgetBytes)} budget (baseline ${gib(m.baselineBytes)}, source ${m.baselineSource})`);
    for (const r of c.reasons) out(`- ${r.code}: ${r.message}\n  ${r.hint}`);
    if (argv.includes("--tables")) {
      const doc = (await recordTableSizes(store, Date.now(), { force: true })) || (await lastTableSizes(store));
      if (!doc || doc.unavailable) out("table sizes unavailable: " + (doc && doc.unavailable));
      else for (const t of doc.tables) out(`${t.name.padEnd(28)} ${gib(t.bytes).padStart(12)}  ${GROWTH_PROFILE[t.name] || ""}`);
    }
    return c.ok ? 0 : 3;
  } finally { await store.close(); }
}

module.exports = { diskCli };
