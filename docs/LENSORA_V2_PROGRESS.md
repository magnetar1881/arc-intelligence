# Lensora V2 progress and final acceptance matrix

Authoritative spec: `docs/LENSORA_V2_SPEC.md` (37 sections). Branch: `feature/lensora-v2-intelligence-security`, base `1f84cce`.
Rules followed: no push, no pull request, no deploy, no production access, no merge into main, no secrets, no fabricated data.

## Classification legend
- **Tested**: implemented and covered by automated tests that ran green (196 of 196, three consecutive runs).
- **Unverified**: implemented, but a required part of the verification was not possible here (real browser, live provider, the VPS, real production data).
- **Partial**: some required parts exist, others do not.
- **Blocked**: needs an external dependency or information that is not available.
- **Not implemented**.

## Verified Arc facts used by the design (checked 2026-11-30)
- Finality is deterministic, no reorgs: https://docs.arc.io/arc/concepts/deterministic-finality.md and https://docs.arc.io/integrate/wallets/transaction-lifecycle.md. The head margin only avoids the documented load-balancer `-32014` lag; it is not a reorg guard.
- Native USDC system emitter logs explicit transfers at 18 decimals, ERC-20 calls also log at 6 decimals, zero-value and self transfers emit no system log, gas and rewards emit no log: https://docs.arc.io/arc/references/usdc-system-events.md
- Official mainnet addresses: https://docs.arc.io/arc/references/contract-addresses.md ; Peach: https://docs.peach.ag/documentation/arc/aggregator/contract-address
- Measured live (two runs): about 1.97 blocks/s, about 310k native USDC and EURC logs/day (varied about 2x between windows).

## Phases
| Phase | Scope | Status |
|---|---|---|
| P0 | Progress doc, Arc semantics, repo inspection | done |
| P1 | Config, SQLite wrapper, migrations, canonical transfers, atomic store | done, tested |
| P2 | Adaptive scanner, RPC client | done, tested, live smoke over 306 real blocks |
| P3 | Modes, shadow, legacy compatibility, retention, disk guard | done, tested |
| P4 | Developer API, cache, rate limit, health, OpenAPI | done, tested, real app smoke |
| P5 | Protocol registry from official sources, group flows | done, tested |
| P6 | Sentinel | done, tested, external feeds blocked |
| P7 | Signals, AI context, analytics, watch cursor | done, tested |
| P8 | Frontend, SEO, docs, benchmark, smoke, matrix | done, see limits below |

