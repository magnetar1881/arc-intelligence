/* Lensora V2 shared client helpers. API data is only ever rendered as text nodes, never parsed as markup. */
(function () {
  "use strict";
  var NAV = [["Overview", "/"], ["Whale Radar", "/whale-radar"], ["Capital Flows", "/capital-flows"], ["Wallet Intelligence", "/wallet-intelligence"], ["Protocols", "/protocols"], ["Real-World Adoption", "/ecosystem"], ["Sentinel", "/sentinel"], ["Watch", "/watch"], ["Developer API", "/developers"]];
  var TOOLS = [["Swap", "/swap"], ["Bridge", "/bridge"], ["Send", "/send"], ["Daily", "/daily"]];

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "class") n.className = attrs[k];
      else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), attrs[k]);
      else n.setAttribute(k, attrs[k]);
    });
    [].concat(kids || []).forEach(function (c) { if (c != null) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }

  // Exact decimal strings are grouped without floating point.
  function fmtAmt(s) {
    if (s == null) return "-";
    var p = String(s).split("."); var w = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return p[1] ? w + "." + p[1].slice(0, 6) : w;
  }
  function fmtTime(iso) { return iso ? new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "unknown time"; }
  function short(a) { return a ? a.slice(0, 6) + "…" + a.slice(-4) : ""; }
  function link(href, text) { return el("a", { href: href, target: "_blank", rel: "noopener noreferrer", text: text }); }
  function explorerTx(h) { return "https://explorer.arc.io/tx/" + h; }
  function explorerAddr(a) { return "https://explorer.arc.io/address/" + a; }

  function api(path, opts) {
    var ctl = new AbortController(); var t = setTimeout(function () { ctl.abort(); }, 15000);
    return fetch("/api/v2" + path, Object.assign({ signal: ctl.signal }, opts || {})).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (b) { return { ok: r.ok, status: r.status, body: b }; });
    }).catch(function () { return { ok: false, status: 0, body: null }; }).finally(function () { clearTimeout(t); });
  }

  function state(box, kind, msg) { box.textContent = ""; box.appendChild(el("div", { class: "state" + (kind === "error" ? " error" : ""), role: kind === "error" ? "alert" : "status", text: msg })); }
  function errText(r) { return r.body && r.body.error ? r.body.error.message : "The data service is not reachable right now."; }

  function header(active) {
    var nav = el("nav", { class: "l-nav", "aria-label": "Primary" }, NAV.map(function (n) { var a = el("a", { href: n[1], text: n[0] }); if (n[1] === active) a.setAttribute("aria-current", "page"); return a; }));
    var tools = el("div", { class: "l-tools" }, [el("span", { text: "Tools:" })].concat(TOOLS.map(function (t) { return el("a", { href: t[1], text: t[0] }); })));
    document.body.insertBefore(el("header", { class: "l-head" }, [el("a", { class: "l-logo", href: "/" }, [el("div", { class: "l-dot" }), "Lensora"]), nav, tools]), document.body.firstChild);
  }
  function footer() {
    document.body.appendChild(el("footer", { class: "l-foot" }, [el("a", { href: "/methodology", text: "Methodology and coverage" }), el("a", { href: "/developers", text: "Developer API" }), el("a", { href: "/api/v2/openapi.json", text: "OpenAPI" }), el("span", { text: "Lensora observes USDC and EURC on Arc mainnet. Not financial advice. No custody." })]));
  }

  // Coverage and freshness strip. Never claims more than the coverage endpoint states.
  function banner(box) {
    api("/coverage").then(function (r) {
      box.textContent = "";
      if (!r.ok || !r.body) { box.appendChild(el("span", { class: "pill unavailable", text: "unavailable" })); box.appendChild(el("span", { text: errText(r) })); return; }
      var d = r.body.data;
      box.appendChild(el("span", { class: "pill " + d.state, text: String(d.state).replace("_", " ") }));
      if (d.reason) box.appendChild(el("span", { text: d.reason }));
      if (d.coverageStartBlock != null) box.appendChild(el("span", { text: "Indexed from block " + fmtAmt(String(d.coverageStartBlock)) + ", lag " + (d.lagBlocks == null ? "unknown" : d.lagBlocks + " blocks") }));
      if (d.freshness && d.freshness.lastIndexedAt) box.appendChild(el("span", { text: "Last indexed " + fmtTime(d.freshness.lastIndexedAt) }));
      if (d.openGaps) box.appendChild(el("span", { class: "pill degraded", text: d.openGaps + " open gap(s)" }));
      if (d.state === "stale" || d.state === "unavailable") box.appendChild(el("strong", { text: "Data may be out of date." }));
      box.appendChild(el("a", { href: "/methodology", text: "What is covered?" }));
    });
  }

  // Anonymous, aggregate usage ping. Random browser token, allow-listed feature name, nothing else. Honors Do Not Track.
  function ping(feature) {
    try {
      if (navigator.doNotTrack === "1") return;
      var sid = localStorage.getItem("lensora_sid");
      if (!sid) { var b = new Uint8Array(16); crypto.getRandomValues(b); sid = Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("") + "z"; localStorage.setItem("lensora_sid", sid); }
      fetch("/api/v2/usage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid: sid, feature: feature }), keepalive: true }).catch(function () {});
    } catch (_) { /* analytics must never break a page */ }
  }

  function page(active, feature) { header(active); footer(); if (feature) ping(feature); }

  window.L = { el: el, fmtAmt: fmtAmt, fmtTime: fmtTime, short: short, link: link, explorerTx: explorerTx, explorerAddr: explorerAddr, api: api, state: state, errText: errText, banner: banner, ping: ping, page: page };
})();
