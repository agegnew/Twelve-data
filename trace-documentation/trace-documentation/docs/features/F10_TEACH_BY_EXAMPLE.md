# F10 — Teach by example

**Status:** planned · **Tier:** experimental extension · **Marginal scope:** approximately 1.5–3 hours for one interpretable rule family after selection/query/evidence infrastructure.

## Intent and discovery

Help a user express a measurable query through labelled examples. Entry: **Find → Teach by example**, then select a fixed-length period and choose **Like this** or **Not this**. The inspector shows example chips, their dates, and the suggested ordinary rule.

## Dependencies and contracts

Requires [F02](F02_VISUAL_QUERY.md)'s percentage-return family, [F03](F03_EVIDENCE_LENS.md), [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md), and explicit range selection. Each label stores snapshot/window bar IDs, sign, extraction length, and measurement definition. Candidate rules use the existing Query schema and evaluator; fitting adds no generated executable code.

## Implementation steps

1. Fix the supported extraction length and source compatibility before collecting labels.
2. Capture positive and negative examples against immutable evidence. Show each measurement and allow remove/relabel.
3. Enumerate a small declared set of candidate return thresholds/settings. Evaluate every candidate against every label with the same input-quality policy.
4. Keep candidates that satisfy all usable labels; surface unknown/insufficient examples rather than pretending they agreed.
5. Rank deterministically by simplicity, then distance from the current rule, with a stable tie-break. Show alternatives when multiple rules fit.
6. If none fits, show No supported rule separates these examples. If candidates disagree elsewhere, suggest another window to label rather than claiming to know the user's intent.
7. Apply the chosen candidate through the ordinary query flow with preview and Undo.

## Meaning and limits

This is bounded rule search. A handful of selected windows does not establish predictive accuracy or train a general market model. If later validation is added, distinguish the labelled examples from separate validation data. Do not expand the rule language invisibly to force a fit.

## States, recovery, and access

Show awaiting positive/negative examples, evaluating candidates, multiple-fit, no-fit, conflicting labels, and insufficient example data. Identical regions with conflicting labels require resolution. Example IDs remain attached to their source revisions after live updates.

Keyboard users select time ranges through inputs and activate Like/Not this; touch users tap endpoints or enter the same fields. Example chips have labelled Remove and Inspect actions. Dragging a region is an optional shortcut.

## Acceptance

- All labels are considered; a negative label cannot be silently ignored.
- Identical inputs produce the same ordered suggestions.
- No-fit/multiple-fit/unknown cases have meaningful next actions.
- Applying creates a normal editable query with the documented scope.
- Undo restores the prior query and selection.
- Every proposed rule can be explained using its original measurements.

