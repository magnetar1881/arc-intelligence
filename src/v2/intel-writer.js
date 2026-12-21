"use strict";
// intel.json for the V2 adaptive pipeline. Same threshold, payload, prompt rules and fallback as the legacy
// src/scanner/blockScanner.js, which is not used when SCANNER_MODE=adaptive. It runs as a durable consumer
// (see consumers.js), so a crash or a failed write is retried, and it never touches the database schema.
//
// Parity notes (kept on purpose, see docs/INTEL.md):
// - Only transfers >= 500000 USDC/EURC write the file; 100k to 499,999 stay in the whale feed only.
// - The note request is sent on its own: the transaction prompt below plus a short system text, through createGroqLlm() (max_tokens 700),
//   not through the full Ask Arc prompt. That prompt (about 8,400 to 9,000 tokens) is larger than Groq's 8,000 tokens-per-minute request limit
//   for the model and every request failed with HTTP 413. A failed note is logged with the transaction hash and a sanitized reason.
// - The model is asked for a note only from 10,000,000 (src/appkit/ai-commentary.js). From 500000 to just below that the
//   record is still written, with a plain one-line note, and no request is made.
// - source and direction are null: the legacy CCTP detector compares against truncated 20-byte constants
//   and can never match, so legacy records carry no CCTP tag either.
// - fromScore/toScore/fromBehavior/toBehavior are null: the legacy whale score is only maintained by the legacy
//   scanner (frozen in adaptive mode) and the legacy stats query never returned a behavior column.

const fs = require("fs");
const path = require("path");
const { thresholdRaw, formatUnits, ASSET_DECIMALS } = require("./amounts");
const { rowToTransfer } = require("./aggregates");
const { AI_COMMENTARY_MIN_UNITS } = require("../appkit/ai-commentary");
const { createGroqLlm, guard } = require("./ai");

const INTEL_THRESHOLD = 500000; // same constant as the legacy scanner; deliberately not configurable
const DEFAULT_INTEL_PATH = path.join(__dirname, "../../data/intel.json");
const MAX_AGE_SEC = 3600; // an old event (catch-up, backfill) must never replace newer intel
const ASSETS = new Set(["USDC", "EURC"]);

const fmtAmt = (amount) => (amount >= 1e6 ? (amount / 1e6).toFixed(2) + "M" : amount >= 1e3 ? (amount / 1e3).toFixed(1) + "K" : String(amount));

// The legacy prompt, verbatim. The values that depend on stats the V2 path does not have are fixed to the legacy "unknown" wording.
function buildPrompt({ symbol, amount, sizeTier }) {
  const cctpLine = `Transfer type: same-chain (no CCTP detected)\n`;
  return `Write intel commentary for a whale transfer on Arc mainnet (chainId 5042). ` +
    `Output ONLY 2 to 4 plain English sentences. Nothing else.\n` +
    `\n` +
    `ABSOLUTE RULES — violating any of these makes the output wrong:\n` +
    `1. FORBIDDEN: any 0x address, any tx hash, any hex string. Say "the sender", "the receiver", "the counterparty" instead.\n` +
    `2. FORBIDDEN: raw numeric scores. Say "high-scoring wallet" or "low-scoring wallet" instead.\n` +
    `3. FORBIDDEN: markdown of any kind — no asterisks, no hashes, no bullets, no backticks, no bold, no italic, no lists.\n` +
    `4. FORBIDDEN: the word "testnet". This is Arc mainnet only.\n` +
    `5. FORBIDDEN: more than 4 sentences or any header/title line.\n` +
    `\n` +
    `STABLECOINS (USDC, EURC on Arc):\n` +
    `- Do not say the transfer will move price, peg, or market sentiment.\n` +
    `- Do not say it will drain or add protocol liquidity unless the to/from address was given to you as a pool or vault label.\n` +
    `- A 100k–few million USDC/EURC move is routine treasury or rebalancing.\n` +
    `- One clause max on size. No "caution: price impact".\n` +
    `- If you have no pool, bridge, or CCTP label for either address, say it is a transfer between wallets.\n` +
    `\n` +
    `REQUIRED content (all in plain prose, addresses already shown above UI):\n` +
    `- Size in human terms (e.g. "a very large move", "a mid-sized transfer").\n` +
    `- Which side looks stronger and why in one clause.\n` +
    `- One caution.\n` +
    `- If behavior is UNKNOWN, say it once. Do not invent labels.\n` +
    `- If transfer type is CCTP: mention it crossed chains via CCTP in one clause. No source chain unless destinationChain is present.\n` +
    `- If transfer type is same-chain: do NOT say bridge, CCTP, Gateway, or "from Ethereum".\n` +
    `\n` +
    `Transfer data (DO NOT repeat these values in your output):\n` +
    `Token: ${symbol}\n` +
    `Amount: ${amount.toLocaleString()} ${symbol} (tier: ${sizeTier})\n` +
    cctpLine +
    `Sender behavior: UNKNOWN\n` +
    `Receiver behavior: UNKNOWN\n` +
    `Token risk: n/a\n` +
    `\n` +
    `Write the 2-4 sentence commentary now. No addresses. No scores. No markdown:`;
}

