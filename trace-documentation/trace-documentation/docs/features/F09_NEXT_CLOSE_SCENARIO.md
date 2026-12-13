# F09 — Test the next close

**Status:** implemented: `next_close` evaluations, the scenario data mode (`scenarioEvaluationId`), the next-close panel and the agent's `evaluateNextClose` tool; Vitest coverage for engine and API · **Tier:** preferred competition signature after the core gate · **Marginal scope:** approximately 45–90 minutes for one SMA condition after indicator/evidence/snapshot foundations. Numeric controls precede draggable polish.

## Intent and discovery

Make one subsequent condition understandable by changing one explicit assumption. Entry: **Test → Test the next close**, or the same action beside a supported finding. The panel names the baseline instrument, interval, completed-bar time, and snapshot. It does not suggest that a hypothetical value can rewrite the selected historical result.

## Dependencies and domain

Requires SMA calculation, [F03](F03_EVIDENCE_LENS.md), [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md), separate scenario state, and chart price-coordinate conversion. A committed view's `scenarioEvaluationId` references an immutable `next_close` evaluation containing `baseSnapshotId`, `anchorBarId`, period, assumed next-close decimal string, and result. Investigation revisions provide version history and Undo; there is no separate scenario-version store. See [API](../backend/API.md).

## Implementation steps

1. Freeze the latest eligible completed baseline or let the user explicitly choose a historical one. Exclude observations after a historical baseline from that scenario's evaluation.
2. Show **Hypothetical** and the exact condition: next close above/at/below SMA20. Render the engine's `positionVsSma` (`above`, `at`, `below`, `insufficient_data`, or `unavailable`); display `newUpwardCross` separately as yes/no/unknown.
3. Evaluate the assumption through the shared pure engine. Return operands, boundary, hypothetical average, prior state, and evidence. Neither the UI nor a model derives the authoritative comparison from rounded displayed numbers.
4. Draw a hollow closing point and boundary line in a separate series/primitive. Label its position “next completed bar”; do not invent an actual future session time without verified calendar logic.
5. Add numeric input and step controls; then optionally a drag handle. Compute locally on interaction, without a model call per change.
6. Save a settled assumption with `POST /api/v1/snapshots/{snapshotId}/evaluate` using `kind=next_close`. Apply the returned `evaluationId` as `scenarioEvaluationId` through `PATCH /api/v1/investigations/{investigationId}` with `expectedViewRevision`. Retrieve it through `GET /api/v1/evaluations/{evaluationId}`. A changed assumption creates another immutable evaluation; Undo restores a prior reference in a new investigation revision. Reset restores the initial assumption; Return to actual data restores the base snapshot. Return to live is distinct.

## Exact method

For period `N >= 2`, let `S` be the sum of the prior `N−1` eligible completed closes and `p` the assumed next close. `SMA_next=(S+p)/N`; `p>SMA_next` exactly when `p>S/(N−1)`. For SMA20, use the prior 19 closes. Compare through decimal arithmetic, or `p×(N−1)>S`, independently of display rounding.

A new upward crossing also requires the previous close to be at or below its previous SMA, which needs the full prior `N` closes. A baseline already above its average cannot create another upward crossing merely by raising `p`. At equality, the state is at the average, not strictly above.

## States, recovery, and access

Missing prior data disables only the uncomputable status and offers Load earlier. Invalid input retains the last valid value. Baseline changes require a newly named scenario context. One close supplies no future high, low, open, or volume. A display step is not called a tradable tick unless verified metadata supplies that increment.

Keyboard/touch users operate labelled numeric inputs and step/reset buttons. Dragging is optional; no hover-only threshold is essential.

## Acceptance

Test equality, one valid step either side, prior-above versus prior-at/below states, insufficient 19/20-close history, historical cutoff, invalid values, and unchanged observed OHLC. UI/API expose the same assumptions and engine-calculated position. Save/reload and Undo resolve the exact authorized evaluation; stale-view application conflicts. A shared explanation remains labelled hypothetical.

