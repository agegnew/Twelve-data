# State, concurrency, and consistency

**Status:** planned implementation contract.

## 1. State ownership

The server owns normalized market buffers, acknowledged revisions, snapshot persistence, canonical evaluations and authorization. The browser owns transient pointer/viewport interaction and may preview calculations. Persisted user intent lives in a server-owned investigation document. The chart renderer is downstream of these stores.

| Identifier | Scope | Advance rule |
|---|---|---|
| `dataRevision` | One series buffer | New/corrected bar or quality metadata; opaque token |
| `viewRevision` | One investigation | Accepted intentional view/rule/selection/scenario change; integer +1 |
| `snapshotId` | Immutable capture | New capture creates new ID; payload does not mutate |
| `requestId` | One request/job | Unique per asynchronous operation |
| `connectionId` + `seq` | One browser stream connection | New connection epoch; server messages advance local sequence |

A price tick does not increment viewRevision. A panning/selection change must not be mistaken for a data correction.

## 2. View document

The persisted document holds series identity/key, dataMode, viewMode, explicit ranges, query/indicator settings, selected evidence IDs, comparison references, nullable `snapshotId` and `scenarioEvaluationId`, optional replay context, and source policy. It must not contain upstream secrets or arbitrary executable markup.

`dataMode`: live / snapshot / replay / scenario.

`viewMode`: chart / comparison / briefing.

`followLatest` is independent. `pointerMode` is transient pan/select/manipulate state and normally stays client-local. Entering a new mode clears incompatible transient gestures while retaining an explicit return target.

## 3. Optimistic edits

Each mutation names `expectedViewRevision`. In one short transaction, check ownership and current revision, validate the full proposed resulting document, append its version, and advance the investigation head. Return the resulting revision and document.

If the expected revision differs, return 409 `STALE_VIEW_REVISION` with the current revision for the authorized user. Never silently merge a stale symbol/rule/selection edit. The client can reopen the proposal's original context or explicitly rebase it.

Undo is a new accepted document version restoring previous semantic settings; it does not decrement the concurrency counter. Do not undo by assigning an old revision number, which would permit stale writes to appear current.

## 4. Atomic capture

Capture takes the requested series/data revision, expected view revision, context, and policy. Within a serialized operation, validate that these match and freeze the bars plus indicator warm-up. Do not await an upstream or model call halfway through a supposedly atomic in-memory capture.

For retained exact revisions, capture their frozen state. For an expired revision, return `STALE_DATA_REVISION`. A request may explicitly allow capture of a newer revision, but the response must say it was advanced and the UI acknowledges it before calling the answer “this view.”

The database commit stores immutable values. A live array reference is not a snapshot. Later reconciliation produces another dataRevision and, if requested, another snapshot.

## 5. Browser async lifecycle

Every history, worker, and model job carries requestId and relevant series/snapshot/query/view identity. On replacement, cancel the old operation if supported; still check the identifiers when it completes. Cancellation alone does not guarantee remote work stopped.

Example: user selects series A, then B. B returns first. A's late response is retained only in A's appropriate cache or discarded; it cannot replace B's chart. Example: a model starts on snapshot S with view revision 7; the user moves to revision 8. Its response remains inspectable for S but cannot auto-apply to revision 8.

For worker data transfer, use copied buffers or transfer ownership deliberately. Transferring an ArrayBuffer can detach it from the sender, so the canonical browser data store must retain its own usable data. [Worker message/transfer behavior](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers).

## 6. Preview, apply, undo

Parameter movement updates local preview state. Apply sends the complete typed edit against the expected revision. On success, replace preview with acknowledged state. Undo restores the previous query, range, selection, mode references and layout together as a new revision.

Do not show a previewed threshold with results from the applied threshold without a visible updating indicator. If a job is slow, keep the old finding labelled pending rather than mixing operands from two settings.

For a saved scenario, first obtain a canonical `next_close` evaluation for the final assumed price. Then PATCH the view with `scenarioEvaluationId`, the baseline `snapshotId`, and `dataMode=scenario` against `expectedViewRevision`. The server checks the evaluation's owner/capability, operation, baseline and series before accepting the view. A stale view rejects the PATCH; it does not alter the immutable evaluation. Reload uses `GET /api/v1/evaluations/{evaluationId}` to recover assumptions and results. There is no independent scenario persistence object to drift out of sync. Undo restores the earlier evaluation reference as part of a new document version.

## 7. Data mode transitions

```mermaid
stateDiagram-v2
  [*] --> Live
  Live --> Snapshot: Pin acknowledged view
  Snapshot --> Scenario: Fork explicit baseline
  Snapshot --> Replay: Set supported cutoff
  Scenario --> Snapshot: Return to actual baseline
  Replay --> Snapshot: Exit replay
  Snapshot --> Live: Return to live
  Scenario --> Live: Return to live
  Replay --> Live: Return to live
```

“Return to latest” only changes viewport/followLatest while live. “Return to live” exits snapshot/replay/scenario and acknowledges the current series. Scenario assumptions remain in their immutable evaluation; exiting clears the active `scenarioEvaluationId` and never inserts an assumed price into the live buffer.

## 8. Replay consistency

Apply one cutoff before indicator/query/claim/comparison/scenario input selection. A completed bar qualifies only when its known end is at/before the cutoff. An unknown interval end cannot assert no-future-data coverage. Do not compute on the full future series and merely hide chart points.

Historical-current-revision replay and recorded-observations replay have different provenance. The former uses current historical values, potentially revised later. The latter requires a durable observedAt/revision history. Model training knowledge is outside this supplied-data guarantee.

## 9. Stream resynchronization

Messages form a connection-local sequence. The client accepts a delta only if its baseRevision matches the current acknowledged series state. A sequence gap, unknown connection epoch, queue-overflow marker, or incompatible revision triggers a full snapshot request/rebase. Corrections cannot be dropped while pretending a continuous chain survived.

Live data revision ordering is separate from viewport and investigation updates. Reconnect to the data stream does not reset the user's saved investigation document or authorize a different session.

## 10. Narrative and share consistency

Fact-bound captions use fact IDs, not copied model numbers. A changed query invalidates dependencies before rendering a new committed briefing. Optional interpretation is marked stale until refreshed. A share capability names an immutable artifact/version and only its referenced evidence; updating an investigation head does not expand an old share's scope.

See [WebSocket protocol](../backend/WEBSOCKET_PROTOCOL.md), [database](../backend/DATABASE.md), and [test plan](../engineering/TEST_PLAN.md).
