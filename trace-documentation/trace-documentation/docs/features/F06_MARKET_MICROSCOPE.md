# F06 — Semantic zoom and market microscope

**Status:** planned · **Tier:** later · **Marginal scope:** approximately 3–6 hours for a careful two-level version after chart/evidence infrastructure and verified data capability.

## Intent and discovery

Move from a broad period to available candle detail while preserving orientation. Entry: candle inspector → **Look inside this candle**. Show explicit Overview/Candles/Observed updates levels and a breadcrumb back. Begin with deliberate level changes rather than automatic analytical changes on every scroll gesture.

## Dependencies and domain

Requires [F01](F01_LIVE_CHART.md), [F03](F03_EVIDENCE_LENS.md), provider granularity/capture capability, source identity, interval/session alignment, and coverage metadata. The series service must distinguish source interval, display aggregation, and analytical interval. Observed updates require actual capture records; they cannot be derived from OHLC.

## Implementation steps

1. Pin an event timestamp and its original view as the navigation anchor.
2. Request supported finer history or aggregate smaller known bars into a display level.
3. Aggregate open from the first input, close from the last, extrema across inputs, and volume only when compatible interval-volume semantics exist. Mark incomplete aggregates.
4. Preserve time alignment under provider sessions; daily/weekly boundaries cannot be guessed by adding fixed UTC durations.
5. If analytical timeframe changes, recompute indicators and relabel them. A display-only aggregation does not silently redefine SMA20.
6. Render observed updates only within recorded coverage, with beginning/end/gap information.
7. Restore the original anchor/view on Back, including the original indicator meaning.

## States and access

Show loading finer data, available detail, partial observed updates, and Only candle summary available. Retain the original candle while a detail request runs. If the user changes selection, cancel/ignore old requests using context identifiers. Missing detail offers source/quality information and [OHLC limits](F16_OHLC_LIMITS.md), rather than a fabricated path.

Keyboard/touch users select a candle through the data table and choose labelled granularity controls. They can navigate back without pinch/scroll gestures. Each level has a table of its available observations and explicit units/timezone.

## Acceptance

- The selected timestamp remains oriented across level changes.
- Coarse OHLC values correspond to eligible inputs and declared coverage.
- Display and analytical resolution remain distinguishable.
- Partial recordings are never called all trades or a complete intrabar reconstruction.
- No historical tick detail appears unless it was acquired legitimately.
- Race handling prevents late finer-data responses replacing a new selection.

Implementation uses existing chart/controller and [LWC primitives](https://tradingview.github.io/lightweight-charts/docs/plugins/series-primitives) where useful. The novel behavior is the context-preserving exploration, not a need for a custom chart renderer.

