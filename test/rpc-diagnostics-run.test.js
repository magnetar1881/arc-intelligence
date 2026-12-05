"use strict";
// Offline end-to-end tests of the diagnostics run (mocked RPC, no network, no production database).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const L = require("../scripts/lib/log-analysis");
const { planWindows, windowsOverlap } = require("../scripts/lib/plan");
const { measureStorage, assertIsolatedPath, TMP_PREFIX } = require("../scripts/lib/storage-estimate");
const { renderReport, describeEndpoint } = require("../scripts/lib/report");
const { runDiagnostics, parseArgs, jsonSafe, DEFAULT_CONFIG } = require("../scripts/rpc-diagnostics");
const { makeLog, makeFetch, makeClock } = require("./helpers/rpc-mock");

const W1 = "0x" + "a1".repeat(20);
const W2 = "0x" + "b2".repeat(20);
const SECRET_URL = "https://rpc.example.invalid/v2/SECRETKEY123456";

function cfg(extra = {}) {
  return { ...DEFAULT_CONFIG, url: SECRET_URL, storage: false, ...extra };
}
function run(extra, mockOpts) {
  const clock = makeClock();
  const fetchImpl = makeFetch({ clock, ...mockOpts });
  return runDiagnostics(cfg(extra), { fetchImpl, now: clock.now, sleep: clock.sleep }).then((summary) => ({ summary, fetchImpl, clock }));
}
const leftoverTmpDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(TMP_PREFIX));

// One transfer per 10 blocks: a USDC native send + ERC-20 twin, and an EURC transfer.
function busyLogs(from, to) {
  const out = [];
  for (let b = Math.ceil(from / 10) * 10; b <= to; b += 10) {
    out.push(makeLog({ emitter: L.SYSTEM_EMITTER, from: W1, to: W2, value: 250000n * 10n ** 18n, block: b, tx: b, index: 0 }));
    out.push(makeLog({ emitter: L.USDC_ERC20, from: W1, to: W2, value: 250000n * 10n ** 6n, block: b, tx: b, index: 1 }));
    out.push(makeLog({ emitter: L.EURC, from: W2, to: W1, value: 10n * 10n ** 6n, block: b, tx: b + 1_000_000_000, index: 0 }));
  }
  return out;
}

test("incorrect chain ID aborts before any other request", async () => {
  const { summary, fetchImpl } = await run({}, { chainId: 1 });
  assert.equal(summary.fatal.kind, "wrong_chain");
  assert.equal(summary.network.chainId, 1);
  assert.deepEqual(fetchImpl.calls.map((c) => c.method), ["eth_chainId"]);
  assert.equal(summary.storage, null);
  assert.match(renderReport(summary), /STOPPED: wrong_chain/);
});

test("empty block ranges produce zero counts and no NaN", async () => {
  const { summary } = await run({}, { logsFor: () => [] });
  assert.equal(summary.fatal, null);
  assert.ok(summary.sampledBlocks > 0);
  for (const k of L.SOURCE_KEYS) assert.equal(summary.bySource[k].total, 0);
  assert.equal(summary.estimates.records, 0);
  assert.equal(summary.estimates.ordinaryAtOrAboveThreshold, 0);
  const text = JSON.stringify(jsonSafe(summary)) + renderReport(summary);
  assert.ok(!/NaN|Infinity/.test(text));
});

test("full mocked run: counts, block rate and extrapolation are exact", async () => {
  const { summary, fetchImpl } = await run({}, { logsFor: busyLogs, secondsPerBlock: 0.5 });
  assert.equal(summary.fatal, null);
  assert.equal(summary.chain.rate.blocksPerSecond, 2);
  assert.equal(summary.estimates.blocksPerDay, 172_800);
  // every 10 blocks: 1 native USDC + 1 EURC (scanner set) => 0.2 records per block
  assert.equal(summary.estimates.records, Math.round(0.2 * 172_800));
  assert.equal(summary.estimates.ordinaryAtOrAboveThreshold, Math.round(0.1 * 172_800)); // only the 250k USDC is >= 100k
  assert.equal(summary.bySource.USDC_ERC20.total, summary.bySource.USDC_SYSTEM.total);
  assert.equal(summary.nativeVsErc20.erc20Unmatched, 0);
  assert.equal(summary.quality.duplicates, 0);
  assert.equal(summary.quality.malformed, 0);
  assert.ok(summary.logResponse.bytes > 0 && summary.estimates.getLogsResponseBytesPerDay > 0);
  // all getLogs windows respect the 500 block cap and use the three configured emitters
  const logCalls = fetchImpl.calls.filter((c) => c.method === "eth_getLogs");
  assert.ok(logCalls.length >= 5);
  for (const c of logCalls) {
    const f = c.params[0];
    assert.ok(Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock)) + 1 <= 500);
    assert.deepEqual(f.address.map((a) => a.toLowerCase()), [L.SYSTEM_EMITTER, L.USDC_ERC20, L.EURC]);
    assert.deepEqual(f.topics, [L.TRANSFER_TOPIC]);
    assert.ok(Number(BigInt(f.toBlock)) <= 60_000_000 - 20, "stays behind the head margin");
  }
  // the benchmark covers 10/50/100/250/500 blocks
  assert.deepEqual(summary.benchmarks.map((b) => b.size).sort((a, b) => a - b), [10, 50, 100, 250, 500]);
});

