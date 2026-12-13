# Security and data isolation

**Status:** the controls below marked *implemented* are in `apps/api` as of 12 December 2026 and covered by Vitest where noted; the rest remain requirements. No penetration test or production-security claim is made.

Trace needs to protect provider credentials, session-owned investigations, immutable evidence, and control over workspace changes. This document focuses on those boundaries; it does not introduce a full account-management platform into the competition build.

## 1. Authority model

| Principal | Allowed work | Required boundary |
|---|---|---|
| Anonymous browser session | Its own investigation, capture and evaluations | Random session authority; server ownership checks |
| Scoped agent credential | Granted read/evaluate operations and explicitly granted edits | Not implemented (the `agent_credentials` table is unused) |
| Read-only share recipient | One pinned snapshot, its evaluations and evidence | Implemented: `tsh_` bearer token, SHA-256 stored, expiry and revocation; accepted only on share-readable GET routes and `/mcp`; no edit inheritance |
| Public agent / MCP caller | Read already-loaded live series; compute read-only facts | Implemented: no session, no writes, no provider calls, per-address rate limits; never sees investigations or snapshots without a share token |
| Provider/model service | Necessary upstream request | Server-side only; the person's own AI key or the operator's shared key; minimum required context |

An investigation ID, snapshot ID or evidence ID identifies a resource; it grants no permission. Authorization must cover nested referenced IDs as well as the top-level object. A comparison that references two snapshots must verify both.

## 2. Browser and WebSocket access

Implemented: the browser flow starts at `POST /api/v1/session`, which sets an HttpOnly, SameSite=Lax `trace_session` cookie (Secure when `TRACE_PUBLIC_ORIGIN` is HTTPS, 7-day expiry) and returns a session-bound CSRF token. Only hashes of both are stored. Mutating requests carry `X-CSRF-Token`, and a browser `Origin` must exactly match `TRACE_PUBLIC_ORIGIN` or an entry of `TRACE_EXTRA_ORIGINS`. Responses carry `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY` and a same-origin Content-Security-Policy with `frame-ancestors 'none'`. Request bodies are limited to 64 KiB.

For `GET /api/v1/stream`, session authority and Origin are verified on upgrade (otherwise one `AUTH_REQUIRED` error and close code 4401); only curated or synthetic series can be subscribed, at most five per connection, and outbound buffering is bounded (rebase above 2 MiB). Revalidating a connection when its session expires is not implemented. The [OWASP WebSocket guidance](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html) supports explicit origin validation, session handling, message authorization and limited sensitive logging.

A share token is a separate transport authority, not a way for a caller to impersonate any browser session. A user-supplied `ownerSessionId` is never accepted. Cookie-based requests and bearer requests have distinct validation paths (`requireRead` / `resolveShare` in `apps/api/src/auth.ts`); anything outside the shared snapshot is a non-disclosing 404.

## 3. AI execution boundary

### Bring-your-own-key flow (implemented)

1. The person opens **AI analyst** settings, chooses Gemini, Anthropic or OpenAI, and pastes a key. The browser sends it once, in a JSON body over the same origin (`PUT /api/v1/ai/settings`; `POST /ai/models` and `POST /ai/test` for a one-off check), never in a URL.
2. The server validates its shape (8–512 printable ASCII characters), then seals it with AES-256-GCM. The 256-bit data key is derived with HKDF-SHA256 from `TRACE_SESSION_SECRET` (salt `trace-ai-keyvault`, info `provider-api-key-v1`); each record has a random 12-byte IV, and `<session id>:<provider>` is bound as additional authenticated data, so a sealed key cannot be moved to another session or provider. A copied database alone cannot reveal keys.
3. Only a hint is ever returned (`…` plus the last four characters for keys of 12 or more characters). No route returns the key; logs redact `apiKey` fields, cookies, authorization and CSRF headers.
4. When the agent runs, the key is opened in memory for that provider call only. It is not written to `agent_turns`, and provider error messages are mapped to key-free text.
5. `DELETE /api/v1/ai/settings` forgets every stored key and the choice; all of it also cascades when the session is deleted.
6. Without a secret of at least 32 characters (allowed only outside production), a random per-process key is used: stored keys stop opening after a restart and the person re-enters them.

Operator-shared keys (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) stay in the server environment and are never sent to browsers. Because every session can spend them, agent turns are limited per session per hour (`TRACE_AI_TURNS_PER_HOUR`, default 60), in addition to 30 AI writes and 20 provider probes per minute per session.

### Model output

Treat model output and provider text as untrusted inputs. Models may return an allowed query or view proposal, then the service validates it. They cannot submit executable JavaScript/HTML, arbitrary SQL, arbitrary fetch URLs, or runtime validation schemas. Developer-authored schemas remain application code.

Implemented: the session, investigation, view revision and snapshot are bound before the model is invoked; tools are an allowlist; arguments and referenced objects are validated; the loop is limited to three tool calls, five steps, 20 seconds per step and 45 seconds per turn. Numbers in the answer come from engine fact tokens or are flagged by the number firewall. A malformed proposal must fail without changing the workspace. `expectedViewRevision` protects against an old proposal replacing newer intent; it does not substitute for authorization.

Keep calculated facts separate from optional model interpretation. Numerical UI text should resolve to validated facts. A tool result being well-formed does not prove its interpretation of the user's language is correct; the interpreted rule stays editable.

## 4. Input and resource boundaries

Use the limits and types in [OpenAPI](../../specs/openapi.yaml) and the [WebSocket schema](../../specs/websocket.schema.json). Independently validate decimal formats, finite supported values, time ordering, minimum warm-up, permitted symbols, array lengths and endpoint scope. Use prepared database statements. Return safe actionable errors with a request ID, rather than SQL text, stack traces, credentials or raw upstream authentication messages.

Expensive operations need per-session budgets: history fetches, subscriptions, snapshot captures, evaluations and model requests. Preserve existing chart/evidence when a budget is exceeded. A read-only evaluation can still consume CPU, so read-only authorization does not mean unlimited execution.

## 5. Secret and artifact handling

Put `.env`, provider keys, model keys, session secrets, production databases and private recordings outside version control. Use [the environment template](../../.env.example) only for names and harmless defaults. Scan the actual submission archive/repository and browser build for accidental secrets before publishing.

Redact authorization headers, cookies, CSRF tokens and upstream-key query parameters. Log a safe session correlation identifier rather than its usable credential. Share capability values should be protected from request logs/referrers and expire/revoke independently. The default shared target is pinned; later private edits must not expand its accessible data.

## 6. Public agent endpoints

`/api/v1/agent/chart`, `/api/v1/agent/instruments`, `/mcp`, `/llms.txt` and `/api/v1/openapi.json` are public by design (ADR-22). They expose only series already loaded for the browser (never the stress-test series), cannot write, never call the market provider or spend credits, and are rate-limited per address (60 and 120 per minute). `/mcp` rejects disallowed browser Origins (403) and has no OAuth; with a share token it adds two read tools for that one snapshot. `TRACE_ENABLE_MCP` does not switch it off.

## 7. Required acceptance

Use cases TC-012, TC-013, TC-014 and TC-021 in the [test plan](TEST_PLAN.md) for session isolation, stale edits, share bounds, and transport/input controls. Add a deliberate model proposal with another session's evidence ID and verify rejection before execution. Verify that an expired read grant fails through both REST and any MCP adapter.

If an embedded MCP App is added, its network CSP, host origin and handoff authority need a separate integration review. A host's ability to render the UI does not automatically authorize it to read every investigation.
