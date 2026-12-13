# F01 — Live chart, history, and indicators

**Status:** implemented (12 December 2026): curated Twelve Data symbols × intervals and the synthetic DEMO/USD series, deep-history paging, and SMA, EMA, RSI and Bollinger bands. Browser-tested on the synthetic fixture and the Twelve Data demo key. Not verified: the Twelve Data price WebSocket (the demo key is refused; the server polls REST) · **Tier:** essential · **Scope:** one verified instrument/interval first, then final-brief requirements. The competition plan allocates a shared 100-minute chart/data block; this is a planning budget, not an estimate for every supported market.

## Intent and discovery

Give users a dependable chart before they ask a question. Instrument, interval, Indicators, Select period, Show data, and Return to latest are visible around the main chart. Source and freshness are readable without opening technical details.

## Dependencies and contracts

Requires the actual feed/history capability, normalized `SeriesIdentity` and bars, quality metadata, versioned browser deltas, and one pure SMA implementation. See [data pipeline](../architecture/DATA_PIPELINE.md), [WebSocket protocol](../backend/WEBSOCKET_PROTOCOL.md), and [component model](../frontend/COMPONENTS_AND_STATE.md). Historical reads use the proposed `/api/v1/series` service; the chart never owns canonical source metadata.

## Implementation steps

1. Inspect the supplied timestamps, price basis, interval alignment, source identity, and history access. Define the adapter before rendering provider-specific objects directly.
2. Load sorted/deduplicated historical bars, preserving required preceding indicator inputs. Display them through a `ChartController`.
3. Create the candle and SMA series once. Use full data replacement for initial/history operations and incremental current/new-bar updates for live data.
4. Consume normalized deltas with sequence/base-revision checks. Aggregate every received event before coalescing paints; an intermediate extreme must still affect high/low.
5. Observe the left viewport boundary, deduplicate backfill requests, prepend eligible history, and restore the visible time anchor.
6. Separate `followLatest` from connection state. Panning disables automatic following while ingestion continues.
7. Cancel/ignore outdated instrument/interval requests and dispose chart subscriptions on unmount.

LWC's official [series API](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi) and [time-scale API](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ITimeScaleApi) define supported rendering/navigation operations. Retain the required library attribution.

## States and access

Show loading history, no history, loading earlier bars, live, reconnecting, and stale source observation distinctly. Keep known data visible during recoverable failures. Forming/ended and reconciled/provisional are data states, not transport badges. A closed session is not automatically a connection failure.

Provide labelled zoom/date controls and a data table for keyboard users; taps/clicks and start/end inputs supplement pan/selection gestures. An error offers Retry or a capability explanation without resetting the current view.

## Acceptance

- Live arrivals do not pull a user out of historical inspection.
- Backfill and corrections preserve the visible anchor.
- Last-response races cannot replace a newer instrument.
- Received extrema survive paint batching; gaps are not filled with invented flat candles.
- SMA warm-up and provisional values are explicitly handled.
- Keyboard/touch users can choose a period and inspect exact values.

Measured responsiveness belongs in the [performance plan](../engineering/PERFORMANCE.md); this specification makes no frame-rate claim.

