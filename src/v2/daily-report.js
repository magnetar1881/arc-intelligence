"use strict";
// Daily report (/api/daily) from V2 data, for SCANNER_MODE=adaptive.
//
// Rules:
//  - Source is v2_whales (canonical 100,000+ unit transfers, kind TRANSFER). Amounts are exact raw integers (BigInt) at the asset's
//    canonical scale; they are converted to a display number only at the very end, because the existing page expects numbers.
//  - A UTC day D = [Ds, De) contains a row only when the row's CHAIN timestamp is inside it. A row without a chain timestamp yet is
//    never assigned to a day (no guessing); day coverage already reports such pending rows as an incomplete day.
//  - Day coverage decides what the figures mean. complete: zero really is zero. Incomplete: figures are lower bounds, and a day
//    without any row is "unknown", never "none indexed". no_coverage: V2 knows nothing about the day, so the caller falls back to the
//    legacy table. One date is only ever served from one source.
//  - Values the V2 data cannot support are omitted, not invented: flow `source` (CCTP tag) is null, and "new wallets" is only
//    reported for a complete day whose earlier history can be checked.

const { ASSET_DECIMALS, formatUnits, pow10 } = require("./amounts");
const { dayCoverage, dayStartSec, DAY_S } = require("./day-coverage");

const ASSETS = ["USDC", "EURC"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const COMMON_SCALE = 18; // wallet totals add both assets on one scale, as the legacy report did

const REASONS = {
  boundary_timestamps_pending: "the chain timestamps of the indexed ranges are still being resolved",
  partial_segment: "indexing started or stopped inside this day, or a gap splits it",
  pending_timestamps: "some indexed transfers are still waiting for their block timestamp",
  pending_aggregation: "some indexed transfers are still being processed",
  accepted_integrity_exception: "an accepted indexing gap may fall inside this day",
};

const toNumber = (raw, decimals) => Number(formatUnits(raw.toString(), decimals));
const iso = (ts) => new Date(ts * 1000).toISOString();

function fmtNum(n) {
  if (!n || isNaN(n)) return "0";
  if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, "") + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.?0+$/, "") + "K";
  return String(Math.round(n));
}

const desc = (a, b) => (a > b ? -1 : a < b ? 1 : 0);

// Wallets seen in the whale feed before this day: V2 history, plus the legacy table when it can be read.
// Returns null when the earlier history cannot be established (then no "new wallet" claim is made).
async function earlierWallets(store, legacyDb, ds, firstBlock) {
  if (!legacyDb) return null;
  const earlier = new Set();
  try {
    const v2 = await store.db.all(
      `SELECT from_addr a FROM v2_whales WHERE kind = 'TRANSFER' AND (block_timestamp < ? OR (block_timestamp IS NULL AND block_number < ?))
       UNION SELECT to_addr FROM v2_whales WHERE kind = 'TRANSFER' AND (block_timestamp < ? OR (block_timestamp IS NULL AND block_number < ?))`,
      [ds, firstBlock, ds, firstBlock]);
    for (const r of v2) earlier.add(String(r.a).toLowerCase());
    const day = new Date(ds * 1000).toISOString().slice(0, 10);
    const legacy = await legacyDb.all("SELECT DISTINCT lower(wallet) a FROM whales WHERE date(timestamp) < ?", [day]);
    for (const r of legacy) earlier.add(r.a);
  } catch (_) { return null; }
  return earlier;
}