test("a run never exceeds the request budget, even when it must trim the plan", async () => {
  const { summary, fetchImpl } = await run({ maxRequests: 10 });
  assert.ok(fetchImpl.calls.length <= 10);
  assert.equal(summary.requests.total, fetchImpl.calls.length);
  assert.ok(summary.plan.windows <= 6);
  assert.ok(summary.plan.notes.some((n) => /reduced/.test(n)));
});

test("a rate limit in the middle of a run stops all further requests", async () => {
  let getLogsSeen = 0;
  const handler = async (body) => {
    if (body.method === "eth_getLogs" && ++getLogsSeen === 2) return new Response("", { status: 429 });
    return null;
  };
  const { summary, fetchImpl } = await run({}, { handler });
  assert.equal(summary.stoppedReason, "rate_limited");
  assert.equal(fetchImpl.calls.filter((c) => c.method === "eth_getLogs").length, 2);
  assert.ok(summary.requests.errorsByKind.rate_limited >= 1);
});

test("an RPC that times out ends the run without unbounded retries", async () => {
  const clock = makeClock();
  const hang = (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const summary = await runDiagnostics(cfg({ timeoutMs: 30 }), { fetchImpl: hang, now: clock.now, sleep: clock.sleep });
  assert.ok(summary.fatal || summary.stoppedReason);
  assert.ok(summary.requests.total <= 3);
  assert.equal(summary.requests.errorsByKind.timeout >= 1, true);
});

// ---------- planning ----------
test("planned windows never overlap, never exceed 500 blocks and stay inside the lookback", () => {
  const plan = planWindows({ safeHead: 60_000_000, lookback: 400_000, sampleWindows: 8 });
  assert.equal(plan.windows.length, 13);
  assert.equal(windowsOverlap(plan.windows), false);
  const sizes = plan.windows.map((w) => w.size);
  for (const s of [10, 50, 100, 250, 500]) assert.ok(sizes.includes(s));
  assert.ok(Math.max(...sizes) <= 500);
  assert.ok(Math.min(...plan.windows.map((w) => w.fromBlock)) >= 60_000_000 - plan.lookbackUsed);
  assert.throws(() => planWindows({ safeHead: 60_000_000, lookback: 1000, windowSize: 501 }), /outside/);
  assert.throws(() => parseArgs(["--window-size", "501"]), /between 1 and 500/);
});

test("short chains and tiny budgets still produce non-overlapping plans", () => {
  const short = planWindows({ safeHead: 900, lookback: 400_000, sampleWindows: 4 });
  assert.equal(windowsOverlap(short.windows), false);
  assert.ok(short.windows.every((w) => w.fromBlock >= 0));
  const tiny = planWindows({ safeHead: 60_000_000, lookback: 400_000, sampleWindows: 8, maxWindows: 3 });
  assert.equal(tiny.windows.length, 3);
});

test("the default block span for delay and budget stays conservative", () => {
  assert.equal(DEFAULT_CONFIG.delayMs, 2000);
  assert.equal(DEFAULT_CONFIG.maxRequests, 60);
  assert.equal(DEFAULT_CONFIG.maxSeconds, 180);
  assert.throws(() => parseArgs(["--delay-ms", "100"]), /between 500/);
  assert.throws(() => parseArgs(["--max-requests", "1000"]), /between 1 and 200/);
});

// ---------- temporary database isolation ----------
test("storage measurement uses an isolated temporary database and cleans up after itself", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fake-project-"));
  try {
    fs.mkdirSync(path.join(root, "data"));
    const prod = path.join(root, "data", "whale.db");
    fs.writeFileSync(prod, "PRODUCTION-DB-SENTINEL");
    const before = fs.statSync(prod);
    const dataListing = fs.readdirSync(path.join(root, "data"));
    const tmpBefore = leftoverTmpDirs();

    const r = await measureStorage({ realRecords: [], targetRecords: 400, projectRoot: root });
    assert.equal(r.records, 400);
    assert.ok(r.withIndexes.bytesPerRecord > r.tableOnly.bytesPerRecord);
    assert.ok(r.tableOnly.bytesPerRecord > 50);

    const after = fs.statSync(prod);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(fs.readFileSync(prod, "utf8"), "PRODUCTION-DB-SENTINEL");
    assert.deepEqual(fs.readdirSync(path.join(root, "data")), dataListing);
    assert.deepEqual(leftoverTmpDirs(), tmpBefore, "temporary directory must be removed");

    assert.throws(() => assertIsolatedPath(prod, root), /refusing/);
    assert.throws(() => assertIsolatedPath(path.join(root, "data", "scratch.sqlite"), root), /refusing/);
    // The working directory is only "outside the temporary directory" when the checkout is not itself under the system temp dir
    // (for example a source archive extracted below /tmp). In that case the guard is right to accept it, so the check is skipped.
    const cwdInsideTmp = path.resolve(process.cwd()).startsWith(path.resolve(os.tmpdir()) + path.sep);
    if (!cwdInsideTmp) assert.throws(() => assertIsolatedPath(path.join(process.cwd(), "scratch.sqlite"), process.cwd()), /refusing/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("real sampled records are used first and padded with synthetic ones", async () => {
  const sample = [];
  for (let i = 0; i < 30; i += 1) {
    const p = L.parseTransferLog(makeLog({ emitter: L.EURC, from: W1, to: W2, value: BigInt(i + 1), block: 100 + i, tx: i + 1, index: 0 }));
    sample.push(p.record);
  }
  const r = await measureStorage({ realRecords: sample, targetRecords: 100, projectRoot: process.cwd() });
  assert.equal(r.realRecords, 30);
  assert.equal(r.syntheticRecords, 70);
  assert.equal(r.records, 100);
});

// ---------- report privacy ----------
test("the report and JSON expose no wallet addresses, hashes or RPC details", async () => {
  const { summary } = await run({}, { logsFor: busyLogs });
  const text = renderReport(summary);
  const json = JSON.stringify(jsonSafe(summary));
  for (const blob of [text, json]) {
    assert.ok(!blob.includes("SECRETKEY123456"));
    assert.ok(!blob.includes("rpc.example.invalid"));
    assert.ok(!blob.includes(W1.slice(2)) && !blob.includes(W2.slice(2)), "wallet address leaked");
    assert.ok(!/0x[0-9a-f]{64}/i.test(blob), "transaction hash or topic leaked");
    const addrs = blob.match(/0x[0-9a-fA-F]{40}\b/g) || [];
    for (const a of addrs) assert.ok([L.SYSTEM_EMITTER, L.USDC_ERC20, L.EURC].includes(a.toLowerCase()), `unexpected address ${a}`);
  }
  assert.match(text, /ESTIMATES \(extrapolated/);
  assert.match(text, /Known limitations/);
  assert.match(text, /docs\.arc\.io\/arc\/references\/usdc-system-events/);
});

test("only well-known public hosts are named in the report", () => {
  assert.equal(describeEndpoint("https://rpc.mainnet.arc.io"), "public endpoint (rpc.mainnet.arc.io)");
  assert.equal(describeEndpoint("https://rpc.mainnet.arc.io/?key=abc"), "custom endpoint (host hidden)");
  assert.equal(describeEndpoint(SECRET_URL), "custom endpoint (host hidden)");
  assert.equal(describeEndpoint("not a url"), "unparseable endpoint (hidden)");
});

test("a full run with storage enabled measures bytes per record and projects 7/30/90 days", async () => {
  const tmpBefore = leftoverTmpDirs();
  const { summary } = await run({ storage: true, storageRecords: 300 }, { logsFor: busyLogs });
  assert.ok(summary.storage.withIndexes.bytesPerRecord > 0);
  // only native USDC + EURC records (what the scanner keeps) feed the storage sample, never the ERC-20 twins
  assert.ok(summary.storage.realRecords > 0);
  assert.ok(summary.storage.realRecords <= summary.bySource.USDC_SYSTEM.total + summary.bySource.EURC.total);
  assert.deepEqual(Object.keys(summary.storageProjection.days), ["7", "30", "90"]);
  const d = summary.storageProjection.days;
  assert.ok(d[90].allRecords > d[30].allRecords && d[30].allRecords > d[7].allRecords);
  assert.ok(d[7].thresholdOnly < d[7].allRecords);
  assert.deepEqual(leftoverTmpDirs(), tmpBefore);
});
