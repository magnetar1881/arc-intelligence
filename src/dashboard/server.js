const express = require("express");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();
const fs = require("fs");
const circleKit = require("../appkit/circleKit");
const { askArc } = require("../appkit/askArc");
const app = express();
const PORT = process.env.DASHBOARD_PORT || 3000;
const { describeWallet } = require("../database/labels");
const {
  getWhaleByTxHash,
  getWalletStats,
  getTokenTrustScore,
  getStablecoinFlow,
  getAnomalies,
  getRecentSignals
} = require("../database/db");

// DB bağlantısı (read-only, scanner ile çakışmasın)
const DB_PATH = path.join(__dirname, "../../data/whale.db");
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.log("DB bağlantı hatası:", err.message);
});

// Pageviews table (unique IP per day per path, no user-agent stored)
db.run(`CREATE TABLE IF NOT EXISTS pageviews (
  day  TEXT NOT NULL,
  ip   TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (day, ip, path)
)`);

// Helper: record a page view (INSERT OR IGNORE)
function trackView(req) {
  const day  = new Date().toISOString().slice(0, 10); // UTC YYYY-MM-DD
  const raw  = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "");
  const ip   = raw.split(",")[0].trim().slice(0, 45);  // first hop only, max 45 chars
  const p    = String(req.path || "/").slice(0, 100);
  db.run("INSERT OR IGNORE INTO pageviews (day, ip, path) VALUES (?, ?, ?)", [day, ip, p]);
}

// ========================
// SECURITY HEADERS
// ========================
app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: https://explorer.arc.io",
      "connect-src 'self' https://lensora.xyz https://lensora.xyz/arc-rpc https://rpc.mainnet.arc.io https://explorer.arc.io https://api.circle.com https://api-test.circle.com https://li.quest https://*.li.fi wss: https:",
      "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    ].join("; ")
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  next();
});

// Server errors reach clients as short codes only; details are logged with URLs redacted.
const { sanitizeErrorBodies, errorHandler } = require("../v2/safe-errors");
app.use(sanitizeErrorBodies());

// Static dosyalar
app.use(express.static(path.join(__dirname, "../../public")));
app.use(express.json({ limit: "32kb" }));

// Lensora V2: versioned, read-only intelligence API (only when started through src/app.js)
const v2Runtime = require("../v2/instance").getRuntime();
if (v2Runtime) {
  app.use("/api/v2", require("../v2/api").createApiRouter({ runtime: v2Runtime }));
}

// ========================
// API: son whale işlemleri
// ========================
app.get("/api/whales", async (req, res, next) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  if (v2Runtime && v2Runtime.mode === "adaptive" && v2Runtime.store) {
    try {
      const { compatWhales } = require("../v2/compat");
      const legacy = await require("../v2/legacy-handle").get(v2Runtime);
      return res.json(await compatWhales(v2Runtime.store, legacy, limit));
    } catch (e) { console.error("compat whales fallback:", e.message); }
  }
  return legacyWhales(req, res, limit);
});

