"use strict";
// Bounded, resumable, idempotent historical backfill (spec section 10), guarded by the same ResourceGuard as live indexing.

const T = require("./transfer-core");
const { AdaptiveScanner } = require("./scanner");

class ResourcePaused extends Error {
  constructor(message, reasons) { super(message); this.code = "resource_paused"; this.reasons = reasons; }
}

async function assertWithinLimits(guard, store) {
  const g = await guard.check(store);
  if (!g.ok) {
    const why = g.reasons.filter((r) => r.pause);
    throw new ResourcePaused(`${why.map((r) => r.message).join("; ")}. ${g.hint || ""} Backfill stops here and can be resumed.`, why.map((r) => r.code));
  }
}

async function runBackfill({ cfg, rpc, store, guard, from, to, batch, delayMs, log = console, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!guard) throw new Error("backfill requires a resource guard");
  await guard.ensureBaseline(store); // persisted before anything is ingested
  await assertWithinLimits(guard, store);
  const scanner = new AdaptiveScanner({ rpc, store, config: cfg, log, guard });
  if ((await rpc.chainId()) !== cfg.scanner.chainId) throw new Error("RPC is not Arc mainnet (chain ID 5042)");
  const head = await rpc.blockNumber();
  if (to > head - cfg.scanner.headMargin) throw new Error("--to is beyond the safe chain head");
  let done = 0;
  for (const seg of await store.uncovered(store.db, from, to)) {
    for (let s = seg.start; s <= seg.end; s += batch) {
      await assertWithinLimits(guard, store); // disk space, growth budget (db + WAL + SHM) and fail-closed measurement, every batch
      const e = Math.min(seg.end, s + batch - 1);
      const got = await rpc.getLogs({ fromBlock: s, toBlock: e, address: T.FILTER_ADDRESSES, topics: [T.TRANSFER_TOPIC] });
      const r = await scanner.process(s, e, got.logs, { advance: false });
      done += e - s + 1;
      log.log && log.log(`backfilled ${s}-${e}: ${r.inserted} transfers`);
      await scanner.postProcess();
      await sleep(delayMs);
    }
  }
  return { done };
}

module.exports = { runBackfill, ResourcePaused, assertWithinLimits };
