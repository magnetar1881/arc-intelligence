# Lensora V2 progress

Authoritative spec: `docs/LENSORA_V2_SPEC.md` (37 sections). Branch: `feature/lensora-v2-intelligence-security`.
Rules: no push to main, no deploy, no production access, no secrets, no fabricated data.
Status legend: `done` implemented and tested, `partial` implemented but not fully verified, `blocked` external dependency, `todo` not started.

## Verified Arc facts used by the design (sources checked 2026-11-30)

- Finality is deterministic (BFT, no reorgs, no confirmation window): https://docs.arc.io/arc/concepts/deterministic-finality.md and https://docs.arc.io/integrate/wallets/transaction-lifecycle.md. The head margin is therefore NOT a reorg guard. It only avoids the documented load-balancer `-32014` lag.
- Native USDC system emitter logs every explicit USDC transfer at 18 decimals; ERC-20 USDC logs a 6 decimal twin for ERC-20 calls; zero-value and self transfers emit no system log; gas and block rewards emit no log: https://docs.arc.io/arc/references/usdc-system-events.md
- Official mainnet contract addresses: https://docs.arc.io/arc/references/contract-addresses.md
- Measured on the live chain (diagnostics, 2 runs): about 1.97 blocks/s, about 310k native USDC + EURC logs/day, about 500 bytes per stored record with 3 indexes.

## Phase checklist

| Phase | Scope | Status |
|---|---|---|
| P0 | Progress doc, Arc semantics, repo inspection | done |
| P1 | Config, SQLite wrapper, additive migrations, canonical transfers, atomic store | done (14 tests) |
| P2 | Adaptive scanner (checkpoint, backoff, adaptive batch, timestamps) | done (27 tests, live smoke on 306 real blocks) |
| P3 | Mode wiring (legacy/shadow/adaptive), shadow report, legacy compat, retention, disk guard, temp-DB cleanup | done (15 tests) |
| P4 | Developer API v2, caching, rate limiting, health, OpenAPI, whale/wallet/flow queries, compat feed | done (14 tests + live app smoke) |
| P5 | Protocol registry (official sources), group flows, protocol routes | done (7 tests) |
| P6 | Lensora Sentinel (sources, rules, alerts, bounded graph, routes) | done (18 tests; external sources blocked with probe evidence; shipped incident file empty) |
| P7 | Signals redesign, AI context, usage analytics, watch cursor | done (21 tests; no webhooks/Web Push: see limitations) |
| P8 | Frontend, SEO, docs, benchmark, final matrix | todo |

## Spec section matrix

Updated at every phase commit. Final classification is reported in the pull request.

| # | Section | Status |
|---|---|---|
| 1-2 | Objective, workflow | in progress |
| 3 | Resource constraints | todo |
| 4 | Production observations | n/a (reference) |
| 5 | Arc semantics | partial (docs verified, live receipts: see P1) |
| 6 | RPC diagnostics | done (PR 01, commit 7964822) |
| 7 | Adaptive scanner | todo |
| 8 | Shadow mode | todo |
| 9 | Database architecture | todo |
| 10 | Historical compatibility | todo |
| 11 | Retention and disk | todo |
| 12 | Whale Radar | todo |
| 13 | Wallet Intelligence | todo |
| 14 | Capital Flow Intelligence | todo |
| 15 | Protocol Intelligence | todo |
| 16 | Sentinel | todo |
| 17 | Security sources | todo |
| 18 | Privacy and cross-chain | todo |
| 19 | Alert classification | todo |
| 20 | Watchlist | todo |
| 21 | Signal engine | todo |
| 22 | AI | todo |
| 23 | Developer API | todo |
| 24 | Dashboard | todo |
| 25 | SEO, AEO, GEO | todo |
| 26 | Analytics | todo |
| 27 | Swap/Peach/Bridge/Send protection | todo (verified by diff at the end) |
| 28 | Caching | todo |
| 29 | Security hardening | todo |
| 30 | Monitoring | todo |
| 31 | Tests | todo |
| 32 | Performance | todo |
| 33 | Configuration | todo |
| 34 | Deployment and rollback | todo |
| 35 | Documentation | todo |
| 36 | Acceptance criteria | todo |
| 37 | Deliverables | todo |