// The small system text of the note request. The rules themselves are in buildPrompt(), which is sent as the user message.
const INTEL_SYSTEM = "You write short, factual commentary about stablecoin transfers on Arc mainnet. Follow the instructions in the user message exactly. Plain prose only: no markdown, no addresses, no transaction hashes.";

// A provider error can carry the organization identifier or a key. Nothing of that goes to the log: identifiers and keys are replaced,
// whitespace is collapsed and the text is cut. The part that explains the failure (status, limit and requested tokens) is kept.
function sanitizeError(err, max = 300) {
  let t = String((err && err.message) || err || "").replace(/\s+/g, " ").trim();
  t = t.replace(/\borg_[A-Za-z0-9]+/g, "org_<id>")
    .replace(/\bgsk_[A-Za-z0-9_-]{6,}/g, "<key>").replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "<key>")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<token>")
    .replace(/\b(api[_-]?key|authorization|secret|token|password)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1$2<redacted>");
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

class IntelWriter {
  constructor({ store, log = console, askArc = null, llm = null, lookupLabel = null, intelPath = DEFAULT_INTEL_PATH, now = Date.now, writeFile = fs.writeFileSync, aiTimeoutMs = 10000 }) {
    this.store = store; this.log = log; this.intelPath = intelPath; this.now = now; this.writeFile = writeFile; this.aiTimeoutMs = aiTimeoutMs;
    this.llm = llm; // (system, user) => text; by default createGroqLlm(), created on first use
    this.askArc = askArc || ((q) => this.groqNote(q)); // an injected askArc(question, who) still wins (tests, or a caller that wants Ask Arc)
    this.lookupLabel = lookupLabel || ((a) => require("../database/labels").lookupLabel(a));
    this.largeTier = Number(process.env.LARGE_TRANSFER_THRESHOLD || 250000); // same env as the legacy tier rule
    this.noteCache = new Map(); // txHash -> text, so a retried write does not call the model again
    this.stats = { written: 0, skippedStale: 0, lastError: null };
  }

  interested(t) { return t.kind === "TRANSFER" && ASSETS.has(t.asset) && t.assetRaw >= thresholdRaw(t.asset, INTEL_THRESHOLD); }

  attach() { this.store.consumers.register("intel", { interested: (t) => this.interested(t), handle: (rows) => this.handle(rows) }); }

  // The file holds one record, so only the latest large transaction of a batch can be its final content.
  async handle(rows) {
    const big = rows.filter((t) => this.interested(t)).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    if (!big.length) return;
    const latest = big[big.length - 1];
    const best = await this.largestOfTx(latest, big);
    if (!best) return;
    if (this.now() / 1000 - best.blockTimestamp > MAX_AGE_SEC) { this.stats.skippedStale += 1; this.log.log && this.log.log(`intel skip (older than ${MAX_AGE_SEC / 60} min) ${best.txHash}`); return; }
    const amount = Number(formatUnits(best.assetRaw.toString(), ASSET_DECIMALS[best.asset]));
    const sizeTier = amount >= this.largeTier ? "LARGE" : "STANDARD";
    const fromLbl = this.lookupLabel(best.from), toLbl = this.lookupLabel(best.to);
    const text = await this.note(best, amount, sizeTier);
    const intel = {
      at: new Date(this.now()).toISOString(), txHash: best.txHash, from: String(best.from).toLowerCase(), to: String(best.to).toLowerCase(),
      token: best.asset, amount, tier: sizeTier, source: null, direction: null,
      fromScore: null, toScore: null, fromBehavior: null, toBehavior: null,
      fromLabel: fromLbl ? fromLbl.label : null, toLabel: toLbl ? toLbl.label : null, text,
    };
    try { this.writeFile(this.intelPath, JSON.stringify(intel), "utf8"); }
    catch (e) { this.stats.lastError = e.message; this.log.error && this.log.error("intel.json write failed:", e.message); throw e; } // durable: retried
    this.stats.written += 1; this.noteCache.delete(best.txHash);
    this.log.log && this.log.log(`intel write ${best.txHash} ${amount}`);
  }

  // One record per transaction: the largest transfer, so a transaction with several transfers is never counted twice.
  async largestOfTx(latest, batchRows) {
    const rows = await this.store.db.all("SELECT * FROM v2_transfers WHERE chain_id = ? AND tx_hash = ? AND kind = 'TRANSFER'", [latest.chainId, latest.txHash]).catch(() => []);
    const all = [...rows.map(rowToTransfer), ...batchRows.filter((t) => t.txHash === latest.txHash)].filter((t) => this.interested(t));
    const amountOf = (t) => Number(formatUnits(t.assetRaw.toString(), ASSET_DECIMALS[t.asset]));
    return all.reduce((m, t) => (!m || amountOf(t) > amountOf(m) ? t : m), null);
  }

  // The model request: the focused transaction prompt on its own, checked by the same output guard Ask Arc applies.
  async groqNote(question) {
    if (!this.llm) this.llm = createGroqLlm();
    if (!this.llm) return { success: false, error: "no model key is configured" };
    const answer = String((await this.llm(INTEL_SYSTEM, question)) || "").trim();
    const verified = await this.store.db.get("SELECT COUNT(*) n FROM v2_sec_incidents WHERE status IN ('verified','corrected')").then((r) => r.n).catch(() => 0);
    const g = guard(answer, { security: { verifiedIncidents: verified } });
    return g.ok ? { success: true, answer } : { success: false, error: `the model note was rejected by the output guard (${g.reason})` };
  }

  async note(t, amount, sizeTier) {
    // Below the AI threshold no request is made at all (checked before anything else, on the exact amount).
    if (t.assetRaw < thresholdRaw(t.asset, AI_COMMENTARY_MIN_UNITS)) return `${fmtAmt(amount)} ${t.asset} transfer recorded.`;
    if (this.noteCache.has(t.txHash)) return this.noteCache.get(t.txHash);
    let text = null, failure = null;
    try {
      const timeout = new Promise((_, rej) => { const h = setTimeout(() => rej(new Error("model note timed out")), this.aiTimeoutMs); h.unref && h.unref(); });
      const a = await Promise.race([this.askArc(buildPrompt({ symbol: t.asset, amount, sizeTier }), "whale-agent"), timeout]);
      if (a && a.success && a.answer && String(a.answer).trim()) text = String(a.answer).trim();
      else failure = (a && a.error) || "the model returned no text";
    } catch (err) { failure = err; }
    if (!text) {
      this.log.error && this.log.error("intel model note failed", t.txHash, sanitizeError(failure)); // never silent, never a key or an organization id
      text = `${fmtAmt(amount)} ${t.asset} transfer recorded. Model note unavailable.`;
    }
    this.noteCache.set(t.txHash, text);
    if (this.noteCache.size > 50) this.noteCache.delete(this.noteCache.keys().next().value);
    return text;
  }
}

module.exports = { IntelWriter, buildPrompt, sanitizeError, INTEL_SYSTEM, INTEL_THRESHOLD, DEFAULT_INTEL_PATH, MAX_AGE_SEC };
