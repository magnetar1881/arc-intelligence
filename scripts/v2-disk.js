#!/usr/bin/env node
"use strict";
// Operator tool for resource limits (review finding R5). Read-only unless "rebaseline --confirm" is given.
//   node scripts/v2-disk.js status [--tables]
//   node scripts/v2-disk.js rebaseline --confirm     (after a backup and a manual VACUUM, accept the current size as the new baseline)
// Exit codes: 0 ok, 2 usage / refused, 3 ingestion would be paused. Lensora never vacuums and never deletes long-term evidence on its own.
require("dotenv").config({ quiet: true });
const { diskCli } = require("../src/v2/disk-cli");
diskCli({ argv: process.argv.slice(2), env: process.env }).then((code) => { process.exitCode = code; }, (e) => { console.error("v2-disk failed:", e.message); process.exitCode = 1; });
