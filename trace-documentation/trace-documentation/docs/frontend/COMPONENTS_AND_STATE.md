# Frontend components and state ownership

**Status:** proposed implementation contract. The frontend uses React/Vite/TypeScript, a bounded workspace store, an imperative chart controller, and a shared-engine worker. See [architecture](../../ARCHITECTURE.md) and [state/concurrency](../architecture/STATE_AND_CONCURRENCY.md) for server authority.

## Component boundaries

| Component/module | Owns | Must not own |
|---|---|---|
| `WorkspaceShell` | Stable regions, responsive layout, mode banner | Price calculations |
| `InstrumentControls` | User choices and request dispatch | A second market-data cache |
| `QuestionBar` / `ToolBrowser` | Intent, presets, discoverability | Executable model code |
| `QueryControls` | Draft/applied parameter presentation | Independent predicate semantics |
| `ChartStage` | Container size, controller lifecycle | Authoritative provenance |
| `ChartController` | Chart/series instances, viewport, overlays, disposal | Session authorization or model calls |
| `ResultRail` | Navigable result summaries | Recomputing result numbers |
| `InspectorRouter` | One panel selected by object/tool type | Simultaneous unrelated inspectors |
| `CompareTray` | Episode references, remove/compare actions | Implicit anchor changes |
| `ScenarioPanel` | Typed assumption preview and explicit baseline | Observed-bar mutation |
| `BriefingController` | Scene navigation and fact-bound captions | Unvalidated generated markup |
| `AgentPanel` | Request progress, snapshot-labelled replies | Upstream secrets or scope authority |
| Analysis worker | Pure-engine jobs and cached inputs | DOM access or final authorization |

Keep component props narrow: IDs, typed view models, and explicit callbacks. Data flows through domain adapters, not ad hoc copies assembled in JSX.

## State stores

**Workspace state:** investigation ID, integer `viewRevision`, data/view modes, active series, visible/selected/search ranges, applied query, draft preview, result selection, panel route, compare references, `scenarioEvaluationId`, scene, followLatest, pointer mode, undo stack.

**Market-data store:** versioned normalized bars and quality, bounded live buffer, opaque `dataRevision`, source capability, transport/freshness, retained revision references. Keep it outside broad React state. UI selectors subscribe only to the visible status/value they need.

**Request state:** request ID, job type, snapshot/context binding, loading/result/error, cancellation handle. Store this separately from applied investigation state so a spinner cannot overwrite a chart selection.

**Persistent artifacts:** immutable snapshots/evaluations and versioned investigations/briefings are server-owned. A scenario is an immutable `next_close` evaluation referenced by an investigation version; it has no separate version store. The browser can cache these artifacts, but a local optimistic preview is not a saved artifact until acknowledged.

```mermaid
flowchart TD
  I["User intention"] --> R["Workspace reducer"]
  R --> P["Preview state"]
  P --> V["Chart and controls"]
  R --> Q["Snapshot or evaluation request"]
  Q --> A["Validate identifiers and revision"]
  A -->|Current context| C["Commit acknowledged result"]
  A -->|Older context| O["Retain under original snapshot"]
  C --> V
  O --> V
```

## Separate modes

Use `dataMode: live | snapshot | replay | scenario`, `viewMode: chart | comparison | briefing`, `followLatest: boolean`, and `pointerMode: pan | select_period | scenario_handle`. A comparison can operate on a snapshot or replay; layout must never override data restrictions.

Replay state includes its kind and cutoff. A committed scenario resolves `scenarioEvaluationId` to an immutable evaluation containing `baseSnapshotId`, `anchorBarId`, assumed close, period and result. A temporary slider draft stays local. Save posts `kind=next_close` to `/api/v1/snapshots/{snapshotId}/evaluate`, then applies the returned evaluation ID through the investigation PATCH with `expectedViewRevision`. Load it through `GET /api/v1/evaluations/{evaluationId}`. Each changed assumption creates a new evaluation; investigation revisions supply version history and Undo.

Render authoritative `positionVsSma` and `newUpwardCross` from the acknowledged engine result. The browser worker can preview the same calculation, but neither UI code nor a model reclassifies the position from rounded displayed prices or averages.

The reducer checks transitions. For example, enter scenario only with an eligible frozen base; exit scenario restores the base view or enters live through a distinct action. Changing the visible viewport is different from changing analytical timeframe. The [UX specification](UI_UX.md) defines labels.

## Chart controller lifecycle

Create chart and series once per necessary lifecycle, keep handles in refs, observe container resize, and dispose listeners/primitives on unmount. Load ordered history through `setData`, apply current/new bars through `update`, and handle old-bar corrections deliberately while preserving the viewport. Official [LWC series](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi) and [time-scale](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ITimeScaleApi) APIs define supported operations.

Aggregate every received event before coalescing paint. `requestAnimationFrame` can reduce drawing work; it cannot justify dropping events before high/low calculations. Own source metadata outside the chart library. React refs do not trigger rerenders, so user-visible state still requires subscriptions or reactive state ([React documentation](https://react.dev/reference/react/useRef)).

## Worker messages and race handling

Each job carries `requestId`, `snapshotId` or preview data revision, `engineVersion`, query hash/revision, and typed inputs. Return the same binding with results. Ignore an obsolete result for the active view, while allowing a saved answer to remain inspectable under its original snapshot.

Send initial bounded data once and then deltas; use simple structured cloning first. If transferring typed-array buffers, define ownership because transfer detaches the sender's buffer ([MDN worker guide](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers)). A cancelled request can still complete remotely, so ID/revision guards remain mandatory.

## Preview, apply, and undo

Maintain a draft separate from the applied document. Apply submits `expectedViewRevision`. Only the acknowledged result becomes current persistent state. Conflict opens a review action; it never retries an edit blindly against a newer revision. Undo stores/restores a coherent prior document state, then follows the same validated update path; it does not mutate server revision counters backward.

Numerical captions reference fact IDs, not copied strings. When parameters change, invalidate derived fact bindings, recompute, and mark optional interpretation stale. Preserve focus by stable action/object keys across rerenders.

