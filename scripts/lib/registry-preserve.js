"use strict";
// scripts/v2-registry-seed.js rebuilds src/v2/registry/official-arc.json from the official documentation pages.
// Entries that did not come from those pages (provisional, unverified, supplied by a project team) must survive a regeneration.
// Verified entries that were checked against a project's OWN documentation or official repository, not produced from the Arc and Peach pages above.
// Without this list a regeneration would silently drop them. (AchSwap, Uniswap v4, KyberSwap, LI.FI, Synthra, UnitFlow: see each entry's docsUrl)
const PROJECT_VERIFIED_IDS = new Set(["achswap", "uniswap", "kyberswap", "lifi", "synthra", "unitflow"]);

function preserveUnverified(generated, existing) {
  const ids = new Set(generated.map((p) => p.id));
  const kept = (existing && Array.isArray(existing.protocols) ? existing.protocols : []).filter((p) => p && (p.verificationStatus === "unverified" || PROJECT_VERIFIED_IDS.has(p.id)) && !ids.has(p.id));
  return { protocols: [...generated, ...kept], preserved: kept.map((p) => p.id) };
}
module.exports = { preserveUnverified, PROJECT_VERIFIED_IDS };
