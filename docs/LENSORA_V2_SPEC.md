# LENSORA V2 — MASTER DEVELOPMENT SPECIFICATION

## 1. Project objective

Transform the existing Lensora application into a reliable, production-ready stablecoin intelligence and security intelligence platform for the Arc ecosystem.

Product positioning:

**Lensora — Stablecoin Intelligence & Security for Arc**

Production website: https://lensora.xyz

Network: Arc Mainnet

Chain ID: 5042

Lensora must remain non-custodial.

The objective is not to build another blockchain explorer. The objective is to transform observable blockchain activity into reliable, actionable and evidence-based intelligence for users, developers, protocols, treasury teams and security researchers.

Implement all development phases described below as one coordinated development project.

Do not stop after creating a roadmap, documentation, placeholder pages or mock implementations.

Implement functional features, database migrations, APIs, frontend interfaces, tests, operational safeguards and deployment documentation.

Complete as much of the specification as can be implemented and verified safely. Clearly report any externally blocked or unverified functionality.

Never fabricate data, integrations, security incidents, test results or protocol activity.

---

## 2. Repository and development workflow

Before implementation:

- Inspect the complete existing repository.
- Understand the current architecture, database schema, APIs, frontend pages, scanner, signal engine, dependencies and deployment process.
- Review existing tests.
- Identify reusable components.
- Identify compatibility requirements.
- Create an internal implementation plan.
- Continue implementation without waiting for approval between development phases unless a genuinely blocking decision requires external information.

Create a dedicated development branch:

`feature/lensora-v2-intelligence-security`

Use logically separated commits for each development phase.

Create a comprehensive pull request against main after implementation.

Do not push directly to main.

Do not merge the pull request automatically.

Do not deploy to production.

Do not access or modify the production server.

Do not commit:

