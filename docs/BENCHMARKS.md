# Benchmarks

Everything here was measured on the **development sandbox** (4 vCPU Xeon 2.6 GHz, 3.9 GiB RAM, Node 24.21, one process). The production VPS (2 vCPU, 3.7 GiB, shared with other services) was **not measured**. No production resource target is claimed as met.

## Method
`npm run v2:benchmark` replays a synthetic day through the real production modules in one process, offline (no RPC is called, the only network use is loopback HTTP to a local API instance):

1. Generate RPC-shaped logs, parse them and canonicalize them (scanner path).
2. Commit them with the real atomic store in 50-block batches, resolve timestamps and apply aggregates.
3. Replay a 5x density burst on top of the stored day.
4. Time direct queries and the real HTTP API (uncached, cached, 8 concurrent clients).
5. Measure the database file, WAL and per-table sizes (`dbstat`), then project storage.

The density of **300,000 transfers per day over 170,526 blocks (1.76 per block)** is an illustrative assumption taken from the RPC diagnostics' extrapolation, not a verified Arc volume. The address distribution (60,000 wallets, skewed), 0.4% whale share, 10% EURC and 30% ERC-20 twin share are assumptions too. The reproducible workload is seeded, and the benchmark test verifies the same arguments give the same row counts.

Run 1 (first execution) and run 2 (final, with WAL sampling added) differ by about 10%. During run 2 a few short unrelated commands (a dependency audit and some sub-second tests) ran on other cores, so treat both runs as a range, not as exact constants. Run 1 did not sample WAL size.

## Results

### One illustrative day (299,811 stored transfers, CPU-bound at full speed)
| Measure | Run 1 | Run 2 (final) |
|---|---|---|
| Wall time | 703 s | 758 s |
| CPU time / one-core fraction | 691 s / 0.983 | 744 s / 0.981 |
| Peak RSS / peak heap | 106 MB / 21 MB | 104 MB / 21 MB |
| Parse and canonicalize | 328,728 logs/s | 316,704 logs/s |
| Insert (atomic commit) | 1,435 rows/s | 1,299 rows/s |
| Aggregates | 608 rows/s | 571 rows/s |
| End to end | about 426 rows/s | 396 rows/s |
| Commit batch latency p50 / p95 / p99 / max | 60 / 77 / 87 / 113 ms | 67 / 81 / 90 / 123 ms |
| Peak WAL size | not sampled | 6.3 MB |
| Database file after the day | 269.6 MB | 269.6 MB |

Required real-time rate at this density: 3.47 transfers/s. Measured end-to-end throughput is about **114 times** that (run 2). The run saturates one core because it never waits; it is not a steady-state CPU reading.

**Estimated CPU at the real-time rate: about 0.9% of one core** for ingestion alone (3.47 / 396). This is an **extrapolation** that assumes cost scales linearly with row rate. It excludes the RPC wait, the API, Sentinel, signals, the rest of the Lensora process and every other service on the VPS.

### Burst: 5x density for 2,000 blocks (17,578 transfers, about 17 minutes of chain time)
| Measure | Run 1 | Run 2 (final) |
|---|---|---|
| Sustained throughput | 627 rows/s | 544 rows/s |
| Required real-time rate | 17.36 rows/s | 17.36 rows/s |
| Commit batch latency p50 / p95 / max | 273 / 329 / 334 ms | 332 / 379 / 391 ms |
| Peak RSS / peak heap | 141 / 32 MB | 139 / 33 MB |
| Peak WAL size | not sampled | 12.3 MB |
| Database file after burst | n/a | 284.6 MB |

The burst is processed about 31 times faster than it arrives. Batch latency rises with batch size (about 440 rows per batch instead of 88), which is expected.

### Queries (function level, after the day and the burst)
| Query | p50 | p95 | p99 |
|---|---|---|---|
| Whale feed, 25 rows | 0.96 ms | 1.41 ms | 10.07 ms |
| Wallet profile, cold wallet | 1.11 ms | 1.19 ms | 1.46 ms |
| Wallet profile, **hottest synthetic wallet** | 97.3 ms | 105.2 ms | 113.7 ms |
| Daily flows, 14 days | 0.48 ms | 0.55 ms | 1.04 ms |

