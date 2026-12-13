# Accessibility and input-access specification

**Status:** required acceptance design for implemented features; no compliance audit has been completed. Use native semantics and maintain the same task paths across mouse, keyboard, and touch.

## Core requirements

- Every control has an accessible name and visible label where practical. Tooltips supplement names rather than carrying essential instructions.
- Keyboard focus remains visible and follows the document's natural order. Opening a dialog/inspector has an intentional focus destination; closing restores focus to its trigger when present.
- No essential action depends on hover, right-click, dragging, or a keyboard shortcut alone.
- State uses text/symbols in addition to color. Rising/falling, match/no-match/unknown, live/replay/scenario, and connection conditions remain distinguishable without color.
- Selected chart values and results have an HTML table/text equivalent. A canvas image alone is not the evidence interface.
- Completed actions and meaningful errors are announced appropriately. Do not announce every price update.
- Respect reduced-motion preferences; scene selection and Return to latest must remain usable without animation.

W3C's [dragging criterion](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html) requires a non-drag single-pointer alternative where applicable; keyboard access alone does not replace that requirement. Its [target-size criterion](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) specifies a 24×24 CSS-pixel minimum with exceptions. Aim around 44 pixels for primary touch controls as a usability choice, not as a claim about the AA minimum.

## Feature access matrix

| Operation | Keyboard path | Non-drag pointer/touch path |
|---|---|---|
| Inspect candle | Data-table row → Inspect | Tap candle or table row |
| Select period | Labelled start/end inputs | Tap start/end or enter values |
| Pan/zoom | Time-range and zoom controls | Buttons, range controls; gesture optional |
| Run query | Preset/input → Run | Same visible controls |
| Navigate matches | Result buttons, Previous/Next | Tap result/marker |
| Compare moments | Add/remove buttons | Same buttons; drag optional |
| Scenario price | Number input, step buttons | Numeric entry or tap step controls |
| Sensitivity cell | Focus grid, arrow navigation, Enter preview, Apply | Tap cell then Apply |
| Teach examples | Range inputs, Like/Not this buttons | Tap endpoints, label buttons |
| Replay | Time input, Play/Pause, Next bar | Same buttons/input |
| Briefing | Scene buttons, Next/Back | Tap scene/buttons |
| Inspect source/JSON | Disclosure button | Tap disclosure |

For a custom sensitivity grid, document one predictable keyboard model. Use either native buttons in normal order for the small initial grid, or a fully implemented roving-focus grid; do not add partial ARIA grid behavior. Native range inputs simplify scenario/replay controls. If a custom slider is later necessary, implement the [WAI slider pattern](https://www.w3.org/WAI/ARIA/apg/patterns/slider/) completely.

## Focus and validation behavior

After selecting a result, keep focus on that result and announce the inspector update; offer a clear Inspect details action when moving focus is useful. On scene or Next-bar updates, preserve focus on the same logical control. Removing a selected tray item moves focus to the next remove button or the tray heading/action, not the document body.

Place validation beside the affected input, associate it through descriptive text, and retain the last valid applied value. Server failures display a retry/recovery action without erasing entered parameters. Loading does not trap focus; disabled controls explain why they are unavailable.

## Text, contrast, and responsive checks

Use readable units and signed values, clear timestamps with timezone, and scalable text. Check text and control contrast against their actual surfaces. Avoid relying on color alone ([W3C guidance](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html)). Test narrow containers and browser zoom for clipping, overlapping labels, hidden controls, and horizontal overflow. A compact chart may reduce optional ticks; it must retain the axes' meaning and an exact-value table.

## Acceptance procedure

1. Complete find → evidence → scenario → return using keyboard only.
2. Complete equivalent operations using taps/clicks without drag or hover.
3. Review selected evidence and result changes with a screen reader; verify useful labels and bounded announcements.
4. Check text zoom, narrow layout, reduced motion, contrast, and color-independent status.
5. Repeat recovery paths: empty search, invalid input, lost feed, stale response, and insufficient history.

Record device/browser/assistive technology, build, task, result, and unresolved defects in the [test plan](../engineering/TEST_PLAN.md). Automated checks assist this procedure but do not establish the experience on their own.
