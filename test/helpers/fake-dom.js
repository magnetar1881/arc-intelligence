"use strict";
// Minimal DOM for running Lensora's real page scripts in Node (no jsdom dependency).
// Elements declared with id="..." in the page HTML are created up front; everything else is built by the scripts.

const fs = require("fs");
const path = require("path");
const vm = require("vm");

class Node_ {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this.handlers = {}; this._text = ""; this.value = ""; this.checked = false; this.hidden = false; this.style = {}; this.className = ""; }
  appendChild(c) { this.children.push(c); return c; }
  insertBefore(c, ref) { const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(t, fn) { (this.handlers[t] = this.handlers[t] || []).push(fn); }
  get firstChild() { return this.children[0] || null; }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => (c.isText ? c.data : c.textContent)).join(""); }
  fire(type, ev = {}) { for (const fn of this.handlers[type] || []) fn({ preventDefault() {}, ...ev }); }
}
class Text { constructor(d) { this.data = String(d); this.isText = true; } }

function walk(n, fn) { if (n.isText) return; fn(n); n.children.forEach((c) => walk(c, fn)); }

function makePage(htmlFile, { origin, search = "", storage = {}, fetchImpl = fetch } = {}) {
  const html = fs.readFileSync(path.join(__dirname, "../../public", htmlFile), "utf8");
  const ids = {};
  for (const m of html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g)) ids[m[2]] = new Node_(m[1]);
  // default values declared in the markup
  for (const m of html.matchAll(/<input[^>]*id="([^"]+)"[^>]*value="([^"]*)"/g)) if (ids[m[1]]) ids[m[1]].value = m[2];
  const body = new Node_("body"); const docHandlers = {};
  const store = { ...storage };
  const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
  const document = { body, hidden: false, createElement: (t) => new Node_(t), createTextNode: (d) => new Text(d), getElementById: (id) => ids[id] || null, addEventListener: (t, fn) => { (docHandlers[t] = docHandlers[t] || []).push(fn); }, title: "" };
  const fetchShim = (u, init) => fetchImpl(String(u).startsWith("/") ? origin + u : u, init);
  const ctx = vm.createContext({ document, localStorage, location: { search }, navigator: { doNotTrack: "1" }, fetch: fetchShim, URLSearchParams, AbortController, crypto: require("crypto").webcrypto, Uint8Array, JSON, Date, Math, Number, String, Object, Array, Promise, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console, encodeURIComponent });
  ctx.window = ctx;
  const run = (code, name) => vm.runInContext(code, ctx, { filename: name });
  run(fs.readFileSync(path.join(__dirname, "../../public/v2.js"), "utf8"), "v2.js");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((c) => !c.includes("ld+json"));
  for (const code of scripts) run(code, htmlFile);
  return { ids, body, store, ctx, localStorage, html, texts: () => body.textContent + Object.values(ids).map((n) => n.textContent).join(" "), all: (fn) => { const out = []; for (const n of [body, ...Object.values(ids)]) walk(n, (x) => fn(x) && out.push(x)); return out; } };
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
module.exports = { makePage, settle, Node_ };