function legacyWhales(req, res, limit) {
  // One row per txHash: pick the wallet/type from the row with MAX(amount)
  // to avoid double-counting IN + OUT legs of the same transfer.
  db.all(
    `SELECT w.txHash, w.wallet, w.token, w.amount, w.type, w.timestamp,
            w.source, w.direction
     FROM whales w
     INNER JOIN (
       SELECT txHash, MAX(amount) AS max_amount
       FROM whales
       GROUP BY txHash
     ) best ON w.txHash = best.txHash AND w.amount = best.max_amount
     GROUP BY w.txHash
     ORDER BY w.timestamp DESC
     LIMIT ?`,
    [limit],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
}

// ========================
// API: top cüzdanlar
// ========================
app.get("/api/top", (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 10, 50);
  db.all(
    `SELECT wallet, total_volume, transfer_count, whale_score, last_seen,
     behavior, incoming_volume, outgoing_volume
     FROM wallets
     WHERE wallet != '0x0000000000000000000000000000000000000000'
     AND total_volume < 1e15
     ORDER BY total_volume DESC LIMIT ?`,
    [limit],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// ========================
// API: wallet arama
// ========================
app.get("/api/wallets/search", (req, res) => {
  const query = String(req.query.q || "").trim();

  if (!query) {
    return res.json([]);
  }

  const searchTerm = `%${query}%`;

  db.all(
    `SELECT wallet, total_volume, transfer_count, whale_score,
            last_seen, behavior, incoming_volume, outgoing_volume
     FROM wallets
     WHERE wallet != '0x0000000000000000000000000000000000000000'
     AND wallet LIKE ?
     ORDER BY total_volume DESC
     LIMIT 20`,
    [searchTerm],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// ========================
// API: tek cüzdan detayı
// ========================
app.get("/api/wallets/:address", (req, res) => {
  const address = String(req.params.address || "").trim().toLowerCase();

  if (!address || address.length < 10) {
    return res.status(400).json({ error: "Geçersiz cüzdan adresi" });
  }

  db.get(
    `SELECT wallet, total_volume, transfer_count, whale_score, last_seen,
            behavior, incoming_volume, outgoing_volume
     FROM wallets
     WHERE lower(wallet) = ?`,
    [address],
    (err, wallet) => {
      if (err) return res.status(500).json({ error: err.message });

      if (!wallet) {
        return res.status(404).json({ error: "Cüzdan bulunamadı" });
      }

      db.all(
        `SELECT txHash, token, amount, type, timestamp
         FROM whales
         WHERE lower(wallet) = ?
         ORDER BY timestamp DESC
         LIMIT 50`,
        [address],
        (err2, txs) => {
          if (err2) return res.status(500).json({ error: err2.message });

          db.all(
            `SELECT token,
                    COUNT(*) as transfer_count,
                    SUM(amount) as volume,
                    MIN(timestamp) as first_seen,
                    MAX(timestamp) as last_seen
             FROM whales
             WHERE lower(wallet) = ?
             GROUP BY token
             ORDER BY transfer_count DESC
             LIMIT 20`,
            [address],
            (err3, tokens) => {
              if (err3) return res.status(500).json({ error: err3.message });

              res.json({
                wallet,
                transactions: txs || [],
                tokenActivity: tokens || []
              });
            }
          );
        }
      );
    }
  );
});

// ========================
// API: token aktivitesi
// ========================
app.get("/api/tokens", (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 10, 50);
  db.all(
    `SELECT token, symbol, transfer_count, mint_count, unique_wallets, trust_score
     FROM tokens ORDER BY transfer_count DESC LIMIT ?`,
    [limit],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// ========================
// API: özet istatistikler
// ========================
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
    .then((results) => res.json(Object.assign({}, ...results)))
    .catch((err) => res.status(500).json({ error: err.message }));
});

app.get("/api/intel", (_req, res) => {
  const p = path.join(__dirname, "../../data/intel.json");
  try {
    res.json(JSON.parse(fs.readFileSync(p, "utf8")));
  } catch (_) {
    res.json({ text: "Waiting for next 100k+ USDC/EURC transfer." });
  }
});

app.get("/api/stable-hero", (req, res) => {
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

// ========================
// API: digest (son N saat)
// ========================
app.get("/api/digest", (req, res) => {
  const hours = Math.min(parseInt(req.query.hours) || 24, 168);
  db.all(
    `SELECT token, COUNT(*) as count, SUM(amount) as volume
     FROM whales
     WHERE timestamp >= datetime('now', ?)
     GROUP BY token ORDER BY volume DESC LIMIT 10`,
    [`-${hours} hours`],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// ========================
// API: ekosistem verisi
// ========================
app.get("/api/ecosystem", (req, res) => {
  const ecosystemPath = path.join(__dirname, "../../data/ecosystem.json");
  try {
    const data = JSON.parse(fs.readFileSync(ecosystemPath, "utf8"));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: "ecosystem.json okunamadı" });
  }
});

// Real-world adoption and payment-infrastructure map shown on the Ecosystem page. A separate file, so /api/ecosystem keeps its shape.
app.get("/api/ecosystem/adoption", (req, res) => {
  const adoptionPath = path.join(__dirname, "../../data/real-world-adoption.json");
  try {
    res.json(JSON.parse(fs.readFileSync(adoptionPath, "utf8")));
  } catch (err) {
    res.status(500).json({ error: "real-world-adoption.json okunamadı" });
  }
});

// ========================
// API: anomalies
// ========================
app.get("/api/anomalies", async (req, res) => {
  const hours = Math.min(parseInt(req.query.hours) || 24, 168);
  try {
    const rows = await getAnomalies(hours);
    res.json({ hours, count: rows.length, anomalies: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========================
// API: Smart Money
// ========================
app.get("/api/smart-money", (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  db.all(
    `SELECT wallet, total_volume, transfer_count, incoming_volume, outgoing_volume,
            whale_score, behavior, last_seen
     FROM wallets
     WHERE whale_score IS NOT NULL
     ORDER BY whale_score DESC, total_volume DESC
     LIMIT ?`,
    [limit],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows || []);
    }
  );
});

app.get("/smart-money", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/smart-money.html"));
});

app.get("/anomalies", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/anomalies.html"));
});

// ========================
// API: Portfolio
// ========================
app.get("/api/portfolio/:address", (req, res) => {
  const address = String(req.params.address || "").toLowerCase();
  if (!address.startsWith("0x") || address.length < 10) {
    return res.status(400).json({ error: "Invalid address" });
  }

  db.get(
    `SELECT * FROM wallets WHERE lower(wallet) = ?`,
    [address],
    (err, wallet) => {
      if (err) return res.status(500).json({ error: err.message });

      db.all(
        `SELECT token, COUNT(*) as txs, SUM(amount) as volume, MAX(timestamp) as last_seen
         FROM whales WHERE lower(wallet) = ?
         GROUP BY token ORDER BY volume DESC LIMIT 20`,
        [address],
        (err2, tokens) => {
          if (err2) return res.status(500).json({ error: err2.message });
          res.json({
            address,
            wallet: wallet || null,
            tokens: tokens || []
          });
        }
      );
    }
  );
});

app.get("/portfolio", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/portfolio.html"));
});

// ========================
// API: DEX Liquidity Proxy
// ========================
app.get("/api/dex-liquidity", (req, res) => {
  db.all(
    `SELECT token, symbol, transfer_count, mint_count, unique_wallets, trust_score
     FROM tokens
     ORDER BY transfer_count DESC
     LIMIT 30`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({
        note: "Proxy: token transfer activity until pool addresses are known on mainnet",
        tokens: rows || []
      });
    }
  );
});

app.get("/dex", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/dex.html"));
});

app.get("/send", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/send.html"));
});

// ========================
// API: Daily Report
// ========================
// timestamp column is stored as "YYYY-MM-DD HH:MM:SS" (SQLite CURRENT_TIMESTAMP, UTC).
// date(timestamp) works directly — no T/Z stripping needed.
// Volume uses MAX(amount) GROUP BY txHash to avoid double-counting IN+OUT legs.
app.get("/api/daily", (req, res) => {
  const rawDate = String(req.query.date || "").trim();
  // Default to today UTC
  const dateStr = rawDate || new Date().toISOString().slice(0, 10);
  // Validate YYYY-MM-DD
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return res.status(400).json({ error: "invalid date" });
  }
  // Validate real calendar date
  const parsed = new Date(dateStr + "T00:00:00Z");
  if (isNaN(parsed.getTime())) {
    return res.status(400).json({ error: "invalid date" });
  }

  // Helper: compact number formatter (matches front-end fmt())
  function fmtNum(n) {
    if (!n || isNaN(n)) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, "") + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.?0+$/, "") + "K";
    return String(Math.round(n));
  }

  // All queries are Promise-wrapped; each uses date(timestamp) = dateStr
  const TOKEN_LIST = "('USDC','EURC')";

  // Q1: per-token volume + txs (MAX(amount) GROUP BY txHash)
  const qTokenVol = new Promise((resolve, reject) => {
    db.all(
      `SELECT upper(token) as token,
              SUM(mx) as volume,
              COUNT(*) as txs
       FROM (
         SELECT upper(token) as token, txHash, MAX(amount) as mx
         FROM whales
         WHERE upper(token) IN ${TOKEN_LIST}
           AND date(timestamp) = ?
         GROUP BY upper(token), txHash
       )
       GROUP BY token`,
      [dateStr],
      (err, rows) => { if (err) reject(err); else resolve(rows || []); }
    );
  });

  // Q2: top 5 flows — one row per txHash, MAX(amount), pick WHALE_OUT wallet as display
  // Pair from (WHALE_OUT wallet) and to (WHALE_IN wallet) per txHash when both exist
  const qFlows = new Promise((resolve, reject) => {
    db.all(
      `SELECT
         t.txHash,
         t.token,
         t.mx     AS amount,
         t.ts     AS timestamp,
         t.src    AS source,
         MIN(CASE WHEN w2.type = 'WHALE_OUT' THEN w2.wallet END) AS fromAddr,
         MIN(CASE WHEN w2.type = 'WHALE_IN'  THEN w2.wallet END) AS toAddr
       FROM (
         SELECT txHash,
                upper(token) AS token,
                MAX(amount)  AS mx,
                MAX(timestamp) AS ts,
                MAX(source)    AS src
         FROM whales
         WHERE upper(token) IN ${TOKEN_LIST}
           AND date(timestamp) = ?
         GROUP BY txHash
       ) t
       JOIN whales w2 ON w2.txHash = t.txHash
       GROUP BY t.txHash
       ORDER BY t.mx DESC
       LIMIT 5`,
      [dateStr],
      (err, rows) => { if (err) reject(err); else resolve(rows || []); }
    );
  });

  // Q3: most active wallets — SUM(amount) per wallet for that day (IN or OUT each counts)
  const qWallets = new Promise((resolve, reject) => {
    db.all(
      `SELECT wallet, SUM(amount) AS volume, COUNT(*) AS txs
       FROM whales
       WHERE upper(token) IN ${TOKEN_LIST}
         AND date(timestamp) = ?
       GROUP BY lower(wallet)
       ORDER BY volume DESC
       LIMIT 5`,
      [dateStr],
      (err, rows) => { if (err) reject(err); else resolve(rows || []); }
    );
  });

  // Q4: new wallets (first appearance in whales table is on this date)
  // "first time this wallet appeared in whales" = MIN(date(timestamp)) = dateStr
  const qNewWallets = new Promise((resolve, reject) => {
    db.all(
      `SELECT wallet, MAX(amount) as top_amount
       FROM whales
       WHERE upper(token) IN ${TOKEN_LIST}
         AND date(timestamp) = ?
         AND wallet IN (
           SELECT wallet FROM whales
           GROUP BY wallet
           HAVING MIN(date(timestamp)) = ?
         )
       GROUP BY wallet
       ORDER BY top_amount DESC
       LIMIT 10`,
      [dateStr, dateStr],
      (err, rows) => { if (err) reject(err); else resolve(rows || []); }
    );
  });

  Promise.all([qTokenVol, qFlows, qWallets, qNewWallets])
    .then(([tokenVol, flows, wallets, newWalletRows]) => {
      // Token stats
      const byToken = {};
      for (const r of tokenVol) byToken[r.token] = r;
      const usdc = { volume: (byToken.USDC && byToken.USDC.volume) || 0, txs: (byToken.USDC && byToken.USDC.txs) || 0 };
      const eurc = { volume: (byToken.EURC && byToken.EURC.volume) || 0, txs: (byToken.EURC && byToken.EURC.txs) || 0 };

      // Flows: map to clean shape
      const flowsOut = flows.map((r) => ({
        txHash:    r.txHash,
        token:     r.token,
        amount:    r.amount,
        from:      r.fromAddr || null,
        to:        r.toAddr   || null,
        timestamp: r.timestamp,
        source:    r.source   || null
      }));

      // Wallets
      const walletsOut = wallets.map((r) => ({
        wallet: r.wallet,
        volume: r.volume,
        txs:    r.txs
      }));

      // New wallets
      const newAddresses = newWalletRows.map((r) => r.wallet);
      const newWallets = { count100k: newAddresses.length, addresses: newAddresses };

      // Headline — no LLM, template string
      const totalTxs = usdc.txs + eurc.txs;
      let largest = null;
      let largestTok = null;
      if (flows.length) { largest = flows[0].amount; largestTok = flows[0].token; }

      const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
      const [yr, mo, dy] = dateStr.split("-").map(Number);
      const humanDate = `${monthNames[mo - 1]} ${dy}`;

      let headline = `${humanDate}: `;
      const parts = [];
      if (usdc.txs > 0) parts.push(`${usdc.txs} USDC tx${usdc.txs > 1 ? "s" : ""} (${fmtNum(usdc.volume)})`);
      if (eurc.txs > 0) parts.push(`${eurc.txs} EURC tx${eurc.txs > 1 ? "s" : ""} (${fmtNum(eurc.volume)})`);
      if (parts.length === 0) {
        headline += "No 100k+ transfers indexed.";
      } else {
        headline += parts.join(", ") + ".";
        if (largest && largestTok) headline += ` Largest: ${fmtNum(largest)} ${largestTok}.`;
      }

      res.json({
        date:        dateStr,
        generatedAt: new Date().toISOString(),
        usdc,
        eurc,
        flows:      flowsOut,
        wallets:    walletsOut,
        newWallets,
        headline
      });
    })
    .catch((err) => {
      console.error("daily error:", err.message);
      res.status(500).json({ error: err.message });
    });
});

// ========================
// PAGE: Daily Report
// ========================
app.get("/daily", (req, res) => {
  trackView(req);
  res.sendFile(path.join(__dirname, "../../public/daily.html"));
});

app.get("/daily/:date", (req, res) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.date)) {
    return res.status(404).sendFile(path.join(__dirname, "../../public/daily.html"));
  }
  res.sendFile(path.join(__dirname, "../../public/daily.html"));
});