- data/*.db
- SQLite WAL or SHM files
- Production database backups
- Temporary databases
- intel.json
- .env
- API keys
- Private keys
- Credentials
- Sensitive diagnostic output

Preserve existing repository history.

Do not rewrite the entire application unnecessarily.

---

## 3. Production infrastructure and resource constraints

The existing production VPS has:

- 2 vCPU
- 3.7 GiB RAM
- Approximately 2.7 GiB available RAM
- Approximately 28 GB available disk space
- No swap
- Ubuntu
- Nginx
- PM2
- Node.js
- SQLite in WAL mode

Current Lensora process memory consumption is approximately 220 MB.

The server also runs:

- A latency-sensitive Binance volume monitoring bot.
- Bithumb and Upbit exchange listing monitoring bots.
- Hazar Mobilya website.
- Other existing services.

Do not assume exclusive access to server resources.

Keep the existing Node.js, Express and SQLite architecture unless a specific component requires a justified change.

Do not introduce:

- PostgreSQL migration.
- Redis.
- Elasticsearch.
- Kafka.
- Kubernetes.
- Additional Docker infrastructure.
- Paid RPC providers.
- Paid blockchain indexing services.
- Mandatory paid security intelligence services.
- Unnecessary background processes.

Initial operational targets:

- Lensora steady-state memory usage below 750 MB.
- Normal Lensora CPU usage below 20% of total VPS CPU capacity.
- One concurrent scanner RPC request by default.
- Initial additional database growth budget of approximately 5 GiB.
- Preserve at least 5 GiB of available filesystem space.
- Bounded caches, queues and background tasks.

These are operational targets, not verified performance guarantees.

Implement resource monitoring and graceful degradation.

If resource limits are approached, pause optional indexing or background tasks and report degraded status.

Never silently skip blocks and report complete coverage.

---

## 4. Existing production observations

The following observations were obtained from production inspection and RPC benchmarks.

Existing scanner:

- WHALE_THRESHOLD = 100000
- COOLDOWN_MS = 5000
- SCAN_EVERY_N_BLOCKS defaults to 15.
- Existing scanner intentionally processes only selected blocks.
- Sender cooldown can cause legitimate transfers to be skipped.
- Durable scanner checkpoint is missing.

Existing database:

- SQLite 3.45.1.
- WAL mode.
- Approximately 129 MiB database size.
- 4,375 whale records.
- 2,128 distinct whale transaction hashes.
- 324,596 wallet records.
- 330,776 token-wallet relationships.
- 2,640 signal records.
- All 4,375 existing whale direction fields are NULL.
- Existing whale uniqueness constraint: UNIQUE(txHash, wallet).

Existing tables:

- whales
- wallets
- tokens
- token_wallets
- signals
- pageviews
- subscriptions
- watchlist

These are historical observations, not constants to hardcode.

RPC:

- Existing RPC_URL points to the Lensora Nginx proxy.
- Upstream: rpc.mainnet.arc.io.
- Chain ID verified as 5042.
- Basic RPC average latency: 79 ms.

Measured getLogs benchmark:

| Block range | Logs | Latency |
|---|---:|---:|
| 1 | 0 | 124 ms |
| 10 | 15 | 77 ms |
| 50 | 111 | 188 ms |
| 100 | 145 | 124 ms |
| 250 | 412 | 170 ms |
| 500 | 934 | 289 ms |

The 500-block sample contained:

- 917 native USDC logs.
- 17 EURC logs.
- 8 logs with amounts of at least 100,000 units.
- 926 logs below 100,000 units.
- No malformed logs detected by the benchmark.
- Approximately 550 KiB of serialized log data.

These measurements represent a short sample only.

Do not treat them as guaranteed long-term throughput, provider limits or daily transfer counts.

---

## 5. Arc network and stablecoin semantics

Support Arc Mainnet only.

Verify chain ID 5042 before starting any indexing operation.

Existing configured emitters:

Native USDC system emitter:

`0xfffffffffffffffffffffffffffffffffffffffe`

ERC-20 USDC:

`0x3600000000000000000000000000000000000000`

EURC:

`0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1`

Existing scanner assumes:

- Native USDC system events use 18 decimals.
- ERC-20 USDC uses 6 decimals.
- EURC uses 6 decimals.
- ERC-20 USDC events duplicate native USDC system events.

Verify these assumptions against current official Arc documentation and representative transaction receipts.

Investigate:

- EIP-7708 or Arc-specific native transfer event behavior.
- Native USDC versus ERC-20 USDC event relationships.
- Ordinary transfers.
- Mint events.
- Burn events.
- Gas-related movements.
- Contract-internal transfers.
- Bridge-related movements.
- Finality guarantees.
- Log availability and completeness.

Do not blindly count both USDC representations.

Do not blindly discard ERC-20 USDC events without establishing the coverage implications.

Implement documented canonicalization rules.

If any transfer category cannot be reliably indexed, expose the limitation explicitly.

Do not add ARC, testnet assets, cirBTC or unrelated tokens to the existing Whale Feed.

---

## 6. RPC diagnostics

Create:

`scripts/rpc-diagnostics.js`

Add:

`npm run rpc:diagnostics`

The tool must run only when explicitly invoked.

Implement:

- Chain ID verification.
- Basic RPC latency measurements.
- Filtered getLogs benchmarks.
- Multiple non-overlapping historical sampling windows.
- Block production rate estimation.
- Native and ERC-20 USDC comparison.
- USDC and EURC event statistics.
- Ordinary transfer, mint and burn classification.
- Duplicate event detection.
- Malformed event detection.
- Exact amount decoding using BigInt.
- RPC response size estimation.
- RPC request accounting.
- Error classification.
- Timeout handling.
- Rate-limit detection.
- Daily volume and storage extrapolation.
- Temporary SQLite storage benchmark using representative normalized records and indexes.

Clearly separate measured results from estimates.

Default limits:

- One concurrent request.
- Two seconds minimum delay between requests.
- Maximum 500 blocks per getLogs request.
- Maximum 60 RPC requests per execution.
- Maximum 180 seconds execution time.
- Explicit request timeout.
- Stop on rate limits or repeated failures.
- No unlimited retries.

Never write to the production database.

Never print RPC credentials or private endpoint paths.

Delete only temporary files created by the diagnostic tool.

---

## 7. Adaptive Block Scanner

Implement a new adaptive, range-based scanner.

Replace intentional block sampling with contiguous block coverage for supported transfer sources.

Use filtered eth_getLogs queries.

Do not retrieve every transaction receipt or full block body unnecessarily.

Initial configurable defaults:

- Live polling interval: 5 seconds.
- Initial maximum batch capacity: 50 blocks.
- Minimum batch capacity: 1 block.
- Maximum batch capacity: 500 blocks.
- Scanner concurrency: 1.
- RPC timeout: 10 seconds.
- Error backoff: 2 to 60 seconds.
- Jittered retry delays.
- Explicit bounded retry policy.

Do not wait for a complete batch when fewer blocks are available.

Increase batch capacity gradually when RPC responses remain healthy.

Reduce batch capacity when:

- RPC responses become slow.
- Provider range limits are encountered.
- Response size becomes excessive.
- Timeouts occur.
- Memory pressure increases.

Handle:

- HTTP 429.
- Retry-After headers.
- Provider-specific rate-limit errors.
- Network failures.
- RPC timeouts.
- Invalid responses.
- Empty block ranges.
- Process shutdown.
- Unexpected process termination.
- RPC reconnection.
- Database write failures.
- Finality and reorganization behavior according to verified Arc semantics.

Use a persistent checkpoint.

Advance the checkpoint only after the corresponding database transaction succeeds.

Never advance past an unsuccessful range.

Do not silently discard failed blocks.

Remove sender cooldown as a transfer ingestion filter.

Notification throttling may exist separately but must never cause loss of indexed transfer data.

Use bounded queues and caches.

Avoid overlapping polling loops.

Implement graceful shutdown.

Use block timestamp caching with bounded size.

Avoid fetching the same block timestamp repeatedly.

Do not substitute ingestion timestamps for blockchain timestamps.

If exact blockchain timestamps cannot be obtained immediately, preserve their unknown status and resolve them safely.

Do not automatically scan the entire historical blockchain.

Initial indexing must start from an explicitly documented and configurable starting point.

Expose coverage start, last processed block, current head, lag and incomplete ranges.

---

## 8. Shadow mode and safe migration

Keep the existing production scanner available during migration.

Implement explicit scanner modes:

- legacy
- shadow
- adaptive

Default to the existing legacy behavior until the operator explicitly enables the new scanner.

Shadow mode must:

- Use isolated storage.
- Never modify existing production wallet or whale records.
- Never generate duplicate production notifications.
- Run for a configurable bounded duration.
- Respect conservative RPC and resource limits.
- Compare equivalent block ranges.
- Report missing and duplicate events.
- Report processing latency.
- Report CPU, RAM and disk growth.
- Compare normalized amounts and transfer directions.

Do not enable shadow mode automatically.

Do not enable the adaptive scanner automatically.

Document a safe transition procedure.

Ensure only one authoritative scanner writes production analytics after cutover.

Provide rollback instructions.

Prevent legacy and adaptive scanners from concurrently corrupting or double-counting shared aggregates.

---

## 9. Database architecture

Keep SQLite with WAL mode.

Use versioned, idempotent and additive database migrations.

Preserve all existing production data.

Never reset, drop or overwrite existing production tables as part of automatic migration.

Design normalized tables for:

- Canonical transfers.
- Scanner state and coverage.
- Transfer processing and deduplication.
- Wallet aggregates.
- Daily stablecoin metrics.
- Protocol registry.
- Address labels.
- Protocol flow metrics.
- Security incidents.
- Security evidence.
- Security alerts.
- Security intelligence sources.
- Watch rules and notification state.
- Operational metrics.

Use appropriate indexes based on actual query patterns.

Avoid redundant indexes and unnecessary storage duplication.

Canonical transfer records should include:

- Chain ID.
- Transaction hash.
- Log index.
- Block number.
- Block hash where applicable.
- Sender address.
- Recipient address.
- Token address.
- Original event emitter.
- Canonical asset identifier.
- Raw amount.
- Decimals.
- Transfer classification.
- Block timestamp.
- Indexed timestamp.
- Canonicalization provenance.

Use an event identity based on:

`chain_id + transaction_hash + log_index`

Account for Arc-specific canonicalization when multiple event representations describe the same economic movement.

Store exact raw amounts as decimal strings or another lossless representation.

Use BigInt for amount calculations.

Do not use floating-point arithmetic as the authoritative representation of financial amounts.

Use atomic transactions for:

- Event insertion.
- Aggregate updates.
- Derived processing state.
- Checkpoint advancement.

Ensure replaying the same block range cannot inflate wallet, protocol or token statistics.

Design retention and deduplication together so deleting temporary raw events cannot allow old events to be counted again.

Do not keep unlimited deduplication records without considering disk growth.

---

## 10. Historical data compatibility

Preserve existing whale records and wallet statistics.

Treat historical data collected by the legacy scanner as partial-coverage data.

Do not present legacy history as complete network activity.

Investigate why the existing whale direction field is NULL.

Inspect whether the existing type field or other stored information reliably establishes direction.

Recover direction only where evidence is sufficient.

Do not invent missing sender-recipient relationships.

Do not fabricate historical log indexes or block numbers.

Do not merge historical aggregates into complete-coverage aggregates without preserving provenance.

Provide clear coverage boundaries in APIs and UI.

If historical backfill is implemented, make it:

- Optional.
- Explicitly initiated.
- Bounded.
- Resumable.
- Resource-aware.
- Idempotent.

Never start an unrestricted historical backfill automatically.

---

## 11. Data retention and disk management

Scan all supported stablecoin transfer events, including transfers below the whale threshold.

Do not store every raw event indefinitely.

Initial retention policy:

- Whale transfer evidence: long-term.
- Verified security incidents: long-term.
- Security-related transaction evidence: long-term.
- Daily protocol aggregates: long-term.
- Daily stablecoin aggregates: long-term.
- Wallet aggregate statistics: long-term.
- Ordinary raw transfers: configurable, default 7 days.
- RPC operational metrics: default 30 days.
- Scanner checkpoint: persistent.

Protect security evidence from ordinary retention cleanup.

Perform retention cleanup in small bounded batches.

Do not run expensive full database VACUUM operations automatically during normal production traffic.

Measure actual database growth, including indexes and WAL.

Provide disk usage monitoring.

If available disk space becomes insufficient:

- Stop optional historical indexing.
- Pause nonessential writes safely.
- Preserve the last committed checkpoint.
- Expose degraded coverage status.
- Never delete existing whale history or security evidence automatically.

Document backup and maintenance procedures.

---

## 12. Whale Radar

Preserve the existing Whale Feed product definition.

Supported assets:

- USDC.
- EURC.

Threshold:

100,000 units or greater.

Do not lower or change the threshold.

Preserve the existing one-wallet-per-row interface.

A single transfer may produce an IN row and an OUT row.

Do not force one row per transaction.

Correctly derive direction from canonical transfer data.

Preserve:

- Wallet address.
- Amount.
- Asset.
- Time.
- Direction.
- Transaction explorer link.

Use exact transfer amounts.

Do not double-count IN and OUT rows when calculating economic transfer volume.

Do not use transaction hash alone to deduplicate separate transfer events.

Distinguish mint and burn events from ordinary whale transfers.

Preserve existing Whale Feed routes and API compatibility where practical.

Add coverage and freshness metadata.

Do not add unrelated assets.

Do not introduce peg monitoring.

---

## 13. Wallet Intelligence

Improve existing wallet analytics using reliable indexed data.

Implement or improve:

- Incoming transfer volume.
- Outgoing transfer volume.
- Transfer count.
- Unique counterparties within supported coverage.
- First and last indexed activity.
- Stablecoin activity breakdown.
- Recent large transfers.
- Net observed flow.
- Activity changes.
- Verified address labels.
- Associated security evidence where applicable.

Keep USDC and EURC amounts separate.

Do not add nominal USDC and EURC amounts together as if they were the same currency.

Do not represent observed net flow as wallet balance.

Preserve existing native stablecoin balance functionality.

Clearly distinguish live balances from indexed activity.

Do not claim complete wallet transaction history.

Do not introduce unsupported USD portfolio valuation.

Review the existing smart money and whale score calculations.

If the score measures activity rather than profitability, rename the user-facing metric to Wallet Activity Score.

Do not imply trading skill, profitability or insider knowledge from transfer activity.

Document the scoring methodology and its limitations.

Preserve compatibility for existing API fields where possible.

---

## 14. Capital Flow Intelligence

Create a functional stablecoin capital flow analytics module.

Provide:

- USDC transfer volume.
- EURC transfer volume.
- Daily transfer counts.
- Unique active addresses.
- Large transfer activity.
- Mint volume.
- Burn volume.
- Observed bridge-related flows where verified.
- Net flows for labeled address groups.
- Historical trends.
- 24-hour and 7-day comparisons.
- UTC-based daily aggregation.
- Coverage and freshness indicators.

Do not double-count sender and receiver sides.

Do not interpret ordinary internal network transfers as net capital entering or leaving Arc.

Do not interpret mint or burn events as cross-chain flows without supporting evidence.

Distinguish:

- Gross transfer activity.
- Mint and burn activity.
- Verified bridge flows.
- Protocol-level inflows and outflows.
- Address-level net flows.

Do not claim stablecoin conversions from unrelated USDC and EURC movements.

Only classify a swap or rotation as verified when supported by transaction-level evidence or verified protocol event semantics.

Otherwise label the activity as an observed flow pattern.

---

## 15. Protocol Intelligence

Create a protocol intelligence module for the Arc ecosystem.

Build a configurable protocol registry.

Each protocol entry should support:

- Protocol name.
- Category.
- Official website.
- Verified contract addresses.
- Contract roles.
- Official documentation or source references.
- Verification status.
- Last verification date.
- Active or inactive status.

Use official Arc ecosystem resources, protocol documentation and verified contract information.

Do not fabricate protocol addresses.

Do not automatically trust addresses from unverified social posts.

Implement protocol profiles with:

- Observed USDC inflows.
- Observed USDC outflows.
- Observed EURC inflows.
- Observed EURC outflows.
- Net observed stablecoin flows.
- Transfer activity.
- Unique interacting addresses.
- Large movements.
- Historical trends.
- Relevant security alerts.
- Data coverage and limitations.

Avoid double-counting transfers between contracts belonging to the same protocol.

Do not label observed contract balances as TVL unless the calculation is supported by verified protocol accounting.

Do not present transfer activity as DEX liquidity.

Do not claim complete protocol coverage when only a subset of contracts is indexed.

Provide an extensible registry for adding verified protocols later.

If official contract addresses cannot be verified, keep those entries unlisted or explicitly unverified.

---

## 16. Lensora Sentinel

Create a dedicated security intelligence module:

**Lensora Sentinel**

Positioning:

Evidence-based stablecoin security monitoring for Arc.

Use the same canonical transfer scanner.

Do not create a separate unrestricted blockchain scanner.

Sentinel must operate independently of the 100,000-unit Whale Feed threshold.

A small transfer may be security-relevant when supported by reliable evidence.

Implement:

- Verified exploit-linked address monitoring.
- Known malicious address monitoring.
- Incident-related fund movement detection.
- Direct exposure detection.
- Configurable limited-hop fund movement analysis.
- Verified protocol outflow monitoring.
- Unusual transfer pattern detection.
- Verified mint and burn anomaly monitoring.
- Bridge-related security event monitoring.
- Security incident timelines.
- Evidence-linked alerts.
- Security source provenance.
- Incident status and correction history.

Separate verified facts from analytical inference.

Never identify a wallet owner without reliable public evidence.

Never label an address malicious solely because it interacted with a suspicious address.

Never treat every large transfer as a security incident.

Never treat an unusual transfer as proof of a hack.

---

## 17. Security intelligence sources

Investigate available public and official sources, including:

- Official protocol incident reports.
- Official security advisories.
- Forta.
- Chainabuse.
- Scam Sniffer.
- BlockSec.
- DeFiHackLabs.
- Verified public exploit disclosures.
- Other relevant reputable public sources.

Verify current:

- API availability.
- Supported networks.
- Licensing and usage restrictions.
- Authentication requirements.
- Free usage limits.
- Data quality.
- Update frequency.

Do not assume that any named provider supports Arc.

Do not assume a public API exists.

Do not introduce mandatory paid integrations.

Implement a modular source adapter architecture.

Only enable adapters that can be verified and configured legitimately.

Support manually maintained verified incident and address records.

Each security record should include:

- Source name.
- Source URL.
- Incident identifier.
- Relevant chain.
- Relevant addresses.
- Evidence transaction hashes.
- Classification.
- Confidence.
- Verification timestamp.
- Last updated timestamp.
- Record status.
- Correction or revocation status.

Prevent unverified intelligence from being presented as confirmed fact.

Treat externally supplied labels and descriptions as untrusted input.

Validate and sanitize external data.

---

## 18. Privacy-aware and cross-chain intelligence

Investigate the current Arc ecosystem and officially supported privacy-related protocols, confidential transfer mechanisms, bridges and cross-chain routes.

Consider publicly observable interactions involving:

- Verified Arc privacy-related protocols.
- Verified bridge contracts.
- Verified cross-chain settlement services.
- THORChain-related routes where an actual supported connection exists.
- Publicly observable routes associated with Monero or Zcash where reliable evidence exists.

Do not assume these integrations or routes currently exist on Arc.

Do not present THORChain itself as a privacy blockchain.

Do not claim to trace hidden Monero transactions or shielded Zcash transaction details.

Do not attempt to bypass cryptographic privacy protections.

Do not attempt to deanonymize users.

Do not infer hidden recipients or amounts.

Monitor only publicly observable and verifiable activity.

A privacy-related interaction alone must not increase an address's malicious risk classification.

If verified incident-linked funds interact with a known bridge or privacy-related contract:

- Record the observable Arc transaction.
- Record the verified contract label.
- Preserve the evidence source.
- Clearly identify where visibility ends.
- Do not claim knowledge of the final destination without independent evidence.

Distinguish verified direct exposure from inferred downstream exposure.

Use bounded, configurable graph traversal.

Avoid unrestricted recursive tracing.

Do not launch continuous indexing of unrelated blockchains.

Expose unsupported networks and visibility limitations clearly.

---

## 19. Security alert classification

Implement a transparent severity and confidence model.

Suggested categories:

### Critical

Direct movement of funds associated with a verified security incident, supported by reliable evidence.

### High

Strong, corroborated security indicators requiring investigation.

### Medium

Unusual activity or potential exposure requiring further evidence.

### Informational

Observable activity relevant to monitoring but not evidence of malicious behavior.

### Unknown

Insufficient information for a reliable classification.

Severity and confidence must be separate fields.

Each alert must include:

- Alert category.
- Severity.
- Confidence.
- Detection rule.
- Asset.
- Amount where observable.
- Transaction hash.
- Relevant addresses.
- Relevant protocol where verified.
- Blockchain timestamp.
- Detection timestamp.
- Evidence references.
- Human-readable explanation.
- Known limitations.

Implement deterministic rule evaluation.

Use AI only to summarize or explain available evidence.

AI must not independently invent or confirm security incidents.

Implement alert deduplication, cooldowns and notification suppression without suppressing underlying event ingestion.

Support alert correction and revocation.

---

## 20. Watchlist and monitoring

Preserve the existing Watch functionality.

Preserve the existing maximum of 20 watched addresses by default.

Preserve existing browser-stored watchlists.

Maintain backward compatibility for existing users.

Keep the current 100,000-unit watch threshold as the default.

Allow configurable personal monitoring thresholds separately from the public Whale Feed.

Support:

- Incoming transfers.
- Outgoing transfers.
- Asset selection.
- Personal amount thresholds.
- Verified security-related events.
- Protocol monitoring where supported.
- Notification preferences.

Improve polling so activity is not lost when more than the latest 20 records arrive.

Use cursor-based or equivalent reliable incremental retrieval.

Deduplicate notifications using canonical event identity and direction where appropriate.

Do not suppress distinct IN and OUT events solely because they share a transaction hash.

Implement in-app notification history.

Evaluate optional browser Web Push and signed webhooks.

Do not claim background notifications work when the browser is closed unless a functional background delivery mechanism exists.

Do not introduce Telegram bot functionality.

Do not require paid email or notification services.

Do not create insecure public webhook delivery.

If server-side webhooks are implemented, protect against SSRF, private-network destinations, DNS rebinding, excessive retries and abusive request volume.

---

## 21. Signal Engine redesign

Review all existing signal generation logic.

Existing categories include:

- accumulation
- smart_cluster
- fresh_receiver
- stable_rotation

Correct misleading or weak inference.

Do not interpret transfer activity alone as:

- Investment accumulation.
- Buying or selling.
- Trading profitability.
- Insider activity.
- Confirmed asset conversion.
- Confirmed coordinated behavior.

Use evidence-based terminology.

Distinguish observed patterns from verified economic actions.

Fix inconsistent asset filtering for rotation signals.

Use canonical transfer events to avoid double-counting.

Implement:

- Configurable time windows.
- Minimum evidence requirements.
- Signal deduplication.
- Rule-specific confidence.
- Baseline comparisons where appropriate.
- Evidence references.
- Human-readable explanations.
- False-positive controls.
- Bounded computation.

Do not generate a new signal on every polling cycle when the underlying evidence has not changed.

Preserve existing historical signals.

Mark legacy signals appropriately if their methodology differs from the new engine.

---

## 22. AI Intelligence and Ask Arc

Preserve useful existing Ask Arc functionality.

Improve AI responses using verified indexed data and structured evidence.

AI responses should distinguish:

- Observed blockchain facts.
- Calculated metrics.
- Analytical interpretation.
- Unknown information.
- Coverage limitations.

Do not send every transfer to an LLM.

Do not call an LLM for routine scanner processing.

Use deterministic analytics first.

Use AI for:

- Daily summaries.
- Protocol activity explanations.
- Security alert explanations.
- User-requested analysis.
- Evidence-based market activity summaries.

Implement bounded context sizes.

Cache appropriate non-sensitive summaries.

Apply timeouts and rate limits.

Do not introduce mandatory paid AI services.

Preserve existing AI provider configuration.

If the AI provider is unavailable, deterministic platform functionality must continue working.

Do not allow external content or blockchain metadata to override system instructions.

Do not expose secrets, environment variables or internal configuration through AI responses.

---

## 23. Developer API

Preserve existing API routes where practical.

Introduce versioned endpoints for new functionality.

Provide documented read-only access to:

- Whale activity.
- Wallet activity.
- Stablecoin flow metrics.
- Protocol registry.
- Protocol activity.
- Security incidents.
- Security alerts.
- Public evidence.
- Data coverage.
- Data freshness.
- Scanner health.

Implement:

- Pagination.
- Cursor-based retrieval where appropriate.
- Maximum page sizes.
- Input validation.
- Asset validation.
- Address validation.
- Date-range limits.
- Query complexity limits.
- Rate limiting.
- Appropriate caching.
- Consistent error responses.
- API versioning.

Provide OpenAPI documentation or equivalent comprehensive API documentation.

Provide curl and JavaScript usage examples.

Avoid unbounded database queries.

Avoid live RPC requests for every API request.

Do not expose internal operational secrets.

Do not expose visitor IP addresses or private watchlists.

Do not expose private notification credentials.

Do not add transaction execution to the intelligence API.

---

## 24. Dashboard and product interface

Improve the existing frontend without introducing an unnecessarily heavy frontend framework.

Maintain a coherent Lensora visual identity.

Use Lensora consistently instead of conflicting product names.

Recommended primary navigation:

- Overview
- Whale Radar
- Capital Flows
- Wallet Intelligence
- Protocols
- Sentinel
- Watch
- Developer API

Keep Swap, Bridge, Send and other existing utilities accessible as secondary tools.

Do not remove working features unnecessarily.

Create functional pages for the new intelligence modules.

Overview should communicate:

- Stablecoin activity.
- Recent large transfers.
- Protocol activity.
- Security monitoring.
- Data freshness.
- Coverage status.

Sentinel should communicate:

- Verified security incidents.
- Recent security alerts.
- Severity and confidence.
- Incident timelines.
- Observable fund movements.
- Evidence references.
- Monitoring limitations.

Use clear visual distinctions between verified facts and analytical signals.

Provide:

- Responsive desktop and mobile layouts.
- Accessible contrast.
- Loading states.
- Empty states.
- Error states.
- Stale data indicators.
- Consistent date and amount formatting.
- UTC labeling where applicable.
- Working filters.
- Pagination.
- Useful explorer links.

Do not populate production interfaces with fake activity.

Do not use invented protocol statistics.

If no verified security incidents exist, show a truthful empty state.

Preserve the existing Daily functionality and its UTC-based behavior.

Preserve hidden wallet addresses in existing Daily share output.

Preserve existing explorer references and functionality.

---

## 25. SEO, AEO and GEO

Improve discoverability for Lensora and its new intelligence capabilities.

Use accurate, unique page titles and meta descriptions.

Improve:

- Semantic HTML.
- Canonical URLs.
- Open Graph metadata.
- Social sharing metadata.
- Internal linking.
- Sitemap coverage.
- robots.txt.
- Structured data where appropriate.
- Crawlable descriptions of intelligence modules.
- Public methodology documentation.
- API documentation.
- Clear explanations of data coverage.

Create or update llms.txt where appropriate.

Do not treat llms.txt as a guaranteed AI indexing mechanism.

Do not add unsupported claims such as:

- Best liquidity.
- Best swap price.
- Complete blockchain coverage.
- Guaranteed hack detection.
- Guaranteed malicious address identification.

Preserve Google Search Console verification.

Production contains a locally added Google verification meta tag in public/index.html and a Google HTML verification file.

Do not delete, overwrite or invalidate these verification mechanisms.

Document how existing local production changes should be preserved during deployment.

---

## 26. User analytics and product adoption

Improve privacy-conscious usage analytics.

Existing pageviews records count unique combinations of day, IP and path.

Do not present unique IP addresses as verified unique human users.

Implement meaningful metrics where feasible:

- Daily active anonymous sessions.
- Weekly active anonymous sessions.
- Returning sessions.
- Feature usage.
- Wallet lookup activity.
- Watchlist feature usage.
- Protocol profile usage.
- Sentinel feature usage.
- API request usage.
- Error rates.
- User engagement trends.

Avoid collecting unnecessary personal information.

Do not store wallet addresses together with identifiable visitor information unless explicitly necessary and justified.

Do not expose raw visitor IP addresses.

Avoid third-party paid analytics dependencies.

Provide aggregate reporting.

Do not fabricate user adoption metrics.

---

## 27. Existing Swap, Peach, Bridge and Send protection

Existing transaction functionality is outside the intelligence redesign scope.

Preserve the existing Circle Swap Kit quote.

Preserve the existing Peach quote integration.

Preserve the existing client-side execution model.

Do not introduce server-side transaction execution.

Do not introduce custody.

Do not store user private keys.

Do not modify signing or approval behavior outside explicitly required compatibility fixes.

Preserve:

- User-selected prepared transactions.
- Wallet signature requirements.
- Existing spender disclosure.
- Existing approval safeguards.
- Existing slippage protections.
- Existing deadline handling.
- Existing recipient handling.

Do not introduce automatic transaction retries.

Do not silently widen slippage.

Do not claim better price or liquidity.

Do not change the pinned Peach SDK version unnecessarily.

Do not change Bridge or Send behavior.

If navigation or visual styling is updated, preserve all transaction-related functionality.

---

## 28. Caching strategy

Implement a deliberate caching policy.

Differentiate:

- Immutable or finalized historical data.
- Frequently updated indexed metrics.
- Live wallet balances.
- Transaction status.
- Protocol metadata.
- Security source metadata.
- AI summaries.

Do not present stale balances or transaction status as current.

Use explicit freshness metadata.

Use bounded TTL caches.

Avoid unbounded in-memory maps.

Avoid duplicate concurrent requests for identical data.

Use request coalescing where appropriate.

Invalidate or refresh affected aggregate caches after successful indexing.

Serve stale data only when clearly labeled and appropriate.

Never cache sensitive user-specific information in shared public caches.

---

## 29. Security hardening

Review the existing application for relevant security weaknesses.

Implement or improve:

- Input validation.
- Parameterized SQL queries.
- XSS prevention.
- Output escaping.
- Secure HTTP headers.
- CORS configuration.
- API rate limiting.
- Request body size limits.
- RPC proxy abuse protections where application-controlled.
- External URL validation.
- SSRF protections.
- Dependency review.
- Secret handling.
- Error message sanitization.
- Safe logging.
- Administrative endpoint protection.

Do not expose unrestricted RPC methods through newly introduced endpoints.

Do not introduce arbitrary transaction broadcasting.

Do not expose operational control endpoints publicly.

Do not log private keys, secrets, credentials or sensitive notification data.

Do not claim that the application has passed a professional security audit.

Report unresolved security findings honestly.

---

## 30. Monitoring and operational health

Implement lightweight operational metrics.

Track:

- Scanner mode.
- Current chain head.
- Last committed block.
- Indexing lag.
- Successful block ranges.
- Failed block ranges.
- RPC request count.
- RPC errors.
- RPC latency.
- Rate-limit events.
- Transfer ingestion count.
- Duplicate events.
- Malformed events.
- Processing latency.
- Database size.
- WAL size.
- Process memory.
- CPU usage where measurable.
- Disk availability.
- Security source freshness.
- Background job status.

Use bounded metric storage.

Avoid high-frequency database writes for every operational measurement.

Provide a public sanitized data-health endpoint.

Keep sensitive operational diagnostics local or protected.

Implement clear states:

- Healthy.
- Catching up.
- Degraded.
- Paused.
- Stale.
- Unavailable.

Never report healthy complete coverage when the scanner has unresolved gaps.

---

## 31. Testing requirements

Add meaningful automated tests against actual production modules.

Do not duplicate implementation logic inside tests as a substitute for testing the real code.

Use mocked RPC responses and isolated temporary databases.

Test at minimum:

### Scanner

- Incorrect chain ID.
- Empty ranges.
- Contiguous block coverage.
- Adaptive range changes.
- Rate limits.
- Timeout handling.
- Backoff.
- Retry limits.
- RPC disconnection.
- Restart recovery.
- Checkpoint persistence.
- Failed database transactions.
- Graceful shutdown.
- Finality handling.

### Transfer processing

- Native USDC decoding.
- EURC decoding.
- ERC-20 USDC canonicalization.
- Large integer amounts.
- Duplicate events.
- Multiple transfer events in one transaction.
- Same wallet appearing in multiple events.
- Mint and burn classification.
- Self-transfers.
- Malformed logs.
- Correct IN and OUT direction.
- No double-counted economic volume.

### Database

- Additive migrations.
- Repeated migrations.
- Existing legacy data preservation.
- Atomic writes.
- Replay idempotency.
- Aggregate correctness.
- Retention behavior.
- Security evidence protection.
- Database isolation.

### Intelligence

- Capital flow calculations.
- Protocol internal transfer exclusion.
- Verified protocol labels.
- Signal deduplication.
- Security severity rules.
- Confidence classification.
- Incident evidence linkage.
- False-positive prevention.
- Privacy interaction not automatically classified as malicious.
- Bounded graph traversal.

### API and frontend

- Existing endpoint compatibility.
- Input validation.
- Pagination.
- Rate limiting.
- Empty states.
- Error states.
- Coverage metadata.
- Watchlist compatibility.
- Existing Swap and Peach functionality.
- Bridge and Send regression checks.
- Mobile and desktop rendering.

Run existing tests and all new tests.

Run syntax checks and applicable builds.

Report actual test counts and results.

Do not claim live RPC, browser, integration or production tests passed unless they were actually executed.

---

## 32. Performance validation

Create a reproducible local benchmark procedure.

Measure:

- Scanner throughput.
- Database insertion throughput.
- Aggregate update throughput.
- Memory usage.
- CPU usage.
- Database growth.
- Index size.
- Query latency.
- API response latency.

Use representative transfer densities.

Include a scenario of approximately 300,000 transfer events per day as an illustrative load estimate, not a verified Arc daily volume.

Test burst activity above the baseline.

Avoid stressing public RPC endpoints.

Use offline replay fixtures for heavy testing.

Report:

- Measured results.
- Test environment.
- Assumptions.
- Bottlenecks.
- Resource limitations.
- Recommended production configuration.

Do not claim the VPS resource targets are met unless measured on representative infrastructure.

---

## 33. Configuration and feature flags

Provide documented environment variables for:

- Scanner mode.
- Scanner starting block.
- Poll interval.
- Minimum and maximum batch sizes.
- RPC timeout.
- Retry limits.
- Backoff settings.
- Finality policy.
- Shadow mode duration.
- Raw transfer retention.
- RPC metric retention.
- Disk safety threshold.
- Database growth budget.
- Security module activation.
- Protocol intelligence activation.
- External security source activation.
- Notification activation.
- AI activation.

Use safe defaults.

New resource-intensive functionality must not start automatically after deployment.

External security adapters must remain disabled until correctly configured.

Validate configuration values.

Do not silently accept invalid or dangerous settings.

Preserve existing environment variables and document compatibility.

Update .env.example without including secrets.

---

## 34. Deployment and rollback

Provide complete production deployment instructions for the existing PM2 and Nginx environment.

Document:

- Required Node.js version.
- Dependency installation.
- Build commands.
- Environment variable changes.
- Database backup.
- WAL-aware SQLite backup procedure.
- Migration commands.
- Existing local Git change preservation.
- Google verification preservation.
- Shadow mode activation.
- Shadow mode validation.
- Adaptive scanner activation.
- Protocol intelligence activation.
- Sentinel activation.
- Health checks.
- Resource monitoring.
- Rollback procedure.

Do not recommend unsafe git reset or git clean commands that could remove local production files.

Do not require a server reboot.

Do not restart unrelated applications.

Do not change Nginx, PM2 or system configuration automatically.

Do not perform production deployment yourself.

Ensure rollback does not depend on destructive database migrations.

Document the limitations of restoring old application versions after new data has been written.

---

## 35. Product documentation

Update the README and relevant documentation.

Explain:

- What Lensora is.
- What Lensora is not.
- Supported network and assets.
- Whale Feed methodology.
- Capital flow methodology.
- Wallet Activity Score methodology.
- Protocol registry methodology.
- Sentinel detection methodology.
- Security confidence and severity.
- Data source verification.
- Privacy limitations.
- Coverage boundaries.
- API usage.
- Local development.
- Testing.
- Deployment.
- Operational requirements.

Include a concise architecture diagram.

Create a clear product description suitable for Arc ecosystem users, developers, grant reviewers and hackathon judges.

Do not claim partnerships, endorsements, customers, grants, integrations or adoption that have not been verified.

---

## 36. Final acceptance criteria

The completed implementation must satisfy the following:

- No intentional block skipping in adaptive scanner mode.
- Durable scanner checkpoints.
- Safe recovery after interruptions.
- Correct canonical stablecoin event handling.
- No aggregate inflation during replay.
- Existing whale threshold preserved.
- Existing production records preserved.
- Reliable transfer direction.
- Separate USDC and EURC accounting.
- Functional capital flow analytics.
- Functional protocol intelligence.
- Functional Sentinel security monitoring.
- Evidence-linked security alerts.
- Honest privacy visibility limitations.
- Functional developer API documentation.
- Resource-aware retention.
- Bounded RPC and memory usage.
- Existing Swap, Peach, Bridge and Send preserved.
- Existing signing and approval safeguards preserved.
- No custody.
- No mandatory paid services.
- No automatic production activation.
- No fabricated data.
- No direct push to main.
- No committed production database or secrets.

Where external dependencies or missing verified information prevent full completion, implement safe disabled states and explicitly report the blocker.

Do not replace missing functionality with fake production data.

---

## 37. Final deliverables

After implementation, provide:

1. Development branch name.
2. Pull request URL.
3. Executive summary.
4. Complete changed file list.
5. Architecture summary.
6. Database migration details.
7. Existing feature compatibility report.
8. New feature completion matrix.
9. Actual automated test results.
10. Actual build results.
11. Performance benchmark results.
12. Security findings and mitigations.
13. Official Arc documentation references.
14. Verified protocol registry sources.
15. Verified security intelligence source references.
16. External integration status.
17. Known limitations.
18. Remaining blockers.
19. Production deployment instructions.
20. Shadow mode instructions.
21. Feature activation instructions.
22. Rollback instructions.
23. Recommended initial production configuration.
24. Confirmation that production was not modified.
25. Confirmation that main was not directly modified.

Classify each requested feature as:

- Implemented and tested.
- Implemented but not fully verified.
- Blocked by external dependency.
- Not implemented.

Do not mark incomplete functionality as complete.

Complete the coordinated Lensora V2 development project, commit the implementation to the dedicated branch and create the pull request.
