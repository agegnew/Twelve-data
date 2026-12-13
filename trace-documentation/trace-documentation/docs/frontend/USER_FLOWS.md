# User flows and recovery paths

**Status:** planned workflows. These flows specify observable behavior; they are not evidence of implemented functionality. See [UX](UI_UX.md), [state model](COMPONENTS_AND_STATE.md), and the [feature catalogue](../../FEATURES.md).

## 1. First investigation

**Goal:** inspect a real condition without needing an AI prompt.

1. Open the workspace and load an allowed instrument/interval.
2. See source, transport/freshness, and candle quality separately.
3. Choose Find average crossings. Read/edit the explicit rule and search scope.
4. Run against a captured dataset. Results list matching endpoints; chart highlights locate them.
5. Select a result. The inspector shows previous/current close, previous/current average, and source times.
6. Select an operand to focus its candle, then open How calculated if needed.

**Recovery:** no matches leads to rule/scope editing; insufficient history leads to backfill; a model failure does not affect this preset path.

```mermaid
flowchart TD
  A["Choose condition and scope"] --> B["Evaluate captured data"]
  B --> C{"Evidence state"}
  C -->|Matches| D["Select result and inspect inputs"]
  C -->|No matches| E["Edit rule or range"]
  C -->|Insufficient| F["Load preceding history"]
  E --> B
  F --> B
  D --> G["Test or compare"]
```

## 2. Next-close experiment

**Goal:** understand a subsequent condition without changing history.

1. Open Test the next close from the tool browser or an eligible finding.
2. Read the selected baseline time and condition. If the latest completed baseline differs from the selected historical result, disclose that change before evaluation.
3. Enter an assumed next close. The chart shows a hollow point and an explicit hypothetical label.
4. See the engine's `positionVsSma` as above/at/below SMA20, and separately whether it creates a new upward crossing. Rounded display values do not determine either state.
5. Move across the boundary using input/step controls. Open the operands to verify it.
6. Reset, save the scenario, or Return to actual data. Save creates an immutable `next_close` evaluation, then applies its ID as `scenarioEvaluationId` against `expectedViewRevision`. Reload retrieves that evaluation; Undo restores a previous reference as a new investigation revision. A separate Return to live action can fetch the current market context.

**Recovery:** insufficient preceding closes disables the affected status with a Load earlier action. Invalid input leaves the last valid assumption. The ordinary market-data endpoint never receives scenario values.

## 3. Agent handoff and stale-response recovery

1. Select a range/result and Ask about this view.
2. Server captures/acknowledges a snapshot and binds the model/tool loop to it.
3. The model requests an allowed read/evaluation tool. Server validates scope and returns facts.
4. Answer UI renders evidence references; numerical content comes from those facts.
5. If the user changed context, the response stays attached to its original snapshot and offers Open analyzed view.
6. Selecting a different result and asking a follow-up starts a new acknowledged context. It does not mutate the old answer.

```mermaid
sequenceDiagram
  participant U as User
  participant W as Workspace
  participant S as Snapshot service
  participant A as Agent tools
  U->>W: Ask about selection
  W->>S: Capture requested context
  S-->>W: Acknowledged snapshot
  S->>A: Bound snapshot and scope
  U->>W: Change visible instrument
  A-->>W: Answer for captured snapshot
  W-->>U: Open analyzed view
```

**Recovery:** a capture conflict explains the newer revision instead of claiming an exact old view. A tool authorization failure cannot fall back to another session's data. Model unavailability leaves manual tools available and marks the agent attempt failed.

## 4. Compare two moments

1. Select a result and Add to compare.
2. Select another compatible result and add it; the tray shows names/times and remove buttons.
3. Choose Compare moments. The axis reads Bars from detection close; each anchor equals 0%.
4. Focus a comparison point to reveal its actual timestamp/value/evidence.
5. Change a shared before/after window, remove a moment, or return to the source chart.

**Recovery:** duplicate addition says Already selected; a full tray offers remove/replace. Incompatible instrument/interval combinations explain the restriction. Short paths remain short; missing coverage remains visible.

## 5. Sensitivity or example-based rule editing

Sensitivity freezes the event endpoint. A cell previews a new threshold/lookback; Apply changes the main rule and creates an Undo record. A no-match cell is still useful evidence, while an insufficient-data cell names missing inputs.

Teaching stores Like this/Not this windows, proposes an interpretable rule, and requires explicit application. Contradictory labels and no-fit states are visible. Neither action launches an unrestricted search or changes scope silently.

## 6. Build and edit a briefing

1. Select supported facts and choose Build investigation.
2. Review the allowed widget proposal; apply only against the expected view revision.
3. Create a three-scene briefing using those widgets/facts.
4. Select scene cards or Next/Back. A scene sets range/highlights without losing its source context.
5. Edit a threshold; dependent facts and numerical captions recompute. Optional free text is marked for refresh.
6. Share a pinned document version and its referenced evidence. Later edits create a new version.

**Recovery:** stale proposals remain reviewable; Undo restores the coordinated prior state. If comparison/scenario is unavailable, the third scene uses a defined source/coverage view.

## 7. Replay and return

Choose Replay from here, read the cutoff/kind, then advance by bar or time. All supplied data and tools obey the cutoff before calculation. Selecting an unavailable future result is impossible. Return to live restores live context deliberately; an older snapshot is still accessible through saved investigations.

**Recovery:** unknown interval ends disable precise replay for that capability. Current-history replay is labelled as using the current revision. Recorded replay requires actual observation/revision history.

## Journey acceptance record

For each implemented journey, record build/commit, device/browser, source fixture/feed, starting state, performed actions, observed result, and defects. Include keyboard-only and touch/single-pointer variants. Do not mark a journey complete because its diagram exists.

