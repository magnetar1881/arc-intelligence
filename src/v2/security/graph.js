"use strict";
// Bounded fund-movement tracing (spec sections 16, 18). Configurable limits, no unrestricted recursion.
// It follows ONLY ordinary retained Arc transfers outward from a start address. It records inferred
// downstream exposure, never ownership, intent or maliciousness of the addresses it reaches.
// Traversal stops at verified bridge and privacy-related contracts and records where visibility ends.

const { ASSET_DECIMALS, formatUnits } = require("../amounts");

const DEFAULT_BOUNDS = Object.freeze({ maxHops: 2, maxNodes: 40, maxEdgesPerNode: 15, maxHopsHardCap: 4, maxNodesHardCap: 200 });
const ZERO = "0x0000000000000000000000000000000000000000";

// boundaryOf(address) -> { label, category, sourceUrl } | null   (bridge / privacy classification of a registered contract)
async function traceExposure(store, start, { fromBlock = 0, maxHops, maxNodes, maxEdgesPerNode, boundaryOf = () => null, excludeAddresses = [] } = {}) {
  const hops = Math.min(maxHops ?? DEFAULT_BOUNDS.maxHops, DEFAULT_BOUNDS.maxHopsHardCap);
  const nodesCap = Math.min(maxNodes ?? DEFAULT_BOUNDS.maxNodes, DEFAULT_BOUNDS.maxNodesHardCap);
  const perNode = Math.min(maxEdgesPerNode ?? DEFAULT_BOUNDS.maxEdgesPerNode, 50);
  const visited = new Set([start, ZERO, ...excludeAddresses]);
  const edges = [], boundaries = [];
  let frontier = [start], truncated = false;

  for (let hop = 1; hop <= hops && frontier.length; hop++) {
    const next = [];
    for (const node of frontier) {
      const rows = await store.db.all(
        `SELECT tx_hash, log_index, block_number, to_addr, asset, raw_amount, decimals FROM v2_transfers
         WHERE from_addr = ? AND kind = 'TRANSFER' AND block_number >= ? ORDER BY block_number LIMIT ?`, [node, fromBlock, perNode + 1]);
      if (rows.length > perNode) truncated = true;
      for (const r of rows.slice(0, perNode)) {
        const asset = r.asset;
        const units = r.asset === "USDC" && r.decimals === 6 ? BigInt(r.raw_amount) * 10n ** 12n : BigInt(r.raw_amount);
        edges.push({ hop, from: node, to: r.to_addr, txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, asset, amount: formatUnits(units.toString(), ASSET_DECIMALS[asset]) });
        const boundary = boundaryOf(r.to_addr);
        if (boundary) { boundaries.push({ address: r.to_addr, label: boundary.label, category: boundary.category, sourceUrl: boundary.sourceUrl || null, txHash: r.tx_hash, hop, visibility: "Arc-side transfer is visible; the onward route or destination is not known from this data." }); visited.add(r.to_addr); continue; }
        if (visited.has(r.to_addr)) continue;
        if (visited.size >= nodesCap) { truncated = true; continue; }
        visited.add(r.to_addr); next.push(r.to_addr);
      }
    }
    frontier = next;
  }
  if (frontier.length) truncated = true; // hop limit reached while nodes remained
  return { start, edges, nodesVisited: visited.size - 1 - excludeAddresses.length, truncated, boundaries, bounds: { maxHops: hops, maxNodes: nodesCap, maxEdgesPerNode: perNode },
    interpretation: "Inferred downstream exposure from retained Arc transfers. It does not identify owners, intent or malicious behavior of the addresses reached." };
}

module.exports = { traceExposure, DEFAULT_BOUNDS };
