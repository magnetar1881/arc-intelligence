# Testing

## Run everything
```bash
npm ci                   # reproducible install from package-lock.json
npm test                 # node --test test/*.test.js (offline, temporary databases only, about 40 seconds)
npm run v2:benchmark     # separate, takes about 12 minutes at the default density
```
No test calls the Arc RPC, a wallet, a Circle API or any external service. Tests that start the real application copy the source tree into a temporary directory first, so the repository's `data/whale.db` is never opened.

**Portability.** The suite runs from an extracted archive without `.git`, from any directory (including under the system temp directory) and on a machine with little free disk space: tests that need disk-space behaviour inject their own probe. Only two checks need git history (the pre-V2 base commit `1f84cce`): that Swap, Peach, Bridge, Send and wallet-signing files are byte-identical, and that the CSP `connect-src` is unchanged. Without that commit they are reported as **skipped with the reason** ("base commit 1f84cce is not available"), never as passed. Verified in a clean `npm ci` copy: 289 tests, 287 passed, 0 failed, those 2 skipped; the repository itself runs 291 with 0 skipped.

**Finding a hanging test.** Run each file under its own limit and look at the exit code:
```bash
for f in test/*.test.js; do timeout 90 node --test "$f" >/tmp/one.log 2>&1 || echo "FAILED OR HUNG ($?): $f"; done
```
Exit code 124 means the file hit the limit. With npm 11 or newer, install scripts of dependencies need approval (`npm install-scripts approve <pkg>`); only `esbuild`, used to rebuild the browser bundles, is affected, `sqlite3` ships a prebuilt binary and the tests do not need either.

## What the automated tests cover
| Area | Files | What is exercised |
|---|---|---|
| RPC diagnostics | `rpc-diagnostics-*.test.js` | Request budget, summaries, temporary database cleanup (success, failure, timeout, real SIGTERM) |
| Configuration, migrations | `v2-store.test.js`, `v2-env-docs.test.js` | Safe defaults, validation, additive and repeatable migrations, every variable documented |
| Canonical transfers | `v2-store.test.js` | Native versus ERC-20 USDC counted once, mint and burn, exact large integers, malformed logs, replay safety, atomic commit |
| Scanner | `v2-scanner.test.js`, `v2-rpc.test.js` | Chain ID check, contiguity, adaptive batch, 429 and Retry-After, range limits, timeouts, backoff, retry limit, outage, restart recovery, failed commit, shutdown, finality margin |
| Modes, retention, disk | `v2-ops.test.js` | Legacy default, shadow isolation and comparison, retention with replay safety, legacy compatibility |
| API | `v2-api.test.js`, `v2-protocols.test.js` | Validation, pagination, rate limit, health states, OpenAPI against real routes, protocol flows |
| Sentinel | `v2-sentinel-*.test.js` | Verified-record rules, severity versus confidence, bounded graph, revocation, evidence retention, anomaly rules, external sources blocked |
| Signals, watch, usage, AI | `v2-signals.test.js`, `v2-watch.test.js`, `v2-usage-ai.test.js` | Evidence-based signals and dedupe, cursor delivery of more than 20 events, privacy of analytics, AI guard and fallback |
| Frontend | `v2-frontend.test.js` | The real page scripts run against the real API in a DOM stub |
| End to end | `v2-integration.test.js` | Real scanner, store, Sentinel, signals and API on one temporary database, outage and recovery, restart |
| Application | `app-smoke.test.js`, `visitors-endpoint.test.js` | Real server: every page and route, execute routes 403, byte-identical transaction files against the base commit, headers, privacy metadata |
| Errors | `v2-safe-errors.test.js` | No stack traces or internal text reach clients |
| Benchmark | `v2-benchmark.test.js` | Generator, report completeness, cleanup on SIGTERM |
| Review remediation | `v2-sqlite-isolation`, `v2-aggregation-recovery`, `v2-integrity`, `v2-consumers`, `v2-watch-cursor`, `v2-flow-coverage`, `v2-retention-stats`, `v2-resource-guard`, `v2-resource-baseline`, `v2-processing-loss`, `v2-shadow-isolation`, `v2-startup`, `v2-audit-analysis` `.test.js` | One file per finding: transaction isolation, exactly-once aggregation and crash recovery, RPC integrity, durable consumers, watch cursor, day completeness, sealed address counts, resource limits in every mode, persistent baseline, loss events, shadow isolation and cancellation, the real startup order |

## Not covered, and why
- **Real browser.** The sandbox has no browser binary and no way to install system libraries. The pages are tested by executing their real scripts in a DOM stub, which checks rendering logic and API shapes but not layout, CSS, focus handling, responsive behaviour, wallet popups or the browser Notification prompt.
- **Wallet signing and transactions.** Swap, Peach quote, Bridge and Send were verified unchanged (byte-identical files, served unchanged, execute routes 403), not by executing a transaction. No real transaction was created and no signature was requested.
- **Live AI provider.** AI behaviour is tested with an injected fake provider. No live model call was made.
- **Production VPS.** No resource figure was measured on the real server.

## Manual browser checklist (before enabling anything in production)
1. Open `/`, `/whale-radar`, `/capital-flows`, `/wallet-intelligence`, `/protocols`, `/sentinel`, `/watch`, `/developers`, `/methodology` on a phone-width and a desktop viewport. Confirm no horizontal scrolling, readable tables and visible focus rings.
2. In legacy mode confirm each page shows its honest unavailable or empty state, not blank content or invented numbers.
3. `/swap`: connect a wallet, request a quote only. `/bridge` and `/send`: open the page and confirm the wallet prompt appears only after you press the action button. Do not confirm any transaction.
4. `/watch`: add an address, confirm the 20 wallet limit message, confirm the notification text says it works only while the page is open.
5. Confirm the Google Search Console verification meta tag and HTML file are still present in production after the pull.
