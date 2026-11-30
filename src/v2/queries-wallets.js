"use strict";
// Wallet Intelligence (spec section 13). Indexed activity only: not a balance, not a complete history.
// USDC and EURC are always reported separately and never added together.

const { ASSET_DECIMALS, formatUnits } = require("./amounts");
const { rowsFor } = require("./queries-whales");
const { walletActivityScore } = require("./score");
const { explorerAddress } = require("./http");

const iso = (ts) => (ts ? new Date(ts * 1000).toISOString() : null);
const ZERO = "0x0000000000000000000000000000000000000000";
const CAP = 20000;

async function countActivity(store, address, fromTs, toTs) {
  const arm = (col) => `SELECT 1 x FROM (SELECT 1 FROM v2_transfers WHERE ${col} = ? AND block_timestamp >= ? AND block_timestamp < ? LIMIT ${CAP})`;
  const r = await store.db.get(`SELECT COUNT(*) n FROM (${arm("from_addr")} UNION ALL ${arm("to_addr")})`, [address, fromTs, toTs, address, fromTs, toTs]);
  return { count: r.n, truncated: r.n >= CAP };
}

async function labelsFor(store, address) {
  const labels = await store.db.all("SELECT label, category, source_url, verification_status, verified_at FROM v2_labels WHERE address = ?", [address]);
  const proto = await store.db.get(
    `SELECT p.id, p.name, p.category, a.role, a.source_url, a.verification_status FROM v2_protocol_addresses a JOIN v2_protocols p ON p.id = a.protocol_id WHERE a.address = ?`, [address]);
  return { labels, protocol: proto || null };
}

async function securityFor(store, address) {
  return store.db.all(
    `SELECT i.id, i.title, i.classification, i.confidence, i.status, i.source_url, a.role FROM v2_sec_addresses a
     JOIN v2_sec_incidents i ON i.id = a.incident_id WHERE a.address = ? AND i.status != 'revoked' LIMIT 20`, [address]);
}

async function walletProfile(store, address, { nowSec = Math.floor(Date.now() / 1000), rawDays = 7 } = {}) {
  const stats = await store.db.all("SELECT * FROM v2_wallet_stats WHERE wallet = ?", [address]);
  const assets = {}, perAsset = {};
  let lastTs = null;
  for (const s of stats) {
    const d = ASSET_DECIMALS[s.asset];
    const net = BigInt(s.in_raw) - BigInt(s.out_raw);
    perAsset[s.asset] = { inRaw: s.in_raw, outRaw: s.out_raw, inCount: s.in_count, outCount: s.out_count };
    if (s.last_ts) lastTs = Math.max(lastTs || 0, s.last_ts);
    assets[s.asset] = {
      incoming: { amount: formatUnits(s.in_raw, d), count: s.in_count }, outgoing: { amount: formatUnits(s.out_raw, d), count: s.out_count },
      minted: formatUnits(s.mint_raw, d), burned: formatUnits(s.burn_raw, d),
      netObservedFlow: formatUnits(net.toString(), d), // observed transfer flow, NOT a balance
      firstIndexedBlock: s.first_block, lastIndexedBlock: s.last_block, firstIndexedAt: iso(s.first_ts), lastIndexedAt: iso(s.last_ts),
    };
  }
  const cp = await store.db.get(
    `SELECT COUNT(*) n FROM (
       SELECT cp FROM (SELECT to_addr cp FROM v2_transfers WHERE from_addr = ? LIMIT ${CAP})
       UNION SELECT cp FROM (SELECT from_addr cp FROM v2_transfers WHERE to_addr = ? LIMIT ${CAP})) WHERE cp != ?`, [address, address, ZERO]);
  const last24 = await countActivity(store, address, nowSec - 86400, nowSec + 1);
  const prev24 = await countActivity(store, address, nowSec - 2 * 86400, nowSec - 86400);
  const large = await store.db.all(
    `SELECT tx_hash, log_index, block_number, from_addr, to_addr, asset, asset_raw, kind, block_timestamp, provenance FROM v2_whales
     WHERE from_addr = ? OR to_addr = ? ORDER BY block_number DESC, log_index DESC LIMIT 10`, [address, address]);
  const { labels, protocol } = await labelsFor(store, address);
  const security = await securityFor(store, address);
  const score = walletActivityScore({ perAsset, uniqueCounterparties: cp.n, lastTs, nowSec });
  return {
    address, explorerUrl: explorerAddress(address), indexed: stats.length > 0, assets,
    uniqueCounterparties: { count: cp.n, scope: `retained raw window (${rawDays} days), capped`, note: "Counted within supported coverage, not over the wallet's full history." },
    activityChange: { last24h: last24, previous24h: prev24, basis: "indexed transfers by block timestamp" },
    recentLargeTransfers: large.flatMap((t) => rowsFor(t).filter((r) => r.wallet === address)),
    labels, protocol, security, walletActivityScore: score,
    liveBalance: null,
    notes: ["Indexed activity only. Live balances are read from the chain by the wallet page and are not part of this response.", "USDC and EURC amounts are never added together.", "Observed net flow is the difference of observed transfers, not a balance."],
  };
}

module.exports = { walletProfile, labelsFor, securityFor };
