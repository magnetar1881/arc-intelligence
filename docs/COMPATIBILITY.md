# Compatibility with existing Lensora features

## Verified unchanged (byte-identical to the pre-V2 base commit `1f84cce`)
`public/swap.html`, `public/bridge.html`, `public/send.html`, `public/daily.html`, `public/wallet.js`, `public/swap-bundle.js`, `public/peach-bundle.js`, `src/peach-client.js`, `src/swap-client.js`, `build-swap.mjs`. The automated suite checks this against Git (`test/v2-frontend.test.js`). Server `POST /api/swap/execute` and `POST /api/bridge/execute` still return 403. The Content-Security-Policy `connect-src` is unchanged. No custody, no keys, no new paid service.

## Intentionally changed
| Area | Change |
|---|---|
| `src/app.js` | Adds V2 runtime start and graceful SIGINT/SIGTERM shutdown. `SCANNER_ENABLED` still gates all scanning. Invalid V2 configuration stops startup. |
| `src/dashboard/server.js` | Mounts `/api/v2`, adds routes for the new pages, JSON body limit 32 kb. In adaptive mode only, `/api/whales` is served from canonical data (same row shape, one wallet per row). Legacy mode: unchanged query. |
| `src/appkit/askArc.js` | Adds a bounded structured evidence block, a 15 s timeout (`AI_TIMEOUT_MS`) and an answer guard. Unchanged when V2 data is unavailable. |
| `public/index.html` | Body only: intelligence navigation, coverage strip, brand name. `<head>` untouched so the production Google verification meta tag cannot conflict. |
| Brand text | "Arc Intelligence" became "Lensora" on non-transaction pages. Swap, Bridge, Send and Daily were not edited. |
| `public/sitemap.xml`, `public/llms.txt` | New pages appended. Existing entries kept. `robots.txt` unchanged. |
| Signals | New engine writes `v2_signals` in adaptive mode. Existing `signals` rows are never rewritten; the API labels them `legacy_v1`. `/api/v1/signals` is unchanged. |

## Existing environment variables
All existing variables are unchanged and keep their meaning: `RPC_URL`, `SCANNER_ENABLED`, `DASHBOARD_PORT`, `WHALE_THRESHOLD`, `LARGE_TRANSFER_THRESHOLD`, `COOLDOWN_MS`, `SCAN_EVERY_N_BLOCKS`, `TOKEN_WHITELIST`, `SIGNAL_FREE_LIMIT`, `SIGNALS_API_KEY`, `SIGNAL_WINDOW_MIN` (also read by V2, same default 30), `GROQ_API_KEY`, `GROQ_MODEL`, `CIRCLE_KIT_KEY` and the Circle variables. `WHALE_THRESHOLD` is also the V2 whale threshold (default 100000); lowering it is not recommended.

## Database
- Production tables (`whales`, `wallets`, `tokens`, `token_wallets`, `signals`, `pageviews`, `subscriptions`, `watchlist`) are not altered. Legacy mode creates nothing.
- `npm run v2:migrate` (or adaptive/shadow start) creates `v2_*` tables and indexes only, using `IF NOT EXISTS`. The migration guard rejects any other statement. Re-running is a no-op.
- Existing browser watchlists (`lensora_watches`) keep working; the Watch page reads the same list and caps it at 20.
- Existing pageview counts keep their definition (unique IP, day and path) and are not labeled as unique users.
