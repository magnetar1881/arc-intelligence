"use strict";
// The registry seed generator must never turn a documentation layout change into a silently emptied (or shrunken) registry entry.
// The page snapshots in test/fixtures are copies of the official pages taken on 2026-12-10; the script itself is only ever run in a temp copy here.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { parsePeachMainnet, declaredAdapterCount } = require("../scripts/lib/peach-parse");
const { assertGeneratedNotEmpty, assertAdapterCountMatches, describeDrift, findShrink, shrinkMessage } = require("../scripts/lib/registry-guard");

const ROOT = path.join(__dirname, "..");
const FIX = path.join(__dirname, "fixtures");
const peachMd = fs.readFileSync(path.join(FIX, "peach-contract-address-2026-12-10.md"), "utf8");
const by = (rows, s) => rows.filter((r) => r.section === s);

test("the parser reads the current Peach layout: Markdown tables for V1 and V2 and the HTML adapter table", () => {
  const rows = parsePeachMainnet(peachMd);
  assert.deepEqual([by(rows, "v1").length, by(rows, "v2").length, by(rows, "adapter").length], [3, 4, 21]);
  assert.equal(declaredAdapterCount(peachMd), 21, "the page itself says 21 active providers, and all 21 were parsed");
  assert.ok(by(rows, "adapter").some((r) => r.provider === "PANCAKE_INFINITY_CL"), "provider names with an underscore are parsed");
  assert.deepEqual(by(rows, "v1").map((r) => [r.name, r.address]), [
    ["ArcExecutionRouter Proxy", "0x2528f3190603b85a155d48c31946703d71f921ed"], ["Initial ArcExecutionRouter Implementation", "0x7ee354a605bb693656ea2a08602f14122d39b024"], ["Initial ArcSettlementModule", "0xbf969bb9939fbb0740f3620d65394b1ba19b21c4"]]);
  assert.equal(by(rows, "v2").find((r) => /Proxy/.test(r.name)).address, "0xb3401af65d38cc51caec2dac2d75cbc33525023d");
  assert.ok(rows.every((r) => /^0x[0-9a-f]{40}$/.test(r.address)), "all addresses are lowercase");
});

test("the previous single-HTML-table layout is still understood, and an unknown layout yields no rows instead of wrong ones", () => {
  const old = "### Arc Mainnet Configuration\n#### Protocol Contracts\n<table><tr><td>ArcExecutionRouter Proxy</td><td><code>0x2528F3190603B85A155D48C31946703d71f921ED</code></td><td>Router</td></tr></table>\n#### Protocol Dependencies\n";
  assert.deepEqual(parsePeachMainnet(old).map((r) => [r.section, r.name, r.address]), [["v1", "ArcExecutionRouter Proxy", "0x2528f3190603b85a155d48c31946703d71f921ed"]]);
  assert.deepEqual(parsePeachMainnet("# something else entirely"), []);
  assert.deepEqual(parsePeachMainnet(peachMd.replace(/^\|.*$/gm, "").replace(/<tr>.*?<\/tr>/gs, "")), [], "stripped tables parse to nothing");
});

test("the guards refuse an empty generated protocol and an adapter count that does not match the page", () => {
  assert.doesNotThrow(() => assertGeneratedNotEmpty([{ id: "a", addresses: [{ address: "0x1" }] }]));
  assert.throws(() => assertGeneratedNotEmpty([{ id: "circle-cctp", addresses: [{}] }, { id: "peach-aggregator", addresses: [] }]), /zero addresses for peach-aggregator.*not modified/s);
  assert.doesNotThrow(() => assertAdapterCountMatches(21, 21)); assert.doesNotThrow(() => assertAdapterCountMatches(5, null), "no declared count: nothing to compare");
  assert.throws(() => assertAdapterCountMatches(20, 21), /parsed 20 Peach adapters but the page declares 21/);
});

