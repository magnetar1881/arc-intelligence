"use strict";
// Tests for the offline benchmark script (spec section 32). Uses small parameters; never calls an RPC.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { generateLogs, address } = require("../scripts/lib/bench-gen");
const T = require("../src/v2/transfer-core");

const ROOT = path.join(__dirname, "..");
const SCRIPT = path.join(ROOT, "scripts/v2-benchmark.js");
const PRIVATE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "v2bench-test-"));
const env = { ...process.env, TMPDIR: PRIVATE_TMP };
test.after(() => fs.rmSync(PRIVATE_TMP, { recursive: true, force: true }));
const benchDirs = () => fs.readdirSync(PRIVATE_TMP).filter((n) => n.startsWith("lensora-bench-"));
const SMALL = ["--events", "1500", "--blocks", "300", "--burst", "3", "--batch-blocks", "50", "--api-requests", "12"];

function runSmall(outName, extra = []) {
  const out = path.join(PRIVATE_TMP, outName);
  const r = spawnSync(process.execPath, [SCRIPT, ...SMALL, ...extra, "--out", out], { cwd: ROOT, env, encoding: "utf8", timeout: 120000 });
  return { r, out };
}

test("generator is deterministic and produces parseable, bounded logs", () => {
  const a = generateLogs({ startBlock: 1, blocks: 40, eventsPerBlock: 5, seed: 3 });
  const b = generateLogs({ startBlock: 1, blocks: 40, eventsPerBlock: 5, seed: 3 });
  const c = generateLogs({ startBlock: 1, blocks: 40, eventsPerBlock: 5, seed: 4 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  let parsed = 0;
  for (const l of a) { const p = T.parseLog(l); if (p.ok) parsed += 1; assert.ok(Number(l.blockNumber) >= 1 && Number(l.blockNumber) <= 40); }
  assert.equal(parsed, a.length, "every generated log must parse as a valid Transfer");
  assert.match(address(0), /^0x[0-9a-f]{40}$/);
  assert.notEqual(address(0), address(1));
});

test("benchmark source never reaches an external network", () => {
  const src = (fs.readFileSync(SCRIPT, "utf8") + fs.readFileSync(path.join(ROOT, "scripts/lib/bench-gen.js"), "utf8")).replace(/(^|\s)\/\/.*$/gm, "$1");
  const urls = src.match(/https?:\/\/[^\s`"']+/g) || [];
  assert.ok(urls.length > 0 && urls.every((u) => u.startsWith("http://127.0.0.1:")), `only loopback URLs allowed, saw ${urls.join(", ")}`);
  const fetches = src.match(/fetch\(([^)]*)\)/g) || [];
  assert.ok(fetches.length > 0 && fetches.every((f) => /fetch\(base \+ p\)/.test(f)), "every fetch targets the local API base only");
  assert.ok(!/rpc\.mainnet|RPC_URL|createRpc|require\(["']\.\.\/src\/v2\/rpc/.test(src), "the benchmark never loads the RPC client");
  assert.ok(/listen\(0, "127\.0\.0\.1"/.test(src), "the API step listens on loopback only");
});

test("smoke run writes a complete, internally consistent report and cleans up", () => {
  const { r, out } = runSmall("report.json");
  assert.equal(r.status, 0, r.stderr);
  const rep = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(rep.assumptions.scaledDownSmokeRun, true);
  assert.match(rep.environment.note, /not on the production VPS/);
  for (const k of ["baseline", "burst", "database", "queries", "api", "projections", "limitations"]) assert.ok(rep[k], `missing ${k}`);
  const b = rep.baseline;
  assert.equal(b.rowsStored, b.canonicalTransfers, "no transfer is lost between canonicalization and storage");
  assert.ok(b.logsGenerated >= b.canonicalTransfers, "ERC-20 twins are merged, never added");
  assert.ok(b.insertRowsPerSec > 0 && b.aggregateRowsPerSec > 0 && b.endToEndRowsPerSec > 0);
  for (const l of [b.commitBatchLatency, rep.burst.commitBatchLatency]) { assert.ok(l.p50Ms <= l.p95Ms && l.p95Ms <= l.p99Ms && l.p99Ms <= l.maxMs); assert.ok(l.n > 0); }
  assert.ok(b.resource.peakRssMB > 0 && b.resource.cpuCoreFraction > 0 && b.resource.wallSec > 0);
  assert.equal(typeof b.resource.peakWalBytes, "number");
  assert.ok(b.resource.peakWalBytes > 0, "WAL growth during ingestion is measured, not read after a checkpoint");
  assert.ok(b.resource.peakDbFileBytes > 0);
  assert.ok(b.estimatedCpuCoreFractionAtRealtimeRate > 0 && b.estimatedCpuCoreFractionAtRealtimeRate < 1);
  assert.match(b.estimateNote, /not a measurement/i, "extrapolations are labelled as such");
  assert.ok(rep.database.rawTransferBytesPerRow > 0 || rep.database.perObjectNote);
  for (const ep of ["whales", "wallet_hot", "flows_daily", "coverage"]) {
    assert.ok(rep.api[ep].uncached.n > 0 && rep.api[ep].cached.n > 0 && rep.api[ep].concurrent8.throughputPerSec > 0, ep);
  }
  assert.ok(rep.limitations.some((x) => /VPS/.test(x)), "the report states that the VPS was not measured");
  assert.deepEqual(benchDirs(), [], "temporary benchmark database is removed after success");
});

test("same arguments give the same row counts (reproducible workload)", () => {
  const a = JSON.parse(fs.readFileSync(runSmall("a.json").out, "utf8"));
  const b = JSON.parse(fs.readFileSync(runSmall("b.json").out, "utf8"));
  assert.equal(a.baseline.canonicalTransfers, b.baseline.canonicalTransfers);
  assert.equal(a.burst.canonicalTransfers, b.burst.canonicalTransfers);
});

test("invalid arguments fail fast without leaving temporary files", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--events", "abc", "--out", path.join(PRIVATE_TMP, "x.json")], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /positive number/);
  assert.deepEqual(benchDirs(), []);
  assert.ok(!fs.existsSync(path.join(PRIVATE_TMP, "x.json")));
});

test("SIGTERM during a long run removes the temporary database", async () => {
  const child = spawn(process.execPath, [SCRIPT, "--events", "300000", "--out", path.join(PRIVATE_TMP, "never.json")], { cwd: ROOT, env, stdio: "ignore" });
  const exited = new Promise((res) => child.once("exit", (code, sig) => res({ code, sig })));
  const t0 = Date.now();
  while (!benchDirs().length && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
  assert.equal(benchDirs().length, 1, "the benchmark creates one temporary directory while running");
  child.kill("SIGTERM");
  await exited;
  assert.deepEqual(benchDirs(), [], "handled termination removes the temporary directory");
  assert.ok(!fs.existsSync(path.join(PRIVATE_TMP, "never.json")));
});

test("generated reports are git-ignored and not tracked", () => {
  const inRepo = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT }).status === 0;
  const ignoreFile = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
  assert.match(ignoreFile, /^benchmark-report\*\.json$/m, ".gitignore lists the generated benchmark report");
  assert.match(ignoreFile, /^rpc-diagnostics-report\*\.json$/m);
  if (!inRepo) return; // an extracted source archive has no git metadata: the .gitignore content check above is all that can be verified
  assert.equal(spawnSync("git", ["check-ignore", "-q", "benchmark-report.json"], { cwd: ROOT }).status, 0, "benchmark-report.json must be ignored");
  assert.equal(spawnSync("git", ["ls-files", "benchmark-report.json"], { cwd: ROOT, encoding: "utf8" }).stdout.trim(), "");
});
