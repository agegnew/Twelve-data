# Market-data pipeline

**Status:** planned. Validate the actual hackathon payload before implementation.

## 1. Provider contract and capability discovery

Twelve Data's public time-series API supplies historical OHLC; the standard WebSocket supplies price events rather than authoritative completed candles/indicators. History supports explicit ordering and adjustment, and daily-or-longer bars use exchange-date semantics. The supplied hackathon feed may expose different capabilities. [Time series](https://twelvedata.com/docs/market-data/time-series), [WebSocket guide](https://twelvedata.com/docs/websocket/websocket-getting-started), [FAQ](https://support.twelvedata.com/en/articles/5194610-websocket-faq).

At startup, obtain a capability record rather than guessing from a symbol:

| Capability | Questions to answer |
|---|---|
| Historical bars | Endpoint, maximum page, supported intervals, order, cursors/date windows |
| Stream events | Price basis, timestamp units, event/sequence IDs, replay support |
| Identity | Exchange/venue, currency, asset type, timezone |
| Calendar | Interval alignment, market sessions, holidays, daily bar boundaries |
| Adjustments | Split/dividend/raw policy and compatibility with the live price |
| Volume | Per-event, per-interval, cumulative day, or unavailable |
| Entitlements | Allowed symbols, credits, simultaneous subscriptions/connections |

Bid/ask and order-book availability are not baseline dependencies. Public documents can differ in older support detail; actual provided capability wins.

## 2. Stable identity

Define a `SeriesIdentity` from provider, symbol, venue where known, asset type, currency, exchange timezone, interval, session policy, adjustment, and price basis. The stable `seriesKey` is an opaque identifier for this tuple. Changing any meaning-bearing field creates another series identity.

A bar's ID is stable within this series and opening instant/session date. A correction changes its version/value, not its logical bar identity. Cache keys must include identity and requested policy; a cache indexed only by symbol can combine incompatible data.

## 3. Bootstrap sequence

1. Open one server-owned upstream subscription and start a bounded temporary event buffer.
2. Request recent history with explicit parameters and room for indicator warm-up.
3. Parse prices as decimal strings; reject invalid values and impossible OHLC relationships.
4. Sort ascending and resolve duplicate bar identities under the adapter's source policy.
5. Identify which time range the history actually covers. Do not infer coverage solely from its last returned timestamp.
6. Merge buffered received events into provisional buckets without replacing provider-reconciled bars with less complete local observations.
7. Publish an initial browser `series.snapshot`, then revisioned deltas.

If the temporary buffer exceeds its cap, expose a gap and fetch a new overlap. Silent overflow would invalidate the apparent completeness of the first live candle.

## 4. Live aggregation

For each received observation, retain event time, receive time, source ID/sequence if supplied, local ingestion sequence, and price. Bucket according to the provider's defined interval/session, not a universal UTC floor for every asset and interval.

Calculate the provisional high and low from **every accepted event before** visual update coalescing. Determine local open/close using event order where reliable; if same-time events have no definitive order, retain that uncertainty. Duplicate detection requires an actual event identifier or a declared safe rule; identical prices/timestamps are not automatically duplicates of distinct trades.

Connection began midway through the bucket: coverage is partial. Connection remained open: local coverage can say `continuous_connection`, which still does not mean all underlying trades arrived. Late events update eligible local buckets and create a new revision. A provider-reconciled bar follows its provider correction policy.

Do not infer interval volume by summing `day_volume`; that field is cumulative daily volume where provided. Keep unavailable or incompatible volume null with a meaning label. [WebSocket guide](https://twelvedata.com/docs/websocket/websocket-getting-started).

## 5. Closure and reconciliation

Bar interval closure and reconciliation are separate. On a known interval boundary, mark the local bucket ended, then schedule a bounded delayed overlap history fetch. Public documentation describes completed-candle availability after close; it is not an instantaneous guarantee. [Data delays](https://support.twelvedata.com/en/articles/5203307-data-delays).

When authoritative provider values arrive:

1. Match the stable bar identity and verify source/adjustment compatibility.
2. Create a new series revision with the corrected values and reconciliation status.
3. Invalidate affected live indicator/query caches.
4. Emit a correction delta or a full rebase if the consumer cannot safely apply it.
5. Leave previously frozen snapshots unchanged.

A subsequent provider revision creates another version. `provider_reconciled` describes this observation source, not a promise that history can never change.

## 6. Calendar and gaps

Do not fabricate flat candles for absent intervals. Distinguish normal session closures, actual missing observations, unavailable source coverage, and a disconnected collector.

For intraday 24/7 data with verified interval alignment, expected boundaries can be straightforward. Daily, weekly, monthly, and exchange-session bars require provider/calendar semantics. Their end cannot be calculated by blindly adding a fixed UTC duration. If the necessary boundary is unknown, `endAt` is null and precise cutoff/completeness operations are unavailable for that bar.

`require_covered_window` requires adequate declared source coverage for the intended analytical window, excluding legitimate non-trading closures. `available_bars` operates on the supplied eligible bar sequence and discloses that it does not assert complete elapsed-time coverage. A five-bar return can span more than five elapsed minutes.

## 7. Recovery and budgets

Use backoff with jitter, a maximum reconnect delay, explicit resubscription, and overlap retrieval. Honor provider retry guidance on 429. Keep cached chart data visible with its freshness and transport status during recovery.

Bound history requests, event buffers, subscribed series, per-client queues, cache records, and snapshot size. Use an in-flight request map to avoid identical concurrent backfills. A request batch does not automatically mean fewer billed per-symbol credits; entitlement behavior is verified separately.

One upstream feed can serve several sessions, but each session's visible range and investigation stay separate. Disconnecting a browser decrements subscription demand; it does not delete another session's saved snapshot.

## 8. Replay and microscope implications

Historical replay filters by known bar **end time** before calculation. Finer observations exist only where collected or returned by an entitled source. Current provider history does not prove what was known historically before later corrections.

Recorded-observation replay needs an append-only observation log with receive time, source identity, revision events, and retention policy. That is an extension beyond the initial in-memory collector.

## Acceptance evidence

Use fixtures for descending history, duplicate bar identities, mid-candle connection, prices that create an intra-paint extreme, out-of-order events, unknown end time, ordinary overnight closure, reconnect gap, rate limit, and provider correction. Verify the actual deployed proxy and upstream adapter separately from the pure engine.

See [test plan](../engineering/TEST_PLAN.md) and [WebSocket protocol](../backend/WEBSOCKET_PROTOCOL.md).
