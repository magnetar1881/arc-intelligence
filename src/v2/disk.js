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

// Growth since the baseline recorded when the V2 scanner first ran (the baseline is stored in v2_meta).
async function growthSinceBaseline(store, dbPath, cfg) {
  const rep = await diskReport(dbPath, cfg);
  let baseline = Number(await store.getMeta("db_baseline_bytes", "-1"));
  if (baseline < 0) { baseline = rep.totalDbBytes; await store.setMeta("db_baseline_bytes", baseline); }
  const growth = Math.max(0, rep.totalDbBytes - baseline);
  return { ...rep, baselineBytes: baseline, growthBytes: growth, overBudget: growth > rep.growthBudgetBytes };
}

module.exports = { diskReport, growthSinceBaseline, freeBytes };
