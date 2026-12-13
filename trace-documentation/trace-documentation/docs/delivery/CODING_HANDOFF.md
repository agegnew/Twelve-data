# Coding handoff

## Intended outcome

Implement Trace as a single coherent market-investigation workspace using the contracts and staged plan in this archive. The first demonstrable path is live/history chart → one exact SMA-cross query → evidence → snapshot-bound agent read → isolated next-close scenario.

## Read order

1. [README](../../README.md), [Product requirements](../product/PRODUCT_REQUIREMENTS.md), [Stack](../../STACK.md).
2. [Architecture](../../ARCHITECTURE.md), [Domain model](../architecture/DOMAIN_MODEL.md), [State/concurrency](../architecture/STATE_AND_CONCURRENCY.md).
3. [OpenAPI](../../specs/openapi.yaml), [WebSocket schema](../../specs/websocket.schema.json), [SQL schema](../../specs/schema.sql).
4. [Implementation plan](../../IMPLEMENTATION_PLAN.md), then the feature documents for the current milestone.
5. [UI/UX](../frontend/UI_UX.md), [AI/tools](../backend/AI_AND_AGENT_TOOLS.md), and [Test plan](../engineering/TEST_PLAN.md).

## First implementation assignment

After applicable event/preparation rules permit code work, create the npm workspace and deploy an empty shell. Implement one provider adapter against the actual schema or a clearly labelled synthetic fixture during allowed preparation. Capture a real series identity, normalize history, prove incremental updates and preserve the viewport. The first gate is visible and inspectable chart behavior, not the presence of every folder.

Do not invent credentials, hosting URLs, a specific model entitlement, a feed payload, exact version compatibility or test results. Use [Open questions](OPEN_QUESTIONS.md) for external inputs and record evidence when they resolve. The final task overrides assumptions in this pack.

## Implementation boundaries

Keep shared calculations pure and reusable. Keep snapshots immutable. Keep scenarios separate from observations. Treat quality states and missing input as domain behavior. Bind model/tool requests to a server-owned session and snapshot. Keep ordinary controls usable if AI interpretation is unavailable.

Use the canonical feature IDs and `expectedViewRevision`. Update the contract, related docs and fixture examples together when a field changes. Broaden scope only after the current gate passes, using the actual remaining build time.

## Report progress concretely

For each completed slice, report what behavior now works, where it is deployed if applicable, what acceptance evidence was collected, and any remaining limits. Keep planned, implemented and verified states distinct. A mock response must stay labelled mock; a schema validation is not a live integration test.
