"use strict";
// Wallet Activity Score (spec section 13). It measures OBSERVED STABLECOIN TRANSFER ACTIVITY only.
// It is not a measure of profitability, trading skill, insider knowledge or intent.
// Methodology (also published in docs/METHODOLOGY.md):
//   score = 0.40 * volume + 0.25 * frequency + 0.20 * recency + 0.15 * breadth       (each component 0..1)
//   volume    = max over assets of min(1, log10(1 + units) / 9)       USDC and EURC are never added together
//   frequency = min(1, log10(1 + indexed transfer count) / 4)
//   recency   = 1 if active in the last 24h, 0.6 within 7 days, 0.3 within 30 days, 0.1 otherwise, 0 if unknown
//   breadth   = min(1, log10(1 + unique counterparties in the retained window) / 3)

const { formatUnits, ASSET_DECIMALS } = require("./amounts");

const WEIGHTS = Object.freeze({ volume: 0.4, frequency: 0.25, recency: 0.2, breadth: 0.15 });
const METHODOLOGY = "Observed transfer activity only (volume, frequency, recency, counterparty breadth). Not profitability, trading skill or insider knowledge.";

function unitsApprox(raw, asset) { return Number(formatUnits(raw, ASSET_DECIMALS[asset], 6)); }
const clamp01 = (x) => Math.max(0, Math.min(1, x));

function walletActivityScore({ perAsset, uniqueCounterparties, lastTs, nowSec }) {
  let volume = 0, count = 0;
  for (const [asset, s] of Object.entries(perAsset)) {
    const units = unitsApprox((BigInt(s.inRaw) + BigInt(s.outRaw)).toString(), asset);
    volume = Math.max(volume, clamp01(Math.log10(1 + units) / 9));
    count += s.inCount + s.outCount;
  }
  const frequency = clamp01(Math.log10(1 + count) / 4);
  let recency = 0;
  if (lastTs) { const age = nowSec - lastTs; recency = age <= 86400 ? 1 : age <= 7 * 86400 ? 0.6 : age <= 30 * 86400 ? 0.3 : 0.1; }
  const breadth = clamp01(Math.log10(1 + (uniqueCounterparties || 0)) / 3);
  const score = WEIGHTS.volume * volume + WEIGHTS.frequency * frequency + WEIGHTS.recency * recency + WEIGHTS.breadth * breadth;
  const r2 = (x) => Math.round(x * 100) / 100;
  return { score: r2(score), components: { volume: r2(volume), frequency: r2(frequency), recency: r2(recency), breadth: r2(breadth) }, weights: WEIGHTS, methodology: METHODOLOGY };
}

module.exports = { walletActivityScore, WEIGHTS, METHODOLOGY };
