# Documentation changelog

## 1.2 — 12 December 2026 (evening)

Synced with three rounds of review fixes in the code.

- Engine 0.2.0: the covered-window rule now accepts provider closed-market skips; stream aggregates stay strict (DOMAIN_MODEL, ADR-23). Bollinger fact ids are `bb{period}` for k = 2 and `bb{period}k{k}` otherwise.
- SQL schema: migration 3 (`provider_credit_days`) appended; one server-wide Twelve Data credit governor (ADR-24).
- OpenAPI: capture and evaluate 429 texts give the real per-session and per-address limits; storage-ceiling refusals; the agent chart no longer lists an impossible 422; `GET /market/usage` defaults to `provider=0`.
- Setup: `TRACE_MAX_DB_MB`, `TRACE_AI_SERVER_CALLS_PER_HOUR` and `TRACE_AI_SERVER_CALLS_PER_IP_PER_HOUR` documented.
- Examples re-validated (22 cases, 0 mismatches) and the manifest regenerated.

## 1.1 — 12 December 2026

Contracts and prose updated from the code in `apps/` and `packages/` (the code is the source of truth).

- OpenAPI: every implemented route documented with request/response schemas and error codes, and marked `x-implementation-status` (37 implemented operations, 3 planned) with `x-automated-tests`. Added AI settings, models and test; agent turns list; public agent chart and instruments; snapshot describe and verify; evaluation outcomes; share create, revoke and resolve; instrument search, quote and credit usage; `/mcp`, `/llms.txt`, `/.well-known/llms.txt`, `/api/v1/openapi.json`, `/healthz`, `/readyz`. Indicator union now sma, ema, rsi, bbands. Instrument and agent-turn extension fields, AI error codes, series coverage reasons and 503, scenario view rules, and the stress-series capture rule are documented. `BearerAuth` replaced by the read-only `ShareToken` scheme.
- WebSocket schema: `feed.status` and `error` payloads now match what the server sends; coalescing, `backfill` deltas with empty upserts and backpressure rebasing are described; `resync.required` is marked as not sent.
- SQL schema: migration 2 (`ai_settings`, `ai_keys`, `agent_turns`) appended; migration 1 already matched the code.
- Examples: new outcomes, agent chart and AI settings responses, a new invalid RSI period case, and the agent turn response updated to the implemented shape (still synthetic). All registered in `validation-cases.json`.
- Prose: README, FEATURES, F01–F04, F09 and F15 status lines, API, AI and agent tools, WebSocket protocol, database, setup (commands and every environment variable), security (bring-your-own-key flow, public agent endpoints), stack, `.env.example`, the specs and examples indexes, and the validation report, which now lists known code-and-contract differences.
- Verification recorded honestly: Vitest and browser checks pass; no real AI provider turn, Twelve Data price WebSocket or MCP host has been verified.

## 1.0 — 11 December 2026

- Organized the approved Trace implementation direction into a linked documentation pack.
- Preserved all sixteen feature concepts with dependencies, UI access and acceptance criteria.
- Specified shared data/snapshot/engine boundaries, agent integration and a staged competition plan.
- Added proposed machine-readable API, WebSocket and database contracts plus synthetic examples.
- Added development, testing, performance, security, deployment, troubleshooting and submission guidance.
- Added a source catalogue, unresolved external gates and archive validation record.

This is a documentation release. It does not record an application implementation or production deployment.
