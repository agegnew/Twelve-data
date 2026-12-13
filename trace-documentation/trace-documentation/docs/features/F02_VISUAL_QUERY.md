# F02 — Visual query

**Status:** implemented for the three deterministic families (SMA crossing, percentage return, prior-high breakout) with Vitest coverage; language interpretation (`POST /interpret`) is planned · **Tier:** essential for one SMA-crossing rule; other families follow · **Scope:** deterministic rules first, optional language interpretation. The 70-minute competition search/evidence block is shared with F03.

## Intent and access

Let users find a measurable condition directly in loaded chart data. Entrances are the question field, supported presets, and **Explore tools → Find**. Display the interpreted rule as editable controls and name its search scope: selected period, visible period, or loaded history. Panning does not silently change that scope.

## Dependencies and domain

Requires [F01](F01_LIVE_CHART.md), normalized bars, shared evaluator, scoped data policy, and result/evidence identities. Canonical rules are `return(intervals,direction,thresholdPct)`, `sma_cross(period,direction)`, and `prior_high_break(lookback)`. Server evaluation binds to a snapshot, policy, query hash, engine version, and request ID. See [API](../backend/API.md).

## Implementation steps

1. Implement the SMA-cross preset and evaluator with independently calculated fixtures.
2. Add a validated draft/applied rule form and explicit scope controls. Bound periods and parameters at the schema boundary.
3. Evaluate in a worker for previews; compute/validate server-authoritative saved results against the same frozen inputs.
4. Return endpoint/window references, status, operands, and unknown-input reasons.
5. Render result rows and highlights. Group overlapping visual spans without losing the underlying number of qualifying endpoints.
6. Add the other deterministic families before allowing language to select them. A model produces only a proposed valid rule, never executable calculation code.

## Exact semantics

- Return over `k` intervals: `R=100×(C[t]/C[t−k]−1)`; requires `k+1` closes. `thresholdPct` is a nonnegative magnitude; up means `R>threshold`, down means `R<−threshold`.
- SMA up-cross: `C[t−1] <= SMA[t−1]` and `C[t] > SMA[t]`; period `N` needs at least `N+1` closes. Down-cross reverses the relationships.
- Prior-high break: current close exceeds the maximum high of the **previous** `N` bars; exclude the current high.

The initial return convention requires a positive baseline. Zero/nonpositive unsupported normalization returns unavailable. Display rounding never decides equality.

## States and access

Show evaluating, matches, no matches, insufficient warm-up, excluded inputs, and unsupported request separately. Retain prior results visibly pending during recalculation; do not label them current. An empty result has an empty inspector. Offer Load earlier or Edit rule as appropriate.

Keyboard/touch users select presets, edit labelled numeric inputs, Run, then choose result buttons. A prompt is optional. Unknown language offers supported examples or a proposed measurable interpretation.

## Acceptance

Verify strict equality, `N+1` warm-up, missing expected observations, provisional-input policy, downward sign convention, and overlapping matches. Repeating the same snapshot/query/policy/engine yields the same facts. A superseded worker response cannot overwrite a newer rule.

