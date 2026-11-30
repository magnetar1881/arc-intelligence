"use strict";
// Plans non-overlapping historical block windows for sampling and getLogs benchmarks.
// Never scans the whole chain: the total span is bounded by `lookback`.

const { HARD_CAPS } = require("./rpc-client");

const DEFAULT_BENCH_SIZES = [10, 50, 100, 250, 500];

function planWindows({ safeHead, lookback, benchSizes = DEFAULT_BENCH_SIZES, sampleWindows = 8, windowSize = 500, maxWindows = Infinity }) {
  const notes = [];
  for (const size of [...benchSizes, windowSize]) {
    if (!Number.isInteger(size) || size < 1 || size > HARD_CAPS.maxBlockRange) {
      throw new Error(`window size ${size} is outside 1..${HARD_CAPS.maxBlockRange}`);
    }
  }
  if (!Number.isInteger(safeHead) || safeHead < 1) throw new Error("safeHead must be a positive integer");

  let bench = [...benchSizes];
  let samples = sampleWindows;
  if (bench.length + samples > maxWindows) {
    samples = Math.max(0, maxWindows - bench.length);
    notes.push(`sample windows reduced to ${samples} to fit the request budget`);
    if (bench.length > maxWindows) {
      bench = bench.slice(0, Math.max(0, maxWindows));
      notes.push(`benchmark sizes reduced to ${bench.length} to fit the request budget`);
    }
  }

  const total = bench.length + samples;
  if (total === 0) return { windows: [], notes: [...notes, "no windows fit the request budget"], lookbackUsed: 0, slot: 0 };

  const maxSize = Math.max(windowSize, ...bench);
  let lookbackUsed = Math.max(lookback, total * maxSize);
  if (lookbackUsed > safeHead) {
    lookbackUsed = safeHead;
    notes.push("lookback reduced to the chain height");
  } else if (lookbackUsed > lookback) {
    notes.push(`lookback raised to ${lookbackUsed} blocks so windows cannot overlap`);
  }
  const slot = Math.floor(lookbackUsed / total);

  // Benchmark windows are spread evenly among the slots; samples take the remaining slots.
  const benchSlots = new Set(bench.map((_, k) => Math.min(total - 1, Math.floor(((k + 0.5) * total) / bench.length))));
  const sampleSlots = [];
  for (let i = 0; i < total; i += 1) if (!benchSlots.has(i)) sampleSlots.push(i);
  const benchSlotList = [...benchSlots].sort((a, b) => a - b);

  const windows = [];
  const place = (kind, size, slotIndex) => {
    const eff = Math.min(size, slot);
    if (eff < size) notes.push(`${kind} window of ${size} blocks shrunk to ${eff} (short chain)`);
    const toBlock = safeHead - slotIndex * slot;
    const fromBlock = Math.max(0, toBlock - eff + 1);
    windows.push({ kind, size: toBlock - fromBlock + 1, fromBlock, toBlock, slot: slotIndex });
  };
  bench.forEach((size, k) => place("bench", size, benchSlotList[k]));
  sampleSlots.slice(0, samples).forEach((slotIndex) => place("sample", windowSize, slotIndex));

  return { windows, notes, lookbackUsed, slot };
}

function windowsOverlap(windows) {
  const sorted = [...windows].sort((a, b) => a.fromBlock - b.fromBlock);
  for (let i = 1; i < sorted.length; i += 1) if (sorted[i].fromBlock <= sorted[i - 1].toBlock) return true;
  return false;
}

module.exports = { planWindows, windowsOverlap, DEFAULT_BENCH_SIZES };