## Final matrix: the 37 specification sections
| # | Section | Class | Evidence and caveats |
|---|---|---|---|
| 1 | Project objective | Tested | Everything below. The pull request itself was intentionally not created |
| 2 | Repository and workflow | Tested | Dedicated branch, one local commit per phase, this persistent document, no push |
| 3 | Resource constraints | Unverified | Enforced and tested (review R5): one RPC request at a time, bounded caches and queues, batch cap 500, free-disk and database-growth limits that pause ingestion in the adaptive scanner, shadow runs and backfill, fail-closed when disk cannot be measured, WAL and SHM counted, a growth baseline stored twice that a restart cannot reset. The 750 MB, 20% CPU and 5 GiB targets were **not measured on the VPS** (`docs/BENCHMARKS.md`) |
| 4 | Existing production observations | Tested | Used as input. Legacy data is treated as partial coverage with provenance, never rewritten |
| 5 | Arc semantics | Tested | Docs verified, twin matching tested, live sample of 306 blocks (439 transfers, 132 twins matched, 0 unmatched, 0 malformed). Not compared receipt by receipt against a second source |
| 6 | RPC diagnostics | Tested | Two live runs, 17 of 17 requests ok, temporary database cleanup tested on success, failure, timeout and real SIGTERM |
| 7 | Adaptive block scanner | Tested | Contiguous coverage, durable checkpoint, adaptive batch, 429, range limits, timeouts, backoff, retry limit, outage, restart, failed commit, shutdown. Review R7: every log response is validated, a malformed, out-of-range or conflicting record blocks the range instead of being dropped, block responses are checked, and aggregation drains independently of timestamp resolution (R3). **No multi-day live soak was run** |
| 8 | Shadow mode | Unverified | Isolation by real filesystem identity (symlinks and hard links rejected), guaranteed cleanup, cancellation, resource guard and a side-by-side comparison per transaction, wallet side and asset are tested with a scripted chain and a synthetic legacy database (R10). It was never run live next to the real legacy scanner |
| 9 | Database architecture | Tested | Eight additive, idempotent migrations, canonical identity, range ledger, replay safety. Connection-level transaction isolation with a single write lock and read-only read connections (R4). Server-side watch rule storage does not exist by design (watchlists stay in the browser) |
| 10 | Historical compatibility | Unverified | The legacy `direction` column is the CCTP bridge direction (NULL for ordinary transfers); transfer direction is derived from `type`. Tested on a synthetic legacy database, **not on the real production database** |
| 11 | Retention and disk | Tested | 7-day raw default, evidence and aggregates kept, replay safe after deletion, bounded batches, no automatic VACUUM. Review R6: per-day address counts are sealed atomically before pruning, so partial pruning never changes a reported number; late backfills mark a sealed count as not exact. Unprocessed evidence reaching the retention limit becomes a durable processing-loss event (R8). Disk behaviour on the VPS not measured |
| 12 | Whale Radar | Tested | 100,000 threshold unchanged, one wallet per row, exact amounts, mint and burn separate, cursor pagination, coverage metadata. Page tested in a DOM stub only |
| 13 | Wallet Intelligence | Tested | USDC and EURC kept apart, Wallet Activity Score with documented components, no balance or profit claims. Live balances stay on the existing wallet page |
| 14 | Capital flow | Tested | UTC days, gross versus mint and burn, internal transfers excluded. Review R2: a day is complete only when chain-time segment evidence spans it and nothing pending or accepted-as-exception may belong to it; zero activity is distinct from missing data; exact decimal totals; percentage changes only for complete periods |
| 15 | Protocol Intelligence | Partial | Registry, loader, flows and API work. Only 5 protocols with 17 addresses from official sources (Circle CCTP, Circle Gateway, StableFX, USYC, Peach). No DEX, lending or other protocol is registered because no verified source was found. No TVL or liquidity is claimed |
| 16 | Sentinel | Tested | Deterministic rules, evidence links, revocation and correction, bounded graph. Review R8: evaluation is durable and replay safe (queue, per-consumer cursor, backoff, dead letters, exact retention pinning, loss events, lag in protected diagnostics). Ships with **no incidents** |
| 17 | Security sources | Blocked | Forta and Chainabuse need credentials, ScamSniffer is a chain-agnostic GPL-3.0 list, BlockSec access is unverified, DeFiHackLabs lists no Arc incident (`docs/SECURITY_SOURCES.md`). Only the manual verified-record adapter is enabled |
| 18 | Privacy and cross-chain | Partial | Visibility boundaries at verified bridge and privacy contracts are implemented and tested. No privacy contract on Arc is registered (none verified), and no destination-chain tracing exists |
| 19 | Alert classification | Tested | Severity and confidence separate, deterministic matrix, dedupe, revocation history |
| 20 | Watchlist and monitoring | Partial | 20-wallet cap, IN and OUT delivered as distinct events at any page size, in-app history, security events, explicit `cursor_expired` (R1). **Webhooks, Web Push and any delivery while no page is open are not implemented**, and `NOTIFICATIONS_ENABLED` is reserved and inactive (`docs/WATCH_AND_NOTIFICATIONS.md`) |
| 21 | Signal engine | Tested | Evidence-based rules, per-rule confidence, fingerprint dedupe, legacy signals marked; durable consumer, so no row of a batch is skipped (R8). Not validated against real production activity |
| 22 | AI and Ask Arc | Unverified | Bounded context, untrusted text fenced, answer guard, deterministic fallback, timeout, rate limit, all tested with an injected provider. **No live model call was made** |
| 23 | Developer API | Tested | Versioned read-only API, OpenAPI generated from the real routes, pagination, rate limits, curl and JavaScript examples on `/developers` |
| 24 | Dashboard | Unverified | Eight pages with honest empty states. Tested by running the real page scripts against the real API in a DOM stub. **Not tested in a real browser** (layout, responsive behaviour, accessibility, focus) |
| 25 | SEO, AEO, GEO | Unverified | Titles, descriptions, canonicals, sitemap, robots, llms.txt and JSON-LD on Overview, Developers and Methodology are checked. `<head>` of `index.html` is untouched so the production Search Console tag cannot conflict, but that tag lives only on the VPS and was not seen |
| 26 | Analytics | Tested | Anonymous sessions, no addresses, no raw IP, allow-listed features. Needs the V2 database (adaptive mode). The legacy visitors endpoint now states it counts distinct IP addresses |
| 27 | Swap, Peach, Bridge, Send protection | Tested | Files byte-identical to `1f84cce`, served unchanged, execute routes 403, CSP `connect-src` identical. **No transaction was created and no signature requested** |
| 28 | Caching | Tested | Bounded TTL, request coalescing, invalidation after indexing, stale marked. Live balances and transaction status are not served by V2 |
| 29 | Security hardening | Partial | Done and tested: input validation, parameterized SQL, DOM injection prevention, headers (`nosniff`, `Referrer-Policy`, `X-Frame-Options`), error sanitization, body limits, rate limiting, protected diagnostics, no SSRF surface. **Open**: 45 known dependency vulnerabilities (3 critical, 24 high; pre-existing, lockfile unchanged), analysed in `docs/DEPENDENCY_AUDIT.md`; CSP still allows `unsafe-inline`; older routes were not individually re-audited. No professional audit |
| 30 | Monitoring and health | Tested | Public sanitized health with six states naming the real pause reason, never healthy with a gap or a processing loss, protected diagnostics with lag, ranges, RPC counters, WAL and DB size, memory, CPU time, disk, consumer lag and failures, source freshness. No external alerting |
| 31 | Testing | Tested | 291 tests in the repository (289 in a clean `npm ci` copy without git history, where two named base-commit comparisons are skipped), offline, real modules. No browser end-to-end tests |
| 32 | Performance validation | Unverified | Benchmark executed three times and tested; re-run after the review fixes (`docs/BENCHMARKS.md`). Results are from the sandbox, not the VPS |
| 33 | Configuration and flags | Tested | Validated, documented, safe defaults checked from code and `.env.example`. `NOTIFICATIONS_ENABLED` is reserved and inactive |
| 34 | Deployment and rollback | Unverified | `docs/DEPLOYMENT.md` written (WAL-aware backup, shadow, activation, resource limits and recovery, integrity failures, rollback, no destructive git). It was never executed on a server. After an adaptive period, restoring the old code leaves the legacy tables without rows for that period |
| 35 | Product documentation | Tested | README and `docs/`, no unverified partnership or adoption claims. Not reviewed by anyone else yet |
| 36 | Acceptance criteria | see below | |
| 37 | Deliverables | Partial | All but the pull request URL (intentionally not created) and a production build step (the project has none to run) |

