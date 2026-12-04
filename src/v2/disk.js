"use strict";
// Disk and database growth monitoring (spec sections 3, 11, 30).

const fs = require("fs");
const path = require("path");

async function freeBytes(dir) {
  const s = await fs.promises.statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

async function fileSize(p) {
  try { return (await fs.promises.stat(p)).size; } catch (_) { return 0; }
}

async function diskReport(dbPath, cfg) {
  const dir = path.dirname(dbPath);
  const free = await freeBytes(dir);
  const db = await fileSize(dbPath);
  const wal = await fileSize(dbPath + "-wal");
  const shm = await fileSize(dbPath + "-shm");
  const minFree = cfg.disk.minFreeGiB * 1024 ** 3;
  return {
    freeBytes: free,
    dbBytes: db,
    walBytes: wal,
    shmBytes: shm,
    totalDbBytes: db + wal + shm,
    minFreeBytes: minFree,
    belowSafetyThreshold: free < minFree,
    growthBudgetBytes: cfg.disk.growthBudgetGiB * 1024 ** 3,
  };
}

// Kept for older callers. New code uses ResourceGuard (resource-guard.js), which enforces the limits.
async function growthSinceBaseline(store, dbPath, cfg) {
  const { ResourceGuard } = require("./resource-guard");
  const g = new ResourceGuard({ dbPath, cfg });
  const c = await g.check(store);
  return { ...(await diskReport(dbPath, cfg)), baselineBytes: c.metrics.baselineBytes, growthBytes: c.metrics.growthBytes, overBudget: c.reasons.some((r) => r.code === "growth_budget") };
}

module.exports = { diskReport, growthSinceBaseline, freeBytes };
