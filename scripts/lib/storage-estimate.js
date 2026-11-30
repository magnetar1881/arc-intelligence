"use strict";
// Measures real SQLite bytes per normalized transfer record in a TEMPORARY, isolated database.
// The production database (data/whale.db) is never opened, read or written by this module.

const fs = require("fs");
const os = require("os");
const path = require("path");
const sqlite3 = require("sqlite3");

const TMP_PREFIX = "lensora-rpcdiag-";

const SCHEMA = `
CREATE TABLE transfers (
  chain_id     INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  tx_hash      TEXT    NOT NULL,
  log_index    INTEGER NOT NULL,
  token        TEXT    NOT NULL,
  emitter      TEXT    NOT NULL,
  from_addr    TEXT    NOT NULL,
  to_addr      TEXT    NOT NULL,
  amount_raw   TEXT    NOT NULL,
  decimals     INTEGER NOT NULL,
  kind         TEXT    NOT NULL,
  PRIMARY KEY (chain_id, tx_hash, log_index)
)`;
const INDEXES = [
  "CREATE INDEX idx_transfers_token_block ON transfers (token, block_number)",
  "CREATE INDEX idx_transfers_from ON transfers (from_addr, block_number)",
  "CREATE INDEX idx_transfers_to ON transfers (to_addr, block_number)",
];

// Throws unless `dbPath` is inside the OS temp dir and not inside the project's data/ directory.
function assertIsolatedPath(dbPath, projectRoot) {
  const resolved = path.resolve(dbPath);
  const tmp = fs.realpathSync(os.tmpdir());
  const inTmp = resolved === tmp || resolved.startsWith(tmp + path.sep);
  const dataDir = path.resolve(projectRoot, "data");
  const inData = resolved === dataDir || resolved.startsWith(dataDir + path.sep);
  if (!inTmp || inData || /whale\.db/i.test(path.basename(resolved))) {
    throw new Error("refusing to use a database path outside the temporary directory");
  }
  return resolved;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Representative filler with the same field shapes and lengths as real normalized records.
function syntheticRecords(count, startBlock, rand) {
  const hex = (bytes) => "0x" + Array.from({ length: bytes }, () => Math.floor(rand() * 256).toString(16).padStart(2, "0")).join("");
  const out = [];
  let block = startBlock;
  for (let i = 0; i < count; i += 1) {
    if (rand() < 0.35) block += 1;
    const eurc = rand() < 0.1;
    const decimals = eurc ? 6 : 18;
    const magnitude = 10 ** Math.floor(2 + rand() * 6);
    const raw = BigInt(Math.floor(magnitude * (1 + rand() * 9))) * 10n ** BigInt(decimals);
    out.push({
      blockNumber: block,
      txHash: hex(32),
      logIndex: Math.floor(rand() * 30),
      token: eurc ? "EURC" : "USDC",
      emitter: eurc ? "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1" : "0xfffffffffffffffffffffffffffffffffffffffe",
      from: hex(20),
      to: hex(20),
      value: raw,
      decimals,
      kind: "TRANSFER",
    });
  }
  return out;
}

const run = (db, sql, params = []) => new Promise((res, rej) => db.run(sql, params, (e) => (e ? rej(e) : res())));
const close = (db) => new Promise((res, rej) => db.close((e) => (e ? rej(e) : res())));
const openDb = (file) => new Promise((res, rej) => {
  const db = new sqlite3.Database(file, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (e) => (e ? rej(e) : res(db)));
});

async function buildAndMeasure(dir, name, rows, chainId, withIndexes) {
  const file = path.join(dir, name);
  const db = await openDb(file);
  try {
    await run(db, "PRAGMA journal_mode = DELETE"); // no -wal / -shm side files
    await run(db, SCHEMA);
    if (withIndexes) for (const sql of INDEXES) await run(db, sql);
    await run(db, "BEGIN");
    for (const r of rows) {
      await run(db, "INSERT OR IGNORE INTO transfers VALUES (?,?,?,?,?,?,?,?,?,?,?)", [
        chainId, r.blockNumber, r.txHash, r.logIndex, r.token, r.emitter, r.from, r.to, r.value.toString(), r.decimals, r.kind,
      ]);
    }
    await run(db, "COMMIT");
  } finally {
    await close(db);
  }
  const fileBytes = fs.statSync(file).size;
  return { fileBytes, bytesPerRecord: fileBytes / rows.length };
}

// realRecords: parsed records from the sample (may be empty). Pads with synthetic records up to targetRecords.
const ACTIVE_DIRS = new Set();
const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };

// Removes only a directory this module created (name check), and forgets it.
function cleanupDir(dir) {
  try { if (path.basename(dir).startsWith(TMP_PREFIX)) fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  ACTIVE_DIRS.delete(dir);
}

// Handled termination signals: remove the temporary files, then let the signal take its normal effect.
function installSignalCleanup() {
  const handlers = {};
  for (const sig of Object.keys(SIGNALS)) {
    handlers[sig] = () => {
      for (const d of [...ACTIVE_DIRS]) cleanupDir(d);
      for (const [name, h] of Object.entries(handlers)) process.removeListener(name, h);
      process.kill(process.pid, sig);
    };
    process.on(sig, handlers[sig]);
  }
  return () => { for (const [name, h] of Object.entries(handlers)) process.removeListener(name, h); };
}

async function measureStorage({ realRecords = [], targetRecords = 5000, chainId = 5042, projectRoot = process.cwd(), seed = 1, timeoutMs = 120000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  ACTIVE_DIRS.add(dir);
  const removeHandlers = installSignalCleanup();
  let timer;
  try {
    assertIsolatedPath(dir, projectRoot);
    const work = (async () => {
      const real = realRecords.slice(0, targetRecords).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      const maxBlock = real.length ? real[real.length - 1].blockNumber : 1_000_000;
      const filler = syntheticRecords(Math.max(0, targetRecords - real.length), maxBlock + 1, mulberry32(seed));
      const rows = real.concat(filler);
      if (!rows.length) throw new Error("no rows to measure");
      const tableOnly = await buildAndMeasure(dir, "table.sqlite", rows, chainId, false);
      const withIndexes = await buildAndMeasure(dir, "indexed.sqlite", rows, chainId, true);
      return { records: rows.length, realRecords: real.length, syntheticRecords: filler.length, tableOnly, withIndexes, schemaIndexes: INDEXES.length };
    })();
    work.catch(() => {}); // a late failure after a timeout must not become an unhandled rejection
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`storage measurement timed out after ${timeoutMs} ms`)), timeoutMs); });
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    removeHandlers();
    cleanupDir(dir);
  }
}

module.exports = { measureStorage, cleanupDir, ACTIVE_DIRS, assertIsolatedPath, syntheticRecords, mulberry32, TMP_PREFIX };
