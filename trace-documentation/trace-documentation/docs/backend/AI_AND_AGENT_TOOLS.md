# AI and agent tool integration

**Status:** implemented in `apps/api/src/ai` (12 December 2026), with Vitest coverage through a scripted provider adapter. **Not verified:** a real provider turn: no provider key was available when this was written, and the opt-in live test (`TRACE_AI_LIVE=1`) only checks that an invalid key is rejected. A real tool invocation remains part of F04 acceptance; a static JSON display or mock response does not establish that integration.

## Responsibilities

The person brings their own key (ADR-20). One provider-neutral seam (`apps/api/src/ai/providers/types.ts`) sits in front of three adapters: Google Gemini (`@google/genai`), Anthropic (`@anthropic-ai/sdk`, Messages API) and OpenAI (`openai`). Nothing outside `providers/` depends on a provider response shape; tests substitute a fake adapter. The model is chosen per session from the provider's own live model list (`POST /api/v1/ai/models`); a preference list in `providers/catalog.ts` marks one entry as recommended only when that live list contains it, so no model ID is assumed to exist. An operator can also supply shared keys and default models (`GEMINI_API_KEY`/`GEMINI_MODEL`, `ANTHROPIC_API_KEY`/`ANTHROPIC_MODEL`, `OPENAI_API_KEY`/`OPENAI_MODEL`; `TRACE_AI_DEFAULT_PROVIDER` picks the default). See [Security](../engineering/SECURITY.md) for how keys are stored.

Implemented operations: the agent turn, the model list and a connection test that makes one real tool-calling request. `interpretQuery` and `proposeInvestigation` are planned (their routes answer 422 `FEATURE_NOT_ENABLED`).

The model can choose a supported query, request facts, select evidence, propose a supported view, and write clearly separated interpretation. The application calculates every number, predicate, boundary and completeness state. Price-only evidence does not establish why a market moved.

## Required built-in agent consumer

The UI entry is **Ask Trace** (`apps/web/src/ai/AskPanel.tsx`), with provider, model and key chosen in **AI analyst** settings. Before invoking the model, the server binds, in order: session owner, investigation, `expectedViewRevision` (409 if stale), a snapshot of that investigation (404 otherwise), the session's provider/model/key (422 `AI_NOT_CONFIGURED`) and the hourly budget (`TRACE_AI_TURNS_PER_HOUR`, default 60; 429). Model-supplied IDs are checked against those bindings rather than treated as authority.

```mermaid
sequenceDiagram
    participant User
    participant Service
    participant Model
    participant Engine
    User->>Service: Ask about captured view
    Service->>Model: Bound context and allowed tools
    Model->>Service: Request evidence or evaluation
    Service->>Engine: Validate and evaluate snapshot
    Engine-->>Service: Facts, input IDs and quality
    Service-->>Model: Bounded tool result
    Model-->>Service: Answer with known fact references
    Service-->>User: Verified fact display and optional interpretation
```

## Tool vocabulary and availability

| Tool | Availability | Purpose | Inputs controlled by service | Output |
|---|---|---|---|---|
| `readSnapshot` | Offered | Read captured context | Session/snapshot binding; bounded range | Identity, cutoff, policies, bounded bars/facts |
| `readEvidence` | Offered | Inspect a calculated finding | Evidence must belong to permitted snapshot | Operands, formula ID, bar IDs, status |
| `evaluateRule` | Offered: `sma_cross`, `return`, `prior_high_break` | Evaluate a supported rule | Schema, lookback, range and operation caps | Deterministic results with evidence |
| `evaluateNextClose` | Offered (F09 implemented) | Evaluate an explicit assumption | Base snapshot, anchor and positive bounded price | Assumptions, position, boundary, hypothetical SMA and crossing state |
| `proposeView` | Not offered (F13 planned) | Produce an inspectable arrangement | Allowed widget vocabulary and known IDs | Proposal only; no applied mutation |

The full response schema permits the listed extension names, but the runtime advertises only implemented tools: `evaluateNextClose` is offered after a one-time check that the `next_close` evaluation is enabled, and `proposeView` is never offered. Add mutating tools only through the existing investigation service and `expectedViewRevision`, with explicit UI application semantics. Tool descriptions and protocol annotations are not access control.

## Tool-loop procedure

1. Capture/acknowledge the intended snapshot. Create a request record with a small total deadline and budget.
2. Provide a concise system of allowed operations and an inventory of available fact IDs. Keep source snippets and user text separate from application instructions.
3. Receive a model tool request; reject unknown tool names, malformed fields, unauthorized IDs, excessive ranges, or an unsupported operation.
4. Execute a shared service method. Pass its structured result back with the correct provider tool-call identity.
5. Continue for at most three tool invocations, at most five provider steps, 20 seconds per step and 45 seconds per turn (constants in `apps/api/src/ai/agent.ts`). The limits are enforced by the service, not by an SDK.
6. Render numbers from engine facts. The model writes `{{fact:<id>}}` tokens (ids such as `lastClose`, `sma`, `gapPct`, `rsi`, `nextCloseBoundary`, `lastCross.currentSma`) and the service substitutes the exact decimal value. The number firewall (`numberFirewall.ts`) then compares every remaining numeric literal (dates, times, list markers and identifiers excluded) with this turn's tool results, the question and earlier facts, using decimal equality. The response's `numberCheck` reports `verified`, `total` and the `unverified` literals; the UI flags those as "not from the engine". Cited facts are returned in `facts`.
7. Compare current request/view identity before applying any visual proposal. Preserve answers about old context with **Open analyzed view**.