// Ana sayfa
app.get("/", (req, res) => {
  trackView(req);
  res.sendFile(path.join(__dirname, "../../public/index.html"));
});

// ========================
// BRIDGE ESTIMATE
// ========================
// Bridge and swap estimates are client-only (MetaMask + App Kit).
// Server returns a no-op so the frontend can fall back gracefully.
app.get("/api/bridge/estimate", (req, res) => {
  res.json({ success: true, estimatedOut: "0", note: "client-only quote" });
});

// ========================
// SWAP ESTIMATE — client-only, no-op
// ========================
app.get("/api/swap/estimate", (req, res) => {
  res.json({ success: true, estimatedOut: "0", note: "client-only quote" });
});

// ========================
// SUPPORTED CHAINS
// ========================
app.get("/api/supported-chains", async (req, res) => {
  const { capability } = req.query;
  const result = await circleKit.getSupportedChains(capability || "bridge");
  res.json(result);
});

// ========================
// ASK ARC
// ========================
app.post("/api/ask", async (req, res) => {
  const { question } = req.body;
  const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress;
  const result = await askArc(question, ip);
  res.json(result);
});

// ========================
// AI TRANSACTION EXPLANATION
// ========================
app.post("/api/explain-tx", async (req, res) => {
  const txHash = String(req.body?.txHash || "").trim();
  const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress;

  if (!txHash || txHash.length < 10) {
    return res.status(400).json({ success: false, error: "Geçersiz tx hash" });
  }

  try {
    const rows = await getWhaleByTxHash(txHash);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: "Bu işlem kaydı bulunamadı" });
    }

    const outRow = rows.find((r) => r.type === "WHALE_OUT") || rows[0];
    const inRow = rows.find((r) => r.type === "WHALE_IN") || null;

    const fromWallet = outRow.wallet;
    const toWallet = inRow ? inRow.wallet : null;

    const [fromStats, toStats] = await Promise.all([
      getWalletStats(fromWallet),
      toWallet ? getWalletStats(toWallet) : Promise.resolve(null)
    ]);

    const tokenMeta = await getTokenTrustScore(outRow.token);

    const question =
      `Explain this Arc on-chain whale transaction in 4-6 short bullet points. ` +
      `Tx: ${txHash}. ` +
      `Token: ${outRow.token}. Amount: ${outRow.amount}. Type: ${outRow.type}. Time: ${outRow.timestamp}. ` +
      `From wallet: ${fromWallet} (score ${fromStats?.whale_score ?? "n/a"}, behavior ${fromStats?.behavior || "unknown"}). ` +
      (toWallet
        ? `To wallet: ${toWallet} (score ${toStats?.whale_score ?? "n/a"}, behavior ${toStats?.behavior || "unknown"}). `
        : "") +
      `Token trust_score: ${tokenMeta?.trust_score ?? "n/a"}. ` +
      `Do not invent data. Explain what this transfer likely means and any risk notes.`;

    const result = await askArc(question, ip);
    res.json(result);
  } catch (err) {
    console.log("explain-tx error:", err.message);
    res.status(500).json({ success: false, error: "Açıklama üretilemedi" });
  }
});

