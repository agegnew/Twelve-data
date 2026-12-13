# F12 — Compare moments

**Status:** planned · **Tier:** first large expansion or alternate competition signature · **Marginal scope:** approximately 1–2 hours for two episodes after search/evidence/snapshot foundations. A briefing is additional scope.

## Intent and discovery

Compare observed episodes from different dates while preserving their original data. Every result exposes **Add to compare**. The tray appears after one addition; two compatible selections enable **Compare moments**. Start with two; cap later views at three.

## Dependencies and contracts

Requires [F02](F02_VISUAL_QUERY.md), [F03](F03_EVIDENCE_LENS.md), and [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md). Each episode references snapshot, event, anchor bar, source identity, interval, and before/after window. All referenced snapshots require authorization. Initially restrict comparison to the same instrument and interval.

## Implementation steps

1. Store selected episode references; reject duplicates with Already selected and explain tray limits.
2. Choose detection close as the explicit default anchor. Keep alternate anchors out of the first slice unless their semantics are implemented.
3. Extract eligible points around each anchor and calculate `R[j]=100×(C[anchor+j]/C[anchor]−1)`.
4. Reject a zero/unsupported nonpositive baseline as unavailable. Preserve the original bar/time mapping for each valid point.
5. Render a small SVG chart against **Bars from detection close**, not fabricated calendar timestamps. Use line patterns and labels as well as color.
6. Connect focus to original evidence, and add shared window inputs, Remove, and Return to chart.
7. Clip each path at its own available snapshot/cutoff. Gaps remain gaps; a current episode is never extended with a past path.

## UI states, recovery, and access

One selection says Add another moment. Incompatible source/interval choices explain the restriction and preserve the tray. A short episode shows its available endpoint. Changing a source selection does not silently replace the comparison's captured data.

Keyboard/touch users use Add, Remove, Compare, and numeric before/after controls. Drag-and-drop is optional. A comparison data table exposes original time, offset, price, and normalized change for each point.

## Acceptance

- Every valid series equals 0% at its anchor.
- Every plotted value resolves to an original observed bar.
- Relative-bar alignment is labelled; it does not promise equal elapsed wall-clock time across sessions.
- A replay comparison contains no point beyond the shared eligibility cutoff.
- Overlapping episodes are not described as independent statistical samples.
- Remove/reset behavior preserves clear focus and the source chart's recoverable view.

Similarity ranking, dynamic time warping, automatic analogue discovery, and forecasting are separate future capabilities, not implied by this comparison view.

