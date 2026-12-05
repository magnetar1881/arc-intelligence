"use strict";
// Enforced resource safety (review finding R5). One guard is shared by the adaptive scanner, shadow runs and historical backfill.
//
//  - Free disk space below DISK_MIN_FREE_GIB pauses ingestion.
//  - Database growth beyond DB_GROWTH_BUDGET_GIB (since a baseline persisted BEFORE the first ingestion) pauses ingestion.
//  - If free space cannot be measured, ingestion stays paused: the guard fails closed, never open.
//  - Size means database file + WAL + SHM, minus pages SQLite already holds on its free list. Retention frees pages inside the file
//    without VACUUM, so growth falls again after maintenance and ingestion resumes by itself; no data is deleted to make that happen.
// Everything here is read-only apart from persisting the baseline once.

const fs = require("fs");
const { freeBytes } = require("./disk");

const GIB = 1024 ** 3;
const APPROACHING = 0.9;

async function sizeOf(p) { try { return (await fs.promises.stat(p)).size; } catch (_) { return 0; } }

class ResourceGuard {
  constructor({ dbPath, cfg, statfs = freeBytes, now = Date.now, budgetBytes = null, minFreeBytes = null }) {
    this.dbPath = dbPath; this.statfs = statfs; this.now = now;
    this.minFreeBytes = minFreeBytes !== null ? minFreeBytes : cfg.disk.minFreeGiB * GIB;
    this.budgetBytes = budgetBytes !== null ? budgetBytes : cfg.disk.growthBudgetGiB * GIB;
    this.last = null;
  }

  async usage(store) {
    const file = await sizeOf(this.dbPath), wal = await sizeOf(this.dbPath + "-wal"), shm = await sizeOf(this.dbPath + "-shm");
    let freelistBytes = 0;
    try {
      const fl = (await store.db.get("PRAGMA freelist_count")).freelist_count, ps = (await store.db.get("PRAGMA page_size")).page_size;
      freelistBytes = Math.min(file, Number(fl) * Number(ps));
    } catch (_) { /* a failed pragma only makes the estimate more conservative */ }
    return { fileBytes: file, walBytes: wal, shmBytes: shm, freelistBytes, usedBytes: Math.max(0, file - freelistBytes) + wal + shm };
  }

  // ---- persistent growth baseline -------------------------------------------------------------------------------------
  // The baseline lives in TWO places: v2_meta (inside the database) and a small file next to it. Restarting the process never
  // changes it. Deleting one copy, or restoring an older database, cannot lower the safety bar: if both exist and differ, the
  // SMALLER (stricter) value is used and the repair is logged. The only way to move it is rebaseline(), which is explicit and audited.
  get sidecarPath() { return this.dbPath + ".baseline.json"; }

  async readSidecar() {
    try { const d = JSON.parse(await fs.promises.readFile(this.sidecarPath, "utf8")); return Number.isFinite(d.usedBytes) && d.usedBytes >= 0 ? { usedBytes: d.usedBytes, at: d.at || null } : null; }
    catch (_) { return null; }
  }

  async writeSidecar(usedBytes, at) {
    const tmp = this.sidecarPath + ".tmp";
    try { await fs.promises.writeFile(tmp, JSON.stringify({ usedBytes, at, note: "Lensora V2 database growth baseline. Do not delete: it keeps DB_GROWTH_BUDGET_GIB enforceable across restarts." })); await fs.promises.rename(tmp, this.sidecarPath); return true; }
    catch (_) { return false; }
  }

  async loadBaseline(store) {
    const m = await store.getMeta("db_baseline_used_bytes");
    const meta = m === null ? null : Number(m);
    const side = await this.readSidecar();
    if (meta !== null && side) return { usedBytes: Math.min(meta, side.usedBytes), source: "meta+file", conflict: meta !== side.usedBytes, at: Number(await store.getMeta("db_baseline_at")) || side.at };
    if (meta !== null) return { usedBytes: meta, source: "meta", conflict: false, at: Number(await store.getMeta("db_baseline_at")) || null };
    if (side) return { usedBytes: side.usedBytes, source: "file", conflict: false, at: side.at };
    return null;
  }

  async persistBaseline(store, usedBytes, at, event) {
    await store.setMeta("db_baseline_used_bytes", usedBytes);
    await store.setMeta("db_baseline_at", at);
    const wrote = await this.writeSidecar(usedBytes, at);
    let hist = []; try { hist = JSON.parse(await store.getMeta("db_baseline_history", "[]")); } catch (_) { hist = []; }
    hist.push({ at, usedBytes, event, sidecar: wrote ? "written" : "unwritable" });
    await store.setMeta("db_baseline_history", JSON.stringify(hist.slice(-20)));
  }

