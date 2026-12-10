"use strict";
// Safety checks for scripts/v2-registry-seed.js. They run before anything is written, in --check mode as well.

// A generated protocol with no addresses means a page layout change broke the parser, not that the protocol has no contracts.
function assertGeneratedNotEmpty(protocols) {
  const empty = protocols.filter((p) => !p.addresses || p.addresses.length === 0).map((p) => p.id);
  if (empty.length) {
    throw new Error(`refusing to continue: parsing produced zero addresses for ${empty.join(", ")}. The official page layout probably changed. The existing registry file was not modified.`);
  }
}

// A parser that silently drops rows is as dangerous as one that finds none: compare with the count the page itself states.
function assertAdapterCountMatches(parsed, declared) {
  if (declared != null && parsed !== declared) {
    throw new Error(`refusing to continue: parsed ${parsed} Peach adapters but the page declares ${declared}. The parser is dropping or inventing rows. The existing registry file was not modified.`);
  }
}

// Informational: how the registry file would change for the protocols this script generates. Nothing is blocked here.
function describeDrift(generated, existing) {
  const lines = [];
  const old = new Map(((existing && existing.protocols) || []).map((p) => [p.id, new Set(p.addresses.map((a) => a.address))]));
  for (const p of generated) {
    if (!old.has(p.id)) continue;
    const now = new Set(p.addresses.map((a) => a.address));
    const removed = [...old.get(p.id)].filter((a) => !now.has(a)), added = [...now].filter((a) => !old.get(p.id).has(a));
    if (removed.length || added.length) lines.push(`DRIFT ${p.id}: writing would drop ${removed.length} registered address(es) the page no longer yields${removed.length ? ` (${removed.map((a) => a.slice(0, 10)).join(", ")})` : ""} and add ${added.length}`);
  }
  return lines;
}

// A generated protocol must not end up with FEWER addresses than the registry file already holds. The page may have dropped rows or restructured
// (as Peach did), and that is a decision for a person, not something a regeneration may apply silently. Returns [{ id, was, now }].
// allowIds are protocols whose shrink the operator explicitly accepted (--allow-shrink=<id>).
function findShrink(generated, existing, allowIds = []) {
  const old = new Map(((existing && existing.protocols) || []).map((p) => [p.id, p.addresses.length]));
  return generated.filter((p) => old.has(p.id) && p.addresses.length < old.get(p.id) && !allowIds.includes(p.id)).map((p) => ({ id: p.id, was: old.get(p.id), now: p.addresses.length }));
}

function shrinkMessage(shrinks) {
  return `refusing to write: ${shrinks.map((x) => `${x.id} would go from ${x.was} to ${x.now} registered addresses`).join("; ")}. The registry file was not modified. `
    + `If the smaller set is intended, accept it explicitly with --allow-shrink=${shrinks.map((x) => x.id).join(",")}.`;
}

module.exports = { assertGeneratedNotEmpty, assertAdapterCountMatches, describeDrift, findShrink, shrinkMessage };