test("drift is reported, never blocked: what a write would drop from or add to a generated protocol", () => {
  const committed = { protocols: [{ id: "peach-aggregator", addresses: ["0x2528", "0xbf96", "0x6e29", "0x3ac3"].map((address) => ({ address })) }, { id: "usyc", addresses: [{ address: "0xaa" }] }] };
  const generated = [{ id: "peach-aggregator", addresses: [{ address: "0x2528" }, { address: "0xbf96" }] }, { id: "usyc", addresses: [{ address: "0xaa" }] }, { id: "brand-new", addresses: [{ address: "0xbb" }] }];
  const lines = describeDrift(generated, committed);
  assert.equal(lines.length, 1); assert.match(lines[0], /DRIFT peach-aggregator: writing would drop 2 registered address\(es\)/); assert.match(lines[0], /add 0/);
  assert.deepEqual(describeDrift(committed.protocols, committed), [], "identical sets produce no report");
});

// ---- the script itself, run in a throw-away copy with fetch() served from the page snapshots
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lensora-seed-"));
  for (const f of ["scripts/v2-registry-seed.js", "scripts/lib/registry-preserve.js", "scripts/lib/peach-parse.js", "scripts/lib/registry-guard.js", "src/v2/registry.js", "src/v2/registry/official-arc.json"]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  fs.writeFileSync(path.join(dir, "stub-fetch.js"), `const fs=require("fs");global.fetch=async(url)=>({ok:true,status:200,text:async()=>fs.readFileSync(String(url).includes("docs.peach.ag")?process.env.FIXTURE_PEACH:process.env.FIXTURE_ARC,"utf8")});`);
  return dir;
}
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
function run(dir, peachFile, args) {
  return spawnSync(process.execPath, ["--require", path.join(dir, "stub-fetch.js"), path.join(dir, "scripts/v2-registry-seed.js"), ...args], {
    cwd: dir, encoding: "utf8", timeout: 60000, env: { ...process.env, FIXTURE_PEACH: peachFile, FIXTURE_ARC: path.join(FIX, "arc-contract-addresses-2026-12-10.md") } });
}