// ========================
// STABLECOIN FLOW (USDC / EURC)
// ========================
app.get("/api/stablecoin-flow", async (req, res) => {
  const hours = Math.min(parseInt(req.query.hours) || 24, 168);
  try {
    const rows = await getStablecoinFlow(hours);
    const totals = rows.reduce(
      (acc, r) => {
        acc.tx_count += Number(r.tx_count || 0);
        acc.volume += Number(r.volume || 0);
        acc.inflow += Number(r.inflow || 0);
        acc.outflow += Number(r.outflow || 0);
        return acc;
      },
      { tx_count: 0, volume: 0, inflow: 0, outflow: 0 }
    );

    res.json({ hours, tokens: rows, totals });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/stablecoins", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/stablecoins.html"));
});

// ========================
// SAYFA ROUTE'LARI
// ========================
app.get("/whales", (req, res) => {
  trackView(req);
  res.sendFile(path.join(__dirname, "../../public/whales.html"));
});

app.get("/wallets", (req, res) => {
  trackView(req);
  res.sendFile(path.join(__dirname, "../../public/wallets.html"));
});

app.get("/ecosystem", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/ecosystem.html"));
});

// Yeni sayfa route'ları
app.get("/swap", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/swap.html"));
});

app.get("/bridge", (req, res) => {
  res.sendFile(path.join(__dirname, "../../public/bridge.html"));
});

