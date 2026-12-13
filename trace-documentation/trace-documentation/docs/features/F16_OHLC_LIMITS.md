# F16 — What a candle cannot reveal

**Status:** planned · **Tier:** small supporting extension after core reliability · **Marginal scope:** approximately 30–60 minutes after the evidence inspector exists.

## Intent and discovery

Explain data limits at the exact point where a user might overinterpret a candle. Entry: candle inspector → **What is known?**, alongside Look inside this candle. Start with known open/high/low/close, source, interval, and observed coverage.

## Dependencies and contracts

Requires [F03](F03_EVIDENCE_LENS.md), candle source/quality metadata, and optionally [F06](F06_MARKET_MICROSCOPE.md) for actually captured updates. The evidence/agent representation includes known values and explicit unknown intrabar ordering. Illustrations are presentation objects, not market observations or extra bars.

## Implementation steps

1. Validate the selected candle's OHLC consistency and expose its source/time/quality.
2. For a suitable non-flat candle, construct two explicitly illustrative sequences: open→high→low→close and open→low→high→close.
3. Render them with labels identifying both as possible examples compatible with OHLC. Their arbitrary intermediate timing must not imply a real event sequence.
4. State that OHLC alone cannot identify which extreme occurred first or every price visited.
5. If actual recorded updates exist, display those separately with capture start/end and gap information. Do not relabel a partial recording as the full exchange path.
6. Provide a degenerate/flat-candle explanation where the example paths coincide rather than forcing visually different paths.

## UI states and recovery

Known summary remains visible when observed updates are unavailable. Say **Recorded updates unavailable** or **Observations begin after this candle started**. A malformed candle produces a data-quality explanation rather than a misleading illustration. Changing the selected candle updates its illustration and evidence as one operation.

The disclosure and illustrative-path controls are labelled native buttons usable by keyboard/touch. Include a textual sequence and known/unknown list so the idea is understandable without animation, color, or precise chart gestures.

## Acceptance

- Each illustrative path respects the selected candle's endpoints and extrema.
- Both are consistently labelled illustrations, never reconstructions or predictions.
- Flat/degenerate inputs have a truthful explanation.
- Observed updates are shown only where actually captured and retain coverage limits.
- Agent evidence contains the same unknown-ordering meaning.
- No illustration is exported as actual market data or used in the numerical evaluator.

Historical/realtime information differences are discussed in [TradingView's repainting documentation](https://www.tradingview.com/pine-script-docs/concepts/repainting/). The interaction explains this information limit; it does not substitute for a reliable data pipeline.
