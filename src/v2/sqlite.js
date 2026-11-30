"use strict";
// Promise wrapper around the existing sqlite3 dependency with a serialized
// write transaction helper. One connection, one transaction at a time.

const sqlite3 = require("sqlite3");

class Db {
  constructor(handle, filePath, readonly) {
    this.handle = handle;
    this.filePath = filePath;
    this.readonly = readonly;
    this._txQueue = Promise.resolve();
    this.closed = false;
  }

  static open(filePath, { readonly = false, busyTimeoutMs = 5000 } = {}) {
    return new Promise((resolve, reject) => {
      const mode = readonly ? sqlite3.OPEN_READONLY : sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE;
      const handle = new sqlite3.Database(filePath, mode, async (err) => {
        if (err) return reject(err);
        const db = new Db(handle, filePath, readonly);
        try {
          await db.run(`PRAGMA busy_timeout = ${Number(busyTimeoutMs)}`);
          if (!readonly) {
            await db.get("PRAGMA journal_mode = WAL");
            await db.run("PRAGMA synchronous = NORMAL");
          }
          resolve(db);
        } catch (e) { reject(e); }
      });
    });
  }

  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.handle.run(sql, params, function (err) {
        if (err) reject(err); else resolve({ changes: this.changes, lastID: this.lastID });
      });
    });
  }
  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.handle.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
  }
  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.handle.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
    });
  }
  exec(sql) {
    return new Promise((resolve, reject) => {
      this.handle.exec(sql, (err) => (err ? reject(err) : resolve()));
    });
  }

  // Runs fn(tx) inside BEGIN IMMEDIATE ... COMMIT. Any throw rolls everything back.
  // Transactions are serialized so two callers can never interleave statements.
  transaction(fn) {
    const job = this._txQueue.then(async () => {
      await this.run("BEGIN IMMEDIATE");
      try {
        const result = await fn(this);
        await this.run("COMMIT");
        return result;
      } catch (e) {
        try { await this.run("ROLLBACK"); } catch (_) { /* connection may already be rolled back */ }
        throw e;
      }
    });
    this._txQueue = job.catch(() => {});
    return job;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this._txQueue;
    await new Promise((resolve, reject) => this.handle.close((err) => (err ? reject(err) : resolve())));
  }
}

module.exports = { Db };