test("script: a healthy page passes --check, reports the drift for Peach and writes nothing", () => {
  const dir = sandbox(); const reg = path.join(dir, "src/v2/registry/official-arc.json"); const before = sha(reg);
  try {
    const r = run(dir, path.join(FIX, "peach-contract-address-2026-12-10.md"), ["--check"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /DRIFT peach-aggregator: writing would drop 4 registered address\(es\)/);
    assert.match(r.stdout, /protocols: 12/);
    assert.equal(sha(reg), before, "--check never writes");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("script: when parsing yields zero Peach addresses, both --check and a real write refuse and the registry file is untouched", () => {
  const dir = sandbox(); const reg = path.join(dir, "src/v2/registry/official-arc.json"); const before = sha(reg);
  const broken = path.join(dir, "peach-broken.md"); fs.writeFileSync(broken, peachMd.replace(/^\|.*$/gm, "").replace(/<tr>.*?<\/tr>/gs, ""));
  try {
    for (const args of [["--check"], []]) { // [] is the write mode
      const r = run(dir, broken, args);
      assert.equal(r.status, 1, `exit code for ${args.join(" ") || "write"}`);
      assert.match(r.stderr, /zero addresses for peach-aggregator/); assert.match(r.stderr, /not modified/);
      assert.equal(sha(reg), before, `registry unchanged after ${args.join(" ") || "write"}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("script: a parser that drops an adapter row is refused even though other rows parse", () => {
  const dir = sandbox(); const reg = path.join(dir, "src/v2/registry/official-arc.json"); const before = sha(reg);
  const dropped = path.join(dir, "peach-dropped.md"); fs.writeFileSync(dropped, peachMd.replace(/<tr><td><code>PANCAKE_INFINITY_CL<\/code>.*?<\/tr>/s, ""));
  try {
    const r = run(dir, dropped, []);
    assert.equal(r.status, 1); assert.match(r.stderr, /parsed 20 Peach adapters but the page declares 21/); assert.equal(sha(reg), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- never replace a generated protocol by a smaller set, unless the operator accepts it for that protocol
test("findShrink flags only protocols that would hold fewer addresses than the file, and honours an explicit per-protocol allowance", () => {
  const file = { protocols: [{ id: "peach-aggregator", addresses: new Array(6).fill({}) }, { id: "usyc", addresses: [{}, {}] }] };
  const gen = (peach, usyc, extra = []) => [{ id: "peach-aggregator", addresses: new Array(peach).fill({}) }, { id: "usyc", addresses: new Array(usyc).fill({}) }, ...extra];
  assert.deepEqual(findShrink(gen(2, 2), file), [{ id: "peach-aggregator", was: 6, now: 2 }]);
  assert.deepEqual(findShrink(gen(6, 2), file), [], "equal is fine"); assert.deepEqual(findShrink(gen(9, 3), file), [], "growth is fine");
  assert.deepEqual(findShrink(gen(6, 2, [{ id: "brand-new", addresses: [{}] }]), file), [], "a protocol the file does not have cannot shrink");
  assert.deepEqual(findShrink(gen(2, 2), file, ["peach-aggregator"]), [], "allowed for that protocol");
  assert.deepEqual(findShrink(gen(2, 1), file, ["peach-aggregator"]), [{ id: "usyc", was: 2, now: 1 }], "the allowance does not cover other protocols");
  assert.match(shrinkMessage([{ id: "peach-aggregator", was: 6, now: 2 }]), /peach-aggregator would go from 6 to 2 registered addresses.*not modified.*--allow-shrink=peach-aggregator/s);
});

test("script: when the parser finds only 2 Peach addresses, a write is refused and Peach keeps its 6 registered addresses", () => {
  const dir = sandbox(); const reg = path.join(dir, "src/v2/registry/official-arc.json"); const before = sha(reg);
  const committed = JSON.parse(fs.readFileSync(reg, "utf8")).protocols.find((p) => p.id === "peach-aggregator").addresses;
  assert.equal(committed.length, 6, "precondition: Peach has 6 registered addresses");
  try {
    const check = run(dir, path.join(FIX, "peach-contract-address-2026-12-10.md"), ["--check"]);
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /peach-aggregator: ArcExecutionRouter Proxy, Initial ArcSettlementModule/, "the parser finds exactly 2 Peach addresses");
    assert.match(check.stdout, /WRITE WOULD BE REFUSED: refusing to write: peach-aggregator would go from 6 to 2/);
    const write = run(dir, path.join(FIX, "peach-contract-address-2026-12-10.md"), []);
    assert.equal(write.status, 1); assert.match(write.stderr, /peach-aggregator would go from 6 to 2 registered addresses/); assert.match(write.stderr, /--allow-shrink=peach-aggregator/);
    assert.equal(sha(reg), before, "the registry file is byte-identical after the refused write");
    assert.deepEqual(JSON.parse(fs.readFileSync(reg, "utf8")).protocols.find((p) => p.id === "peach-aggregator").addresses, committed, "all 6 Peach addresses, roles and sources are unchanged");
    assert.equal(run(dir, path.join(FIX, "peach-contract-address-2026-12-10.md"), ["--allow-shrink=usyc"]).status, 1, "allowing another protocol does not unlock Peach");
    assert.equal(sha(reg), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("script: --allow-shrink=<id> is the only way to accept the smaller set, and it applies to that protocol alone (throw-away copy)", () => {
  const dir = sandbox(); const reg = path.join(dir, "src/v2/registry/official-arc.json");
  const read = () => JSON.parse(fs.readFileSync(reg, "utf8")).protocols; const was = read();
  try {
    const r = run(dir, path.join(FIX, "peach-contract-address-2026-12-10.md"), ["--allow-shrink=peach-aggregator"]);
    assert.equal(r.status, 0, r.stderr);
    const now = read();
    assert.equal(now.find((p) => p.id === "peach-aggregator").addresses.length, 2, "only in this temp copy, and only because it was accepted explicitly");
    for (const p of was.filter((x) => x.id !== "peach-aggregator")) {
      const after = now.find((x) => x.id === p.id);
      assert.deepEqual(after.addresses, p.addresses, `${p.id}: addresses, roles and sources are unchanged`);
      assert.deepEqual(Object.keys(p).filter((k) => JSON.stringify(p[k]) !== JSON.stringify(after[k])).filter((k) => k !== "verifiedAt"), [], `${p.id}: nothing but the verification date may differ`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