// Returns null when V2 has no coverage evidence for the day (caller uses the legacy table), otherwise the /api/daily body.
async function dailyReportV2(store, legacyDb, dateStr, { now = Date.now() } = {}) {
  const cov = (await dayCoverage(store, [dateStr])).get(dateStr);
  if (cov.reason === "no_coverage") return null;

  const complete = cov.complete;
  const ds = dayStartSec(dateStr), de = ds + DAY_S;
  const generatedAt = new Date(now).toISOString();
  const coverage = { source: "v2", status: complete ? "complete" : "partial", reason: cov.reason };

  const rows = (await store.db.all(
    `SELECT tx_hash, log_index, block_number, from_addr, to_addr, asset, asset_raw, block_timestamp FROM v2_whales
     WHERE kind = 'TRANSFER' AND asset IN ('USDC','EURC') AND block_timestamp >= ? AND block_timestamp < ?`, [ds, de]))
    .map((r) => ({ ...r, raw: BigInt(r.asset_raw) }));

  if (!complete && rows.length === 0) {
    // Nothing observed yet, but the day is not fully indexed: this is "unknown", not "no transfers".
    return { date: dateStr, generatedAt, error: `Indexing for this date is incomplete (${REASONS[cov.reason] || cov.reason}), so Lensora cannot yet say whether 100k+ transfers occurred.`, coverage };
  }

  const totals = { USDC: { raw: 0n, txs: 0 }, EURC: { raw: 0n, txs: 0 } };
  const wallets = new Map(); // address -> { units, max, txs } on the common scale
  const addWallet = (addr, units) => {
    const w = wallets.get(addr) || { units: 0n, max: 0n, txs: 0 };
    w.units += units; w.txs += 1; if (units > w.max) w.max = units;
    wallets.set(addr, w);
  };
  let firstBlock = Infinity;
  for (const r of rows) {
    totals[r.asset].raw += r.raw; totals[r.asset].txs += 1;
    const units = r.raw * pow10(COMMON_SCALE - ASSET_DECIMALS[r.asset]);
    addWallet(r.from_addr, units); addWallet(r.to_addr, units);
    if (r.block_number < firstBlock) firstBlock = r.block_number;
  }
  const stat = (asset) => ({ volume: toNumber(totals[asset].raw, ASSET_DECIMALS[asset]), txs: totals[asset].txs });
  const usdc = stat("USDC"), eurc = stat("EURC");

  const flows = rows.slice().sort((a, b) => desc(a.raw, b.raw) || (a.tx_hash < b.tx_hash ? -1 : 1)).slice(0, 5).map((r) => ({
    txHash: r.tx_hash, token: r.asset, amount: toNumber(r.raw, ASSET_DECIMALS[r.asset]), from: r.from_addr, to: r.to_addr, timestamp: iso(r.block_timestamp), source: null,
  }));

  const walletsOut = [...wallets.entries()].sort((a, b) => desc(a[1].units, b[1].units) || (a[0] < b[0] ? -1 : 1)).slice(0, 5)
    .map(([wallet, w]) => ({ wallet, volume: toNumber(w.units, COMMON_SCALE), txs: w.txs }));

  let newAddresses = [];
  if (complete && rows.length) {
    const earlier = await earlierWallets(store, legacyDb, ds, firstBlock);
    if (earlier) newAddresses = [...wallets.entries()].filter(([a]) => !earlier.has(a.toLowerCase())).sort((a, b) => desc(a[1].max, b[1].max) || (a[0] < b[0] ? -1 : 1)).slice(0, 10).map(([a]) => a);
  }

  const [, mo, dy] = dateStr.split("-").map(Number);
  const parts = [];
  if (usdc.txs > 0) parts.push(`${usdc.txs} USDC tx${usdc.txs > 1 ? "s" : ""} (${fmtNum(usdc.volume)})`);
  if (eurc.txs > 0) parts.push(`${eurc.txs} EURC tx${eurc.txs > 1 ? "s" : ""} (${fmtNum(eurc.volume)})`);
  let headline = `${MONTHS[mo - 1]} ${dy}: `;
  if (!parts.length) headline += "No 100k+ transfers indexed.";
  else {
    headline += parts.join(", ") + ".";
    if (flows.length) headline += ` Largest: ${fmtNum(flows[0].amount)} ${flows[0].token}.`;
  }
  if (!complete) headline += " Indexing for this date is incomplete: figures are lower bounds.";

  return { date: dateStr, generatedAt, usdc, eurc, flows, wallets: walletsOut, newWallets: { count100k: newAddresses.length, addresses: newAddresses }, headline, coverage };
}

module.exports = { dailyReportV2, ASSETS };
