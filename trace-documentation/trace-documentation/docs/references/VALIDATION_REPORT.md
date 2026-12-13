# Documentation and contract validation

**Checked:** 12 December 2026 · **Package:** Trace documentation 1.1 (contracts updated from the code) · Previous check: 11 December 2026 (1.0)

This report records the checks run on the documentation pack and its machine-readable contracts, and the test runs observed while updating them. It keeps three things apart: what the code **implements**, what has been **verified** (by tests or by a person using the app), and what remains **planned**.

## Checks performed (1.1)

| Area | Check and result |
|---|---|
| HTTP contract | `specs/openapi.yaml` parses. 34 paths, 40 operations (37 `implemented`, 3 `planned`), 111 component schemas. Operation IDs are unique, path parameters agree with their paths, and all 545 internal references resolve. Every component schema compiles under JSON Schema 2020-12 (Ajv 8.20 with formats). |
| Stream contract | `specs/websocket.schema.json` compiles; 10 message variants; 61 internal references resolve. The eight schemas shared with the HTTP contract (Id, Decimal, NonnegativeDecimal, BarRange, BarTime, SeriesIdentity, BarQuality, Bar) are structurally identical after normalizing reference paths. |
| Examples against JSON Schema | All 17 positive cases in `validation-cases.json` validate against their declared schemas, with format checking. All 5 deliberately invalid cases are rejected. |
| Examples against the code's zod schemas | Every example whose wire type is a zod schema in `packages/contracts` parses with it (QueryEvaluationRequest/Response, NextCloseEvaluationRequest/Response, SnapshotCaptureRequest, AgentTurnRequest, OutcomesResponse, ClientMessage, every frozen Bar, the Snapshot records), and the 5 invalid examples are rejected by zod for the same reasons. |
| Examples against the code's TypeScript types | Each response example whose type is a TypeScript interface (SnapshotResponse, SnapshotCaptureResponse, AgentTurnResponse, AiSettingsResponse, ApiErrorBody, ServerMessage, ClientMessage, ChartDescription from `apps/api/src/agentApi.ts`, and others; 13 in all) was inlined with `satisfies <Type>` and passed `tsc --noEmit` with the repository's strict settings. A deliberately mutated copy failed, so the check is live. |
| Generated examples | `response-outcomes.json` and `response-agent-chart.json` were produced by running the engine (`forwardOutcomes`) and `describeLive` on the 21-bar synthetic fixture. Independently recomputed in Python with exact decimals: SMA20 100.05, gap 1.95, gap 1.949025…%, next-close boundary 1901/19, Bollinger upper band, and the chart `contentHash`, all equal. RSI14 agrees to 38 significant digits; the exact value is 76.36 repeating and the engine's 40th digit (…638) reflects intermediate rounding at 40 significant digits. |
| Example safety | No example contains a key, cookie, CSRF token or share token. The agent-turn and AI-settings responses are hand-written and labelled synthetic; `example-model-id` is a placeholder, not a real model ID. |
| SQLite | `specs/schema.sql` executes in memory and creates 15 tables (12 from migration 1, 3 from migration 2) and the 5 immutability triggers; foreign-key checking is clean. Migration 1 is character-identical to `apps/api/src/migrations.ts`. Migration 2 constraints were exercised: wrong IV length, unknown provider, foreign session, unknown turn status and invalid JSON are rejected, and deleting a session cascades to its AI settings, keys and turns. |
| Diagrams | No embedded Mermaid diagram changed in 1.1; the eight `.mmd` copies still match. |
| Manifest | `MANIFEST.json` regenerated last and verified by recomputing every SHA-256 and byte count. |

Carried over from 1.0 and not re-run for 1.1: Markdown link resolution across the whole pack, backlog dependency checks, sample chronology, and archive CRC checks.

## Application test runs observed (12 December 2026)

| Run | Result |
|---|---|
| `npx vitest run apps/api packages` | 16 files passed, 1 skipped; 226 tests passed, 3 skipped. The skipped file is `apps/api/test/ai.live.test.ts`, which runs only with `TRACE_AI_LIVE=1`. |
| `npx vitest run` (whole repository, 18:13 Dubai time) | 18 files passed, 1 failed, 1 skipped; 254 tests passed, 1 failed, 3 skipped. The failure was a 5-second timeout in `apps/web/src/chart/indicatorCompute.test.ts` ("scheduler output after reset, ticks, appends and a prepend matches the engine exactly") while 20 workers ran in parallel. Run alone, that file passes 6 of 6 in about 18 seconds. Other people were editing `apps/web` at the time. |

