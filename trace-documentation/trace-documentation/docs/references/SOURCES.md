# Sources and verification dates

This pack develops the researched Trace blueprint into proposed implementation documents. Official event pages were rechecked on **11 December 2026**. Technical sources S2–S26 were reviewed for the preceding blueprint on **10 December 2026**; additional source reviews are dated individually below. A documentation review is not a package compatibility test or an assurance that a later release behaves identically.

Architecture choices, feature estimates, limits and performance budgets are our proposed design. The final challenge brief and actual supplied feed override assumptions. Avoid treating a vendor marketing statement as a measured property of this application.

Sources are linked directly so they remain usable outside this chat. No application feature, integration or benchmark is claimed to have passed because documentation exists.

## S1

[Official full-stack event page](https://luma.com/5zttjw0j)

Challenge, individual/AI conditions, published schedule.

Review: 11 December 2026 for the event page.

## S2

[Twelve Data time series](https://twelvedata.com/docs/market-data/time-series)

History parameters, ordering, adjustment, timezone/date semantics.

Research review: 10 December 2026; verify applicable version during implementation.

## S3

[Twelve Data WebSocket getting started](https://twelvedata.com/docs/websocket/websocket-getting-started)

Stream setup and fields.

Research review: 10 December 2026; verify applicable version during implementation.

## S4

[Twelve Data WebSocket FAQ](https://support.twelvedata.com/en/articles/5194610-websocket-faq)

Streaming versus OHLC/indicators; older details can differ from current endpoint docs, so actual feed wins.

Research review: 10 December 2026; verify applicable version during implementation.

## S5

[Twelve Data data delays](https://support.twelvedata.com/en/articles/5203307-data-delays)

Completed-candle timing and delivery limitations.

Research review: 10 December 2026; verify applicable version during implementation.

## S6

[Twelve Data digital currency coverage](https://twelvedata.com/exchanges/digital_currency)

24/7 coverage context.

Research review: 10 December 2026; verify applicable version during implementation.

## S7

[Node release lines](https://nodejs.org/en/about/previous-releases)

Supported runtime selection.

Research review: 10 December 2026; verify applicable version during implementation.

## S8

[Vite getting started](https://vite.dev/guide/)

Templates and runtime requirements.

Research review: 10 December 2026; verify applicable version during implementation.

## S9

[Fastify 5 migration guide](https://fastify.dev/docs/latest/Guides/Migration-Guide-V5/)

Runtime and full-schema requirements.

Research review: 10 December 2026; verify applicable version during implementation.

## S10

[Lightweight Charts documentation](https://tradingview.github.io/lightweight-charts/docs)

Current API family, setup, attribution.

Research review: 10 December 2026; verify applicable version during implementation.

## S11

[Lightweight Charts series API](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi)

Data ownership and incremental/historical updates.

Research review: 10 December 2026; verify applicable version during implementation.

## S12

[MDN Web Workers](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers)

Worker execution and message/transfer semantics.

Research review: 10 December 2026; verify applicable version during implementation.

## S13

[Zod JSON Schema](https://zod.dev/json-schema)

JSON-representable contracts and schema export.

Research review: 10 December 2026; verify applicable version during implementation.

## S14

[decimal.js](https://github.com/MikeMcl/decimal.js)

Decimal arithmetic and input precision.

Research review: 10 December 2026; verify applicable version during implementation.

## S15

[better-sqlite3](https://github.com/WiseLibs/better-sqlite3)

Database driver, transactions, runtime compatibility.

Research review: 10 December 2026; verify applicable version during implementation.

## S16

[SQLite WAL](https://www.sqlite.org/wal.html)

Concurrency and same-host storage constraints.

Research review: 10 December 2026; verify applicable version during implementation.

## S17

[Lightweight Charts time-scale API](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ITimeScaleApi)

Time/logical range navigation.

Research review: 10 December 2026; verify applicable version during implementation.

## S18

[Fastify recommendations](https://fastify.dev/docs/latest/Guides/Recommendations/)

Reverse proxy and deployment considerations.

Research review: 10 December 2026; verify applicable version during implementation.

## S19

[W3C dragging movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html)

Non-drag alternatives.

Research review: 10 December 2026; verify applicable version during implementation.

## S20

[W3C target size minimum](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)

Accessible targets.

Research review: 10 December 2026; verify applicable version during implementation.

## S21

[MCP Apps quickstart](https://apps.extensions.modelcontextprotocol.io/api/documents/quickstart.html)

UI resources, host use, current dependency pattern.

Research review: 10 December 2026; verify applicable version during implementation.

## S22

[MCP Apps model-context updates](https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiUpdateModelContextRequest.html)

Context and next-turn behavior.

Research review: 10 December 2026; verify applicable version during implementation.

## S23

[MCP Apps CSP and CORS](https://apps.extensions.modelcontextprotocol.io/api/documents/csp-and-cors.html)

Embedding network/resource policy.

Research review: 10 December 2026; verify applicable version during implementation.

## S24

[TradingView repainting documentation](https://www.tradingview.com/pine-script-docs/concepts/repainting/)

Historical versus realtime information.

Research review: 10 December 2026; verify applicable version during implementation.

## S25

[Gemini function calling](https://aistudio.google.com/docs/function-calling)

Model-requested tools and returned results.

Research review: 10 December 2026; verify applicable version during implementation.

## S26

[Google GenAI JavaScript SDK](https://github.com/googleapis/js-genai)

TypeScript/JavaScript integration and current API guidance.

Research review: 10 December 2026; verify applicable version during implementation.

## S27

[Organizer hackathon page](https://twelvedata.com/hackathon)

Public track descriptions, participation conditions, schedule and production-demo expectations. Rechecked 11 December 2026.

## S28

[better-sqlite3 backup API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#backupdestination-options---promise)

Supported backup procedure and consistency requirements. Reviewed 11 December 2026.

## S29

[OWASP WebSocket Security](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)

Connection/session/origin boundaries and bounded message handling. Reviewed 11 December 2026.

## S30

[OpenAPI 3.1 specification](https://spec.openapis.org/oas/v3.1.0.html)

Proposed machine-readable HTTP contract format. Reviewed 11 December 2026. The pack's validation scope is recorded separately from full implementation conformance.

## S31

[Fastify WebSocket plugin](https://github.com/fastify/fastify-websocket)

Plugin integration and timely message-handler attachment. Reviewed 11 December 2026.

## Source conflicts and gaps

- Current Twelve Data endpoint documentation and older support material can differ on optional stream fields. Inspect the supplied payload; bid/ask or an order book is not a dependency of this plan.
- Public AI-tool allowance does not establish an advance-code policy.
- Current library documentation is not an installed lockfile; exact package/plugin compatibility requires preflight.
- A standard MCP tool interface and an interactive MCP Apps host are separate capabilities.
- Public provider history can contain revisions. It does not establish exactly what was known at an earlier moment.

Related: [Open questions](../delivery/OPEN_QUESTIONS.md), [Stack](../../STACK.md), [Licensing and attribution](../engineering/LICENSING_AND_ATTRIBUTION.md).
