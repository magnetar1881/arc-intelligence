"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { analyse, exclusiveTo, counts, fixKind, indexTree } = require("../scripts/lib/audit-analysis");
const { transactionRelated, noteFor } = require("../scripts/lib/audit-notes");

const tree = { dependencies: {
  express: { version: "5.0.0", dependencies: { "proxy-addr": { version: "2.0.7" }, qs: { version: "6.15.0" } } },
  "node-telegram-bot-api": { version: "0.67.0", dependencies: { request: { version: "2.88.2", dependencies: { qs: { version: "6.5.5" } } } } },
  "@circle-fin/app-kit": { version: "1.17.0", dependencies: { zod: { version: "3.25.67" } } },
} };
const adv = (id, sev) => ({ url: `https://github.com/advisories/${id}`, title: id, severity: sev, range: "<1" });
const all = { vulnerabilities: {
  "proxy-addr": { severity: "critical", isDirect: false, via: [adv("GHSA-aaaa", "critical")], fixAvailable: true },
  request: { severity: "critical", isDirect: false, via: [adv("GHSA-bbbb", "critical")], fixAvailable: { name: "node-telegram-bot-api", version: "1.0.0", isSemVerMajor: true } },
  qs: { severity: "moderate", isDirect: false, via: [adv("GHSA-cccc", "moderate")], fixAvailable: false },
  zod: { severity: "high", isDirect: false, via: [adv("GHSA-dddd", "high")], fixAvailable: { name: "@circle-fin/app-kit", version: "2.0.0", isSemVerMajor: true } },
} };

test("paths, installed versions and the direct dependency each finding comes from are derived from the real tree", () => {
  const idx = indexTree(tree);
  assert.deepEqual([...idx.versions.get("qs")].sort(), ["6.15.0", "6.5.5"]);
  assert.deepEqual([...idx.roots.get("qs")].sort(), ["express", "node-telegram-bot-api"]);
  assert.equal(idx.paths.get("proxy-addr").join(" > "), "express@5.0.0 > proxy-addr@2.0.7");
});

test("findings are sorted by severity, classified by scope, fix kind and transaction relation", () => {
  const rows = analyse(all, { vulnerabilities: { "proxy-addr": {}, request: {}, qs: {}, zod: {} } }, tree, { transactionRelated });
  assert.deepEqual(rows.map((r) => r.name), ["proxy-addr", "request", "zod", "qs"]);
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(by["proxy-addr"].fix, "non-breaking"); assert.match(by.request.fix, /^major/); assert.equal(by.qs.fix, "none");
  assert.equal(by.zod.transactionRelated, true, "reached only through a Circle SDK"); assert.equal(by["proxy-addr"].transactionRelated, false);
  assert.equal(by.qs.transactionRelated, false, "qs is also reached through express, so it is not transaction-only");
  assert.ok(rows.every((r) => r.scope === "production"));
  const dev = analyse(all, { vulnerabilities: {} }, tree, { transactionRelated });
  assert.ok(dev.every((r) => r.scope === "development only"));
});

test("exclusive findings and counts are exact, and unknown packages get an honest default note", () => {
  const rows = analyse(all, { vulnerabilities: { "proxy-addr": {}, request: {}, qs: {}, zod: {} } }, tree, { transactionRelated });
  assert.deepEqual(exclusiveTo(rows, "node-telegram-bot-api").map((r) => r.name), ["request"]);
  assert.deepEqual(counts(rows), { critical: 2, high: 1, moderate: 1, low: 0, total: 4 });
  assert.equal(fixKind(false), "none"); assert.equal(fixKind(true), "non-breaking");
  assert.match(noteFor("some-unknown-package"), /No specific analysis/);
  assert.match(noteFor("@circle-fin/provider-cctpx"), /transaction-related/);
  assert.match(noteFor("proxy-addr"), /trust proxy/);
});

test("the committed audit report does not claim any dependency was changed", () => {
  const md = require("fs").readFileSync(require("path").join(__dirname, "../docs/DEPENDENCY_AUDIT.md"), "utf8");
  assert.match(md, /No dependency was changed or upgraded/); assert.match(md, /never run|was never run/);
  assert.match(md, /transaction-related: needs approval/);
});