  // Called BEFORE ingestion starts (scanner init, runtime start, backfill, shadow). Idempotent: an existing baseline is never replaced,
  // a missing copy is restored from the other one, and a conflict resolves to the stricter value.
  async ensureBaseline(store) {
    const b = await this.loadBaseline(store);
    const at = Math.floor(this.now() / 1000);
    if (b) {
      if (b.source !== "meta+file" || b.conflict) await this.persistBaseline(store, b.usedBytes, b.at || at, b.conflict ? "repaired_conflict_stricter_value_kept" : `restored_from_${b.source}`);
      return b.usedBytes;
    }
    const u = await this.usage(store);
    // A missing baseline on a database that already ingested data means an operator removed both copies. It is re-measured (the
    // original size is unknowable) but the history says so, and diagnostics expose it.
    const hadData = await store.db.get("SELECT 1 x FROM v2_range_ledger LIMIT 1");
    await this.persistBaseline(store, u.usedBytes, at, hadData ? "recreated_while_ingested_data_present" : "initial");
    return u.usedBytes;
  }

  // Explicit operator action only (scripts/v2-disk.js rebaseline --confirm). Always recorded in the baseline history.
  async rebaseline(store) {
    const u = await this.usage(store);
    await this.persistBaseline(store, u.usedBytes, Math.floor(this.now() / 1000), "rebaseline_by_operator");
    return u.usedBytes;
  }

  async check(store) {
    const reasons = [];
    let free = null, freeError = null;
    try { free = Number(await this.statfs(require("path").dirname(this.dbPath))); } catch (e) { freeError = String(e && e.message || e).slice(0, 120); }
    if (freeError !== null || free === null || !Number.isFinite(free) || free < 0) {
      reasons.push({ code: "disk_measurement_failed", pause: true, message: `free disk space could not be measured${freeError ? ` (${freeError})` : ""}; ingestion stays paused (fail closed)`,
        hint: "Check that the data directory is readable and its filesystem reports free space. Ingestion resumes automatically as soon as the measurement works." });
      free = null;
    } else if (free < this.minFreeBytes) {
      reasons.push({ code: "low_disk", pause: true, message: `free disk space ${(free / GIB).toFixed(2)} GiB is below the ${(this.minFreeBytes / GIB).toFixed(2)} GiB safety threshold`,
        hint: "Free disk space (old backups, logs). Ingestion resumes automatically. Nothing is deleted by Lensora to make room." });
    }
    const u = await this.usage(store);
    const b = await this.loadBaseline(store);
    const baseline = b ? b.usedBytes : null;
    const growth = baseline === null ? 0 : Math.max(0, u.usedBytes - baseline);
    if (baseline === null) {
      // Without a baseline the budget cannot be enforced, so ingestion must not run: fail closed (ensureBaseline runs before any ingestion).
      reasons.push({ code: "baseline_missing", pause: true, message: "the database growth baseline is missing, so DB_GROWTH_BUDGET_GIB cannot be enforced; ingestion stays paused",
        hint: "Restart Lensora: the baseline is created before ingestion starts. It is never recreated silently once ingestion has run." });
    } else if (growth >= this.budgetBytes) {
      reasons.push({ code: "growth_budget", pause: true, message: `database growth ${(growth / GIB).toFixed(2)} GiB reached the ${(this.budgetBytes / GIB).toFixed(2)} GiB budget`,
        hint: "Scheduled retention frees pages and ingestion resumes by itself when growth falls below the budget. Otherwise raise DB_GROWTH_BUDGET_GIB, or after a backup and a manual VACUUM run: node scripts/v2-disk.js rebaseline --confirm. Lensora never vacuums or deletes long-term evidence on its own." });
    } else if (growth >= APPROACHING * this.budgetBytes) {
      reasons.push({ code: "growth_budget_approaching", pause: false, message: `database growth is at ${Math.round((growth / this.budgetBytes) * 100)}% of the budget`, hint: "Review retention settings or raise DB_GROWTH_BUDGET_GIB before ingestion pauses." });
    }
    const paused = reasons.some((r) => r.pause);
    this.last = { ok: !paused, state: paused ? "paused" : reasons.length ? "approaching" : "ok", reasons, hint: (reasons.find((r) => r.pause) || reasons[0] || {}).hint || null,
      metrics: { freeBytes: free, minFreeBytes: this.minFreeBytes, ...u, baselineBytes: baseline, baselineSource: b ? b.source : null, baselineConflict: b ? b.conflict : false, growthBytes: growth, budgetBytes: this.budgetBytes }, checkedAt: this.now() };
    return this.last;
  }
}

module.exports = { ResourceGuard, GIB, APPROACHING };
