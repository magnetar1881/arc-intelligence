"use strict";
// Shadow mode (spec section 8). The adaptive scanner writes ONLY to an isolated database file,
// never to production tables, never to notifications. It runs for a bounded duration and then
// compares itself with what the legacy scanner recorded for the same period.

const fs = require("fs");
const path = require("path");
const { Store } = require("./store");
const { AdaptiveScanner } = require("./scanner");
const { ResourceGuard } = require("./resource-guard");
const { compareShadowToLegacy } = require("./shadow-compare");

// Resolved filesystem identity of a path that may not exist yet: the real path of its directory plus the file name,
// and, when the file exists, its device and inode (so hard links to the same file are recognised too).
function identity(p) {
  const abs = path.resolve(p);
  let dir; try { dir = fs.realpathSync(path.dirname(abs)); } catch (_) { dir = path.dirname(abs); }
  const real = path.join(dir, path.basename(abs));
  let st = null; try { st = fs.statSync(real); } catch (_) { /* not created yet */ }
  let link = false; try { link = fs.lstatSync(abs).isSymbolicLink(); } catch (_) { /* absent */ }
  return { real, dev: st ? st.dev : null, ino: st ? st.ino : null, symlink: link };
}

// The shadow database (and its WAL/SHM) must never alias the production database or its WAL/SHM: not by name, not through a
// relative path, not through a symlink, not through a hard link. A symlinked shadow path is refused outright.
function assertIsolated(shadowPath, productionPath) {
  const prod = ["", "-wal", "-shm"].map((x) => identity(productionPath + x));
  for (const x of ["", "-wal", "-shm"]) {
    const sh = identity(shadowPath + x);
    if (sh.symlink) throw new Error("shadow database path must not be a symbolic link");
    for (const pr of prod) {
      if (sh.real === pr.real) throw new Error("shadow database must not be the production database");
      if (sh.ino !== null && pr.ino !== null && sh.dev === pr.dev && sh.ino === pr.ino) throw new Error("shadow database must not be a hard link to the production database");
    }
  }
}

async function resourceSample(shadowPath) {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  let dbBytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) { try { dbBytes += fs.statSync(shadowPath + suffix).size; } catch (_) { /* not present */ } }
  return { at: Date.now(), rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000), shadowDbBytes: dbBytes };
}

// Runs the shadow scanner for config.shadow.durationMin (or opts.durationMs), then reports. Everything that was started is always
// stopped, cleared and closed, whatever happens. A caller may cancel through opts.signal (an AbortSignal): the run then ends early
// and the report says so.
async function runShadow({ config, rpc, legacyDbPath, productionDbPath, log = console, durationMs = null, sampleEveryMs = 30000, signal = null, guard = null }) {
  assertIsolated(config.shadow.dbPath, productionDbPath || config.db.path);
  const store = await Store.open(config.shadow.dbPath);
  let scanner = null, timer = null, timeout = null, report = null;
  const started = Date.now(), samples = [];
  try {
    // The same resource limits as live indexing, measured on the shadow database: free disk, growth budget, WAL/SHM, fail closed.
    const g = guard || new ResourceGuard({ dbPath: config.shadow.dbPath, cfg: config });
    scanner = new AdaptiveScanner({ rpc, store, config, log, guard: g });
    const first = await resourceSample(config.shadow.dbPath); samples.push(first);
    timer = setInterval(() => { resourceSample(config.shadow.dbPath).then((x) => { samples.push(x); if (samples.length > 200) samples.shift(); }).catch(() => {}); }, sampleEveryMs);
    scanner.start();
    const limit = durationMs !== null ? durationMs : config.shadow.durationMin * 60000;
    let cancelled = false;
    await new Promise((resolve) => {
      timeout = setTimeout(resolve, limit);
      if (signal) { if (signal.aborted) { cancelled = true; resolve(); } else signal.addEventListener("abort", () => { cancelled = true; resolve(); }, { once: true }); }
    });
    clearInterval(timer); timer = null; clearTimeout(timeout); timeout = null;
    await scanner.stop(); // in-flight request aborted, the current database transaction completes
    const last = await resourceSample(config.shadow.dbPath); samples.push(last);
    const ended = Date.now();
    const cov = await store.db.get("SELECT MIN(block_timestamp) a, MAX(block_timestamp) b FROM v2_transfers WHERE block_timestamp IS NOT NULL");
    let comparison = null;
    if (legacyDbPath && cov && cov.a) comparison = await compareShadowToLegacy({ shadowStore: store, legacyDbPath, windowStartTs: cov.a, windowEndTs: cov.b });
    const snap = scanner.snapshot();
    report = {
      startedAt: new Date(started).toISOString(), endedAt: new Date(ended).toISOString(), durationMs: ended - started, cancelled,
      scanner: { status: snap.status, metrics: snap.metrics, rpc: snap.rpc, batchCap: snap.batchCap, lastError: snap.lastError },
      resourceGuard: { state: snap.resource ? snap.resource.state : null, pausedReasons: snap.pausedReasons || [], metrics: snap.resource ? snap.resource.metrics : null },
      processingLatencyMs: snap.lastTickMs,
      resources: { rssBytesStart: first.rssBytes, rssBytesEnd: last.rssBytes, shadowDbGrowthBytes: last.shadowDbBytes - first.shadowDbBytes, cpuMsUsedByProcess: (last.cpuUserMs + last.cpuSystemMs) - (first.cpuUserMs + first.cpuSystemMs), samples: samples.length },
      comparison,
      productionWrites: 0, // shadow mode has no code path to the production database
    };
  } finally {
    if (timer) clearInterval(timer);
    if (timeout) clearTimeout(timeout);
    if (scanner) { try { await scanner.stop(); } catch (_) { /* already stopped */ } }
    try { await store.close(); } catch (_) { /* best effort */ }
  }
  return report;
}

module.exports = { runShadow, compareShadowToLegacy, resourceSample, assertIsolated };
