"use strict";
// scripts/v2-registry-seed.js rebuilds src/v2/registry/official-arc.json from the official documentation pages.
// Entries that did not come from those pages (provisional, unverified, supplied by a project team) must survive a regeneration.
function preserveUnverified(generated, existing) {
  const ids = new Set(generated.map((p) => p.id));
  const kept = (existing && Array.isArray(existing.protocols) ? existing.protocols : []).filter((p) => p && p.verificationStatus === "unverified" && !ids.has(p.id));
  return { protocols: [...generated, ...kept], preserved: kept.map((p) => p.id) };
}
module.exports = { preserveUnverified };
