# Machine-readable contracts

- [OpenAPI 3.1](openapi.yaml): HTTP routes, parameters, reusable schemas, explicit errors and bounded operations. Each operation is marked `x-implementation-status: implemented` or `planned`; `x-automated-tests` lists the Vitest files that exercise it.
- [WebSocket JSON Schema](websocket.schema.json): client/server message shapes for the application stream, including the feed-status and error payloads the server actually sends.
- [SQLite schema](schema.sql): migration 1 exactly as applied by `apps/api/src/migrations.ts`, followed by migration 2 (AI analyst tables).

These contracts were updated from the code on 12 December 2026 (`apps/api`, `packages/contracts`); the code is the source of truth where they differ, and known differences are listed in the [validation report](../docs/references/VALIDATION_REPORT.md#known-code-and-contract-differences). See [API](../docs/backend/API.md), [WebSocket behavior](../docs/backend/WEBSOCKET_PROTOCOL.md), [Database](../docs/backend/DATABASE.md), and [synthetic examples](../examples/README.md).

JSON Schema checks structure, not all domain semantics. Ownership, authorization, positive/valid financial conventions, ordering, replay eligibility, revision compatibility and numerical outcomes require service validation and meaningful tests. Later features explicitly marked extension work are not made implemented by a type appearing in a schema.

The [validation report](../docs/references/VALIDATION_REPORT.md) states exactly which document/schema checks ran. It does not claim full external OpenAPI conformance, live-feed behavior or host compatibility.
