# Architecture

**Status:** design reference for the implemented application (`apps/`, `packages/`); written 11 December 2026 as version 1.0. Where the code has gone further (bring-your-own-key AI, public agent API and MCP, outcomes, share links), see [API](docs/backend/API.md) and [AI and agent tools](docs/backend/AI_AND_AGENT_TOOLS.md); for what is verified, see the [validation report](docs/references/VALIDATION_REPORT.md).

Trace is one market investigation workspace with shared numerical semantics. The initial deployment has one Node process, one browser application, a browser analysis worker, and a local SQLite database. Market data can be shared between sessions; user selections, investigations, credentials, and saved results cannot.

## 1. Architectural invariants

1. Every saved finding names an immutable snapshot and engine version.
2. The browser and server use the same pure TypeScript calculation package.
3. Browser previews are convenient; server-validated snapshot results are authoritative for sharing and agents.
4. Actual observations, replay input, and hypothetical assumptions remain distinguishable in every route and view.
5. The chart library is a renderer. It does not own source identity, quality, evidence, or authorization.
6. An old request cannot overwrite newer user intent.
7. Missing evidence never silently becomes a false predicate or a confirmed statement.

## 2. Runtime topology

```mermaid
flowchart TD
  H["Provider historical API"] --> P["Provider adapter"]
  W["Provider price stream"] --> P
  P --> D["Versioned market buffer"]
  D --> S["Snapshot and evaluation services"]
  E["Shared TypeScript engine"] --> S
  E --> BW["Browser worker"]
  S --> DB["SQLite"]
  S --> API["REST and agent tools"]
  D --> WS["Browser WebSocket"]
  WS --> UI["React chart workspace"]
  BW --> UI
  API --> UI
  API --> A["Bounded agent consumer"]
```

The arrows describe data/operation relationships, not separately deployed microservices. A reverse proxy or hosting platform terminates HTTPS and forwards WebSocket upgrades. The application serves the built web assets and `/api/v1` from the same origin.

## 3. Module responsibilities

| Module | Owns | Must not own |
|---|---|---|
| Provider adapter | Capability discovery, wire parsing, timestamps, identity, reconciliation requests | UI state or user permissions |
| Series service | Bounded buffers, history cursors, revisions, subscriptions | Model-generated arithmetic |
| Snapshot service | Atomic capture, immutable payload, warm-up/context, ownership | Mutable references into live arrays |
| Engine | Indicators, predicates, evidence, scenarios, comparisons | HTTP, DOM, database, provider SDK or model calls |
| Evaluation service | Authorized snapshot lookup, policy enforcement, limits, deterministic results | Unbounded code execution |
| Investigation service | Versioned view document, edits, proposals, undo records | Shared global current chart |
| AI adapter | Tool declarations, model transport, bounded conversation loop | Choosing another user's session |
| ChartController | Chart projections, incremental painting, viewport/highlights | Canonical market data |
| Browser worker | Responsive local calculations on named data | Direct mutations of persisted investigations |

The [domain model](docs/architecture/DOMAIN_MODEL.md) defines the common objects. [State and concurrency](docs/architecture/STATE_AND_CONCURRENCY.md) defines their transitions.

## 4. Core request path

For an ordinary search, the browser selects a scope and typed rule. The server captures or acknowledges the intended snapshot; the engine returns matches and evidence. React renders the result list and inspector, while ChartController projects highlights onto the chart. An agent reads/evaluates that same snapshot through the same service methods.

The browser worker can calculate a fast preview while the canonical response is pending. Label that result as pending/preview until accepted. Never combine a preview from revision A with evidence from revision B.

```mermaid
sequenceDiagram
  participant U as Workspace
  participant S as Snapshot service
  participant E as Engine
  participant A as Agent consumer
  U->>S: Capture view and requested data revision
  S-->>U: Acknowledged immutable snapshot
  U->>S: Evaluate typed query
  S->>E: Frozen bars, scope, policy
  E-->>S: Results and evidence
  S-->>U: Snapshot-bound evaluation
  A->>S: Read or evaluate same snapshot
  S-->>A: Same deterministic facts
```