// Lensora V2 intelligence pages (static HTML, data comes from /api/v2)
for (const page of ["whale-radar", "capital-flows", "wallet-intelligence", "protocols", "sentinel", "watch", "developers", "methodology"]) {
  app.get("/" + page, (req, res) => {
    trackView(req);
    res.sendFile(path.join(__dirname, "../../public/" + page + ".html"));
  });
}

app.get("/wallets/:address", (req, res) => {
  trackView(req);
  res.sendFile(path.join(__dirname, "../../public/wallet.html"));
});

// wallet.js static olarak zaten /public'ten servis ediliyor

app.post("/api/swap/execute", (_req, res) => {
  return res.status(403).json({
    success: false,
    error: "Server execute disabled. Sign in MetaMask (client-only)."
  });
});

app.post("/api/bridge/execute", (_req, res) => {
  return res.status(403).json({
    success: false,
    error: "Server execute disabled. Sign in MetaMask (client-only)."
  });
});

// ========================
// TRENDING — zaman bazlı token aktivitesi
// ========================
app.get("/api/trending", (req, res) => {
  const hours = Math.min(parseInt(req.query.hours) || 1, 168);
  db.all(
    `SELECT
      w.token,
      t.symbol,
      COUNT(*) as tx_count,
      SUM(w.amount) as volume,
      MIN(w.timestamp) as first_seen,
      MAX(w.timestamp) as last_seen
     FROM whales w
     LEFT JOIN tokens t ON w.token = t.token
     WHERE w.timestamp >= datetime('now', ?)
     GROUP BY w.token
     ORDER BY tx_count DESC
     LIMIT 10`,
    [`-${hours} hours`],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ hours, rows });
    }
  );
});