Reported by the owner, not re-run here: the app was exercised in a browser on the synthetic fixture and on the Twelve Data demo key, both locally and on the deployed build.

## What is not verified

- **A real AI provider turn.** No provider key was available. The agent loop, tools, bindings, budgets and number firewall are tested with a scripted provider; the opt-in live test only checks that an invalid key is rejected.
- **The Twelve Data price WebSocket.** The demo key is refused there, so the server polls REST every `TRACE_POLL_SECONDS`.
- **MCP with a real agent host.** `/mcp` has Vitest coverage only.
- **The F15 embedded chart view**, language interpretation, view proposals, replay, claims, sensitivity, comparison and briefings: planned, not built.
- Full OpenAPI conformance with a dedicated validator, rendered Mermaid layout, latency, capacity and production security.

## Known code and contract differences

The code is the source of truth. These differences were found while updating the contracts and are left for the code owners; the contract documents the code's behavior unless stated.

1. `apps/api/src/routes.ts:40` accepts a `cursor` query parameter on `GET /api/v1/series` but the handler never reads it; paging works through `beforeBarId`, and `nextCursor` (`routes.ts:139`) is the oldest bar id on the page. The contract marks `cursor` as accepted and ignored.
2. `apps/api/src/routes.ts:98-100`: `GET /api/v1/instruments` implements only `q`; the 1.0 contract's `limit` and `cursor` were dropped, and `nextCursor` is always null.
3. `apps/api/src/agentDocs.ts:243-259`: the runtime `/api/v1/openapi.json` `LoadedSeries` schema omits `venue`, which `listLoadedSeries` returns (`apps/api/src/agentApi.ts:319`). This pack's `LoadedSeries` includes it.
4. `apps/api/src/shares.ts:111-122`: a `preHandler` branch and its comment assume `routes.ts` still registers the share-create route as a 422 stub; it no longer does, so the branch is dead code.
5. `apps/api/src/config.ts:40`: `TRACE_ENABLE_MCP` is parsed but never consulted; `/mcp` is always registered.
6. `apps/api/src/agentApi.ts:563`: the snapshot-describe limiter is keyed by the owning session, so share-token readers spend the sharer's 120-per-minute budget.
7. `apps/api/src/stream.ts`: `resync.required` (in `packages/contracts/src/index.ts:354` and the WebSocket schema) is never sent; the server rebases with `series.snapshot`.
8. `apps/api/src/migrations.ts:163`: the `agent_credentials` table exists but no code uses it; there are no scoped agent credentials. The 1.0 contract's `BearerAuth` on every read was replaced by a `ShareToken` scheme limited to the share-readable routes.
9. Corrected in the contracts (the 1.0 contract was wrong, the code is consistent):
   - `feed.status` payload: now `transport` (`connecting`, `live`, `reconnecting`, `degraded`, `closed`), `source`, `lastObservationAt`, `detail` (`packages/contracts/src/index.ts:328-335`, `stream.ts:120,156`).
   - Stream `error` payload: `requestId` may be null and there is no `retryable` (`stream.ts:64-65`).
   - `ShareCreateRequest`: `expectedViewRevision` and `expiresInSeconds` are optional (default 86400), a flat form is accepted, and the response adds `token` and `url` (`apps/api/src/shares.ts`).
   - Agent turn, tool trace, indicator and instrument types: the implementation's extension fields are now in the schemas.
   - `specs/schema.sql` lacked migration 2.
10. The engine's RSI at 40 significant digits can differ from the exact value in the last digit (see Generated examples). Display rounding is unaffected, and no predicate uses RSI.

## Semantic consistency review (from 1.0, still holding)

- Saved scenarios reference an immutable evaluation through `scenarioEvaluationId`; there is no second scenario store. The code enforces it: an owned `next_close` evaluation of the same snapshot, otherwise 400, 404 or 422.
- `positionVsSma` is an engine result. Above/at/below and a new upward crossing are separate facts; rounded UI values cannot decide them.
- `dataRevision` remains an opaque token, while `viewRevision`, counts and stream sequence values use integers.
- Optional agent tools and proposal responses are typed, but the runtime advertises only implemented tools (`evaluateNextClose` yes, `proposeView` no).
- Browser development origin 5173 and API port 3000 are distinguished; production uses one HTTPS origin.

See the [example index](../../examples/README.md), [contracts](../../specs/README.md), [diagram index](../../diagrams/README.md), and [manifest](../../MANIFEST.json) for the inspected artifacts. The [application test plan](../engineering/TEST_PLAN.md) remains the acceptance gate.
