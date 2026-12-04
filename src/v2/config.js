"use strict";
// Lensora V2 configuration (spec section 33). Safe defaults, strict validation.
// Nothing resource-intensive is enabled unless the operator opts in.

const path = require("path");

class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid Lensora V2 configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const MODES = ["legacy", "shadow", "adaptive"];
const HARD = { batchMax: 500, pollMinMs: 1000, pollMaxMs: 60000 };

function loadConfig(env = process.env) {
  const problems = [];

  const int = (key, def, min, max) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return def;
    if (!/^-?\d+$/.test(String(raw).trim())) { problems.push(`${key} must be an integer`); return def; }
    const n = Number(raw);
    if (n < min || n > max) { problems.push(`${key} must be between ${min} and ${max}`); return def; }
    return n;
  };
  const bool = (key, def) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return def;
    if (raw === "true") return true;
    if (raw === "false") return false;
    problems.push(`${key} must be "true" or "false"`);
    return def;
  };
  // Comma separated block numbers (at most 100). Used only for explicit operator acceptance of known-bad blocks.
  const blockList = (key) => {
    const raw = env[key];
    if (raw === undefined || String(raw).trim() === "") return [];
    const parts = String(raw).split(",").map((x) => x.trim()).filter(Boolean);
    if (parts.length > 100 || parts.some((x) => !/^\d{1,12}$/.test(x))) { problems.push(`${key} must be up to 100 comma separated block numbers`); return []; }
    return [...new Set(parts.map(Number))];
  };
  const oneOf = (key, def, allowed) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return def;
    if (!allowed.includes(raw)) { problems.push(`${key} must be one of ${allowed.join(", ")}`); return def; }
    return raw;
  };

  const mode = oneOf("SCANNER_MODE", "legacy", MODES);
  const batchMin = int("SCANNER_BATCH_MIN", 1, 1, HARD.batchMax);
  const batchMax = int("SCANNER_BATCH_MAX", 500, 1, HARD.batchMax);
  const batchInitial = int("SCANNER_BATCH_INITIAL", 50, 1, HARD.batchMax);
  if (batchMin > batchMax) problems.push("SCANNER_BATCH_MIN must not exceed SCANNER_BATCH_MAX");
  if (batchInitial < batchMin || batchInitial > batchMax) problems.push("SCANNER_BATCH_INITIAL must be within the min/max batch size");

  const backoffMinMs = int("SCANNER_BACKOFF_MIN_MS", 2000, 100, 600000);
  const backoffMaxMs = int("SCANNER_BACKOFF_MAX_MS", 60000, 100, 3600000);
  if (backoffMinMs > backoffMaxMs) problems.push("SCANNER_BACKOFF_MIN_MS must not exceed SCANNER_BACKOFF_MAX_MS");

  const startBlockRaw = env.SCANNER_START_BLOCK;
  let startBlock = null; // null = start at the chain head when first run (plus lookback)
  if (startBlockRaw !== undefined && startBlockRaw !== "") {
    if (!/^\d+$/.test(startBlockRaw)) problems.push("SCANNER_START_BLOCK must be a non-negative integer");
    else startBlock = Number(startBlockRaw);
  }

  const cfg = {
    scanner: {
      mode,
      enabled: env.SCANNER_ENABLED === "true", // existing flag is preserved and still required
      chainId: 5042,
      startBlock,
      startLookbackBlocks: int("SCANNER_START_LOOKBACK_BLOCKS", 0, 0, 50000000),
      pollMs: int("SCANNER_POLL_MS", 5000, HARD.pollMinMs, HARD.pollMaxMs),
      batchMin, batchMax, batchInitial,
      concurrency: 1,
      rpcTimeoutMs: int("SCANNER_RPC_TIMEOUT_MS", 10000, 1000, 120000),
      retryMax: int("SCANNER_RETRY_MAX", 3, 0, 10),
      backoffMinMs, backoffMaxMs,
      // Arc has deterministic finality (no reorgs). The margin only avoids the documented
      // load-balancer lag (-32014), it is not a confirmation count.
      finalityPolicy: oneOf("SCANNER_FINALITY_POLICY", "deterministic", ["deterministic"]),
      headMargin: int("SCANNER_HEAD_MARGIN", 2, 0, 100),
      acceptIntegrityBlocks: blockList("SCANNER_ACCEPT_INTEGRITY_BLOCKS"),
      timestampBatch: int("SCANNER_TIMESTAMP_BATCH", 25, 1, 100),
      timestampCacheSize: int("SCANNER_TIMESTAMP_CACHE", 4096, 64, 100000),
      whaleThreshold: 100000, // product definition, intentionally not configurable
    },
    shadow: {
      durationMin: int("SHADOW_DURATION_MIN", 60, 1, 1440),
      dbPath: env.SHADOW_DB_PATH || path.join(__dirname, "../../data/shadow.db"),
    },
    db: { path: env.V2_DB_PATH || path.join(__dirname, "../../data/whale.db") },
    retention: {
      rawDays: int("RETENTION_RAW_DAYS", 7, 1, 90),
      metricsDays: int("RETENTION_METRICS_DAYS", 30, 1, 365),
      activeDays: int("RETENTION_ACTIVE_DAYS", 35, 2, 365),
      batchRows: int("RETENTION_BATCH_ROWS", 5000, 100, 50000),
      signalsDays: int("RETENTION_SIGNALS_DAYS", 400, 30, 3650),
    },
    disk: {
      minFreeGiB: int("DISK_MIN_FREE_GIB", 5, 1, 1000),
      growthBudgetGiB: int("DB_GROWTH_BUDGET_GIB", 5, 1, 1000),
    },
    features: {
      sentinel: bool("SENTINEL_ENABLED", false),
      protocolIntel: bool("PROTOCOL_INTEL_ENABLED", false),
      externalSecuritySources: bool("EXTERNAL_SECURITY_SOURCES_ENABLED", false),
      notifications: bool("NOTIFICATIONS_ENABLED", false), // reserved: nothing reads this flag, there is no server-side delivery
      ai: bool("V2_AI_ENABLED", false),
    },
    api: {
      rateLimitPerMin: int("API_RATE_LIMIT_PER_MIN", 120, 1, 100000),
      maxPageSize: int("API_MAX_PAGE_SIZE", 100, 1, 500),
      trustProxy: bool("TRUST_PROXY", false),
      opsToken: env.V2_OPS_TOKEN || "",
    },
    sentinel: {
      maxHops: int("SENTINEL_MAX_HOPS", 2, 1, 4),
      maxNodes: int("SENTINEL_MAX_NODES", 40, 1, 200),
      alertCooldownMin: int("ALERT_COOLDOWN_MIN", 30, 1, 1440),
      periodicMin: int("SENTINEL_PERIODIC_MIN", 5, 1, 60),
      curatedFile: env.SENTINEL_CURATED_FILE || "",
    },
    watch: {
      maxAddresses: int("WATCH_MAX_ADDRESSES", 20, 1, 100),
      defaultThresholdUnits: int("WATCH_DEFAULT_THRESHOLD", 100000, 1, 1000000000),
    },
    signals: { windowMin: int("SIGNAL_WINDOW_MIN", 30, 5, 1440), maxEvidence: int("SIGNAL_MAX_EVIDENCE", 20, 1, 100) },
    ai: { timeoutMs: int("AI_TIMEOUT_MS", 15000, 1000, 60000), maxContextChars: int("AI_MAX_CONTEXT_CHARS", 6000, 1000, 30000), rateLimitPerMin: int("AI_RATE_LIMIT_PER_MIN", 6, 1, 120), cacheTtlSec: int("AI_CACHE_TTL_SEC", 600, 10, 86400) },
    usage: { salt: env.USAGE_SALT || "" },
  };

  if (problems.length) throw new ConfigError(problems);
  return Object.freeze(cfg);
}

module.exports = { loadConfig, ConfigError, MODES, HARD };
