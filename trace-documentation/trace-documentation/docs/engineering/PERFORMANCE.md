# Performance and capacity plan

**Status:** targets and measurement procedure. No latency, frame-rate, capacity or comparison result in this document has been measured for the future application.

Trace should keep the chart usable while observations arrive and a user changes analytical settings. Achieving this depends on bounding work, preserving data before reducing paint frequency, and measuring the actual deployment/device.

## 1. Starting targets

| Operation | Proposed initial target | Measurement boundary |
|---|---|---|
| Cached rule evaluation | Typical response under 100 ms for 5,000 loaded bars and a small supported rule | User parameter commit → result acknowledgement |
| 5×5 sensitivity preview | Typical response under 150 ms after dependencies/data exist | Worker dispatch → displayed grid |
| Chart navigation | Responsive near display refresh rate; investigate tasks over 50 ms | Browser performance recording during pan/zoom and updates |
| Received-price display | Bounded local aggregation/paint overhead | Server/browser receive time → rendered state |
| Recovery | Correct resync without duplicate bars, invisible loss, or an unbounded queue | Deliberate disconnect → acknowledged fresh state |

“Typical” must become a recorded median with a reported tail, not a vague marketing claim. Record p50/p95 where the sample size is useful; include sample count and warm/cold cache state. End-to-end source latency is different from local rendering overhead. Do not compare products using unmatched feeds, machines or settings.

## 2. Work placement

Keep the canonical market buffer outside broad React state. Aggregate every accepted event first; coalesce chart paints afterward. Use incremental chart updates and preserve viewport anchors when history is prepended or corrected. Keep controls and selected evidence reactive without rerendering thousands of candle objects for every quote.

Send a snapshot/data block to a worker once, then deltas and bounded jobs. Use request IDs to discard obsolete results. Batch repeated operations such as sensitivity cells around reused measurements. Transfer buffers only with deliberate ownership because transfer can detach the sender's buffer. [MDN documents the worker/message model](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers).

Model calls occur on deliberate user intentions, never on ticks, hover events, or every slider movement. Preview locally; validate/save the settled result against the server snapshot.

## 3. Capacity controls

Bound loaded bars, simultaneous series, retained revisions, snapshot count/bytes, history cache size, client send queues, worker jobs, model output and candidate enumeration. Exact request bounds live in the [API](../backend/API.md) and schemas; choose operational memory budgets after measuring the actual instance.

Use one in-flight history request per identical request key. Cache by full series identity and range, and cache results by snapshot/query/policy/engine version. On a slow browser, coalesce provisional bar state after aggregation or force resync; never let its queue grow indefinitely. A hidden tab should resume from valid state rather than processing an unlimited visual backlog.

SQLite writes should be short, bounded transactions. Keep received ticks in memory unless recorded replay explicitly requires a recording service. Slow scans or large serialization work need a worker or smaller payload, not additional React memoization.

## 4. Measurement procedure

1. Record browser, operating system, CPU/RAM, screen refresh rate, network path, commit and dependency versions.
2. Run a fixed synthetic series at small and 5,000-bar sizes; describe its interval and update rate.
3. Measure cold history load separately from cached rule changes; collect repeated samples after warm-up.
4. Record performance while panning, changing scope, opening evidence and updating the scenario.
5. Repeat with the authorized live source and identify upstream versus local delays.
6. Stop increasing load when the actual target requirement is covered or a specific bottleneck is identified.

Document findings with a short trace and fix the largest observed bottleneck. Retest the changed path plus a relevant regression case. The competition needs an honest responsive experience, not an unmeasured claim to universal speed superiority.
