"use strict";
// GET /api/wallet/:addr : nonce (txCountFrom), whale score and whale-index membership for the wallet page.
//
// The nonce comes from the RPC. The old route built a new ethers provider for every request, with no timeout and
// no static network. When the RPC did not answer, each request waited for ethers' default 300 s and left a provider
// behind that retried network detection every second (tens of thousands of "failed to detect network" log lines),
// and the wallet page, which waits for this call first, stayed in its loading state.
//
// Now: one provider for the whole process with a static network (no eth_chainId detection), a short timeout, a hard
// upper bound, a short pause after a failure (no aggressive retries), and an unknown nonce is reported as null:
// never as 0, and never cached. Successful results are cached for 30 s as before.

const { ethers } = require("ethers");

const DEFAULTS = {
  chainId: 5042,
  timeoutMs: 4_000,        // ethers FetchRequest socket timeout
  hardTimeoutMs: 5_000,    // upper bound for one lookup, whatever the provider does
  cooldownMs: 15_000,      // after a failure the RPC is not asked again for this long
  logEveryMs: 60_000,
  cacheTtlMs: 30_000,
  maxCacheEntries: 5_000,
};

// Only the ethers error code ends up in the log: no URL, address or message text.
const safeKind = (e) => String((e && e.code) || "error").replace(/[^A-Za-z0-9_]/g, "").slice(0, 30) || "error";

function createNonceReader(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const now = opts.now || Date.now;
  const log = opts.log || ((m) => console.log(m));
  let provider = null;
  let pausedUntil = 0;
  let lastLogAt = -Infinity;
  let suppressed = 0;

  function note(message) {
    const t = now();
    if (t - lastLogAt < cfg.logEveryMs) { suppressed += 1; return; }
    const extra = suppressed ? ` (+${suppressed} similar events suppressed)` : "";
    lastLogAt = t; suppressed = 0;
    try { log(`wallet nonce: ${message}${extra}`); } catch (_) { /* logging must never break a request */ }
  }

  function getProvider() {
    if (provider) return provider;
    if (opts.makeProvider) { provider = opts.makeProvider(); return provider; }
    const req = new ethers.FetchRequest(cfg.rpcUrl || "https://rpc.mainnet.arc.io");
    req.timeout = cfg.timeoutMs;
    provider = new ethers.JsonRpcProvider(req, cfg.chainId, { staticNetwork: ethers.Network.from(cfg.chainId) });
    return provider;
  }

  // Resolves to a number, or to null when the nonce is unknown. Never throws.
  return async function readNonce(address) {
    if (now() < pausedUntil) return null;
    let timer = null;
    try {
      const result = await Promise.race([
        getProvider().getTransactionCount(address),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" })), cfg.hardTimeoutMs); }),
      ]);
      pausedUntil = 0;
      return Number(result);
    } catch (e) {
      pausedUntil = now() + cfg.cooldownMs;
      note(`RPC lookup failed (${safeKind(e)}); the nonce is reported as unknown and not cached, RPC calls pause for ${Math.round(cfg.cooldownMs / 1000)}s`);
      return null;
    } finally { clearTimeout(timer); }
  };
}

// The route itself (same path, address validation and response shape as before).
// v2Lookup (optional, adaptive mode): async (address) => { inWhaleIndex, whaleScore } from the V2 index; null/undefined keeps the legacy lookup.
function registerWalletSummaryRoute(app, { db, readNonce, v2Lookup = null, now = Date.now, ttlMs = DEFAULTS.cacheTtlMs, maxEntries = DEFAULTS.maxCacheEntries }) {
  const cache = new Map();   // address -> { ts, data }, only known results are stored

  app.get("/api/wallet/:addr", async (req, res) => {
    const raw = String(req.params.addr || "").trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(raw)) {
      return res.status(400).json({ error: "Invalid address: must be 0x + 40 hex chars" });
    }

    const cached = cache.get(raw);
    if (cached && now() - cached.ts < ttlMs) return res.json(cached.data);

    // ── Nonce (txCountFrom) via RPC: a number, or null when unknown ──
    const txCountFrom = await readNonce(raw);

    // ── Whale index lookup (read-only, never writes) ──
    let whaleScore = null;
    let inWhaleIndex = false;
    let indexInfo = null;
    if (v2Lookup) {
      const v2 = await v2Lookup(raw);
      if (v2) { whaleScore = v2.whaleScore; inWhaleIndex = v2.inWhaleIndex; indexInfo = { source: "v2", status: v2.status, reason: v2.reason }; } // null = unknown, never a guessed false
    } else {
      const walletRow = await new Promise((resolve) => {
        db.get(
          `SELECT whale_score FROM wallets WHERE lower(wallet) = ?`,
          [raw],
          (err, row) => resolve(err ? null : (row || null))
        );
      });
      if (walletRow) {
        inWhaleIndex = true;
        whaleScore = walletRow.whale_score != null ? walletRow.whale_score : null;
      }
    }

    const data = { wallet: raw, chainId: 5042, txCountFrom, whaleScore, inWhaleIndex, ...(indexInfo ? { index: indexInfo } : {}) };

    if (txCountFrom !== null) {
      cache.set(raw, { ts: now(), data });
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    }
    res.json(data);
  });
}

module.exports = { createNonceReader, registerWalletSummaryRoute, DEFAULTS };
