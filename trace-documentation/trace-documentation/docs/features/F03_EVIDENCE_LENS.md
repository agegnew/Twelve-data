# F03 — Evidence Lens

**Status:** implemented for all three query families, plus observed forward outcomes after each match (`GET /evaluations/{id}/outcomes`, extension); Vitest coverage · **Tier:** essential · **Scope:** one result family first; built alongside F02 rather than as an independent budget item.

## Intent and discovery

Make a finding understandable and inspectable. Select a result/marker, or select a period and press **Inspect evidence**. The same inspector presents the plain finding, scope, exact operands, quality, and useful next actions. Clicking a value reveals where it came from.

## Dependencies and contracts

Requires [F02](F02_VISUAL_QUERY.md) facts with stable input bar IDs and [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md) for saved/agent evidence. An evidence record identifies snapshot, query hash, engine version, formula, decimal-string operands, units, source bar IDs, status, and reasons. Read it through the authorized evidence service described in [API](../backend/API.md); do not substitute live values.

## Implementation steps

1. Define a view model for one finding: title, captured scope, result value/status, operand list, and source references.
2. Resolve the record from the selected result's context. Validate that all referenced bars exist in that snapshot.
3. Render numerical sentences from fact bindings. For an SMA crossover, display prior and current close/average relationships, not only the latest average.
4. Give each operand a focus action that highlights its supporting candle or window through ChartController.
5. Place formula, precision, source identity, quality reasons, and JSON under labelled disclosures.
6. Add Previous/Next result, Add to compare, and applicable Test actions. Retain the result selection when opening a disclosure.

## States, recovery, and input access

Loading evidence keeps the selected result visible. Missing/deleted/unavailable evidence explains the failure and offers a fresh capture where allowed. A saved record affected by later source correction remains inspectable as the old snapshot; Refresh creates a new analysis rather than changing its operands.

Select a result by keyboard and activate labelled operand buttons. Provide an HTML table for the selected bars. Touch users tap results/values; hover is optional. Maintain focus when switching Previous/Next and announce a concise result change, not every highlighted price.

## Acceptance

- Every numerical token resolves to a stored operand or deterministic result with units.
- Formula and selected data produce the displayed result at the stated precision.
- Highlighting changes presentation only.
- A five-interval return exposes the correct six-close window.
- A pending/empty search cannot leave an inspector claiming an unrelated match.
- Later market updates do not replace captured evidence.
- The same evidence ID can be inspected through the authorized API and rendered UI.

Evidence establishes how the calculation used its source; it does not prove the provider's original observation was perfect. Show meaningful source/quality limits in the same panel.

