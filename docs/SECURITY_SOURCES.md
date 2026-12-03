# Security intelligence sources

Sentinel only acts on records it can attribute to a source. Probes below were run on 2026-11-30 from the development sandbox. "Blocked" means: not enabled, not implemented as a feed, and not enableable through configuration, because Arc support, terms or access could not be verified. No provider is assumed to support Arc.

| Source | What was checked | Result |
|---|---|---|
| Manually curated verified records | Built in. Each record needs an https source URL, chain 5042, classification, confidence, evidence transaction hashes, verification timestamp and status. | Available. The shipped file contains **no incidents**: none have been verified. |
| Official protocol reports and advisories | No machine-readable feed exists. | Available through the manual adapter, with the report URL as the source. |
| Forta | `https://api.forta.network/graphql` answered HTTP 401 without credentials. Public documentation does not mention Arc. | Blocked: authentication required, Arc support unverified. |
| Chainabuse | `https://api.chainabuse.com/v0/reports` answered HTTP 401 without a key. | Blocked: key and free-use terms unverified, Arc support unverified. |
| ScamSniffer scam-database | Public GitHub list of 2,530 plain addresses without a chain field, license GPL-3.0. | Blocked: a chain-agnostic address list is not evidence about Arc activity, and the license needs review before any data use. |
| BlockSec | Public documentation reachable. API access and Arc support not verified. | Blocked. |
| DeFiHackLabs | Apache-2.0 repository of exploit reproductions. No API. No Arc incident listed. | Blocked as a feed. Useful as a manual reference. |

`EXTERNAL_SECURITY_SOURCES_ENABLED=true` does **not** enable any of the blocked sources; the catalog marks them as non-enableable. To add one in future, implement an adapter that returns records validated by `validateIncident`, verify Arc support, license and access first, update the catalog entry with evidence, and add tests.

## Record format (manual adapter)
```json
{ "incidents": [ {
  "id": "EXAMPLE-ID-123", "sourceUrl": "https://example.org/official-report", "chainId": 5042,
  "title": "Short description", "classification": "exploit|hack|phishing|scam|rug_pull|sanctioned|other",
  "confidence": "confirmed|high|medium|low", "status": "verified|unverified|corrected|revoked",
  "verifiedAt": "2026-11-30T00:00:00Z",
  "addresses": [ { "address": "0x...", "role": "exploiter|proceeds|victim|malicious|related" } ],
  "evidenceTxs": [ { "txHash": "0x...", "note": "what it shows", "sourceUrl": "https://..." } ]
} ] }
```
A `verified` record without `verifiedAt`, a non-https source, a wrong chain, or a malformed address is rejected. Text is stripped of control characters and angle brackets. Setting `status` to `revoked` revokes the alerts built on that record and keeps their history.
