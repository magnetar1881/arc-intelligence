/* Real-World Adoption, Payment Infrastructure Map and On-chain Activity for the Ecosystem page.
   All text from the data file or the API is written with textContent; links are https only.
   Adding a project means adding an entry to data/real-world-adoption.json: no change to this file. */
(function () {
  "use strict";
  var root = document.getElementById("rw-root");
  if (!root) return;

  // ---------- helpers
  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "text") n.textContent = attrs[k]; else if (k === "class") n.className = attrs[k]; else n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }
  function safeHref(u) { return typeof u === "string" && /^https:\/\//.test(u) ? u : null; }
  function link(url, label) { var h = safeHref(url); return h ? el("a", { href: h, target: "_blank", rel: "noopener noreferrer", text: label }) : el("span", { text: label }); }
  function group(s) { s = String(s); var m = s.match(/^(-?)(\d+)(\.\d+)?$/); return m ? m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (m[3] || "") : s; }
  function fetchJson(url) {
    return fetch(url).then(function (r) { return r.json().then(function (b) { return { ok: r.ok, status: r.status, body: b }; }, function () { return { ok: false, status: r.status, body: null }; }); })
      .catch(function () { return { ok: false, status: 0, body: null }; });
  }
  function tag(kind, label, title) { return el("span", { class: "rw-tag rw-" + kind, text: label, title: title || "" }); }
  function sourceLinks(data, ids) {
    var out = el("div", { class: "rw-src" }, [el("span", { text: "Sources: " })]); var any = false;
    (ids || []).forEach(function (id) { var s = data.sources && data.sources[id]; if (!s) return; if (any) out.appendChild(document.createTextNode(" · ")); out.appendChild(link(s.url, s.label)); any = true; });
    if (!any) out.appendChild(el("span", { text: "none (illustrative)" }));
    return out;
  }
  function section(id, num, title, lead) {
    return el("section", { class: "rw-section", id: id }, [el("div", { class: "section-title" }, [el("span", { class: "rw-num", text: String(num) }), title]), el("p", { class: "rw-lead", text: lead })]);
  }

  // ---------- 1. Real-World Adoption
  function renderAdoption(data, ui) {
    var sec = section("rw-adoption", 1, "Real-World Adoption", "Payment and cash-access companies connected to Arc's stablecoin infrastructure, with only what official sources document. " + data.note);
    var legend = el("div", { class: "rw-legend" });
    Object.keys(data.statusKinds).forEach(function (k) { legend.appendChild(el("span", { class: "rw-legend-item" }, [tag(k, data.statusKinds[k].label), " " + data.statusKinds[k].help])); });
    sec.appendChild(legend);
    var chips = el("div", { class: "rw-chips" }), list = el("div", { class: "rw-cards" }), active = "all";
    function count(cid) { return data.projects.filter(function (p) { return p.categories.indexOf(cid) >= 0; }).length; }
    function draw() {
      chips.textContent = ""; list.textContent = "";
      var all = el("button", { class: "rw-chip" + (active === "all" ? " on" : ""), type: "button", text: "All (" + data.projects.length + ")" });
      all.addEventListener("click", function () { active = "all"; draw(); }); chips.appendChild(all);
      data.categories.forEach(function (c) {
        var n = count(c.id), b = el("button", { class: "rw-chip" + (active === c.id ? " on" : ""), type: "button", text: c.label + " (" + n + ")", title: n ? "" : "No documented entries yet" });
        if (!n) b.setAttribute("disabled", "disabled"); else b.addEventListener("click", function () { active = c.id; draw(); });
        chips.appendChild(b);
      });
      data.projects.filter(function (p) { return active === "all" || p.categories.indexOf(active) >= 0; }).forEach(function (p) { list.appendChild(projectCard(data, p, ui)); });
    }
    draw(); sec.appendChild(chips); sec.appendChild(list);
    return sec;
  }
  function projectCard(data, p, ui) {
    var cats = el("div", { class: "rw-cats" });
    p.categories.forEach(function (cid) { var c = data.categories.filter(function (x) { return x.id === cid; })[0]; cats.appendChild(el("span", { class: "rw-cat", text: c ? c.label : cid })); });
    var card = el("article", { class: "rw-card", id: "rw-project-" + p.id }, [el("h3", { text: p.name }), cats, el("p", { class: "rw-summary", text: p.summary })]);
    card.appendChild(el("div", { class: "rw-sub", text: "Relationship to Arc" }));
    p.arcRelationships.forEach(function (r) {
      card.appendChild(el("div", { class: "rw-rel" }, [tag(r.status, data.statusKinds[r.status].label, data.statusKinds[r.status].help), el("strong", { text: " " + r.label }), el("p", { text: r.statement }),
        r.caveat ? el("p", { class: "rw-caveat", text: "Note: " + r.caveat }) : null, sourceLinks(data, r.sourceIds)]));
    });
    if (p.ownProduct) card.appendChild(el("div", { class: "rw-rel" }, [tag(p.ownProduct.status, data.statusKinds[p.ownProduct.status].label), el("strong", { text: " " + p.ownProduct.heading }),
      el("ul", {}, p.ownProduct.points.map(function (t) { return el("li", { text: t }); })), sourceLinks(data, p.ownProduct.sourceIds)]));
    if (p.statedAim) card.appendChild(el("div", { class: "rw-rel" }, [tag(p.statedAim.status, data.statusKinds[p.statedAim.status].label), el("strong", { text: " Stated aim" }), el("p", { text: p.statedAim.statement }), sourceLinks(data, p.statedAim.sourceIds)]));
    var oc = p.onchain || {};
    card.appendChild(el("div", { class: "rw-rel rw-onchain-line", "data-project": p.id }, [tag(oc.registryProtocolId ? "confirmed" : "not_stated", oc.registryProtocolId ? "Registry-linked" : "Not yet attributable"), el("strong", { text: " Onchain activity" }),
      el("p", { text: oc.registryProtocolId ? "Linked to a verified registry entry; see section 3." : (oc.reason || "") })]));
    var actions = el("div", { class: "rw-actions" }, [link(p.website, "Website"), " · ", link(p.docs, "Official reference")]);
    var show = el("button", { class: "rw-btn", type: "button", text: "Show on map" }); show.addEventListener("click", function () { ui.focusNodes(p.mapNodes || []); }); actions.appendChild(document.createTextNode(" · ")); actions.appendChild(show);
    card.appendChild(actions);
    return card;
  }

  // ---------- 2. Payment Infrastructure Map
  function renderMap(data, ui) {
    var m = data.map, shown = {}, selected = null, focus = {}, nodeEls = {};
    var sec = section("rw-map", 2, "Payment Infrastructure Map", "How stablecoin payment infrastructure connects, layer by layer. Line styles separate what is verified, officially announced, or only illustrative. A line is a live onchain connection only where it says Verified live.");
    var kinds = el("div", { class: "rw-legend" });
    Object.keys(data.edgeKinds).forEach(function (k) {
      shown[k] = true;
      var b = el("button", { class: "rw-kind on", type: "button", "aria-pressed": "true", title: data.edgeKinds[k].help }, [el("span", { class: "rw-line rw-line-" + k }), " " + data.edgeKinds[k].label + ": " + data.edgeKinds[k].help]);
      b.addEventListener("click", function () { shown[k] = !shown[k]; b.className = "rw-kind" + (shown[k] ? " on" : ""); b.setAttribute("aria-pressed", String(shown[k])); refresh(); });
      kinds.appendChild(b);
    });
    var box = el("div", { class: "rw-map" }), svg = null;
    if (typeof document.createElementNS === "function") { svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); svg.setAttribute("class", "rw-svg"); svg.setAttribute("aria-hidden", "true"); box.appendChild(svg); }
    m.layers.forEach(function (l) {
      var row = el("div", { class: "rw-layer" }, [el("div", { class: "rw-layer-label", text: l.label })]), nodes = el("div", { class: "rw-nodes" });
      m.nodes.filter(function (n) { return n.layer === l.id; }).forEach(function (n) {
        var b = el("button", { class: "rw-node", type: "button", "data-node": n.id, "aria-pressed": "false", text: n.label });
        b.addEventListener("click", function () { selected = selected === n.id ? null : n.id; refresh(); }); nodeEls[n.id] = b; nodes.appendChild(b);
      });
      row.appendChild(nodes); box.appendChild(row);
    });
    var detail = el("div", { class: "rw-detail" }), listBox = el("details", { class: "rw-edge-list" });
    function related(id) { return m.edges.filter(function (e) { return e.from === id || e.to === id; }); }
    function nodeLabel(id) { var n = m.nodes.filter(function (x) { return x.id === id; })[0]; return n ? n.label : id; }
    function cardStatus(e) { // the same relationship on the project card, so the two views can be compared
      var c = e.card, p = c && data.projects.filter(function (x) { return x.id === c.project; })[0], r = p && p.arcRelationships.filter(function (x) { return x.id === c.relationship; })[0];
      return r ? "On " + p.name + "'s card: " + data.statusKinds[r.status].label + " (" + r.label + "). On the map: " + data.edgeKinds[e.status].label + "." : null;
    }
    function edgeItem(e) {
      return el("li", {}, [tag(e.status === "verified_live" ? "confirmed" : e.status === "announced" ? "announced" : "conceptual", data.edgeKinds[e.status].label, data.edgeKinds[e.status].help),
        el("strong", { text: " " + nodeLabel(e.from) + " → " + nodeLabel(e.to) + ": " + e.label }), e.note ? el("div", { class: "rw-caveat", text: e.note }) : null,
        cardStatus(e) ? el("div", { class: "rw-caveat rw-cardstatus", text: cardStatus(e) }) : null, sourceLinks(data, e.sourceIds)]);
    }
    function refresh() {
      Object.keys(nodeEls).forEach(function (id) {
        var rel = selected && (id === selected || related(selected).some(function (e) { return (e.from === id || e.to === id) && shown[e.status]; }));
        nodeEls[id].className = "rw-node" + (id === selected ? " on" : "") + (focus[id] ? " focus" : "") + (selected && !rel ? " dim" : "");
        nodeEls[id].setAttribute("aria-pressed", String(id === selected));
      });
      detail.textContent = "";
      if (!selected) detail.appendChild(el("p", { class: "rw-hint", text: "Select a node to see what it is and how it connects. Use the legend to show or hide relationship types." }));
      else {
        var n = m.nodes.filter(function (x) { return x.id === selected; })[0], es = related(selected).filter(function (e) { return shown[e.status]; });
        detail.appendChild(el("h4", { text: n.label })); detail.appendChild(el("p", { text: n.detail }));
        detail.appendChild(es.length ? el("ul", {}, es.map(edgeItem)) : el("p", { class: "rw-hint", text: "No relationship of the shown types." }));
      }
      listBox.textContent = ""; listBox.appendChild(el("summary", { text: "All relationships (" + m.edges.length + ")" }));
      listBox.appendChild(el("ul", {}, m.edges.filter(function (e) { return shown[e.status]; }).map(edgeItem)));
      drawLines();
    }
    function drawLines() {
      if (!svg || typeof box.getBoundingClientRect !== "function") return;
      try {
        while (svg.firstChild) svg.removeChild(svg.firstChild);
        var bb = box.getBoundingClientRect(); svg.setAttribute("viewBox", "0 0 " + bb.width + " " + bb.height);
        var drawn = m.edges.filter(function (e) { return shown[e.status] && nodeEls[e.from] && nodeEls[e.to]; }), seen = {}, total = {};
        drawn.forEach(function (e) { var k = [e.from, e.to].sort().join("|"); total[k] = (total[k] || 0) + 1; });
        drawn.forEach(function (e) {
          var key = [e.from, e.to].sort().join("|"), nth = seen[key] || 0; seen[key] = nth + 1; var off = (nth - (total[key] - 1) / 2) * 26;
          var a = nodeEls[e.from].getBoundingClientRect(), b = nodeEls[e.to].getBoundingClientRect();
          var x1 = a.left + a.width / 2 - bb.left, y1 = a.top + a.height / 2 - bb.top, x2 = b.left + b.width / 2 - bb.left, y2 = b.top + b.height / 2 - bb.top;
          var d = Math.abs(y1 - y2) < 12 ? "M" + x1 + " " + y1 + " Q" + (x1 + x2) / 2 + " " + (y1 - 38 - nth * 22) + " " + x2 + " " + y2 : "M" + x1 + " " + y1 + " C" + (x1 + off) + " " + (y1 + y2) / 2 + " " + (x2 + off) + " " + (y1 + y2) / 2 + " " + x2 + " " + y2;
          var p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", d); p.setAttribute("data-edge", e.id);
          p.setAttribute("class", "rw-path rw-path-" + e.status + (selected && (e.from === selected || e.to === selected) ? " on" : "")); svg.appendChild(p);
        });
      } catch (err) { /* decoration only: the lists below carry the same information */ }
    }
    ui.focusNodes = function (ids) { focus = {}; ids.forEach(function (i) { focus[i] = true; }); selected = ids[0] || null; refresh(); if (typeof sec.scrollIntoView === "function") sec.scrollIntoView({ behavior: "smooth", block: "start" }); };
    if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("resize", drawLines);
    sec.appendChild(kinds); sec.appendChild(box); sec.appendChild(detail); sec.appendChild(listBox); refresh();
    return sec;
  }

  // ---------- 3. On-chain Activity
  function dash(v) { return v === null || v === undefined ? "—" : group(v); }
  function unavailable(out, why) {
    out.appendChild(el("div", { class: "rw-unavail" }, [tag("not_stated", "Not available"), el("p", { text: "Indexed onchain data is not available on this deployment" + (why ? " (" + why + ")" : "") + ". Nothing is shown rather than showing zeros." })]));
  }
  function table(head, rows) {
    return el("div", { class: "rw-scroll" }, [el("table", { class: "rw-table" }, [el("thead", {}, [el("tr", {}, head.map(function (h) { return el("th", { text: h }); }))]), el("tbody", {}, rows.map(function (r) { return el("tr", {}, r.map(function (c) { return el("td", {}, [typeof c === "string" ? document.createTextNode(c) : c]); })); }))])]);
  }
  function covTag(r) { // one coverage label per asset: a gap in one asset must not be hidden by the other
    var st = r ? r.status : "missing";
    return tag(st === "complete" ? "confirmed" : st === "partial" ? "announced" : "not_stated", st === "missing" ? "no indexed data" : st, r && r.coverageReason ? "Reason: " + r.coverageReason : "");
  }
  function dailyTable(rows) {
    var days = {}, order = [];
    rows.forEach(function (r) { if (!days[r.day]) { days[r.day] = {}; order.push(r.day); } days[r.day][r.asset] = r; });
    order.sort().reverse();
    return table(["UTC day", "USDC coverage", "USDC transfers", "USDC amount", "EURC coverage", "EURC transfers", "EURC amount"], order.map(function (day) {
      var u = days[day].USDC, e = days[day].EURC;
      return [day, covTag(u), dash(u && u.transfers.count), dash(u && u.transfers.volume), covTag(e), dash(e && e.transfers.count), dash(e && e.transfers.volume)];
    }));
  }
  function protocolRow(d) {
    var p = d.protocol, t = d.totals || {}, f = function (a) { var x = t[a] || { incoming: {}, outgoing: {} }; return "in " + dash(x.incoming.count) + " · " + dash(x.incoming.amount) + " / out " + dash(x.outgoing.count) + " · " + dash(x.outgoing.amount); };
    return [el("span", {}, [p.name + " ", tag(p.verificationStatus === "verified" ? "confirmed" : "unverified", p.verificationStatus === "verified" ? "Verified" : "Unverified")]), String(d.registeredAddresses ? d.registeredAddresses.length : "—"),
      d.window && d.window.complete ? "complete" : "partial", f("USDC"), f("EURC")];
  }
  function renderOnchain(data) {
    var oc = data.onchain, sec = section("rw-onchain", 3, "On-chain Activity", "Indexed USDC and EURC transfer activity on Arc from Lensora's canonical transfer pipeline. It shows what the chain did, not what any company did.");
    sec.appendChild(el("div", { class: "rw-two" }, [el("div", {}, [el("div", { class: "rw-sub", text: "What this is" }), el("ul", {}, oc.means.map(function (t) { return el("li", { text: t }); }))]),
      el("div", {}, [el("div", { class: "rw-sub", text: "What this is not" }), el("ul", {}, oc.doesNotMean.map(function (t) { return el("li", { text: t }); }))])]));
    var out = el("div", { class: "rw-out" }, [el("p", { class: "rw-hint", text: "Loading indexed data..." })]); sec.appendChild(out);
    fetchJson("/api/v2/coverage").then(function (c) {
      out.textContent = ""; var d = c.ok && c.body && c.body.data;
      if (!d || d.state === "unavailable") { unavailable(out, d && d.reason); return null; }
      out.appendChild(el("p", { class: "rw-cov" }, [tag(d.state === "healthy" ? "confirmed" : "announced", "Indexer: " + String(d.state).replace("_", " ")), " " + (d.reason || "") + (d.completeFromCoverageStart ? "" : " Coverage is not complete from its start; days are labeled below.")]));
      return fetchJson("/api/v2/flows/daily?days=" + oc.days).then(function (f) {
        out.appendChild(el("div", { class: "rw-sub", text: "Indexed transfers, last " + oc.days + " UTC days (chain-wide, not per company)" }));
        if (f.ok && Array.isArray(f.body.data)) out.appendChild(dailyTable(f.body.data)); else unavailable(out, "daily flows");
        out.appendChild(el("div", { class: "rw-sub", text: "Activity of verified registry protocols (Circle infrastructure), last " + oc.days + " days" }));
        out.appendChild(el("p", { class: "rw-hint", text: oc.protocolWhy }));
        var rows = [], note = null;
        return Promise.all(oc.protocolIds.map(function (id) { return fetchJson("/api/v2/protocols/" + encodeURIComponent(id) + "?days=" + oc.days); })).then(function (rs) {
          rs.forEach(function (r) {
            if (r.ok && r.body && r.body.data && r.body.data.activityAvailable) rows.push(protocolRow(r.body.data));
            else note = r.body && r.body.error && r.body.error.code === "feature_disabled" ? "Protocol analytics are not enabled on this deployment." : "Protocol analytics are not available for every listed protocol.";
          });
          if (rows.length) out.appendChild(table(["Protocol", "Registered addresses", "Window", "USDC (count · amount)", "EURC (count · amount)"], rows));
          if (rows.some(function (r) { return r[2] === "partial"; })) out.appendChild(el("p", { class: "rw-hint", text: "Windows marked partial may be missing indexed days: their values are lower bounds, and a zero there is not proof of no activity." }));
          if (note) out.appendChild(el("p", { class: "rw-hint", text: note }));
          out.appendChild(el("div", { class: "rw-sub", text: "Company attribution" }));
          out.appendChild(table(["Company", "Status", "Why"], data.projects.map(function (p) {
            var o = p.onchain || {}; return [p.name, tag(o.registryProtocolId ? "confirmed" : "not_stated", o.registryProtocolId ? "Registry-linked" : "Not yet attributable"), o.registryProtocolId ? "Linked to a verified registry entry." : (o.reason || "")];
          })));
        });
      });
    }).catch(function () { out.textContent = ""; unavailable(out, null); });
    return sec;
  }

  // ---------- page
  function steps() {
    return el("nav", { class: "rw-steps", "aria-label": "Real-world stablecoin intelligence" }, [["rw-adoption", "1", "Who is adopting"], ["rw-map", "2", "How it connects"], ["rw-onchain", "3", "What the chain shows"], ["eco-directory", "↓", "Project directory"]].map(function (s) {
      return el("a", { href: "#" + s[0], class: "rw-step" }, [el("span", { class: "rw-num", text: s[1] }), " " + s[2]]);
    }));
  }
  fetchJson("/api/ecosystem/adoption").then(function (r) {
    root.textContent = "";
    if (!r.ok || !r.body || !Array.isArray(r.body.projects)) { root.appendChild(el("div", { class: "empty", text: "Real-world adoption data could not be loaded. The project directory below is unaffected." })); return; }
    var ui = { focusNodes: function () {} };
    root.appendChild(steps()); root.appendChild(renderAdoption(r.body, ui)); root.appendChild(renderMap(r.body, ui)); root.appendChild(renderOnchain(r.body));
  });
})();
