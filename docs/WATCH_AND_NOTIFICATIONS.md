# Watch and notifications

## What exists
- **Watchlist.** Up to 20 wallets (`WATCH_MAX_ADDRESSES`), each with an asset, a personal minimum amount and optionally a direction. The list is stored **in your browser** (`lensora_watches`, the same key and shape the Overview page already used). The server never stores a watchlist.
- **Delivery.** The Watch page polls `POST /api/v2/watch/events` with a cursor. Every event has a stable identity (transaction, log index, direction, wallet), so more than 20 events between polls are all delivered, an IN and an OUT event of one transaction stay distinct, and nothing is delivered twice. The first call returns a starting position, not history.
- **In-app history.** Delivered events and verified security events are kept in your browser (capped) and shown on the Watch page.
- **Browser notification.** If you grant permission, the page can show a system notification. It works **only while the Watch page is open** in a browser tab.
- **Server-side throttling state.** A small cooldown table (`v2_alert_state`) limits repeated Sentinel notification attempts. It never suppresses ingestion or alert creation.

## Cursor semantics and expired cursors

The cursor identifies an event (block, log index, transaction, side), not a transaction, and the first call without a cursor returns a starting position, not history. If you stay away longer than raw transfers are retained, the server answers `409 cursor_expired` with `resumeCursor`; the Watch page then tells you that some events could not be delivered and continues from the present. Events from historical backfills that land before your cursor are not delivered.

## What does not exist
| Capability | Status | Reason |
|---|---|---|
| Webhooks | **Not implemented** | Delivering to user-supplied URLs needs SSRF protection (DNS rebinding, private ranges, redirects), request signing, retries and per-user secret storage. The specification forbids insecure public webhook delivery, and no verified design was built in this release. |
| Web Push | **Not implemented** | Needs a service worker, VAPID key management and server-side storage of push subscriptions tied to wallets, which is a privacy cost the product has not accepted. |
| Email, Telegram or other channels | **Not implemented** | Telegram is not used by Lensora. No other channel was requested. |
| Alerts while no page is open | **Not available** | A consequence of the three rows above. |

## `NOTIFICATIONS_ENABLED`
The variable exists in the configuration and in `.env.example`, defaults to `false`, and is **inactive**: no code reads it. Setting it to `true` changes nothing and does not enable any delivery channel. It is reserved for a future, separately reviewed delivery feature. An automated test (`test/v2-env-docs.test.js`) fails if code starts reading the flag without this document being updated.

## Privacy
Watched addresses are sent to the server in the body of a POST request (not in the URL, so they stay out of standard access logs) and are not stored. Rate limiting applies per client. Usage analytics never contain wallet addresses (the endpoint rejects address-shaped values).
