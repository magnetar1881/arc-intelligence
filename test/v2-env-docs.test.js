"use strict";
// Keeps configuration and documentation from drifting: every V2 environment variable must be documented
// in .env.example, and the example file itself must describe the safe default (legacy, features off).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadConfig } = require("../src/v2/config");

const ROOT = path.join(__dirname, "..");
const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
const documented = new Set((example.match(/^#?\s*[A-Z][A-Z0-9_]{3,}=/gm) || []).map((l) => l.replace(/^#?\s*/, "").replace("=", "")));
const parse = () => { const env = {}; for (const l of example.split("\n")) { const m = l.match(/^([A-Z][A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2]; } return env; };

test("every environment variable read by the V2 configuration is documented in .env.example", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/v2/config.js"), "utf8");
  const names = new Set((src.match(/"[A-Z][A-Z0-9_]{3,}"/g) || []).map((s) => s.slice(1, -1)));
  const missing = [...names].filter((n) => !documented.has(n) && n !== "RPC_URL");
  assert.deepEqual(missing, [], `undocumented variables: ${missing.join(", ")}`);
});

test(".env.example loads as a valid configuration with legacy mode and every intensive feature off", () => {
  const c = loadConfig(parse());
  assert.equal(c.scanner.mode, "legacy");
  assert.deepEqual(c.features, { sentinel: false, protocolIntel: false, externalSecuritySources: false, notifications: false, ai: false });
  assert.equal(parse().SCANNER_ENABLED, "false");
});

test("an empty environment is also safe, and .env.example contains no secret values", () => {
  const c = loadConfig({});
  assert.equal(c.scanner.mode, "legacy");
  assert.equal(c.api.opsToken, "");
  for (const [k, v] of Object.entries(parse())) {
    // Credentials must be empty or an obvious placeholder (letters and underscores only, e.g. the pre-existing GROQ_API_KEY example).
    if (/KEY|TOKEN|SECRET|SALT|PASSWORD/.test(k)) assert.ok(v.trim() === "" || /^[A-Za-z_]{3,40}$/.test(v.trim()), `${k} must be empty or a placeholder in the example file`);
    assert.ok(!/gsk_|ghp_|sk-[A-Za-z0-9]{20}/.test(v), `${k} looks like a credential`);
  }
});

test("NOTIFICATIONS_ENABLED is documented as inactive and nothing reads it", () => {
  const fs2 = require("fs"), path2 = require("path");
  const walk = (d) => fs2.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path2.join(d, e.name)) : [path2.join(d, e.name)]));
  const consumers = walk(path2.join(ROOT, "src")).filter((f) => f.endsWith(".js") && !f.endsWith("config.js") && /features\??\.notifications|NOTIFICATIONS_ENABLED/.test(fs2.readFileSync(f, "utf8")));
  assert.deepEqual(consumers.map((f) => path2.relative(ROOT, f)), [], "if code reads the flag, update docs/WATCH_AND_NOTIFICATIONS.md, .env.example and README");
  assert.match(example, /RESERVED, currently has NO effect/);
  assert.match(fs2.readFileSync(path2.join(ROOT, "docs/WATCH_AND_NOTIFICATIONS.md"), "utf8"), /inactive.{0,4}: no code reads it/);
  assert.match(fs2.readFileSync(path2.join(ROOT, "README.md"), "utf8"), /no webhooks, Web Push or email/);
});
