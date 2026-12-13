# Browser WebSocket protocol

**Status:** protocol version 1, implemented in `apps/api/src/stream.ts` (server) and `apps/web/src/state/streamClient.ts` (client); updated from the code on 12 December 2026. Machine schema: [websocket.schema.json](../../specs/websocket.schema.json). Covered by `apps/api/test/market.test.ts` and exercised in the browser on the synthetic fixture and the Twelve Data demo key. The upstream Twelve Data price WebSocket is not verified: the demo key is refused there, so the server polls REST every `TRACE_POLL_SECONDS` and this browser stream carries those polled updates.

## 1. Connection and authority

Upgrade `GET /api/v1/stream` on the same HTTPS origin (`wss:` in deployment). The session cookie and Origin are checked on upgrade; an unauthorized connection receives one `error` with code `AUTH_REQUIRED` and is closed with code 4401. The browser stream is not the provider connection and never exposes the upstream API key. External agents use the public agent API and `/mcp` instead (see [API](API.md)).

Attach message handlers synchronously when using the Fastify WebSocket plugin, then perform asynchronous work within those handlers. Its official documentation describes this requirement. [Fastify WebSocket plugin](https://github.com/fastify/fastify-websocket).

## 2. Envelopes

Client messages carry `protocolVersion`, `requestId`, `type`, and a typed payload. Supported commands are subscribe, unsubscribe, and resync. The limit is five series per connection (`hello.payload.maxSubscriptions`); a sixth subscribe gets an `error` with code `RATE_LIMITED`. Only curated or synthetic series can be opened; anything else gets `NOT_FOUND`. A resync, or a repeated subscribe, answers with a fresh `series.snapshot`.

Server messages carry `protocolVersion`, `connectionId`, `seq`, `type`, `seriesKey`, `baseRevision`, `nextRevision`, and payload. Nullable series/revision fields are null for connection-wide messages. The JSON schema validates shape; the rules below validate meaning.

| Type | Meaning and revision rule |
|---|---|
| `hello` | New connectionId; seq starts at 1; series/revisions null; payload `heartbeatIntervalMs` (10,000) and `maxSubscriptions` (5) |
| `series.snapshot` | Full bounded series state; seriesKey required, baseRevision null, nextRevision is captured state. At most the newest 1,500 bars; when more are retained, `reasons` contains `OLDER_BARS_VIA_REST` and older bars come from `GET /api/v1/series` |
| `bars.delta` | Atomic upserts/removals; seriesKey and both revisions required; reason `live`, `backfill`, `reconciliation` or `correction` |
| `feed.status` | Feed state of one series: `transport` (`connecting`, `live`, `reconnecting`, `degraded`, `closed`), `source`, `lastObservationAt`, `detail`; both revisions equal the current revision |
| `heartbeat` | Server liveness every 10 seconds; series/revisions null |
| `resync.required` | Vocabulary only: the current server never sends it and rebases with `series.snapshot` instead |
| `error` | Failure with `requestId` (the client's, or null when the message could not be read), stable `code` and `message` |

Sequence increments across every server message on the connection, including heartbeats and statuses. It establishes our delivery order only. It cannot prove that the upstream provider delivered every underlying trade.

## 3. Subscription lifecycle

1. Client receives hello and records the epoch/heartbeat interval.
2. Client sends subscribe with allowed series keys.
3. Server authorizes each key, establishes demand, and sends a full series snapshot.
4. Client records that series' nextRevision and applies compatible deltas in sequence.
5. Unsubscribe removes that connection's demand; other sessions and saved snapshots survive.

History loads in the background; when it arrives the series is rebased with a new `series.snapshot`. On new connection, all series are rebased. Never carry an old connection's seq into the new epoch. Re-subscribe from intended workspace state, not a global list belonging to another browser.

## 4. Applying a delta

Check protocol version, connectionId, exact next sequence, authorized series, and `baseRevision === currentSeriesRevision`. Validate every bar and removal identity; apply the payload atomically, then adopt nextRevision. Only afterward calculate dependent live indicators and schedule a paint.

If the sequence or base does not match, do not guess missing data. Mark the series pending resync, request resync, and preserve its previous visible chart with a freshness label until a new snapshot arrives. A full snapshot is a new base, not a delta over an uncertain chain.

## 5. Coalescing, backpressure and reconnect

Every incoming provider observation is aggregated into its bar first (highs and lows kept). Per connection and per series, `bars.delta` messages are then coalesced to at most one per 16 ms frame: the first delta after a quiet frame is sent at once; later deltas inside the same frame are merged into one that chains from the first `baseRevision` to the last `nextRevision`. Upserts are keyed by bar id (last version wins, and each carries the full aggregated OHLC), and the merged reason is the strongest seen (`correction` > `reconciliation` > `backfill` > `live`). Messages are never numbered and then dropped.

A `backfill` delta reports that older provider history was prepended below the oldest retained bar (deep-history paging through `GET /api/v1/series`). Those bars lie outside the stream window, so the delta has empty `upserts` and `removedBarIds` and only advances the revision; the client keeps its chain intact and reads the older bars over REST.

Backpressure: when a socket's buffered output exceeds 2 MiB, pending deltas for it are dropped and each subscribed series is marked for rebase; once the buffer drains below 256 KiB (checked every 250 ms) the server sends a fresh `series.snapshot`. A slow browser therefore never grows server memory without bound, and never receives a broken chain.

Use heartbeat timeout for connection health, source timestamps for price freshness, and a verified calendar for market status. These are separate signals. Client reconnect uses backoff/jitter, new hello, and full subscriptions. Upstream reconnect additionally triggers the adapter's overlap reconciliation.

## 6. Example client command

```json
{
  "protocolVersion": 1,
  "requestId": "req_subscribe_001",
  "type": "subscribe",
  "payload": { "seriesKeys": ["ser_synthetic_demo_1min"] }
}
```

All example identifiers are synthetic. See [examples](../../examples/README.md) for validated sample messages supplied with this pack.

## 7. Required checks

Verify duplicate message, skipped sequence, changed connection epoch, wrong series, stale base revision, queue overflow, malformed decimal, delayed correction, and reconnect while the user is panned into history. A transport repair must not reset their investigation or silently change its pinned snapshot.