// ========================
// TOKEN TREND
// ========================
app.get("/api/token-trend", (req, res) => {
  db.all(
    `SELECT
      t.token,
      t.symbol,
      t.transfer_count,
      t.unique_wallets,
      COALESCE(curr.count, 0) as count_1h,
      COALESCE(prev.count, 0) as count_prev_1h
     FROM tokens t
     LEFT JOIN (
       SELECT token, COUNT(*) as count
       FROM whales
       WHERE timestamp >= datetime('now', '-1 hours')
       GROUP BY token
     ) curr ON t.token = curr.token
     LEFT JOIN (
       SELECT token, COUNT(*) as count
       FROM whales
       WHERE timestamp >= datetime('now', '-2 hours')
       AND timestamp < datetime('now', '-1 hours')
       GROUP BY token
     ) prev ON t.token = prev.token
     ORDER BY t.transfer_count DESC
     LIMIT 10`,
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

const signalHits = new Map();
const SIGNAL_FREE_LIMIT = Number(process.env.SIGNAL_FREE_LIMIT || 30);
const SIGNALS_API_KEY = process.env.SIGNALS_API_KEY || "";

function signalClientId(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown");
}

function allowSignalRequest(req) {
  const key = String(req.headers["x-api-key"] || req.query.api_key || "");
  if (SIGNALS_API_KEY && key === SIGNALS_API_KEY) {
    return { ok: true, plan: "key" };
  }

  const id = signalClientId(req);
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  const prev = (signalHits.get(id) || []).filter((t) => t > hourAgo);
  if (prev.length >= SIGNAL_FREE_LIMIT) {
    return { ok: false, plan: "free" };
  }
  prev.push(now);
  signalHits.set(id, prev);
  return { ok: true, plan: "free" };
}

function stripSignal(row, plan) {
  const evidence = plan === "key" ? (row.evidence || []) : (row.evidence || []).slice(0, 2);
  return {
    id: row.id,
    type: row.type,
    asset: row.asset,
    window_min: row.window_min,
    confidence: row.confidence,
    total_amount: row.total_amount,
    wallet_count: row.wallet_count,
    explanation: row.explanation,
    created_at: row.created_at,
    evidence
  };
}

app.get("/api/v1/signals", async (req, res) => {
  const gate = allowSignalRequest(req);
  if (!gate.ok) {
    return res.status(429).json({
      error: "rate_limited",
      message: "Ücretsiz limit doldu.",
      limit: SIGNAL_FREE_LIMIT,
      paid: false
    });
  }

  const limit = Math.min(parseInt(req.query.limit) || 10, gate.plan === "key" ? 100 : 10);
  const type = req.query.type || null;

  try {
    const rows = await getRecentSignals(limit, type);

    let lastSignalAt = null;
    if (rows.length) lastSignalAt = rows[0].created_at;
    else {
      const latest = await getRecentSignals(1);
      if (latest.length) lastSignalAt = latest[0].created_at;
    }

    res.json({
      paid: gate.plan === "key",
      count: rows.length,
      threshold: Number(process.env.WHALE_THRESHOLD || 100000),
      window_min: Number(process.env.SIGNAL_WINDOW_MIN || 30),
      last_signal_at: lastSignalAt,
      last_indexed: lastSignalAt,
      signals: rows.map((r) => stripSignal(r, gate.plan))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/v1/signals/:id", async (req, res) => {
  const gate = allowSignalRequest(req);
  if (!gate.ok) {
    return res.status(429).json({ error: "rate_limited", paid: false });
  }

  try {
    const rows = await getRecentSignals(100);
    const found = rows.find((r) => String(r.id) === String(req.params.id));
    if (!found) return res.status(404).json({ error: "not_found" });
    res.json({ paid: gate.plan === "key", signal: stripSignal(found, gate.plan) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/v1/wallet/:address/label", async (req, res) => {
  try {
    const address = String(req.params.address || "");
    const stats = await getWalletStats(address);
    res.json(describeWallet(address, stats || {}));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========================
// API: My Wallet + Explorer proxy
// /api/wallet/:addr     — nonce, whaleScore, inWhaleIndex (no explorer)
// /api/explorer/txlist  — server-side proxy to explorer.arc.io txlist
// /api/explorer/tokentx — server-side proxy to explorer.arc.io tokentx
// Does NOT write to whales table.
// ========================
const { ethers } = require("ethers");
const https = require("https");

const EXPLORER_PROXY_BASE = "https://explorer.arc.io";
const EXPLORER_PROXY_TIMEOUT_MS = 8_000;
const EXPLORER_PROXY_TTL_MS = 30_000; // 30 s per address

// explorerProxyFetch: raw HTTPS GET with timeout, returns { status, body }
function explorerProxyFetch(url) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), EXPLORER_PROXY_TIMEOUT_MS);
    const req = https.get(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; lensora/1.0)" } }, (res) => {
      clearTimeout(timer);
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch (_) { reject(new Error("parse_error")); }
      });
    });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// Per-action cache: key = "txlist:0x..." | "tokentx:0x..."
const explorerCache = new Map();

async function serveExplorerProxy(action, address, res) {
  const cacheKey = action + ":" + address;
  const hit = explorerCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < EXPLORER_PROXY_TTL_MS) {
    return res.json(hit.body);
  }

  const url = `${EXPLORER_PROXY_BASE}/api?module=account&action=${action}&address=${address}&sort=desc&page=1&offset=25`;
  try {
    const { status, body } = await explorerProxyFetch(url);
    if (status !== 200) {
      return res.status(502).json({ error: "explorer_http_" + status, url });
    }
    explorerCache.set(cacheKey, { ts: Date.now(), body });
    return res.json(body);
  } catch (err) {
    return res.status(502).json({ error: err.message || "explorer_unreachable", url });
  }
}

app.get("/api/explorer/txlist", async (req, res) => {
  const addr = String(req.query.address || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) {
    return res.status(400).json({ error: "Invalid address" });
  }
  await serveExplorerProxy("txlist", addr, res);
});

app.get("/api/explorer/tokentx", async (req, res) => {
  const addr = String(req.query.address || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) {
    return res.status(400).json({ error: "Invalid address" });
  }
  await serveExplorerProxy("tokentx", addr, res);
});

// Memory cache: address (lowercase) → { ts, data }
const walletCache = new Map();
const WALLET_CACHE_TTL_MS = 30_000; // 30 s

app.get("/api/wallet/:addr", async (req, res) => {
  const raw = String(req.params.addr || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(raw)) {
    return res.status(400).json({ error: "Invalid address: must be 0x + 40 hex chars" });
  }

  // Cache hit
  const cached = walletCache.get(raw);
  if (cached && Date.now() - cached.ts < WALLET_CACHE_TTL_MS) {
    return res.json(cached.data);
  }

  // ── Nonce (txCountFrom) via RPC ──
  let txCountFrom = 0;
  try {
    const rpcUrl = process.env.RPC_URL || "https://rpc.mainnet.arc.io";
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    txCountFrom = await provider.getTransactionCount(raw);
  } catch (_) { /* RPC unreachable — return 0 */ }

  // ── Whale index lookup (read-only, never writes) ──
  let whaleScore = null;
  let inWhaleIndex = false;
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

  const data = {
    wallet:      raw,
    chainId:     5042,
    txCountFrom,
    whaleScore,
    inWhaleIndex
  };

  walletCache.set(raw, { ts: Date.now(), data });
  res.json(data);
});

// ========================
// ARC-SCAN FALLBACK PROXY
// /api/arcscan/txlist?address=0x...
// Falls back to api.arc-scan.org when explorer.arc.io is unavailable.
// Same Blockscout-compatible JSON shape. Returns 502 JSON on failure.
// ========================
const ARCSCAN_PROXY_BASE    = "https://api.arc-scan.org";
const ARCSCAN_PROXY_TIMEOUT = 8_000;
const ARCSCAN_PROXY_TTL     = 30_000;
const arcscanCache = new Map();

async function serveArcScanProxy(action, address, res) {
  const cacheKey = action + ":" + address;
  const hit = arcscanCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < ARCSCAN_PROXY_TTL) {
    return res.json(hit.body);
  }

  const url = `${ARCSCAN_PROXY_BASE}/api?module=account&action=${action}&address=${address}&sort=desc&page=1&offset=25`;
  try {
    const { status, body } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), ARCSCAN_PROXY_TIMEOUT);
      const req2 = https.get(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; lensora/1.0)" } }, (r2) => {
        clearTimeout(timer);
        let raw = "";
        r2.on("data", (c) => (raw += c));
        r2.on("end", () => {
          try { resolve({ status: r2.statusCode, body: JSON.parse(raw) }); }
          catch (_) { reject(new Error("parse_error")); }
        });
      });
      req2.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    if (status !== 200) {
      return res.status(502).json({ error: "arcscan_http_" + status, url });
    }
    arcscanCache.set(cacheKey, { ts: Date.now(), body });
    return res.json(body);
  } catch (err) {
    return res.status(502).json({ error: err.message || "arcscan_unreachable", url });
  }
}