If the exact requested revision is no longer retained, capture fails with a conflict unless the request explicitly permits a newer acknowledged capture. The UI must display the accepted snapshot before presenting an answer as about that view.

## 5. Four identifiers and two state dimensions

`dataRevision` is an opaque series revision token. `viewRevision` is an integer concurrency token for deliberate workspace changes. `snapshotId` identifies frozen input. `requestId` identifies one asynchronous operation. They are not interchangeable.

Data modes are `live`, `snapshot`, `replay`, and `scenario`. Layout modes are `chart`, `comparison`, and `briefing`. A person can therefore view a comparison of replay-limited data or a briefing pinned to a snapshot without conflating layout with data provenance.

`followLatest` controls viewport movement independently of the feed. Panning left does not stop ingestion. `pointerMode` controls transient gestures independently of persisted analytical settings.

## 6. Why this stack

Use React/Vite/TypeScript for the shell; Lightweight Charts for the main chart; Node 24/Fastify for the long-running service; Zod for contracts; decimal.js for numerical decisions; and better-sqlite3 for saved documents. [STACK.md](STACK.md) describes the complete choices.

The shared language avoids separately reimplementing the same mathematics for preview and API. A browser worker keeps heavier calculations off the UI thread, but introduces message ordering and ownership concerns that [state and concurrency](docs/architecture/STATE_AND_CONCURRENCY.md) addresses. The [MDN worker documentation](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers) describes this execution/message model.

## 7. Persistence and authority

Store immutable snapshot payloads, evaluations/evidence (including next-close assumptions and results), versioned investigation documents, briefings, and share grants. Saved scenarios reference their evaluation from the investigation document. Live event buffers remain bounded memory in the first version. A recorded replay product requires a separate durable observation/revision log.

An anonymous browser session is still an authorization boundary. A random identifier in a URL is not permission. The server checks the session or bearer capability against the resource owner, allowed operation, and expiration. Read-only shares bind to a pinned snapshot or exact document version and its explicitly referenced evidence.

SQLite's WAL model supports readers alongside a single writer on one host. It is appropriate for this initial deployment, not a shared database file across replicas. See [database design](docs/backend/DATABASE.md) and [SQLite WAL documentation](https://www.sqlite.org/wal.html).

## 8. Extension map

| Feature | Architectural extension |
|---|---|
| F01–F04 | Core series, engine, evidence, snapshot, and API services |
| F05 | Universal-claim evaluator returning witnesses and unknowns |
| F06 | Additional resolution adapters plus observation-coverage capability |
| F07 | Snapshot differ comparing identity/value/quality separately |
| F08 | Cutoff-aware input selection across every downstream service |
| F09 | Separate assumption object evaluated against a frozen baseline |
| F10 | Bounded candidate-rule enumeration over labelled windows |
| F11 | Grid evaluator reusing the return rule and fixed endpoint |
| F12 | Episode extractor preserving original bar references |
| F13 | Allowlisted view document and optimistic edits |
| F14 | Fact-bound scene document and dependency invalidation |
| F15 | MCP tool/UI adapter over existing services |
| F16 | Known/unknown presentation using existing candle provenance |

Do not create a new service deployment for each extension. Add a capability only after its inputs and semantics exist. [FEATURES.md](FEATURES.md) tracks scope and dependencies.

## 9. Scaling boundary

Introduce PostgreSQL, shared pub/sub, and explicit ingestion ownership only when multiple application replicas or durable multi-user load require them. At that point, snapshot isolation and authorization semantics stay the same. A distributed rollout must prevent multiple collectors from creating inconsistent revision streams for the same series.

## Related documents

- [Data pipeline](docs/architecture/DATA_PIPELINE.md)
- [Domain model](docs/architecture/DOMAIN_MODEL.md)
- [State and concurrency](docs/architecture/STATE_AND_CONCURRENCY.md)
- [HTTP API](docs/backend/API.md)
- [WebSocket protocol](docs/backend/WEBSOCKET_PROTOCOL.md)
- [Database](docs/backend/DATABASE.md)
- [Architecture decisions](docs/architecture/DECISIONS.md)
