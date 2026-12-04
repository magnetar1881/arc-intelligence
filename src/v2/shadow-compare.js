"use strict";
// Shadow versus legacy comparison at the level of (transaction, wallet side, asset, exact amount). Read-only on both databases.
const { Db } = require("./sqlite");
const { formatUnits } = require("./amounts");

const fmt = (ts) => new Date(ts * 1000).toISOString().slice(0, 19).replace("T", " ");
const DEC = { USDC: 18, EURC: 6 };

async function compareShadowToLegacy({ shadowStore, legacyDbPath, windowStartTs, windowEndTs, marginSec = 120 }) {
  const legacy = await Db.open(legacyDbPath, { readonly: true });
  try {
    const lrows = await legacy.all(
      "SELECT txHash, wallet, token, amount, type FROM whales WHERE type IN ('WHALE_OUT','WHALE_IN') AND timestamp >= ? AND timestamp <= ?",
      [fmt(windowStartTs - marginSec), fmt(windowEndTs + marginSec)]);
    const srows = await shadowStore.db.all(
      "SELECT tx_hash, log_index, from_addr, to_addr, asset, asset_raw FROM v2_whales WHERE kind = 'TRANSFER' AND block_timestamp >= ? AND block_timestamp <= ?",
      [windowStartTs, windowEndTs]);
    // adaptive side rows: one OUT row for the sender and one IN row for the recipient, exactly like the legacy feed
    const sides = new Map();
    for (const r of srows) {
      for (const [wallet, type] of [[r.from_addr, "WHALE_OUT"], [r.to_addr, "WHALE_IN"]]) {
        const k = `${r.tx_hash}|${wallet}|${type}`;
        if (!sides.has(k)) sides.set(k, []);
        sides.get(k).push({ asset: r.asset, units: formatUnits(r.asset_raw, DEC[r.asset]) });
      }
    }
    const rep = { legacySides: lrows.length, adaptiveSides: sides.size, matchedSides: 0, exactAmountMatches: 0, toleranceAmountMatches: 0,
      amountMismatches: 0, assetMismatches: 0, ambiguousMultiEventSides: 0, missingInAdaptive: 0, missingSample: [], mismatchSample: [] };
    const seen = new Set();
    for (const l of lrows) {
      const k = `${l.txHash.toLowerCase()}|${String(l.wallet).toLowerCase()}|${l.type}`;
      const cand = sides.get(k);
      if (!cand) { rep.missingInAdaptive += 1; if (rep.missingSample.length < 5) rep.missingSample.push(k); continue; }
      seen.add(k); rep.matchedSides += 1;
      if (cand.length > 1) { rep.ambiguousMultiEventSides += 1; continue; } // legacy keeps one row per (tx, wallet): not comparable one to one
      const c = cand[0];
      if (c.asset !== l.token) { rep.assetMismatches += 1; if (rep.mismatchSample.length < 5) rep.mismatchSample.push({ k, legacy: l.token, adaptive: c.asset }); continue; }
      const exact = Number(c.units) === Number(l.amount);
      const close = Math.abs(Number(c.units) - Number(l.amount)) <= Math.abs(Number(c.units)) * 1e-9;
      if (exact) rep.exactAmountMatches += 1; else if (close) rep.toleranceAmountMatches += 1;
      else { rep.amountMismatches += 1; if (rep.mismatchSample.length < 5) rep.mismatchSample.push({ k, legacy: l.amount, adaptive: c.units }); }
    }
    rep.onlyInAdaptive = [...sides.keys()].filter((k) => !seen.has(k)).length;
    rep.window = { start: fmt(windowStartTs), end: fmt(windowEndTs), marginSec };
    rep.note = "Compared per transaction, wallet side (OUT = sender, IN = recipient) and asset. Legacy samples one block in 15 and applies a sender cooldown, so adaptive-only sides are expected; missingInAdaptive should be 0.";
    // names kept from the first version of this report
    rep.legacyTransactions = new Set(lrows.map((r) => r.txHash.toLowerCase())).size; rep.matched = rep.matchedSides; rep.onlyInAdaptive = rep.onlyInAdaptive;
    rep.directionMismatches = 0; // a side that matches by (tx, wallet, type) cannot disagree on direction by construction
    return rep;
  } finally { await legacy.close(); }
}

module.exports = { compareShadowToLegacy };