app.get("/api/arcscan/txlist", async (req, res) => {
  const addr = String(req.query.address || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) {
    return res.status(400).json({ error: "Invalid address" });
  }
  await serveArcScanProxy("txlist", addr, res);
});

// ========================
// TOKEN HOLDINGS PROXY
// GET /api/explorer/tokens?address=0x...
// Primary:  explorer.arc.io /api?module=account&action=tokenlist
// Fallback: api.arc-scan.org /v1/address/:addr/tokens (different path/shape)
// Returns normalised array: [ { symbol, contractAddress, balance, decimals } ]
// Cache 30 s. Does NOT write to whales table. cirBTC may appear — do not filter.
// ========================
const tokensCache = new Map();
const TOKENS_CACHE_TTL = 30_000;

app.get("/api/explorer/tokens", async (req, res) => {
  const addr = String(req.query.address || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) {
    return res.status(400).json({ error: "Invalid address" });
  }

  const cacheKey = "tokens:" + addr;
  const hit = tokensCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < TOKENS_CACHE_TTL) {
    return res.json(hit.body);
  }

  // ── Primary: explorer.arc.io tokenlist ──
  const primaryUrl = `${EXPLORER_PROXY_BASE}/api?module=account&action=tokenlist&address=${addr}`;
  try {
    const { status, body } = await explorerProxyFetch(primaryUrl);
    if (status === 200 && body && Array.isArray(body.result)) {
      const out = body.result.map(t => ({
        symbol:          t.symbol          || "",
        contractAddress: (t.contractAddress || t.TokenAddress || "").toLowerCase(),
        balance:         t.balance          || t.value || "0",
        decimals:        t.decimals != null  ? t.decimals : null
      }));
      tokensCache.set(cacheKey, { ts: Date.now(), body: out });
      return res.json(out);
    }
  } catch (_) { /* fall through to arc-scan */ }

  // ── Fallback: api.arc-scan.org /v1/address/:addr/tokens ──
  const fallbackUrl = `${ARCSCAN_PROXY_BASE}/v1/address/${addr}/tokens`;
  try {
    const { status: s2, body: b2 } = await explorerProxyFetch(fallbackUrl);
    if (s2 === 200 && b2) {
      // Shape varies; normalise best-effort
      const items = Array.isArray(b2) ? b2 : (b2.result || b2.items || b2.tokens || []);
      const out2 = items.map(t => ({
        symbol:          t.symbol          || t.token?.symbol || "",
        contractAddress: (t.contractAddress || t.token?.address || t.address || "").toLowerCase(),
        balance:         String(t.balance  || t.value || t.amount || "0"),
        decimals:        t.decimals != null ? t.decimals : (t.token?.decimals ?? null)
      }));
      tokensCache.set(cacheKey, { ts: Date.now(), body: out2 });
      return res.json(out2);
    }
  } catch (_) {}

  return res.status(502).json({ error: "token_list_unavailable", address: addr });
});

