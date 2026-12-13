# F14 — Living three-scene briefing

**Status:** planned · **Tier:** later expansion · **Marginal scope:** approximately 45–90 minutes for fixed scene types after board, fact bindings, and the required third-scene feature exist. Full polished authorship takes longer.

## Intent and discovery

Explain an investigation through a short sequence of editable, evidence-linked views. Entry: **Create briefing** after choosing findings, also in Explain & share. Show three named scene cards with Next/Back; autoplay is optional and never the only navigation.

## Dependencies and contracts

Requires [F13](F13_INVESTIGATION_BOARD.md), facts/evidence, ChartController range/highlight operations, and [F09](F09_NEXT_CLOSE_SCENARIO.md) or [F12](F12_COMPARE_MOMENTS.md) for a test/comparison scene. If neither exists, use a defined source/coverage scene. Each scene references an immutable snapshot, view configuration, allowed annotations, and fact bindings. Sharing targets an exact document version.

## Implementation steps

1. Define context, finding-with-inputs, and comparison/test/source scene templates.
2. Build the default sequence deterministically from available facts. A model may choose/order allowed scenes and known references, with semantic validation.
3. Use the existing ChartController for viewport and annotations. A scene is a saved view specification, not a generated webpage or screenshot.
4. Render numerical captions from fact tokens. Text templates determine where a value/unit appears; model prose cannot supply unverified numbers.
5. When a parameter changes, invalidate and recompute dependent facts/captions. Mark optional interpretation as needing refresh; keep pinned historical versions unchanged.
6. Save/share the versioned scene document, with a textual equivalent and evidence links.

## States, recovery, and access

Show draft, preview, applied, recomputing facts, stale interpretation, and missing referenced evidence. Retain a visibly pending prior caption rather than presenting it as current. If a result vanishes after a threshold edit, use an honest no-matching-finding scene or request another selection.

Scene buttons and Next/Back support keyboard/touch. Preserve focus across scene updates. Respect reduced motion; selecting a scene must work instantly without animated travel. Pause/stop remain visible if autoplay is later added.

## Acceptance

- Each number resolves to a current fact binding for that scene's context.
- Rule edits cannot leave stale numerical captions.
- Scene three has an implemented source and a declared fallback.
- Evidence links open the captured view, even after live data changes.
- A shared pinned version does not expose subsequent edits automatically.
- Users can navigate and read the entire briefing without animation or a chart gesture.

The first version has three known scene types and fixed ordering controls. Branching stories, unrestricted slide design, and arbitrary narration are separate work.

