"use strict";
// The model (Groq) is asked for whale commentary only for very large transfers. A smaller transfer keeps everything it had
// (its whale feed row and, from 500000, its intel.json record with a plain one-line note) but no request is made for it.
// One constant shared by the legacy scanner and the V2 intel writer, so the two paths cannot drift apart.

const AI_COMMENTARY_MIN_UNITS = 10000000; // USDC or EURC, in token units (the same unit rule as the 500000 intel threshold)

// Exact: the raw integer amount and its decimals (18 for native USDC, 6 for ERC-20 USDC and EURC), never a floating point number.
// 10,000,000 minus one smallest unit is below the threshold at every scale; a float would round the 18-decimal case up to 10,000,000.
const needsModelNote = (rawValue, decimals) => {
  try { return BigInt(rawValue) >= BigInt(AI_COMMENTARY_MIN_UNITS) * 10n ** BigInt(decimals); } catch (_) { return false; }
};

module.exports = { AI_COMMENTARY_MIN_UNITS, needsModelNote };