Cancellation is supplemented by request-ID checks. A cancelled local fetch does not prove a remote model stopped. No model request is needed on each tick, hover or slider movement. Provider failures, refusals and timeouts are returned as a 200 with `status: "unavailable"` and a key-free message; provider errors are mapped to `AI_KEY_REJECTED`, `RATE_LIMITED` or `AI_PROVIDER_ERROR` on the settings, model-list and test routes.

Each turn's full response is stored in `agent_turns` (no key, no prompt) so `GET /api/v1/agent/turns?investigationId=` can restore the last 20 turns. The request may carry up to 12 earlier turns (`history`, text only) and the evidence the person is looking at (`selectedEvidenceId`).

## Intent interpretation

The full contract defines the Query families in [API](API.md): SMA crossing, percentage return and prior-high breakout. All three are implemented and offered through `evaluateRule`. `POST /api/v1/interpret` (language to a proposed rule) is planned. Natural language becomes a proposed structured rule and visible editable chips. A down threshold is a nonnegative magnitude interpreted as return less than its negative. Unsupported prose gets supported examples or an explicit proposed definition; never silently create a subjective financial metric.

Structured output validates shape, not meaning. After schema validation, check instrument/interval/scope, available lookback, price convention, provisional-input policy and session ownership. Models cannot create executable schemas, scripts, arbitrary transformations, or provider URLs.

## Scenario semantics

The primary F09 test is **next close above/below SMA20**. A new upward crossing also depends on the previous close/average relationship. Return the assumption and baseline separately from observed data, with unknown if required history is absent. The agent must not call a hypothetical value a received quote or a mathematical boundary a forecast.

The engine returns `positionVsSma` for above/at/below classification rather than asking a client to compare rounded labels. A committed scenario uses `scenarioEvaluationId` to reference an authorized immutable `next_close` evaluation. Applying a different assumption creates another evaluation and updates the investigation with `expectedViewRevision`; `GET /api/v1/evaluations/{evaluationId}` retrieves its exact context/result. There is no independent mutable scenario store.

## External agents: public API and MCP adapter

Implemented (ADR-22), outside the bring-your-own-key path, and model-free:

- `GET /api/v1/agent/chart` and `GET /api/v1/agent/instruments`: public, read-only, CORS `*`, 60 requests per minute per address. The chart response freezes the browser's own buffer at one `dataRevision` and carries bars, indicators (`sma`, `ema`, `rsi`, `bbands`), the engine fact ledger and a deterministic summary. `GET /api/v1/snapshots/{id}/describe` gives the same for a frozen snapshot to its owner or a share-token holder.
- `POST /mcp`: stateless MCP Streamable HTTP (JSON-RPC, one message per request, JSON responses; protocol versions 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05). Read-only tools `list_instruments`, `describe_chart`, `get_bars`, `evaluate_sma_cross` (computed on a frozen copy, not stored) and `next_close_threshold`; with a share token also `read_snapshot` and `read_evidence`. Results carry a text summary and `structuredContent` with exact operands, `dataRevision` and `contentHash`. 120 requests per minute per address. It is always on: `TRACE_ENABLE_MCP` is parsed but not consulted.
- `GET /llms.txt` (also `/.well-known/llms.txt`) and `GET /api/v1/openapi.json` describe these for agents.

These routes read only series already loaded on the server, never call the provider and never spend credits. They have Vitest coverage; no real MCP host has been verified.

The F15 interactive chart view inside a host is not built. F15 would wrap the same services. Current MCP Apps documentation describes tool-associated UI resources in a compatible host; verify one real host before selecting it as a demo dependency. Reuse chart components and the same investigation model. [Quickstart](https://apps.extensions.modelcontextprotocol.io/api/documents/quickstart.html).

Context updates generally reach the model on the next user message and replace earlier UI context. They do not automatically trigger a new answer on each mouse movement. Live network access requires declared connection/resource domains and host-appropriate CORS/authentication. [Context updates](https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiUpdateModelContextRequest.html) · [CSP/CORS](https://apps.extensions.modelcontextprotocol.io/api/documents/csp-and-cors.html).

Unsupported hosts receive structured facts and a scoped full-workspace link. A public URL never contains a provider key or grants another user's editable session. Embedded view compatibility and authorization require deployment evidence.

## Acceptance evidence

Status, 12 December 2026: the tool path, bindings, budgets, number firewall, persistence and authorization are covered by `apps/api/test/ai.test.ts` and `ai.unit.test.ts` with a scripted provider. The items below still need a real provider turn.

- Show an actual requested tool, its validated input, and its result, with secrets redacted.
- Verify the browser and tool agree for the same snapshot/query/policy/engine version.
- Verify at least one independent arithmetic fixture rather than only comparing shared-function outputs.
- Change selected event while a model request is pending; its result stays attached to the original context.
- Verify a second session and read-only token cannot access/edit unauthorized resources.
- Verify unsupported language, model failure, rate limiting and invalid arguments leave ordinary chart controls usable.

Related: [F04](../features/F04_SNAPSHOTS_AND_AGENT_PARITY.md), [F09](../features/F09_NEXT_CLOSE_SCENARIO.md), [F15](../features/F15_MCP_CHART.md), [security](../engineering/SECURITY.md), [tests](../engineering/TEST_PLAN.md).
