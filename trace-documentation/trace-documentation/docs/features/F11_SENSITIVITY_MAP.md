# F11 — Sensitivity map

**Status:** planned · **Tier:** next · **Marginal scope:** approximately 45–90 minutes for one family after its evaluator and evidence previews exist. This is not automatically available from an SMA-only entry.

## Intent and discovery

Show how a finding behaves under nearby parameter choices. Entry: selected return result → **Try nearby settings**, also in Test. Open a single 5×5 grid in the existing inspector, with explicit threshold and lookback axes.

## Dependencies and contracts

Requires [F02](F02_VISUAL_QUERY.md)'s percentage-return family/controls, [F03](F03_EVIDENCE_LENS.md), and [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md). Grid evaluation is bound to snapshot, endpoint bar, rule family, axis arrays, policy, and engine version. UI/API use the same cell statuses and evidence references.

## Implementation steps

1. Freeze the selected result's ending bar and snapshot. Changing a lookback must not move the endpoint.
2. Build bounded, sorted, deduplicated threshold/lookback arrays around current values; never generate zero/negative interval counts near a lower bound.
3. Evaluate each cell with `100×(C[t]/C[t−k]−1)`, its declared strict threshold, and the common coverage policy.
4. Return match, no-match, insufficient-data, or unavailable with operands/reasons. Use a symbol/text distinction in addition to color.
5. Focus/hover previews the corresponding input bars. Selecting a cell reveals values; Apply setting commits the ordinary main query with Undo.
6. Cache using the full context key and discard superseded worker jobs. No API/history/model call is required per hover.

## Interpretation

“18 of 25 tested settings match” describes that chosen, correlated grid. It is not 72% confidence or a probability of a future event. Show the evaluated endpoint, axis values, and unknown count. The grid is an assumption exploration tool, not a profit optimizer.

## States, recovery, and access

The initial state has the original cell selected. Missing warm-up offers Load earlier; unavailable normalization names the invalid baseline. Keep the last completed grid visibly pending while recalculating. A changed snapshot invalidates the cache.

Use native cell buttons initially or a fully implemented keyboard grid. Arrow/focus preview must not apply changes; a clear Apply action works for touch and keyboard. Include a text/table summary for every cell and avoid hover-only details.

## Acceptance

- Original parameters reproduce the original result exactly.
- Every cell holds the same endpoint and policy.
- Short history becomes insufficient, not a false predicate.
- Preview leaves the applied rule unchanged.
- Applying and Undo update the rule, selection, and evidence coherently.
- Numerical labels and the API describe tested settings without predictive confidence language.

