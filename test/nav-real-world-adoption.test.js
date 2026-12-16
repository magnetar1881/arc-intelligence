"use strict";
// "Real-World Adoption" is a main-navigation item that opens the existing /ecosystem page. It is separate from the "Arc Ecosystem" card/page
// content, which must stay exactly as it was.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { makePage, settle } = require("./helpers/fake-dom");

const PUB = path.join(__dirname, "../public");
const index = fs.readFileSync(path.join(PUB, "index.html"), "utf8");
const header = index.slice(index.indexOf("<header>"), index.indexOf("</header>"));
const strip = index.slice(index.indexOf('<nav class="l-intel"'), index.indexOf("</nav>", index.indexOf('<nav class="l-intel"')));
const label = "Real-World Adoption";

test("home header: a desktop link and a mobile More-menu link, both to /ecosystem, placed after DEX", () => {
  const desktop = [...header.matchAll(/<a class="nav-more-hide" href="\/ecosystem"[^>]*>([^<]*)<\/a>/g)];
  assert.equal(desktop.length, 1, "exactly one desktop link"); assert.equal(desktop[0][1], label);
  const panel = header.slice(header.indexOf('<div class="nav-more-panel">'), header.indexOf("</details>"));
  const mobile = [...panel.matchAll(/<a href="\/ecosystem">([^<]*)<\/a>/g)]; assert.equal(mobile.length, 1, "exactly one link in the mobile More menu"); assert.equal(mobile[0][1], label);
  const order = (html) => [...html.matchAll(/href="(\/[a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(order(header).indexOf("/ecosystem") === order(header).indexOf("/dex") + 1, "the desktop link follows DEX");
  assert.deepEqual(order(panel), ["/stablecoins", "/smart-money", "/anomalies", "/portfolio", "/dex", "/ecosystem"], "the More menu keeps its items and appends the new one");
  assert.deepEqual(order(header.slice(0, header.indexOf("<details"))).filter((h) => h !== "/"), ["/daily", "/send", "/swap", "/bridge", "/stablecoins", "/smart-money", "/anomalies", "/portfolio", "/dex", "/ecosystem"], "existing desktop items keep their order");
});

test("home header: the existing mobile rule hides the desktop link and shows the More menu, so the item is reachable at every width", () => {
  const mobileCss = index.slice(index.indexOf("@media(max-width:768px){\n  header{padding:10px 12px}"));
  assert.match(mobileCss, /\.nav-more\{display:inline-block\}/); assert.match(mobileCss, /\.nav-more-hide\{display:none!important\}/);
  assert.match(header, /<details class="nav-more" style="display:none;position:relative">/, "the More menu is mobile-only by the same rule");
  assert.match(index, /@media\(min-width:769px\) and \(max-width:1400px\)\{\.h-right\{flex-wrap:wrap/, "the desktop bar wraps instead of clipping when it is too narrow");
});

test("the Intelligence strip and every V2 page's main menu list the item once, after Protocols", async () => {
  const stripLinks = [...strip.matchAll(/<a href="([^"]+)"[^>]*>([^<]*)<\/a>/g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(stripLinks.map((l) => l[0]), ["Overview", "Whale Radar", "Capital Flows", "Wallet Intelligence", "Protocols", label, "Sentinel", "Watch", "Developer API", "Methodology"]);
  assert.equal(stripLinks.find((l) => l[0] === label)[1], "/ecosystem");
  const down = async () => ({ ok: false, status: 503, json: async () => ({ error: { code: "feature_disabled" } }) });
  for (const f of ["whale-radar", "capital-flows", "wallet-intelligence", "protocols", "sentinel", "watch", "developers", "methodology"]) {
    const page = makePage(`${f}.html`, { origin: "http://x", fetchImpl: down }); await settle(60);
    const menu = page.all((n) => n.tagName === "NAV" && n.className === "l-nav")[0]; assert.ok(menu, `${f}: the primary menu exists`);
    assert.deepEqual(menu.children.map((a) => a.textContent), ["Overview", "Whale Radar", "Capital Flows", "Wallet Intelligence", "Protocols", label, "Sentinel", "Watch", "Developer API"], `${f}: the primary menu`);
    assert.equal(menu.children.filter((a) => a.attrs.href === "/ecosystem").length, 1, `${f}: exactly one link to /ecosystem`);
    assert.equal(page.all((n) => n.tagName === "A" && n.attrs.href === "/ecosystem").length, 1, `${f}: no second link anywhere in the header or footer`);
  }
});

test("Arc Ecosystem is untouched: its home card keeps its name, the page keeps its three sections and the directory, and no nav item is called Arc Ecosystem", () => {
  assert.equal((index.match(/<span class="card-title">Arc Ecosystem<\/span>/g) || []).length, 1, "the home card is unchanged");
  assert.ok(!/<a[^>]*>\s*Arc Ecosystem\s*<\/a>/.test(header + strip), "no navigation item was renamed or duplicated as Arc Ecosystem");
  const eco = fs.readFileSync(path.join(PUB, "ecosystem.html"), "utf8");
  for (const needle of ['<div class="page-title">🌐 Arc Ecosystem</div>', 'id="rw-root"', 'id="eco-directory">Project directory<', 'id="eco-content"', "Projects are copied from arc.io/ecosystem", '<script src="/ecosystem-adoption.js" defer></script>']) assert.ok(eco.includes(needle), needle);
  assert.match(fs.readFileSync(path.join(__dirname, "../src/dashboard/server.js"), "utf8"), /app\.get\("\/ecosystem", \(req, res\) => \{/, "the route the menu points at exists");
  // when the repository history is available: the page (apart from the removed floating chat button), its script and its data match the base branch
  const git = (args) => spawnSync("git", args, { cwd: path.join(__dirname, ".."), encoding: "utf8" });
  if (git(["rev-parse", "--verify", "origin/main"]).status !== 0) return;
  const files = ["public/ecosystem-adoption.js", "data/ecosystem.json", "data/real-world-adoption.json"];
  assert.equal(git(["diff", "--quiet", "origin/main", "--", ...files]).status, 0, "the Ecosystem script and its data are unchanged");
  const BTN = ["tg", "btn"].join("-"), base = git(["show", "origin/main:public/ecosystem.html"]).stdout.replace(new RegExp(`<a class="${BTN}"[\\s\\S]*?</a>\\n?`), "").replace(new RegExp(`^\\.${BTN}[^\\n]*\\n`, "gm"), "");
  assert.equal(fs.readFileSync(path.join(PUB, "ecosystem.html"), "utf8"), base, "the Ecosystem page differs from the base only by the removed floating chat button");
});
