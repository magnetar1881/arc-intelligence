"use strict";
// Promise wrapper around the existing sqlite3 dependency with real connection-level isolation.
//
// Model
//  - One write connection. Every statement that is not part of an open transaction takes a FIFO lock,
//    and a transaction holds that lock for its whole life. A statement from an unrelated caller can
//    therefore never run inside somebody else's transaction (it waits until COMMIT or ROLLBACK).
//  - Inside a transaction callback the caller receives a Tx (same run/get/all/exec API). Code that
//    still calls the root Db from inside the callback is routed to that same Tx automatically through
//    AsyncLocalStorage, so it joins the transaction instead of deadlocking on the lock.
//  - A nested db.transaction() inside a transaction becomes a SAVEPOINT (inner failure rolls back only
//    the inner part when the outer callback catches it).
//  - Reads outside a transaction use separate read-only connections (WAL snapshot reads) once
//    enableReaders() was called, so API queries never wait behind ingestion and never see uncommitted rows.

const sqlite3 = require("sqlite3");
const { AsyncLocalStorage } = require("node:async_hooks");

const als = new AsyncLocalStorage();

function openHandle(filePath, mode) {
  return new Promise((resolve, reject) => {
    const h = new sqlite3.Database(filePath, mode, (err) => (err ? reject(err) : resolve(h)));
  });
}
const runOn = (h, sql, p) => new Promise((res, rej) => h.run(sql, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
const getOn = (h, sql, p) => new Promise((res, rej) => h.get(sql, p, (e, r) => (e ? rej(e) : res(r))));
const allOn = (h, sql, p) => new Promise((res, rej) => h.all(sql, p, (e, r) => (e ? rej(e) : res(r))));
const execOn = (h, sql) => new Promise((res, rej) => h.exec(sql, (e) => (e ? rej(e) : res())));

class Tx {
  constructor(db, depth = 0) { this.db = db; this.active = true; this.depth = depth; this.sp = 0; }
  run(sql, p = []) { return this.active ? runOn(this.db.handle, sql, p) : this.db._rootRun(sql, p); }
  get(sql, p = []) { return this.active ? getOn(this.db.handle, sql, p) : this.db._rootGet(sql, p); }
  all(sql, p = []) { return this.active ? allOn(this.db.handle, sql, p) : this.db._rootAll(sql, p); }
  exec(sql) { return this.active ? execOn(this.db.handle, sql) : this.db._rootExec(sql); }
  async transaction(fn) {
    if (!this.active) return this.db.transaction(fn);
    const name = `sp_${this.depth + 1}_${++this.sp}`;
    await runOn(this.db.handle, `SAVEPOINT ${name}`, []);
    const inner = new Tx(this.db, this.depth + 1);
    try {
      const r = await als.run(inner, () => fn(inner));
      await runOn(this.db.handle, `RELEASE ${name}`, []);
      return r;
    } catch (e) {
      try { await runOn(this.db.handle, `ROLLBACK TO ${name}`, []); await runOn(this.db.handle, `RELEASE ${name}`, []); } catch (_) { /* already gone */ }
      throw e;
    } finally { inner.active = false; }
  }
}

class Db {
  constructor(handle, filePath, readonly) {
    this.handle = handle; this.filePath = filePath; this.readonly = readonly;
    this.closed = false; this.readers = []; this._rr = 0;
    this._tail = Promise.resolve(); // FIFO lock chain
    this.stats = { transactions: 0, rollbacks: 0, maxTxMs: 0, readerReads: 0, writerReads: 0 };
  }

  static async open(filePath, { readonly = false, busyTimeoutMs = 5000 } = {}) {
    const mode = readonly ? sqlite3.OPEN_READONLY : sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE;
    const handle = await openHandle(filePath, mode);
    const db = new Db(handle, filePath, readonly);
    try {
      await runOn(handle, `PRAGMA busy_timeout = ${Number(busyTimeoutMs)}`, []);
      if (!readonly) { await getOn(handle, "PRAGMA journal_mode = WAL", []); await runOn(handle, "PRAGMA synchronous = NORMAL", []); }
    } catch (e) { handle.close(() => {}); throw e; }
    db._busy = busyTimeoutMs;
    return db;
  }

  // Opens read-only connections used for reads outside transactions. Needs a file database in WAL mode.
  async enableReaders(count = 2) {
    if (this.readonly || this.readers.length) return;
    for (let i = 0; i < count; i++) {
      const h = await openHandle(this.filePath, sqlite3.OPEN_READONLY);
      await runOn(h, `PRAGMA busy_timeout = ${Number(this._busy || 5000)}`, []);
      this.readers.push(h);
    }
  }

  _lock() {
    let release; const gate = new Promise((r) => { release = r; });
    const prev = this._tail; this._tail = prev.then(() => gate);
    return prev.then(() => release);
  }
  async _locked(fn) { const release = await this._lock(); try { return await fn(); } finally { release(); } }
  _ctx() { const t = als.getStore(); return t && t.db === this && t.active ? t : null; }
  _reader() { if (!this.readers.length) return null; this._rr = (this._rr + 1) % this.readers.length; return this.readers[this._rr]; }

  _rootRun(sql, p) { return this._locked(() => runOn(this.handle, sql, p)); }
  _rootExec(sql) { return this._locked(() => execOn(this.handle, sql)); }
  _rootGet(sql, p) { const r = this._reader(); if (r) { this.stats.readerReads++; return getOn(r, sql, p); } this.stats.writerReads++; return this._locked(() => getOn(this.handle, sql, p)); }
  _rootAll(sql, p) { const r = this._reader(); if (r) { this.stats.readerReads++; return allOn(r, sql, p); } this.stats.writerReads++; return this._locked(() => allOn(this.handle, sql, p)); }

  run(sql, p = []) { const t = this._ctx(); return t ? t.run(sql, p) : this._rootRun(sql, p); }
  get(sql, p = []) { const t = this._ctx(); return t ? t.get(sql, p) : this._rootGet(sql, p); }
  all(sql, p = []) { const t = this._ctx(); return t ? t.all(sql, p) : this._rootAll(sql, p); }
  exec(sql) { const t = this._ctx(); return t ? t.exec(sql) : this._rootExec(sql); }
  // Reads that must see the newest committed state through the writer connection (rare; takes the lock).
  writerGet(sql, p = []) { const t = this._ctx(); return t ? t.get(sql, p) : this._locked(() => getOn(this.handle, sql, p)); }
  writerAll(sql, p = []) { const t = this._ctx(); return t ? t.all(sql, p) : this._locked(() => allOn(this.handle, sql, p)); }

  // BEGIN IMMEDIATE ... COMMIT holding the write lock. Throws roll everything back. Nested calls become savepoints.
  async transaction(fn) {
    const outer = this._ctx();
    if (outer) return outer.transaction(fn);
    const release = await this._lock();
    const t0 = Date.now(); const tx = new Tx(this);
    try {
      await runOn(this.handle, "BEGIN IMMEDIATE", []);
      try {
        const result = await als.run(tx, () => fn(tx));
        await runOn(this.handle, "COMMIT", []);
        this.stats.transactions++;
        return result;
      } catch (e) {
        this.stats.rollbacks++;
        try { await runOn(this.handle, "ROLLBACK", []); } catch (_) { /* connection may already be rolled back */ }
        throw e;
      }
    } finally {
      tx.active = false;
      this.stats.maxTxMs = Math.max(this.stats.maxTxMs, Date.now() - t0);
      release();
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const release = await this._lock(); // waits for every queued statement and transaction
    try {
      for (const r of this.readers) await new Promise((res) => r.close(() => res()));
      this.readers = [];
      await new Promise((resolve, reject) => this.handle.close((err) => (err ? reject(err) : resolve())));
    } finally { release(); }
  }
}

module.exports = { Db, Tx };
