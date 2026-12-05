# Lensora V2 architecture

Lensora observes USDC and EURC on Arc mainnet (chain ID 5042). It does not hold funds, sign for users or execute swaps and bridges on the server.

```
                    Arc RPC (one request at a time, bounded, backoff)
                                   |
                         AdaptiveScanner (src/v2/scanner.js)
        5 s poll · batch 1..500 adapts to latency/size/errors · durable checkpoint
                                   |
                  parseLog -> canonicalize (src/v2/transfer-core.js)
     native USDC (18 dec) is canonical; its ERC-20 twin (6 dec) is matched, not double counted
                                   |
                    Store.commitRange  -- ONE SQLite transaction --
        v2_transfers | v2_whales | wallet stats | range ledger | checkpoint
                                   |
           block timestamps (batched RPC, cached) -> applyAggregates (exactly once per row)
     daily metrics | active sets | protocol and label group flows | wallet first/last seen
                                   |
                 finalize hooks (never break ingestion)
              /                    |                      \
   Sentinel (rules,        SignalEngine           Usage / Retention /
   alerts, bounded graph)  (evidence-based)       Disk guard (maintenance timers)
              \                    |                      /
                    read-only API  /api/v2  (src/v2/api.js)
        cache + coalescing · rate limit · OpenAPI generated from route modules
                                   |
        static pages (public/*.html + v2.js, text-only rendering) · Ask Arc (bounded context)
```

## Modes

| Mode | Legacy scanner | Adaptive scanner | Writes to |
|---|---|---|---|
| `legacy` (default) | runs | off | existing tables only |
| `shadow` | runs | runs for `SHADOW_DURATION_MIN` | adaptive data goes to an isolated database |
| `adaptive` | off | runs (single writer) | V2 tables in `V2_DB_PATH` |

Nothing switches mode automatically. Legacy mode never creates V2 tables.

## Data model (additive, versioned migrations)

All objects are `v2_*`. Migrations only `CREATE ... IF NOT EXISTS` and a guard rejects anything else (no DROP, no ALTER of legacy tables, no DELETE).

| Area | Tables |
|---|---|
| Ingestion | `v2_meta`, `v2_range_ledger`, `v2_scanner_gaps`, `v2_transfers`, `v2_whales`, `v2_wallet_stats` |
| Aggregates | `v2_daily_metrics`, `v2_daily_active`(+summary), `v2_group_daily`, `v2_group_active`(+summary) |
| Registry | `v2_protocols`, `v2_protocol_addresses`, `v2_labels` |
| Security | `v2_sec_sources`, `v2_sec_incidents`, `v2_sec_addresses`, `v2_sec_evidence`, `v2_sec_transfers`, `v2_sec_alerts`, `v2_sec_alert_events`, `v2_alert_state` |
| Product | `v2_signals`, `v2_usage`, `v2_ops_metrics`, `v2_schema_migrations` |

Identity of a transfer is `(chain_id, tx_hash, log_index)`. Amounts are stored as lossless decimal strings and summed with BigInt. The range ledger records which blocks were committed, so replaying a range (even after raw rows were deleted by retention) cannot inflate aggregates.

## Invariants

- The checkpoint advances only inside the same transaction that stored the range, and never past an uncommitted range.
- A failed range is retried; it is never skipped. Open gaps make health `degraded`.
- Retention deletes only aggregated raw rows older than the window. Whale rows, aggregates, security evidence and the ledger are kept. `VACUUM` is never run.
- No LLM call exists on the scanner path.
- External text (labels, incident titles, source notes) is validated, sanitized, and rendered as text only.

## Concurrency, durability and limits (review remediation)

- **One write lock, transaction handles, read connections.** `src/v2/sqlite.js` serializes every statement on the writer connection and hands each transaction its own handle; an unrelated statement can never join, or be rolled back with, someone else's transaction. API reads use separate read-only connections. Nested transactions are savepoints.
- **Aggregation is a queue drain**, independent of timestamp resolution: rows with a known timestamp and `agg_state = 0` are selected, aggregated and flagged inside one transaction, so a crash or failure is recovered on the next tick and concurrent callers cannot count a row twice.
- **Durable consumers.** Sentinel and the signal engine read a persistent queue (`v2_consume_queue`) with a cursor per consumer. A row is queued in the same transaction that finalizes it. Failures back off, a poison row is dead-lettered with its payload, retention pins only the exact unprocessed rows, and unprocessed evidence that reaches the maximum retention limit becomes a permanent `v2_processing_loss` event.
- **Resource guard** (`resource-guard.js`): free disk, database growth budget and fail-closed measurement for the scanner, shadow runs and backfill, with a baseline stored twice and never reset by a restart.
- **Startup order.** The HTTP server is built before the adaptive store exists; `runtime.onStoreReady` attaches usage analytics and cache invalidation before the first block is ingested, and `runtime.stop()` releases timers, scanner, consumers and databases.