// ========================
// API: /api/stats/visitors
// Unique IP counts from pageviews table. Does not expose IP list.
// ========================
app.get("/api/stats/visitors", (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const queries = [
    new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(DISTINCT ip) AS n FROM pageviews WHERE day = ?`,
        [today],
        (err, row) => err ? reject(err) : resolve(row ? row.n : 0)
      );
    }),
    new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(DISTINCT ip) AS n FROM pageviews
         WHERE day >= date('now', '-6 days')`,
        [],
        (err, row) => err ? reject(err) : resolve(row ? row.n : 0)
      );
    }),
    new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(DISTINCT ip) AS n FROM pageviews
         WHERE day >= date('now', '-29 days')`,
        [],
        (err, row) => err ? reject(err) : resolve(row ? row.n : 0)
      );
    })
  ];
  Promise.all(queries)
    .then(([daily, weekly, monthly]) => res.json({
      daily, weekly, monthly,
      unit: "distinct IP addresses seen in page views",
      note: "Approximate. An IP address is not a verified unique person: shared networks merge people and mobile networks split them. See /api/v2/usage/summary for anonymous session counts."
    }))
    .catch(err => res.status(500).json({ error: err.message }));
});

// ========================
// API: /api/indexed?address=0x...
// Public read — checks whether an address has at least one indexed row
// in the whale feed (100k+ USDC/EURC only, same unique-txHash logic).
// Rate limit: 30 req/min per IP. Cache: 60 s per address.
// CORS: GET from any origin, no credentials.
// ========================
const indexedCache  = new Map();  // address → { ts, data }
const indexedRlHits = new Map();  // ip → [timestamp, ...]
const INDEXED_CACHE_TTL = 60_000; // 60 s
const INDEXED_RL_WINDOW = 60_000; // 1 min
const INDEXED_RL_LIMIT  = 30;

function indexedRlOk(ip) {
  const now  = Date.now();
  const prev = (indexedRlHits.get(ip) || []).filter(t => t > now - INDEXED_RL_WINDOW);
  if (prev.length >= INDEXED_RL_LIMIT) return false;
  prev.push(now);
  indexedRlHits.set(ip, prev);
  return true;
}

app.get("/api/indexed", (req, res) => {
  // CORS — GET from any origin, no credentials
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET");
  res.setHeader("Vary", "Origin");

  const addr = String(req.query.address || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) {
    return res.status(400).json({ error: "Invalid address" });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown");
  if (!indexedRlOk(ip)) {
    return res.status(429).json({ error: "rate_limited", retryAfterSec: 60 });
  }

  // Cache hit
  const hit = indexedCache.get(addr);
  if (hit && Date.now() - hit.ts < INDEXED_CACHE_TTL) {
    return res.json(hit.data);
  }

  // One row per txHash: pick MAX(amount) to avoid counting IN+OUT twice
  db.get(
    `SELECT w.txHash, w.token, w.amount, w.timestamp
     FROM whales w
     INNER JOIN (
       SELECT txHash, MAX(amount) AS max_amount
       FROM whales
       WHERE lower(wallet) = ?
       GROUP BY txHash
     ) best ON w.txHash = best.txHash AND w.amount = best.max_amount
     WHERE lower(w.wallet) = ?
     GROUP BY w.txHash
     ORDER BY w.timestamp DESC
     LIMIT 1`,
    [addr, addr],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });

      let data;
      if (row) {
        const amt = Number(row.amount || 0);
        const human = amt >= 1e9  ? (amt / 1e9).toFixed(2).replace(/\.?0+$/, "") + "B"
                    : amt >= 1e6  ? (amt / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M"
                    : amt >= 1e3  ? (amt / 1e3).toFixed(1).replace(/\.?0+$/, "") + "K"
                    : String(Math.round(amt));
        const token = String(row.token || "").toUpperCase();
        data = {
          indexed:    true,
          lastAmount: human,
          token:      token === "EURC" ? "EURC" : "USDC",
          lastTs:     row.timestamp ? new Date(row.timestamp).toISOString() : null
        };
      } else {
        data = { indexed: false };
      }

      indexedCache.set(addr, { ts: Date.now(), data });
      res.json(data);
    }
  );
});

app.use(errorHandler());

app.listen(PORT, () => {
  console.log(`🌐 Dashboard: http://localhost:${PORT}`);
});

module.exports = app;
