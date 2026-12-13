# UI and UX specification

**Status:** proposed interface. The goal is one understandable investigation workspace with progressively available tools. Use [feature IDs](../../FEATURES.md) for traceability and [component ownership](COMPONENTS_AND_STATE.md) for implementation.

## Stable screen regions

| Region | Content | Rule |
|---|---|---|
| Header | Instrument, interval, source/data status, Save/Share | Visible; source detail expands |
| Question bar | Find/ask field, supported examples, Explore tools | Useful without knowing a prompt |
| Rule strip | Explicit condition, editable parameters, search scope | Appears after a rule is chosen |
| Chart stage | Candles, indicators, highlights | Dominant flexible region |
| Results | Time, calculated outcome, quality, inspect action | Appears after evaluation |
| Compare tray | Episode name/time, remove action, Compare | Appears after first addition |
| Inspector | Evidence or controls for one selected object | One contextual panel |

Keep the first screen usable: load a permitted instrument, show the chart/status, and offer Find average crossings, Find moves, and Inspect period. Do not block the first interaction with a tour. Advanced tools remain available through a visible browser and appear contextually where meaningful.

## Tool browser

| Task group | Tools | Contextual entrances |
|---|---|---|
| Find | Moves, average crossings, teaching | Preset; selected region → Use as example |
| Compare | Moments, snapshot changes, replay | Result → Add to compare; pinned view → What changed? |
| Test | Formal claim, next close, sensitivity | Finding → Test the next close / Try nearby settings |
| Explain & share | Evidence, board, briefing, agent | Selected period; result; Share |

Use action labels rather than feature nicknames alone. “Try nearby settings” can explain sensitivity without requiring the user to know that term. A disabled action names its prerequisite: “Select two moments,” “This condition needs 20 prior closes,” or “No recorded updates exist for this candle.”

## Selection and gesture model

Pan is default. **Select period** enters a temporary selection mode with a visible instruction and Cancel. Users can drag, click a start/end, or enter times. Escape cancels; applying an action returns to pan. Selecting a result changes the inspector and evidence highlight without changing market data. Keep a data-table route for choosing an exact bar.

Preview parameter changes locally. Apply commits a coordinated investigation change; Undo restores the rule, selected objects, view, and snapshot reference. Hover previews must never silently apply a rule or ask the model a new question.

```mermaid
stateDiagram-v2
  [*] --> Pan
  Pan --> Selecting: Select period
  Selecting --> Selected: Finish range
  Selecting --> Pan: Cancel or Escape
  Selected --> Preview: Choose a test
  Preview --> Selected: Cancel preview
  Preview --> Pan: Apply with undo record
  Selected --> Pan: Clear selection
```

## Modes and orientation

Always show the data mode above the chart: **Live**, **Snapshot · captured time**, **Replay · cutoff**, or **Hypothetical · baseline**. Mode names should remain visible when an inspector is open.

Panning in live mode sets `followLatest=false`; updates continue. **Return to latest** moves the viewport only. **Return to live** exits snapshot/replay/scenario and restores the appropriate live investigation. **Return to actual data** exits a scenario to its captured base; a separate live action avoids disguising a newer dataset as the old baseline.

Comparison and briefing are view modes, not data modes. A comparison in a replay still obeys that replay's cutoff. A briefing can remain pinned to a snapshot even while live prices arrive elsewhere.

## Responsive behavior

Use available container width, not assumptions about browser width. At wide desktop size, keep chart and an approximately 320-pixel inspector side by side. If this would leave an unusable chart, show only one side region at a time. At phone widths, keep a stable chart area and put results/inspector below it as a labelled sheet with Back/Close. These are starting design choices to validate, not fixed requirements.

Collapse controls by user task, preserving Explore tools and the current mode. Keep the current rule's crucial values visible. Avoid several tiny synchronized charts on a phone; comparison can become a single view with a data table and explicit legend.

## Loading, empty, stale, and failure states

| State | Copy/action | Preservation rule |
|---|---|---|
| Loading initial history | Loading market history | Keep shell and status visible |
| Loading older history | Loading earlier bars | Keep current viewport/data |
| No matches | No matches in this period → Edit rule / Load earlier | Do not fabricate a selected match |
| Missing warm-up | More preceding bars are needed → Load earlier | Do not report no-match |
| Feed interruption | Reconnecting; last observation time | Keep known chart with freshness |
| Old AI response | Answer uses captured view → Open analyzed view | Preserve original evidence |
| Model unavailable | Interpretation unavailable → Use presets | Chart/evaluator remain usable |
| Invalid numeric value | Explain allowed range beside the input | Keep last valid applied value |
| Revision conflict | Investigation changed → Review latest / Open proposal | Do not overwrite newer intent |
| Missing finer data | Only candle summary available | Keep coarse candle and known values |

On a new result set, choose a real eligible result or show an honest empty inspector. If the previous result still exists, retain it intentionally; otherwise explain its removal. Never leave a “Why this matched” panel attached to a non-match after editing a threshold.

## Presentation and copy

Use restrained surfaces, aligned numbers, explicit units, and stable color meanings. Hypothetical points use a hollow marker/dashed extension and the word Hypothetical. States use text and symbols as well as color. Put hashes, raw JSON, and engine versions under Technical details; keep baseline, source, timeframe, and calculation visible.

A return figure can link to its source candles. A numerical sentence should use fact bindings rather than a model-written number. Say “Recorded updates from 12:10:24,” not “Every trade,” when collection is partial. Say “18 of 25 tested settings match,” not “72% confidence.”

## UX acceptance

Ask an unfamiliar person to find a move, inspect why it matched, test an assumption, and return to actual data without coaching. Record hesitation and recovery; change labels or placement before adding more tools. Use [accessibility checks](ACCESSIBILITY.md) and [journeys](USER_FLOWS.md) for the interaction acceptance path. The dimensions and timings in this specification are proposed design targets, not validated usability results.