The hot-wallet profile scans a bounded number of that wallet's retained rows and is the slowest query by two orders of magnitude. The API caches it for 10 seconds, but the first request after expiry pays this cost. A very active real wallet could be slower or faster than this synthetic one.

### HTTP API over loopback (run 2)
| Endpoint | Uncached p50 / p95 | Cached p50 / p95 | 8 concurrent clients |
|---|---|---|---|
| `/whales?limit=25` | 50.7 / 92.7 ms | 1.07 / 1.68 ms | 1,066 req/s |
| `/wallets/{hot wallet}` | 95.4 / 110.3 ms | 0.73 / 1.16 ms | 2,673 req/s |
| `/flows/daily?days=7` | 1.4 / 5.0 ms | 0.44 / 0.57 ms | 4,402 req/s |
| `/coverage` | 50.5 / 59.9 ms | 0.36 / 0.47 ms | 4,144 req/s |

Uncached figures use 10 samples, so their p95 is the maximum and only indicative. These are loopback latencies without TLS, Nginx or network distance.

## Storage
Measured after one day (299,811 rows), per object:

| Object | Size |
|---|---|
| `v2_transfers` table | 107.8 MB |
| Its four indexes (to, from, indexed, block) | 42.1 + 42.1 + 28.1 + 27.1 MB |
| `v2_wallet_stats` | 11.1 MB |
| `v2_daily_active` | 10.3 MB |
| Whale rows and their indexes | about 0.8 MB |

- Raw transfer rows with all indexes: **825 bytes per row**. All V2 tables together: 899 bytes per stored transfer.
- **7-day raw retention at this density: about 1.73 GB** (default retention 7 days).
- Steady-state estimate at this density: raw 1.73 GB + active-address sets kept 35 days 0.36 GB + wallet statistics 0.011 GB (bounded here by the synthetic 60,000-wallet pool; real growth follows real wallet cardinality) = **about 2.1 GB**. Whale rows add about 0.29 GB per year.
- This excludes the legacy tables, protocol and group aggregates, signals, alerts and usage rows, which the benchmark did not exercise.
- Retention never runs `VACUUM`. Deleted rows leave free pages inside the file; the file only shrinks if the operator vacuums.

## Reading the numbers against the operational targets
| Target (spec section 3) | Evidence | Status |
|---|---|---|
| Memory below 750 MB | Benchmark process peak RSS 104 to 141 MB (ingestion and a local API only, in the sandbox). The existing app already uses about 220 MB in production | **Not verified on the VPS.** The whole Lensora process was never measured with V2 running |
| CPU below 20% of VPS capacity | Estimated 0.9% of one core for ingestion alone, extrapolated | **Not verified.** Extrapolation only, excludes everything else |
| One concurrent scanner RPC request | Enforced by the RPC client, covered by tests | Verified by tests |
| About 5 GiB database growth budget | Estimated 2.1 GB steady state at the assumed density | **Estimate only.** Depends on the real daily volume, which was measured by the diagnostics only as a two-run extrapolation that varied about 2x between windows |
| Keep 5 GiB free | Disk guard pauses indexing below the threshold, covered by tests | Verified by tests, not on the VPS |

At twice the assumed volume the raw tier would need about 3.5 GB for 7 days. If real volume exceeds the budget, lower `RETENTION_RAW_DAYS`.

## Limitations of these benchmarks
- Single sandbox process, not the VPS, and no other services competing for CPU or disk.
- SQLite write throughput depends on the disk; the sandbox disk is not the VPS disk.
- A synthetic workload does not reproduce real address concentration, so hot-wallet and active-address costs may differ.
- The scanner's real RPC latency (about 60 ms in the diagnostics) is not part of these figures.
- No soak test over days was run.

To reproduce: `npm run v2:benchmark` (about 12 minutes), or a quick smoke run with `npm run v2:benchmark -- --events 3000 --blocks 400 --api-requests 20`. The report is written to `benchmark-report.json`, which is git-ignored.
