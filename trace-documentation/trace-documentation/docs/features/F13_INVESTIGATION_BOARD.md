# F13 — Editable investigation board and agent edits

**Status:** planned · **Tier:** later expansion · **Marginal scope:** approximately 1–2 hours for one deterministic fixed layout after its widgets exist; general layout editing and model orchestration can exceed this.

## Intent and discovery

Let an agent propose a useful view that the person can inspect, apply, and edit. Entry: **Explain & share → Build investigation** or a supported request in the question field. A deterministic Build button must work without crafting a prompt.

## Dependencies and contracts

Requires [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md), existing chart/evidence widgets, and F12/F11 only when those widget types are offered. The document is an allowlisted configuration with snapshot/fact/result references, supported parameters, and view revision. Proposed edits are separate from applied edits. See [agent tools](../backend/AI_AND_AGENT_TOOLS.md) and [API](../backend/API.md).

## Implementation steps

1. Define at most three widgets and two initial layouts. Offer only implemented types: price chart, evidence table, comparison, optionally sensitivity.
2. Define typed operations such as focus range, select event, set a supported indicator, and set comparison.
3. Provide the model a compact catalog of allowed types and available facts/results. Receive a typed proposal, not HTML/JavaScript or arbitrary URLs.
4. Validate schema and semantic ownership: referenced objects belong to the permitted snapshot/session; ranges exist; types/limits are supported.
5. Render a preview using ordinary components, then offer Apply and Cancel.
6. Apply transactionally against `expectedViewRevision`. A conflict preserves the proposal for review instead of overwriting newer intent.
7. Save a versioned document and undo record. Human control changes become the state read by subsequent agent tools.

## States, recovery, and access

Show proposing, valid preview, invalid references, stale proposal, applying, applied, and conflict recovery. Model failure falls back to a deterministic layout from available facts. An unavailable widget is not rendered as an empty placeholder claiming completion.

Keyboard/touch users select fixed layout choices, edit labelled widget controls, and Apply/Undo using visible buttons. Reordering, if added, has Move up/down buttons rather than requiring drag. Keep focus on a stable widget/action across a view update.

## Acceptance

- Unknown widget types, executable content, cross-session IDs, and invalid ranges are rejected.
- Preview does not mutate the active investigation.
- A late proposal cannot overwrite a newer view revision.
- Undo restores a coherent document through the validated update path.
- Numerical output comes from fact bindings and shared services.
- A person can edit an applied board and the next agent context reflects that edit.

The first version is a constrained investigation arrangement, not a general dashboard builder. Adding arbitrary transformations requires a separate contract and evaluation model.

