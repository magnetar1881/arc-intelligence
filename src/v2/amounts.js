"use strict";
// Exact amount handling. Raw amounts are decimal strings, arithmetic uses BigInt.
// Floating point is never used as the authoritative representation of an amount.

const ASSET_DECIMALS = Object.freeze({ USDC: 18, EURC: 6 }); // canonical aggregate scale per asset

function pow10(n) { return 10n ** BigInt(n); }

// Rescale a raw amount from the emitter's decimals to the canonical asset scale (exact, no rounding).
function toAssetRaw(raw, emitterDecimals, asset) {
  const target = ASSET_DECIMALS[asset];
  if (target === undefined) throw new Error(`unknown asset ${asset}`);
  const v = BigInt(raw);
  if (emitterDecimals === target) return v;
  if (emitterDecimals < target) return v * pow10(target - emitterDecimals);
  // never expected (emitters never exceed the asset scale); refuse instead of silently truncating
  throw new Error("emitter decimals exceed asset scale");
}

// Exact decimal string for display, e.g. (1500000n, 6) -> "1.5"
function formatUnits(raw, decimals, maxFraction = decimals) {
  let v = BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = pow10(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, "0");
  if (maxFraction < decimals) frac = frac.slice(0, maxFraction);
  frac = frac.replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

function thresholdRaw(asset, units) {
  return BigInt(units) * pow10(ASSET_DECIMALS[asset]);
}

function addRaw(a, b) { return (BigInt(a) + BigInt(b)).toString(); }

module.exports = { ASSET_DECIMALS, toAssetRaw, formatUnits, thresholdRaw, addRaw, pow10 };
