"use strict";
// Process-wide handle to the V2 runtime so the dashboard server can reach the same store the scanner uses.

let runtime = null;
module.exports = {
  setRuntime(r) { runtime = r; },
  getRuntime() { return runtime; },
};