## Section 36: acceptance criteria
| Criterion | Class |
|---|---|
| No intentional block skipping | Tested |
| Durable checkpoints, safe recovery | Tested |
| Correct canonical stablecoin handling | Tested |
| No aggregate inflation on replay | Tested |
| Whale threshold preserved | Tested |
| Existing production records preserved | Tested (synthetic data) |
| Reliable transfer direction | Tested |
| Separate USDC and EURC accounting | Tested |
| Capital flow analytics | Tested |
| Protocol intelligence | Partial (5 official protocols) |
| Sentinel monitoring, evidence-linked alerts | Tested (no external feed) |
| Honest privacy limitations | Tested |
| Developer API documentation | Tested |
| Resource-aware retention | Tested |
| Bounded RPC and memory | Tested mechanisms, VPS not measured |
| Swap, Peach, Bridge, Send and signing safeguards preserved | Tested |
| No custody, no mandatory paid service | Verified by code review and dependency diff (no new dependency) |
| No automatic production activation | Tested (legacy default, features off) |
| No fabricated data | Tested (empty states, no shipped incidents) |
| No push to main, no production database or secrets committed | Verified (`git ls-files`, secret scan, ignored files) |

## Independent review remediation (R1 to R12)
Every confirmed finding has regression tests; where the old behaviour could be reproduced, the same test fails on the old code. Details, changed files and evidence: `docs/REMEDIATION_REPORT.md`.

| Item | Finding | Status |
|---|---|---|
| R1 | Watch cursor lost the IN or OUT event of a transfer and starved on hot blocks | Fixed, tested |
| R2 | Capital-flow day marked complete from the date alone; zero versus missing; truncated totals | Fixed, tested |
| R3 | Aggregation depended on timestamp resolution; concurrent calls counted rows twice | Fixed, tested |
| R4 | Unrelated statements joined, or were rolled back with, another transaction | Fixed, tested |
| R5 | Growth budget only reported; baseline set late; disk failure treated as healthy; shadow and backfill unguarded | Fixed, tested |
| R6 | Partly pruned address sets overrode complete counts; unsafe late backfills | Fixed, tested |
| R7 | Malformed records dropped while the range was committed; responses not validated | Fixed, tested |
| R8 | Sentinel and signals evaluated in memory only; first 200 rows per batch only | Fixed, tested; processing-loss events added |
| R9 | Usage analytics and cache invalidation never attached in the real startup order | Fixed, tested (in process and as a spawned app) |
| R10 | Shadow isolation checked paths only; no guaranteed cleanup; coarse comparison | Fixed, tested |
| R11 | Dependency security investigation | Done (`docs/DEPENDENCY_AUDIT.md`), nothing upgraded |
| R12 | Portability, `npm ci`, benchmark re-run | Done; see `docs/TESTING.md`, `docs/BENCHMARKS.md` |
