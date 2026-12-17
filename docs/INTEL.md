# intel.json

`data/intel.json` holds one record: the latest large whale transfer, with a short model note. The Overview card and `/api/intel` read it.

## Who writes it

| Mode | Writer |
|---|---|
| `legacy` (default) | the legacy scanner (`src/scanner/blockScanner.js`), unchanged |
| `shadow` | the legacy scanner, unchanged; the isolated shadow run never writes it |
| `adaptive` | `src/v2/intel-writer.js`, a durable consumer of the V2 pipeline. The legacy scanner is not running in this mode |

The boot repair in `src/app.js` is unchanged. It only rewrites the file when it is missing or older than the newest legacy whale row, so a fresh V2 record is left alone.

## Rules (the same as the legacy scanner)
- Only transfers of **500,000 USDC or EURC or more** write the file. 100,000 to 499,999 are whale-feed rows only. The whale feed threshold stays 100,000 and the intel threshold is a constant, not a setting.
- Only ordinary transfers: mint and burn never write.
- One record per transaction: if a transaction has several transfers, the largest one is used. Nothing is summed and IN/OUT sides are not counted twice, because V2 stores one canonical row per transfer.
- **The model is asked only from 10,000,000 USDC or EURC** (`src/appkit/ai-commentary.js`, shared by this path and the legacy scanner; USDC and EURC use the same unit rule as the 500,000 threshold). The rule is decided before the request, on the exact integer amount and its decimals (never a floating point number, so 10,000,000 minus one smallest unit is below at the 18-decimal and at the 6-decimal scale alike): below it no request is made, and a record from 500,000 up to just below 10,000,000 is still written with every field and a plain one-line note (`<amount> <token> transfer recorded.`), which does not claim that a model failed. Whale detection (100,000) and what is written at 500,000 are unchanged.
- At 10,000,000 or more the note comes from the existing `askArc(question, "whale-agent")` with the legacy prompt: no addresses or hashes, no scores, no markdown, no price or peg claims. If the model is unavailable, returns nothing, or fails, the file is still written with `"<amount> <token> transfer recorded. Model note unavailable."`.
- Written with `fs.writeFileSync`, logged as `intel write <txHash> <amount>`.

Fields, in this order: `at, txHash, from, to, token, amount, tier, source, direction, fromScore, toScore, fromBehavior, toBehavior, fromLabel, toLabel, text`. `tier` is `LARGE` from `LARGE_TRANSFER_THRESHOLD` (default 250,000), as in the legacy scanner.

## How it differs from the legacy path, on purpose
- **`source` and `direction` are `null`.** The legacy CCTP detector compares transaction logs with two constants that are 20 bytes instead of 32-byte event topics, so it can never match: legacy records carry no CCTP tag either. The V2 path does not call the RPC for receipts and does not pretend to detect CCTP. (The legacy bug is left as it is.)
- **`fromScore`, `toScore`, `fromBehavior`, `toBehavior` are `null`.** The legacy whale score exists only in the legacy `wallets` table, which the legacy scanner stops updating in adaptive mode, and the legacy stats query never returned a behavior column. V2 has its own Wallet Activity Score, which is a different measure and is not substituted here. The prompt says "UNKNOWN" for behavior, exactly as the legacy prompt did.
- **Labels** (`fromLabel`, `toLabel`) come from `data/labels.json` as before.
- **Old events do not write.** A transfer whose block time is more than an hour old (catch-up after downtime, a backfill) is skipped, so history can never replace newer intel.
- **Durable.** If the write fails, the row stays queued and is retried without another model call; a crash is recovered from the queue. A batch with several large transactions writes only the latest, because that is what the single-record file would show anyway.
- **Where.** The file sits next to the V2 database, which is `data/intel.json` with the default `V2_DB_PATH`.

## Limits
- `askArc` allows 20 queries a day for the `whale-agent` key (shared with anything else using it in the same process). After that the fallback text is written.
- The model note is bounded to 10 seconds in this path.
- `data/intel.json` is git-ignored and must not be committed.
