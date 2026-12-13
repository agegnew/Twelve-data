# Glossary

Definitions used consistently across the proposed contracts and UI. See [Domain model](../architecture/DOMAIN_MODEL.md) for precise record shapes.

| Term | Meaning |
|---|---|
| Actual data | Received/provider observations; separate from assumptions entered in a scenario. |
| Agent consumer | A real model or agent client that invokes the application service/tools, not a static JSON panel. |
| Anchor | The named bar around which an episode or scenario is evaluated. Comparison defaults to the detection close. |
| API parity | The browser and API report matching facts for identical snapshot, query, policy and engine version. |
| Bar / candle | Open, high, low and close for an identified interval, with source and quality metadata. |
| Bar interval | A step between closes in the selected series. It need not equal a fixed elapsed duration across session closures. |
| Bar policy | Which phases/origins/quality states may participate in a calculation, such as ended and provider reconciled. |
| Bounded rule search | Enumerating a finite interpretable candidate set to fit labelled examples; not general predictive model training. |
| ChartController | Browser adapter that owns chart instances, incremental data projection, viewport and highlights. |
| Claim | A formal measurable statement with an explicit scope and required evidence, such as all eligible closes above SMA20. |
| Comparison | Normalized observed episodes aligned by relative bar offset while retaining original time references. |
| Content hash | Digest of canonical frozen content; identifies a representation, not proof that the source is correct. |
| Coverage | What inputs/observations are known for a window. Continuous connection is not proof of all-trade capture. |
| Cutoff | Latest time eligible for the analysis. Replay must enforce it before calculations and in tools. |
| dataRevision | Opaque version identifier for market values and quality; no arithmetic/lexical ordering is assumed. |
| Data mode | Live, snapshot, replay or scenario; separate from visual layout. |
| Evidence | Recorded operands, formula, input bar references, status and source snapshot behind a finding. |
| Feed mode | Server ingestion setting such as fixture or live; independent of UI data mode. |
| Forming bar | An interval whose final value is not yet fixed by the chosen completed-bar policy. |
| Gap policy | Whether a rule requires covered input windows or explicitly evaluates available bars. |
| Historical replay | Replay using the currently held historical revision; later provider corrections may already be included. |
| Hypothetical close | A user-assumed next closing value that defines neither an actual quote nor a full future OHLC candle. |
| Immutable snapshot | Frozen data values, context, quality, cutoff and engine identity used by an analysis. |
| Indicator warm-up | Preceding data needed to calculate an indicator, even when outside the visible/selected range. |
| Insufficient data | A needed prerequisite or history window is missing; distinct from a false predicate. |
| Investigation | Versioned workspace document containing chosen context, queries, selected evidence and views. |
| Lookback | Number of preceding bars/intervals required by a rule; its exact inclusive/exclusive meaning is specified. |
| MCP | A protocol adapter for tools/resources; it does not provide domain arithmetic or authorization by itself. |
| MCP Apps | Interactive UI resources supported by compatible agent hosts; host and network capabilities require testing. |
| OHLC ambiguity | Open/high/low/close alone do not reveal the order or timing of intrabar movement. |
| Policy | Explicit input eligibility and gap semantics attached to evaluation. |
| Price basis | What observed price represents, such as a provider-specific quote/history basis; matching symbols alone do not establish equivalence. |
| Provisional | Locally derived or unfinished information that may change before provider reconciliation. |
| queryHash | Digest of normalized operation/query semantics as defined by the contract, not of model prose. |
| Reconciliation | Comparing/replacing local provisional data with the corresponding provider-history version. |
| Recorded replay | Replay supported by retained observation/revision logs, subject to the scope of what was actually captured. |
| requestId | Identifier for one asynchronous operation; used alongside context checks to reject obsolete results. |
| Scenario | An immutable next-close evaluation referenced by scenarioEvaluationId; investigation revisions provide history/Undo. Its assumptions never enter actual market data. |
| Sensitivity | Behavior across an explicitly chosen set of parameter settings; matching-cell fraction is not probability. |
| Series identity | Provider, instrument/source venue, interval, adjustment/session and price-basis combination. |
| Share capability | Limited read authority for an immutable artifact/version and its permitted evidence. |
| SMA | Simple moving average: arithmetic mean of the specified number of eligible closes. |
| Snapshot ID | Opaque identity for one frozen capture. Possessing the ID alone is not permission to access it. |
| Strict comparison | Above means > and below means <; equality does not count unless a rule explicitly says inclusive. |
| Unavailable | A calculation cannot be defined/supported for the inputs, for example a zero denominator in the chosen return convention. |
| viewRevision | Nonnegative integer identifying deliberate workspace edits; distinct from data revisions caused by quotes. |
| View mode | Chart, comparison or briefing layout; distinct from live/snapshot/replay/scenario data mode. |
| Warm-up range | Preceding input bars required to evaluate the selected/search range correctly. |
| WebSocket sequence | Application message order within a connection epoch; it does not certify upstream/exchange completeness. |
