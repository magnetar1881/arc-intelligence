#!/usr/bin/env node
"use strict";
// Explicit, additive database migration for Lensora V2. Never runs implicitly in legacy mode.
// Usage: npm run v2:migrate            (migrates V2_DB_PATH or data/whale.db)
//        npm run v2:migrate -- --dry   (lists pending migrations, changes nothing)

require("dotenv").config({ quiet: true });
const fs = require("fs");
const { loadConfig } = require("../src/v2/config");
const { Db } = require("../src/v2/sqlite");
const { migrate, MIGRATIONS } = require("../src/v2/migrations");

async function main() {
  const cfg = loadConfig();
  const dry = process.argv.includes("--dry");
  if (!fs.existsSync(cfg.db.path) && dry) { console.log("database does not exist yet; all migrations are pending"); return; }
  const db = await Db.open(cfg.db.path);
  try {
    if (dry) {
      const has = await db.get("SELECT name FROM sqlite_master WHERE name='v2_schema_migrations'");
      const applied = has ? new Set((await db.all("SELECT id FROM v2_schema_migrations")).map((r) => r.id)) : new Set();
      const pending = MIGRATIONS.filter((m) => !applied.has(m.id)).map((m) => `${m.id} ${m.name}`);
      console.log(pending.length ? `pending: ${pending.join("; ")}` : "up to date");
      return;
    }
    const r = await migrate(db);
    console.log(r.ran.length ? `applied migrations: ${r.ran.join(", ")}` : "already up to date", `(latest ${r.latest})`);
  } finally { await db.close(); }
}

main().catch((e) => { console.error("migration failed:", e.message); process.exit(1); });
