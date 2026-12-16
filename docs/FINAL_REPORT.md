# Lensora V2: final report for independent review

Branch `feature/lensora-v2-intelligence-security`, base commit `1f84cce`. Nothing was pushed, no pull request exists, production was not touched, main was not modified. The classification of every spec section is in `docs/LENSORA_V2_PROGRESS.md`.

## Executive summary
Lensora V2 adds an adaptive block scanner with durable checkpoints, a canonical USDC and EURC transfer model that counts each transfer once, replay-safe aggregates, retention with a disk guard, a versioned read-only API with OpenAPI, Wallet Intelligence, Capital Flows, a verified protocol registry, an evidence-based Sentinel, a redesigned signal engine, grounded AI context, privacy-conscious analytics, a cursor-based watch API and eight new pages. **Legacy mode is the default and every intensive feature is off**; nothing activates without the operator changing configuration.

## Database migration details
Four additive migrations create 26 `v2_*` tables and 14 indexes (all `IF NOT EXISTS`). A guard rejects any statement that is not a `v2_` create or insert. Legacy tables (`whales`, `wallets`, `tokens`, `token_wallets`, `signals`, `pageviews`, `subscriptions`, `watchlist`) are never altered. Legacy mode creates no V2 table. Run explicitly with `npm run v2:migrate` (`--dry` lists pending work); shadow and adaptive start run it automatically.

## Security findings and mitigations
| Finding | Status |
|---|---|
| Free-text exception messages and stack traces could reach API clients (22 call sites in older routes) | **Mitigated**: 5xx bodies are replaced by short codes, a final handler never returns exception text, server logs redact URLs, long hex and key=value secrets (tested) |
| Missing `Referrer-Policy` and `X-Frame-Options` | **Mitigated** (tested). CSP unchanged |
| Address-shaped values could be sent as an analytics session id | **Mitigated**: rejected (tested) |
| Free-text from chain data and incident records reaching AI prompts and pages | **Mitigated**: sanitized, fenced as untrusted data, rendered with `textContent` only (tested) |
| Visitor endpoint implied unique people | **Mitigated**: states it counts distinct IP addresses (tested) |
| `npm audit --omit=dev`: 46 vulnerabilities (3 critical: `form-data`, `proxy-addr`, `request`; 25 high, mostly through the Circle SDK packages and an unused bot dependency (since removed)) | **Open, pre-existing**: `package-lock.json` is identical to the base commit and no dependency was added. Fixing needs SDK upgrades that could break Swap and Bridge. Not auto-fixed. Needs a reviewed upgrade plan |
| CSP allows `unsafe-inline` scripts and styles | **Open, pre-existing**: the existing pages rely on inline scripts. Not changed |
| Older routes were not individually re-audited for validation and rate limits (only `/api/indexed` has one) | **Open** |
| Ops endpoints are protected only by a token header | **By design**: disabled unless `V2_OPS_TOKEN` is set, 404 otherwise, never a loopback bypass because Nginx makes every request look local |
| No professional security audit | Not claimed |

## External integration status
| Integration | Status |
|---|---|
| Arc RPC (public endpoint, via the existing Lensora proxy in production) | Used read-only, bounded, verified live on a 306-block sample |
| Arc documentation addresses (CCTP, Gateway, StableFX, USYC, Memo, Multicall, ERC-8004, Permit2) | Parsed by script and recorded with source URLs |
| Peach contracts | Parsed from `docs.peach.ag` |
| Forta, Chainabuse, ScamSniffer, BlockSec, DeFiHackLabs | **Blocked and disabled** (evidence in `docs/SECURITY_SOURCES.md`) |
| Groq (Ask Arc) | Existing integration, now with timeout and answer guard. **Not exercised live in this work** |
| Webhooks, Web Push, email | **Not implemented** |

## Data integrity concerns that remain
- Production database behaviour is unverified: all tests use synthetic or temporary databases. Run shadow mode first.
- After an adaptive period, rolling back to legacy leaves the legacy tables without rows for that period (the V2 tables keep them). Keep the adaptive period deliberate and backed up.
- Legacy rows have partial coverage by construction (sender cooldown, earlier 500-block batches). V2 labels them as such and never rewrites them.
- Coverage starts at the first block the V2 scanner indexes; earlier history is not reconstructed unless the operator runs the bounded backfill.
- Run-to-run variance and the synthetic workload mean benchmark figures are indicative.

## What was not done
Real-browser testing, a live AI call, a live shadow run next to the legacy scanner, a multi-day soak, any measurement on the VPS, any real transaction or signature, the pull request, and any deployment.

## Remaining blockers for production
1. Independent source review (requested).
2. A reviewed dependency upgrade plan for the audit findings.
3. A shadow-mode run on the VPS and a review of its report.
4. Measuring memory, CPU and disk on the VPS with V2 enabled before claiming any target.
5. Verified sources before adding more protocols, privacy contracts or security feeds.

## Deployment and rollback readiness
Documented in `docs/DEPLOYMENT.md` (pull without destructive git, WAL-aware backup, restart only `arc-whale`, shadow, activation, health checks, rollback by configuration, recommended initial configuration). The procedure was reviewed against the code but **never executed on a server**.
