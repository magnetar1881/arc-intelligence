# Lensora

**Stablecoin Analytics & Security Intelligence for Arc**

Lensora is an independent on-chain analytics platform providing transparent, evidence-based insights into USDC and EURC activity on Arc mainnet.

**Live:** [lensora.xyz](https://lensora.xyz)  
**Network:** Arc Mainnet (Chain ID: 5042)  
**License:** MIT

## Features

| Feature | Description |
|---|---|
| Whale Radar | Track stablecoin transfers of 100,000+ units. |
| Capital Flows | Analyze stablecoin flows, transfer volumes, minting, and burning. |
| Wallet Intelligence | Explore indexed wallet activity and transfer patterns. |
| Protocol Intelligence | Monitor stablecoin activity associated with verified protocol contracts. |
| Sentinel | Evidence-based security monitoring. |
| Signals | Identify notable patterns in stablecoin activity. |
| Watch | Monitor selected wallet addresses while the page is open. |
| Developer API | Access indexed on-chain data through a public, read-only API. |

Additional non-custodial tools include Swap, Bridge, Send, and Daily.

## Technology

- Adaptive block scanning with persistent checkpoints.
- Canonical USDC transfer deduplication.
- Exact decimal calculations.
- Atomic database writes.
- Data coverage and freshness reporting.
- Automated retention and resource protection.

Built with Node.js, Express, SQLite, and Arc RPC.

## Protocol Integration

Arc ecosystem projects are welcome to join Lensora's Protocol Intelligence.

Integration is free. Projects can submit their official mainnet contract addresses, contract roles, and verification sources.

Protocol inclusion does not imply a partnership or endorsement.

## Developer API

- [API Documentation](https://lensora.xyz/developers)
- [OpenAPI Specification](https://lensora.xyz/api/v2/openapi.json)
- [Indexer Health](https://lensora.xyz/api/v2/health)
- [Data Coverage](https://lensora.xyz/api/v2/coverage)

## Getting Started

```bash
npm ci
cp .env.example .env
node src/app.js
```

Configure the RPC endpoint and scanner settings in `.env`.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Methodology](docs/METHODOLOGY.md)
- [Testing](docs/TESTING.md)
- [Security Sources](docs/SECURITY_SOURCES.md)

Lensora is non-custodial. Indexed activity does not represent complete wallet history, balances, TVL, liquidity, or protocol revenue.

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

- Expand verified protocol coverage across Arc.
- Develop protocol-specific analytics based on builder feedback.
- Introduce daily and weekly ecosystem reports.
- Expand verified security intelligence sources.
- Improve historical data coverage and indexing efficiency.
- Enhance Developer API and system reliability.

## Contributions

Feedback, bug reports, protocol integration requests, and contributions are welcome.

Lensora is continuously evolving alongside the Arc ecosystem.

## License

MIT — Built on Arc.
