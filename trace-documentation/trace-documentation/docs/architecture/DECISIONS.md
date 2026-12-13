# Architecture decisions

**Status:** accepted planning decisions unless stated conditional. Implementation evidence remains to be collected. Changes must update related contracts and acceptance checks.

| ADR | Decision | Reason | Consequence / revisit trigger |
|---|---|---|---|
| ADR-01 | One TypeScript domain engine | Browser preview and server evidence use identical definitions | Keep independent fixtures; revisit only with a proven language boundary need |
| ADR-02 | Established chart library + controller | Spend implementation time on investigation behavior | Preserve attribution and own source metadata outside chart objects |
| ADR-03 | Single persistent server-owned stream | Centralize credentials, normalization and fan-out | Enforce per-user subscriptions; scale requires explicit feed ownership |
| ADR-04 | Immutable snapshots are analysis inputs | Live changes must not rewrite saved evidence | Store values/revision/cutoff/policy, not mutable pointers |
| ADR-05 | Separate dataRevision, viewRevision and requestId | Market movement and human intent have different concurrency meaning | Old operations remain attached to original context |
| ADR-06 | Decimal strings on wire, decimal arithmetic in engine | Exact-source boundaries matter | Convert to Number only for display coordinates; record precision policy |
| ADR-07 | SQLite on local persistent storage | Bounded solo/small-demo persistence without another service | One host; move to PostgreSQL for multi-replica durable state |
| ADR-08 | One workspace and contextual inspector | Advanced functions remain discoverable through a stable layout | Four task groups; no separate page for every feature |
| ADR-09 | Models propose allowlisted operations | Correctness and authority stay in the application | Validate schema + ownership + snapshot/range semantics |
| ADR-10 | Next-close state is the first signature | Reuses SMA, evidence and snapshots with a small additional surface | Separate above-SMA state from a new crossing; no invented candle |
| ADR-11 | Comparison uses relative bar axis | Events from different dates should align honestly | Original timestamps retained; no fake calendar coordinates |
| ADR-12 | Parameter grids describe tested sensitivity | Avoid unsupported probabilistic interpretation | Fixed endpoint, explicit finite axes and unknown cells |
| ADR-13 | Example teaching is bounded rule search | A small interpretable candidate space is feasible and inspectable | No-fit/multiple-fit states; no predictive training claim |
| ADR-14 | Replay enforces a shared input cutoff | Hiding future pixels alone does not prevent calculation leakage | Use bar end/session boundaries; distinguish today's revised history |
| ADR-15 | Briefings bind numeric text to facts | Edits must not leave stale numbers in prose | Recompute dependencies and invalidate optional interpretation |
| ADR-16 | Shared links pin immutable document/snapshot versions | Later edits must not silently alter a shared artifact | Live collaborative sharing is a separate future mode |
| ADR-17 | MCP Apps is conditional | Host support/network/auth add integration dependencies | Preflight one real host; REST and built-in tool consumer remain core |
| ADR-18 | Documentation contracts precede application code | The user requested a complete handoff package | Proposed scripts/specs must not be represented as running software |
| ADR-19 | Saved scenarios reference immutable next-close evaluations | Avoid separate IDs and mutable state for the same assumption/result | `scenarioEvaluationId` plus investigation revisions supplies retrieval, history and Undo |
| ADR-20 | The AI analyst is provider-neutral with bring-your-own key (Gemini, Anthropic, OpenAI), chosen in Settings (2026-12-12) | The owner did not fix one provider; judges and testers may hold different keys | Keys are sealed server-side per session (AES-256-GCM, HKDF from `TRACE_SESSION_SECRET`, AAD owner:provider), never returned or logged; models listed live from the provider; fixed upstream hosts; SDKs always get an explicit key |
| ADR-21 | Agent answers cite engine facts by token (number firewall) (2026-12-12) | A model must not do market arithmetic or invent numbers | The model writes `{{fact:<id>}}`; the service substitutes exact decimals and flags any other number not present in this turn's tool results |
| ADR-22 | Agent-readable chart API and MCP are public and read-only (2026-12-12) | The brief asks that agents read the same charts through an API | `/api/v1/agent/chart`, `/llms.txt`, stateless Streamable-HTTP `/mcp`; only already-loaded series, rate-limited, no upstream credit spend from public calls |
| ADR-23 | Provider-history bars are covered across closed-market periods; stream aggregates stay strict (engine 0.2.0, 2026-12-12) | Strict end-to-start coverage marked every weekend, holiday and overnight skip in provider history as a gap, so 1day and stock series evaluated to `insufficient_data` almost everywhere | Two provider bars are covered when the next starts at or after the previous `endAt` (any later session date for daily bars); a pair involving a `stream_aggregate` must still meet exactly. Uncovered windows stay `insufficient_data`, never `false`. Old evaluations keep their engine version |
| ADR-24 | One server-wide Twelve Data credit governor with persisted daily spend (2026-12-12) | Several tabs, agents and verification checks share one key (demo or event plan); a restart must not reset the day | Priorities live > interactive > background with per-minute reserves; spend per UTC day is stored in `provider_credit_days` (migration 3); polling is paced so the day's budget lasts the day |

## Cross-cutting consequences

The backend accepts canonical results against a named snapshot. The browser may preview in a worker but must acknowledge matching data and engine semantics before saving/sharing. A single source of calculation logic is useful, but it is not a substitute for testing the logic against independently computed expected outcomes.

Revisions do not provide permission. Every referenced snapshot, evidence item, scenario, or document needs owner/read-capability checks. A share grants only the selected immutable version and its referenced evidence.

Quality metadata is not a single confidence badge. Transport connection, interval phase, local observation coverage, provider reconciliation, and source freshness answer different questions. Source changes may alter current facts without mutating earlier snapshots.

## How to revise a decision

Record the decision ID, changed constraint, alternatives considered, chosen behavior, affected documents/contracts, migration/version impact, and acceptance evidence. If the final challenge requires another protocol or feed shape, adjust the adapter and relevant decision while preserving invariants where possible.

Related: [Architecture](../../ARCHITECTURE.md), [domain](DOMAIN_MODEL.md), [state](STATE_AND_CONCURRENCY.md), [open questions](../delivery/OPEN_QUESTIONS.md).
