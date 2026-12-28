"use strict";
// The two endpoints behind the home page statistics. The legacy code is kept verbatim for the legacy and shadow modes;
// in adaptive mode (the legacy scanner is off) the 24-hour figures come from the V2 transfers instead.

const { homeSnapshot, stableHero, statsV2 } = require("../v2/home-stats");
const { walletCounts } = require("../v2/home-boards");

const isV2 = (rt) => Boolean(rt && rt.mode === "adaptive");

function registerHomeRoutes(app, { db, getRuntime }) {
  // API: özet istatistikler
  app.get("/api/stats", (req, res) => {
    const queries = [
      new Promise((resolve, reject) => {
        db.get(`SELECT COUNT(*) as total FROM whales`, (err, row) => {
          if (err) reject(err);
          else resolve({ total_whales: row.total });
        });
      }),
      new Promise((resolve, reject) => {
        db.get(`SELECT COUNT(*) as total FROM wallets`, (err, row) => {
          if (err) reject(err);
          else resolve({ total_wallets: row.total });
        });
      }),
      new Promise((resolve, reject) => {
        db.get(`SELECT COUNT(*) as total FROM tokens`, (err, row) => {
          if (err) reject(err);
          else resolve({ total_tokens: row.total });
        });
      }),
      new Promise((resolve, reject) => {
        db.get(
          `SELECT COUNT(DISTINCT txHash) as total FROM whales
           WHERE timestamp >= datetime('now', '-24 hours')`,
          (err, row) => {
            if (err) reject(err);
            else resolve({ whales_24h: row.total });
          }
        );
      }),
      new Promise((resolve, reject) => {
        db.get(
          `SELECT COUNT(*) as total FROM wallets
           WHERE total_volume >= 100000
           AND wallet != '0x0000000000000000000000000000000000000000'`,
          (err, row) => {
            if (err) reject(err);
            else resolve({ whale_wallets: row.total });
          }
        );
      }),
      new Promise((resolve, reject) => {
        db.get(
          `SELECT COALESCE(SUM(amt), 0) as total FROM (
             SELECT MAX(amount) as amt
             FROM whales
             WHERE timestamp >= datetime('now', '-24 hours')
             GROUP BY txHash
           )`,
          (err, row) => {
            if (err) reject(err);
            else resolve({ volume_24h: row.total || 0 });
          }
        );
      })
    ];


    Promise.all(queries)
      .then(async (results) => {
        const base = Object.assign({}, ...results);
        const rt = getRuntime();
        if (!isV2(rt)) return res.json({ ...base, source: "legacy" });
        // Adaptive mode: the legacy scanner is off, so the 24-hour whale figures and the wallet counts come from V2.
        let v2;
        try { v2 = statsV2(await homeSnapshot(rt)); } catch (e) {
          console.error("home stats (v2):", e.message);
          v2 = { source: "v2", status: "unavailable", status_reason: "the V2 statistics could not be computed", whales_24h: null, volume_24h: null, volume_24h_by_asset: null };
        }
        // The two address counts the home page shows come from the V2 wallet statistics; null (never 0) when they are not known.
        // total_whales and total_tokens are not shown on the home page and remain legacy figures.
        let wallets;
        try {
          const c = await walletCounts(rt);
          wallets = { total_wallets: c.total_wallets, whale_wallets: c.whale_wallets, wallets_source: "v2", wallets_status: c.status, wallets_reason: c.reason, wallets_since: c.since };
        } catch (e) {
          console.error("home wallet counts (v2):", e.message);
          wallets = { total_wallets: null, whale_wallets: null, wallets_source: "v2", wallets_status: "unavailable", wallets_reason: "the V2 statistics could not be computed", wallets_since: null };
        }
        res.json({ ...base, ...v2, ...wallets, legacy_fields: ["total_whales", "total_tokens"] });
      })
      .catch((err) => res.status(500).json({ error: err.message }));
  });

  // API: stable hero (home cards)
  app.get("/api/stable-hero", async (req, res) => {
    const rt = getRuntime();
    if (isV2(rt)) {
      try { return res.json(stableHero(await homeSnapshot(rt))); } catch (e) {
        console.error("home stats (v2):", e.message);
        return res.json({ source: "v2", status: "unavailable", status_reason: "the V2 statistics could not be computed", window: "24h", last_seen: null, last_indexed_at: null, usdc_txs: null, usdc_vol: null, eurc_txs: null, eurc_vol: null });
      }
    }
    db.get(`SELECT MAX(timestamp) as last_seen FROM whales`, [], (e1, last) => {
      db.all(
        `SELECT token,
                COUNT(*) as txs,
                SUM(amt) as volume
         FROM (
           SELECT upper(token) as token, txHash, MAX(amount) as amt
           FROM whales
           WHERE upper(token) IN ('USDC','EURC')
             AND timestamp >= datetime('now', '-24 hours')
           GROUP BY upper(token), txHash
         )
         GROUP BY token`,
        [],
        (e2, rows) => {
          if (e1 || e2) {
            return res.status(500).json({ error: (e1 || e2).message });
          }
          const by = {};
          for (const r of rows || []) by[r.token] = r;
          res.json({
            source: "legacy", status: "ok", scope: "Whale-sized USDC/EURC transfers of the last 24 hours, from the legacy table.",
            last_seen: last && last.last_seen ? last.last_seen : null,
            usdc_txs: (by.USDC && by.USDC.txs) || 0,
            usdc_vol: (by.USDC && by.USDC.volume) || 0,
            eurc_txs: (by.EURC && by.EURC.txs) || 0,
            eurc_vol: (by.EURC && by.EURC.volume) || 0
          });
        }
      );
    });
  });
}

module.exports = { registerHomeRoutes };
