#!/usr/bin/env node
"use strict";
// Optional, explicitly initiated, bounded, resumable, idempotent historical backfill.
// It never starts automatically and never scans unbounded history.
//   npm run v2:backfill -- --from 33900000 --to 33910000 [--batch 250] [--delay-ms 1000] [--max-blocks 50000]
// Re-running the same range is a no-op for committed segments (range ledger), so it can be resumed safely.

require("dotenv").config({ quiet: true });
const { loadConfig } = require("../src/v2/config");
const { Store } = require("../src/v2/store");
const { createRpc } = require("../src/v2/rpc");
const { AdaptiveScanner } = require("../src/v2/scanner");
const T = require("../src/v2/transfer-core");
const { freeBytes } = require("../src/v2/disk");
const path = require("path");

const HARD_MAX_BLOCKS = 200000;

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : def;
}

async function main() {
  const cfg = loadConfig();
  const from = Number(arg("from")), to = Number(arg("to"));
  const batch = Math.min(Number(arg("batch", 250)), cfg.scanner.batchMax);
  const delayMs = Math.max(500, Number(arg("delay-ms", 1000)));
  const maxBlocks = Math.min(Number(arg("max-blocks", 50000)), HARD_MAX_BLOCKS);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) throw new Error("--from and --to must be integers with from <= to");
  if (to - from + 1 > maxBlocks) throw new Error(`range of ${to - from + 1} blocks exceeds the bound of ${maxBlocks}; split it or raise --max-blocks (hard cap ${HARD_MAX_BLOCKS})`);
  if (!process.env.RPC_URL) throw new Error("RPC_URL is not set");

  const store = await Store.open(cfg.db.path);
  const rpc = createRpc({ url: process.env.RPC_URL, timeoutMs: cfg.scanner.rpcTimeoutMs });
  const scanner = new AdaptiveScanner({ rpc, store, config: cfg, log: console });
  try {
    if ((await rpc.chainId()) !== 5042) throw new Error("RPC is not Arc mainnet (chain ID 5042)");
    const head = await rpc.blockNumber();
    if (to > head - cfg.scanner.headMargin) throw new Error("--to is beyond the safe chain head");
    let done = 0;
    for (const seg of await store.uncovered(store.db, from, to)) {
      for (let s = seg.start; s <= seg.end; s += batch) {
        if ((await freeBytes(path.dirname(cfg.db.path))) < cfg.disk.minFreeGiB * 1024 ** 3) throw new Error("free disk space below the safety threshold; stopping (resumable)");
        const e = Math.min(seg.end, s + batch - 1);
        const got = await rpc.getLogs({ fromBlock: s, toBlock: e, address: T.FILTER_ADDRESSES, topics: [T.TRANSFER_TOPIC] });
        const r = await scanner.process(s, e, got.logs, { advance: false });
        done += e - s + 1;
        console.log(`backfilled ${s}-${e}: ${r.inserted} transfers`);
        await scanner.postProcess();
        await new Promise((res) => setTimeout(res, delayMs));
      }
    }
    console.log(`done: ${done} new blocks processed (already committed segments were skipped)`);
  } finally { await store.close(); }
}

main().catch((e) => { console.error("backfill stopped:", e.message.replace(/https?:\/\/\S+/g, "[url]")); process.exit(1); });
