"use strict";
// Pure analysis of `npm audit --json` and `npm ls --all --json` output (review finding R11). No network, no file writes.

const SEV = { critical: 0, high: 1, moderate: 2, low: 3, info: 4 };

// name -> Set(versions) and name -> Set(root dependency names that reach it) and one example path per package.
function indexTree(tree) {
  const versions = new Map(), roots = new Map(), paths = new Map();
  const walk = (node, trail, root) => {
    for (const [name, child] of Object.entries(node.dependencies || {})) {
      const here = [...trail, `${name}@${child.version || "?"}`];
      const r = root || name;
      if (!versions.has(name)) versions.set(name, new Set());
      if (child.version) versions.get(name).add(child.version);
      if (!roots.has(name)) roots.set(name, new Set());
      roots.get(name).add(r);
      if (!paths.has(name) || paths.get(name).length > here.length) paths.set(name, here); // the shortest path
      if (here.length < 12) walk(child, here, r);                                            // bounded: the tree can be deep
    }
  };
  walk(tree, [], null);
  return { versions, roots, paths };
}

function fixKind(f) {
  if (f === false || f === undefined) return "none";
  if (f === true) return "non-breaking";
  return f.isSemVerMajor ? `major (${f.name}@${f.version})` : `non-breaking (${f.name}@${f.version})`;
}

function analyse(all, prod, tree, { transactionRelated }) {
  const idx = indexTree(tree);
  const prodNames = new Set(Object.keys(prod.vulnerabilities || {}));
  const out = [];
  for (const [name, v] of Object.entries(all.vulnerabilities || {})) {
    const advisories = v.via.filter((x) => typeof x === "object").map((x) => ({ id: x.url.split("/").pop(), title: x.title, severity: x.severity, range: x.range }));
    const roots = [...(idx.roots.get(name) || [])].sort();
    out.push({
      name, severity: v.severity, installed: [...(idx.versions.get(name) || [])].sort(), scope: prodNames.has(name) ? "production" : "development only",
      direct: Boolean(v.isDirect), path: (idx.paths.get(name) || [name]).join(" > "), reachedFrom: roots, advisories,
      throughPackages: v.via.filter((x) => typeof x === "string"), fix: fixKind(v.fixAvailable),
      transactionRelated: transactionRelated(name, roots),
    });
  }
  out.sort((a, b) => SEV[a.severity] - SEV[b.severity] || a.name.localeCompare(b.name));
  return out;
}

// Which vulnerable packages exist ONLY because of one direct dependency (so removing or replacing it would remove them).
function exclusiveTo(rows, root) { return rows.filter((r) => r.reachedFrom.length === 1 && r.reachedFrom[0] === root); }

function counts(rows) { const c = { critical: 0, high: 0, moderate: 0, low: 0 }; for (const r of rows) if (c[r.severity] !== undefined) c[r.severity] += 1; c.total = rows.length; return c; }

module.exports = { analyse, exclusiveTo, counts, indexTree, fixKind, SEV };
