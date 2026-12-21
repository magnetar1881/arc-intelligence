# Lensora

**Stablecoin Analytics & Security Intelligence for Arc**

Lensora is an independent, open-source analytics platform that indexes **USDC and EURC activity on Arc Mainnet** and turns it into evidence-based dashboards and a public, read-only API. Every number is derived from observed `Transfer` events, every page says what it does and does not measure, and the API reports its own data coverage and freshness.

[**Live platform: lensora.xyz**](https://lensora.xyz) · [Developer API](https://lensora.xyz/developers) · [OpenAPI](https://lensora.xyz/api/v2/openapi.json) · [Methodology](https://lensora.xyz/methodology) · [Indexer health](https://lensora.xyz/api/v2/health)

| | |
|---|---|
| **Network** | Arc Mainnet (Chain ID 5042) |
| **Assets** | USDC (native system log and ERC-20 interface, counted once) and EURC |
| **Data** | Observed transfer events, stored in SQLite, served by a read-only REST API |
| **Principles** | Non-custodial, exact decimal arithmetic, explicit coverage and freshness, no unsupported claims |
| **License** | MIT |

## Contents

1. [What is Lensora?](#what-is-lensora)
2. [The problem it solves](#the-problem-it-solves)
3. [Key features](#key-features)
4. [Live platform](#live-platform)
5. [Technology and architecture](#technology-and-architecture)
6. [Data integrity and limitations](#data-integrity-and-limitations)
7. [Getting started](#getting-started)
8. [Documentation and links](#documentation-and-links)

## What is Lensora?

Arc is Circle's blockchain where USDC is the native gas token. Lensora gives people who build on Arc, operate treasuries on it, research it, or simply watch it a single place to see how **USDC and EURC move**: which large transfers just happened, how much gross activity each day carried, what a wallet has been doing, which verified protocol contracts are involved, and whether anything looks like a security event.

It does this by running its own indexer against an Arc RPC endpoint, normalising every USDC and EURC transfer into one canonical record, and exposing the result in two ways: human-readable pages at [lensora.xyz](https://lensora.xyz) and a documented, rate-limited, read-only API under `/api/v2`.

Lensora is **non-custodial**. It never holds funds or keys. Its swap, bridge and send tools are signed in the user's own wallet; the server's execute endpoints return `403`.

## The problem it solves

Following stablecoin activity on Arc has some specific difficulties that Lensora is designed around:

- **One asset, two representations.** A native USDC transfer is logged by the system emitter (`0xfffffffffffffffffffffffffffffffffffffffe`, 18 decimals), and an ERC-20 `transfer()` emits an additional 6-decimal log. Counting raw logs double-counts value. Lensora keeps the native log as canonical, matches the ERC-20 twin by transaction, parties and value, and stores one record per transfer.
- **Raw logs are not insight.** Large movements, daily volume, wallet behaviour and protocol activity all need aggregation, and the aggregation has to be exact (token amounts are 18 or 6 decimals and never floating point).
- **Dashboards rarely say what they cannot see.** An indexer that started recently, paused, or skipped a range produces numbers that look complete but are not. Lensora reports an explicit state (`healthy`, `catching_up`, `degraded`, `stale`, `paused`, `unavailable`), marks incomplete days as `partial`, and never reports a percentage change for a day it cannot prove complete.
- **Attribution is easy to overclaim.** Protocol contracts are listed only with addresses taken from official documentation (each entry carries its source URL), unverified submissions are kept visibly separate, and the few other address labels are a small curated list of well-known token and system addresses. Lensora does not deanonymize wallets or attribute transfers to companies without verified wallet or contract ownership.

## Key features

All features below are implemented and running on the live platform. Each one is backed by an API endpoint documented in the OpenAPI specification.

### Whale Radar
[`/whale-radar`](https://lensora.xyz/whale-radar) · `GET /api/v2/whales`

USDC and EURC transfers of **100,000 units or more**, newest first. Each transfer appears as a sender (OUT) row and a recipient (IN) row; mint and burn are separate kinds and hidden by default. Rows that predate the adaptive indexer come from the earlier sampling scanner and are marked `legacy_partial`. The simpler [Whale Feed](https://lensora.xyz/whales) and the home page show one row per transfer. The home page also shows the latest transfer of 500,000 or more; a model-written note is requested only for transfers of 10,000,000 or more.

### Capital Flows
[`/capital-flows`](https://lensora.xyz/capital-flows) · `GET /api/v2/flows/summary`, `/flows/daily`, `/flows/groups/{group}`

Gross USDC and EURC activity per **UTC day**: transfer count, volume, mint and burn, large-transfer count and distinct active addresses. USDC and EURC are never added together. A day is `complete` only when the indexed block segment provably spans it; the first day, the current day and days with pending data are `partial`. This is gross activity on Arc, not net movement between chains.

### Wallet Intelligence
[`/wallet-intelligence`](https://lensora.xyz/wallet-intelligence) · `GET /api/v2/wallets/{address}`

What the index has observed for an address: transfer counts, volumes, counterparties and first/last activity, with a transparent **Wallet Activity Score** (0 to 1: 40% volume, 25% frequency, 20% recency, 15% counterparty breadth, each on a log scale). The score measures observed activity only. It is not a balance, profit, skill, risk or identity claim. Wallet pages at `/wallets/<address>` add a wallet story built from the Arc explorer.

### Protocol Intelligence
[`/protocols`](https://lensora.xyz/protocols) · `GET /api/v2/protocols`, `/protocols/{id}`

A registry of Arc protocols whose **contract addresses come from official documentation**, each with its source URL and verification date, and the USDC and EURC transfer activity touching those verified contracts. Team-submitted entries without public documentation are shown but clearly marked unverified. Transfer activity is not TVL, revenue, liquidity or protocol health (see [limitations](#data-integrity-and-limitations)).

### Sentinel
[`/sentinel`](https://lensora.xyz/sentinel) · `GET /api/v2/sentinel/status`, `/alerts`, `/incidents`, `/sources`

Evidence-based security monitoring for USDC and EURC activity on Arc. Severity (Critical, High, Medium, Informational, Unknown) and confidence (confirmed, high, medium, low) are separate, and every alert records its evidence and can be corrected or revoked, with history kept. Sentinel supports two kinds of input: curated incident records, each with a source URL and evidence transactions, and baseline rules over indexed activity (protocol outflow, mint and burn, fan-out), which are always labelled "not proof of an incident". Downstream exposure is bounded and marked inferred. AI can explain an alert (a deterministic explanation is used when AI is not enabled); it cannot create or confirm one.

**Current status:** external threat-intelligence feeds are not connected (the external sources that were assessed are not enabled; see [`docs/SECURITY_SOURCES.md`](docs/SECURITY_SOURCES.md)), and the curated incident dataset is currently empty. Sentinel therefore does not provide live threat intelligence today: its alerts come from the baseline rules over indexed activity, and incident-based alerts depend on verified records, of which none are present yet.

### Signals
`GET /api/v2/signals`

Four deterministic, evidence-based rules (large transfer observed, concentrated inflow, paired cross-asset activity, first-seen receiver), deduplicated by evidence fingerprint. Signals describe what was observed. They never claim buying, selling, accumulation, coordination, insider activity or profit.

### Watch
[`/watch`](https://lensora.xyz/watch) · `POST /api/v2/watch/events`

Follow selected wallets for USDC and EURC activity with an amount threshold. The address list is stored in your browser and alerts are produced **only while the Watch page is open**. Lensora has no server-side notification delivery: no webhooks, Web Push or email.

### Ask Arc
Home page question box · `POST /api/ask`

Ask a question in plain language and get an answer written by an LLM (Groq, requires `GROQ_API_KEY`) from a bounded context assembled from Lensora's database. Answers are model output, not verified data, and can be incomplete.

### Real-World Adoption and the Arc ecosystem
[`/ecosystem`](https://lensora.xyz/ecosystem) · `GET /api/ecosystem`, `/api/ecosystem/adoption`

A directory of projects building on Arc, grouped by category, plus a Real-World Adoption section for payment and cash-access companies. Each relationship to Arc is labelled confirmed, announced or not stated, with a source link for every statement. See [Ecosystem directory](#ecosystem-directory) below for how the data is maintained.

### Developer API
[`/developers`](https://lensora.xyz/developers) · [OpenAPI 3](https://lensora.xyz/api/v2/openapi.json) · [`/llms.txt`](https://lensora.xyz/llms.txt)

A public, read-only, rate-limited REST API under `/api/v2` with cursor pagination, response caching and an OpenAPI document generated from the route modules. `GET /api/v2/health` and `GET /api/v2/coverage` expose indexer state, lag, open gaps and data freshness so that clients can decide how far to trust a response.

### Additional non-custodial tools
[Swap](https://lensora.xyz/swap) and [Bridge](https://lensora.xyz/bridge) are client-side tools built on Circle App Kit and the Peach aggregator SDK, and [Send](https://lensora.xyz/send) sends USDC with a plain wallet transaction. In all three, transactions are signed in the user's own wallet. The [Daily](https://lensora.xyz/daily) digest and a few earlier dashboards ([Stablecoins](https://lensora.xyz/stablecoins), [DEX](https://lensora.xyz/dex), [Smart Money](https://lensora.xyz/smart-money), [Anomalies](https://lensora.xyz/anomalies), [Portfolio](https://lensora.xyz/portfolio)) are also available.

## Live platform

**https://lensora.xyz**

| Area | Page |
|---|---|
| Overview and Ask Arc | [lensora.xyz](https://lensora.xyz) |
| Whale Radar / Whale Feed | [/whale-radar](https://lensora.xyz/whale-radar) · [/whales](https://lensora.xyz/whales) |
| Capital Flows | [/capital-flows](https://lensora.xyz/capital-flows) |
| Wallet Intelligence / Wallets | [/wallet-intelligence](https://lensora.xyz/wallet-intelligence) · [/wallets](https://lensora.xyz/wallets) |
| Protocol Intelligence | [/protocols](https://lensora.xyz/protocols) |
| Sentinel | [/sentinel](https://lensora.xyz/sentinel) |
| Watch | [/watch](https://lensora.xyz/watch) |
| Real-World Adoption and ecosystem | [/ecosystem](https://lensora.xyz/ecosystem) |
| Developer API | [/developers](https://lensora.xyz/developers) |
| Methodology and data coverage | [/methodology](https://lensora.xyz/methodology) |

## Technology and architecture

```
                    Arc RPC (one request at a time, bounded, backoff)
                                   |
                       Adaptive scanner (src/v2/scanner.js)
        5 s poll, adaptive batch size, durable checkpoint, response validation
                                   |
                     parse -> canonicalize (src/v2/transfer-core.js)
       native USDC (18 dec) is canonical; its ERC-20 twin (6 dec) is matched, not double counted
                                   |
                       one SQLite transaction per committed range
            v2_transfers | v2_whales | range ledger | checkpoint | wallet stats
                                   |
           block timestamps (batched RPC, cached) -> aggregates, applied exactly once
        daily metrics | active address sets | protocol and label group flows
                                   |
               Sentinel | Signals | usage and retention | disk guard
                                   |
              read-only API  /api/v2  (cache, coalescing, rate limit, OpenAPI)
                                   |
         static pages (public/*.html with a small shared script) | Ask Arc
```

| Layer | Technology |
|---|---|
| Network | Arc Mainnet, chain ID 5042, USDC and EURC `Transfer` logs over JSON-RPC |
| Runtime | Node.js, Express 5 |
| Storage | SQLite (`sqlite3`), additive versioned `v2_*` tables, WAL journal |
| Indexer | Adaptive range scanner with persistent checkpoints, deterministic finality (no reorg handling) |
| API | REST, OpenAPI 3, cursor pagination, in-memory cache with request coalescing, per-client rate limit |
| Frontend | Plain HTML pages with text-only rendering and one shared helper script; no frontend framework |
| AI | Groq SDK for Ask Arc and for alert explanations (optional) |
| Swap and Bridge | Circle App Kit, Circle Swap Kit and the Peach aggregator SDK, signed client-side with viem |

Engineering properties that matter for correctness:

- **Adaptive block scanning with persistent checkpoints.** Batch size adapts to latency, response size and errors; a malformed or out-of-range RPC record blocks its range, which is retried rather than skipped.
- **Canonical USDC transfer deduplication**, with zero-value and self transfers handled explicitly.
- **Exact decimal calculations.** Amounts are integers at the asset's scale; sums are exact, and USDC and EURC are never combined.
- **Atomic database writes.** A range, its transfers and its checkpoint commit in a single SQLite transaction.
- **Data coverage and freshness reporting** on every deployment: coverage start, lag, open gaps, last indexed time.
- **Automated retention and resource protection.** Raw ordinary transfers are kept for a limited window (7 days by default), while daily aggregates and whale evidence are long-term; a disk guard and a database growth budget pause indexing instead of filling the disk.

Scanner modes, selected with `SCANNER_MODE`: `legacy` (default, the original scanner), `shadow` (legacy keeps running while the adaptive scanner writes to an isolated database and produces a comparison report) and `adaptive` (the adaptive scanner is the single writer). Nothing switches mode automatically. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full design.

## Data integrity and limitations

Lensora publishes **observed transfer data**. Read every number with these boundaries in mind; the same limits are returned by `GET /api/v2/coverage`.

| Lensora shows | Lensora does **not** show or claim |
|---|---|
| USDC and EURC `Transfer` activity it indexed | Activity of any other token |
| Gross transfer count and volume per UTC day | TVL, liquidity, protocol revenue or protocol health |
| Net observed flow of an address (the difference of observed transfers) | A balance computed from the index, or a complete transaction history (live balances on wallet pages are read directly from the chain, not derived from indexed activity) |
| Activity of verified protocol contracts | Activity through contracts that are not in the registry |
| Protocol contract addresses from official documentation (with source URLs) and a small curated list of well-known token and system addresses | Verified identity or ownership of an address; no deanonymization |
| Evidence attached to a Sentinel alert | A finding that an address is malicious, unless a verified incident record says so |
| Active addresses | Unique users or people |
| Amounts as exact decimal values | Prices, USD value of EURC, peg status, or cross-chain net movement |

Specific limitations:

- **Coverage starts at the configured starting block.** Earlier history is partial (rows from the earlier sampling scanner, marked `legacy_partial`) or absent.
- **Retention is limited.** Raw ordinary transfers are retained for a limited number of days; aggregates and whale evidence are long-term.
- **Some movements emit no transfer log.** Gas deductions and block rewards are invisible to the index. Zero-value and self transfers carry no value movement and are not stored.
- **Incomplete days are never presented as complete.** A day is `complete` only when one contiguous committed segment provably spans it; zero activity on a complete day is reported as zero, and a day without evidence is reported as missing.
- **The state is explicit.** When the indexer is catching up, degraded, stale, paused or unavailable, the API says so, and the web pages show partial or unavailable states instead of zeros.
- **Unverified entries stay unverified.** Protocol and ecosystem entries that a team supplied without public documentation are labelled as such. A directory listing does not mean Lensora has verified a project, its contracts, or that it is live on Arc mainnet. Inclusion does not imply a partnership or endorsement.
- **AI output is assistance, not data.** Ask Arc answers and alert explanations are model-written. The model cannot create or confirm Sentinel incidents.
- **No server-side notifications.** Lensora has no webhooks, Web Push or email delivery; Watch alerts exist only while the page is open.
- **Privacy limits.** Lensora does not trace shielded or hidden transfers and makes no claim about a destination beyond Arc. Usage statistics are anonymous browser sessions; no IP addresses or wallet addresses are stored.

The full rules (day completeness, the activity score, signal and Sentinel logic, RPC integrity checks) are in [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md) and at [lensora.xyz/methodology](https://lensora.xyz/methodology).

## Getting started

**Requirements:** Node.js **20.17 or newer** (the minimum required by the `sqlite3` version in `package-lock.json`) and npm.

```bash
git clone https://github.com/magnetar1881/arc-intelligence.git
cd arc-intelligence
npm ci                     # reproducible install from package-lock.json
cp .env.example .env       # then set RPC_URL (an Arc Mainnet RPC endpoint)
npm start                  # runs node src/app.js, serves http://localhost:3000
```

The pages and the legacy endpoints start without any scanner. To run the **V2 adaptive indexer** and populate `/api/v2`, set these in `.env` and restart:

```bash
SCANNER_ENABLED=true
SCANNER_MODE=adaptive
# optional features, all off by default
PROTOCOL_INTEL_ENABLED=true
SENTINEL_ENABLED=true
```

Then check that it is indexing:

```bash
curl -s localhost:3000/api/v2/health      # state "healthy" once it has caught up
curl -s localhost:3000/api/v2/coverage    # coverage start, lag, gaps, freshness
```

In the default `legacy` mode the V2 API reports state `unavailable` with the reason "legacy mode", which is expected.

### Configuration

Set in `.env` (see [`.env.example`](.env.example) for every option, all with safe defaults):

| Variable | Purpose |
|---|---|
| `RPC_URL` | Arc Mainnet RPC endpoint used by the indexer |
| `DASHBOARD_PORT` | HTTP port (default `3000`) |
| `SCANNER_ENABLED` | Starts live block scanning when `true` |
| `SCANNER_MODE` | `legacy` (default), `shadow` or `adaptive` |
| `V2_DB_PATH` | V2 database file (defaults to `data/whale.db`) |
| `PROTOCOL_INTEL_ENABLED`, `SENTINEL_ENABLED` | Turn on Protocol Intelligence and Sentinel |
| `GROQ_API_KEY` | Enables Ask Arc and model-written text |
| `V2_AI_ENABLED` | Lets the V2 summary and alert-explanation endpoints use the model (needs `GROQ_API_KEY`); otherwise they return deterministic text |
| `TRUST_PROXY` | Set `true` only behind a trusted reverse proxy such as Nginx |
| `V2_OPS_TOKEN` | Enables the protected diagnostics endpoints |

### Scripts

| Command | What it does |
|---|---|
| `npm start` / `npm run dev` | Run the app / run it with file watching |
| `npm test` | Offline test suite on temporary databases (about 40 seconds, see [`docs/TESTING.md`](docs/TESTING.md)) |
| `npm run v2:migrate` | Explicit, additive V2 database migration |
| `npm run v2:backfill` | Optional, bounded, resumable historical backfill |
| `npm run v2:disk` | Disk and database budget status (read-only unless `rebaseline --confirm` is given) |
| `npm run rpc:diagnostics` | Read-only RPC diagnostics and scanner capacity analysis |
| `npm run v2:benchmark` | Offline, reproducible pipeline benchmark (about 12 minutes at the default density) |

For a PM2 and Nginx deployment, follow [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Documentation and links

**Platform and API**

- [Live platform](https://lensora.xyz)
- [Developer API documentation](https://lensora.xyz/developers)
- [OpenAPI specification](https://lensora.xyz/api/v2/openapi.json)
- [Indexer health](https://lensora.xyz/api/v2/health) and [data coverage](https://lensora.xyz/api/v2/coverage)
- [Methodology](https://lensora.xyz/methodology) and [llms.txt](https://lensora.xyz/llms.txt)

**Repository documentation**

- [Architecture](docs/ARCHITECTURE.md)
- [Methodology](docs/METHODOLOGY.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Testing](docs/TESTING.md)
- [Security sources](docs/SECURITY_SOURCES.md)
- [Intel note rules](docs/INTEL.md) and [Watch and notifications](docs/WATCH_AND_NOTIFICATIONS.md)
- [Benchmarks](docs/BENCHMARKS.md), [Compatibility](docs/COMPATIBILITY.md) and [Dependency audit](docs/DEPENDENCY_AUDIT.md)
- Project history: [V2 specification](docs/LENSORA_V2_SPEC.md), [progress log](docs/LENSORA_V2_PROGRESS.md), [final report](docs/FINAL_REPORT.md) and [remediation report](docs/REMEDIATION_REPORT.md)

**Source:** [github.com/magnetar1881/arc-intelligence](https://github.com/magnetar1881/arc-intelligence)

## Protocol Integration

Arc ecosystem projects are welcome to join Lensora's Protocol Intelligence.

Integration is free. Projects can submit their official mainnet contract addresses, contract roles, and verification sources, for example by opening an issue in this repository.

Protocol inclusion does not imply a partnership or endorsement.

## Ecosystem directory

`/ecosystem` lists projects building on Arc, grouped by category. Most entries come from the official Arc ecosystem page (arc.io/ecosystem); a few are Arc first-party links or documentation references, and each entry's `source` says which. Every project is "listed", which does not mean Lensora has verified it, its contracts, or that it is live on Arc mainnet. Projects whose official entry has no website link to their official Arc listing page. The contract addresses in `data/ecosystem.json` come from docs.arc.io, are kept apart from the project directory, and are separate from the verified protocol registry of the V2 API.

Refresh the data (one request per second, writes only with `--write`):

```bash
node scripts/ecosystem-sync.js            # summary, writes nothing
node scripts/ecosystem-sync.js --write    # updates data/ecosystem.json
```
Existing entries are never deleted; one that has left the official page is marked "earlier snapshot".

### Real-world adoption, infrastructure map and onchain activity
The top of the same page adds three connected sections: **Real-World Adoption** (payment and cash-access companies, with each relationship to Arc labeled confirmed, announced or not stated, and a source link for every statement), a **Payment Infrastructure Map** (verified live, officially announced and conceptual relationships drawn differently), and **On-chain Activity** (only indexed USDC and EURC transfers; a dash means no indexed data, and no transfer is attributed to a company without verified wallet or contract ownership).

The content lives in `data/real-world-adoption.json`, served at `/api/ecosystem/adoption`. To add a project, add an entry under `projects` (use `sourceIds` that exist under `sources`); the page needs no change. A project can only show onchain numbers once its `onchain.registryProtocolId` points at a verified protocol registry entry.

## Roadmap

Planned work, **not available yet**:

- Expand verified protocol coverage across Arc.
- Develop protocol-specific analytics based on builder feedback.
- Introduce daily and weekly ecosystem reports.
- Expand verified security intelligence sources.
- Improve historical data coverage and indexing efficiency.
- Enhance Developer API and system reliability.

## Contributions

Feedback, bug reports, protocol integration requests, and contributions are welcome. Please open an issue or a pull request in this repository.

Lensora is continuously evolving alongside the Arc ecosystem.

## License

MIT. Built on Arc.
