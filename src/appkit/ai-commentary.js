"use strict";
// The model (Groq) is asked for whale commentary only for very large transfers. A smaller transfer keeps everything it had
// (its whale feed row and, from 500000, its intel.json record with a plain one-line note) but no request is made for it.
// One constant shared by the legacy scanner and the V2 intel writer, so the two paths cannot drift apart.

const AI_COMMENTARY_MIN_UNITS = 10000000; // USDC or EURC, in token units (the same unit rule as the 500000 intel threshold)

const needsModelNote = (amountUnits) => Number.isFinite(amountUnits) && amountUnits >= AI_COMMENTARY_MIN_UNITS;

module.exports = { AI_COMMENTARY_MIN_UNITS, needsModelNote };
