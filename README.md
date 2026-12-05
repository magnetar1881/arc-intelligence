# Lensora

On-chain radar for Arc mainnet: whale moves, stablecoin signals, Telegram strategies, free signals API.

**Live:** https://lensora.xyz
**Repo:** magnetar1881/arc-intelligence

Lensora does not spend its own USDC. Swap and bridge are signed in the user's MetaMask. Server `POST /api/swap/execute` and `POST /api/bridge/execute` return 403.

## Network

| | |
|---|---|
| Chain | Arc mainnet |
| Chain ID | **5042** (`ethers` `getNetwork()` → `5042 unknown` is correct) |
| RPC | `https://rpc.mainnet.arc.io` |
| Do not use | Testnet `5042002` |

### Tokens we index

| Asset | Address | Decimals | Notes |
|---|---|---|---|
| USDC (native Transfer) | `0xfff…ffe` | 18 | Count this |
| USDC ERC-20 | `0x3600…000` | 6 | Duplicate log — skip |
| EURC | `0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1` | 6 | Mainnet only |

Whale threshold: **100,000** human units (USDC ≈ USD).

## Quick start

```bash
npm install
cp .env.example .env
# Required: RPC_URL, GROQ_API_KEY
# Optional: BOT_TOKEN, CHAT_ID (only required when TELEGRAM_ENABLED=true)
# TELEGRAM_ENABLED=false  — bot is disabled; BOT_TOKEN/CHAT_ID not needed
# SCANNER_ENABLED=false   — scanner is disabled by default
# SCANNER_ENABLED=true    — enable live block scanning
node src/app.js

---

## Lensora V2: stablecoin and security intelligence for Arc

**What it is.** Lensora is a read-only analytics product for USDC and EURC activity on Arc mainnet (chain ID 5042). It indexes transfers, explains observed activity with its coverage and limits, and exposes the same data through a documented API. It is built for Arc users, developers and reviewers who want evidence-based answers instead of guesses.

**What it is not.** It does not hold or move funds, does not sign for you, gives no financial advice, does not show balances, profit, TVL or liquidity as facts, cannot detect every attack, does not identify wallet owners, and does not trace hidden or shielded transfers. It makes no claims about partnerships, endorsements, customers or adoption.

| Page | Purpose |
|---|---|
| Overview `/` | Existing dashboard plus a live coverage and freshness strip |
| Whale Radar `/whale-radar` | USDC/EURC transfers of 100,000+ units, one row per wallet side, exact amounts |
| Capital Flows `/capital-flows` | UTC-day gross transfers, mint and burn separate, verified protocol groups |
| Wallet Intelligence `/wallet-intelligence` | Indexed activity of one address and its Wallet Activity Score (not a balance) |
| Protocols `/protocols` | Verified protocol addresses (official sources only) and observed activity |
| Sentinel `/sentinel` | Evidence-linked security alerts, verified incident records, explicit limitations |
| Watch `/watch` | Up to 20 wallets, personal thresholds, cursor-based polling, history in your browser. Alerts appear only while the page is open: there are no webhooks, Web Push or email (`docs/WATCH_AND_NOTIFICATIONS.md`) |
| Developer API `/developers` | Read-only `/api/v2`, OpenAPI at `/api/v2/openapi.json` |
| Methodology `/methodology` | What is covered, how scores and severities work, what is not claimed |

Swap, Peach quote, Bridge, Send and Daily are unchanged and remain available as tools.

### Coverage and methodology (summary)
- Whale threshold stays **100,000** units. USDC and EURC are never summed. Amounts are exact decimals.
- Arc logs native USDC at 18 decimals and ERC-20 calls also at 6 decimals; Lensora counts a transfer once. Zero-value, self transfers, gas and block rewards emit no USDC transfer log and are not counted.
- Coverage starts at the indexer start block and is reported by `/api/v2/coverage`. Health is one of healthy, catching up, degraded, paused, stale, unavailable, and is never "healthy" while a block range is missing.
- Sentinel keeps severity (Critical, High, Medium, Informational, Unknown) and confidence (confirmed, high, medium, low) separate, uses deterministic rules, and shows verified facts apart from inference. Security feeds from outside are disabled until Arc support, terms and access are verified (`docs/SECURITY_SOURCES.md`); no incident is shipped or invented.
- Details: `docs/METHODOLOGY.md`, `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`.

### Architecture
```
Arc RPC -> adaptive scanner -> canonical transfers -> one SQLite transaction -> aggregates
                                         |                                         |
                       Sentinel / signals / retention                    read-only /api/v2 -> pages, Ask Arc
```

### API quick start
```bash
curl "https://lensora.xyz/api/v2/whales?limit=5&asset=USDC"
curl "https://lensora.xyz/api/v2/coverage"
```
Responses carry `meta.generatedAt`, pagination uses cursors, errors use `{"error":{"code","message"}}`, rate limits are in `RateLimit-*` headers. Full list: `/developers`.

### Modes and activation
`SCANNER_MODE=legacy` (default) behaves as before. `shadow` compares an isolated adaptive scanner with the legacy one. `adaptive` makes the adaptive scanner the single writer. Nothing activates automatically. Step-by-step deployment, WAL-aware backup, activation and rollback: `docs/DEPLOYMENT.md`. All variables: `.env.example`.

### Development and tests
```bash
npm ci                          # reproducible install (npm install also works)
cp .env.example .env            # set RPC_URL
node src/app.js                 # legacy mode; V2 pages and API are served too
npm test                        # all automated tests (offline; temporary databases only; see docs/TESTING.md)
node scripts/v2-disk.js status  # resource limits and growth baseline
npm run v2:migrate -- --dry     # list pending additive migrations
npm run v2:benchmark            # offline benchmark, see docs/BENCHMARKS.md
npm run rpc:diagnostics         # read-only RPC capacity analysis (public RPC, bounded requests)
```
Resource limits (free disk, database growth, fail-closed disk measurement) are enforced in adaptive mode, shadow runs and backfill; see `docs/DEPLOYMENT.md`. Dependency findings are analysed in `docs/DEPENDENCY_AUDIT.md`, and the review remediation in `docs/REMEDIATION_REPORT.md`.

Operational requirements: Node.js 20+ (18.15 minimum), a writable `data/` directory, at least 5 GiB free disk when running adaptive mode, and one RPC endpoint that allows `eth_getLogs`.

## Roadmap

### Near Term

#### Data Intelligence
- Anomaly detection ✓
- Smart money tracking ✓ 
- Token risk scoring ✓
- Smart Money Score ✓
- AI transaction explanation ✓

#### AI Layer
- Portfolio tracking ✓
- Watchlists ✓
- AI daily market summaries
- Whale signal context ✓

#### Ecosystem
- Swap & Bridge execution on mainnet ✓
- DEX liquidity monitoring ✓
- Stablecoin flow analysis (USDC / EURC) ✓

---

### Long Term

#### AI Layer
- Agentic Ask Lensora
- Agent Mode (AI tasks & automation)
- Wallet Memory
- AI Compare
- AI-assisted on-chain execution

#### Payments
- x402 micro-payments for premium AI features

#### Ecosystem
- Yield discovery across Arc
- Ecosystem analytics & protocol insights

---

## License

MIT — Built on Arc Network
