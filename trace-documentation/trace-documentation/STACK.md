# Stack and dependency strategy

**Status:** selected design direction; exact tested versions are to be locked during implementation. See [Architecture](ARCHITECTURE.md) and [decisions](docs/architecture/DECISIONS.md).

## Primary stack

| Layer | Choice | Responsibility | Constraint |
|---|---|---|---|
| Language | TypeScript | Domain, transport, browser and server logic | Strict mode; no duplicated Python arithmetic |
| Browser | React + Vite | Workspace shell and feature components | Client-rendered chart; no SSR requirement |
| Market display | Lightweight Charts 5.x | Candles, line indicators, viewport and primitives | Retain attribution; exact compatible minor/patch tested |
| Relative comparison | Small SVG component | At most three normalized episode paths | Real relative-bar axis, original timestamps retained |
| Styling | Tailwind CSS | Product tokens and responsive layout | Restrain one-off visual variants |
| Accessible primitives | Radix where needed | Dialog, popover, disclosure interaction | Native controls first; do not assume a library alone ensures accessibility |
| Workspace state | Zustand | Selection, controls, mode, panels, undo | Market tick buffer stays outside broad reactive state |
| Browser computation | Web Worker | Rule scans and sensitivity jobs | Job IDs, cancellation and revision checks |
| Server runtime | Node 24 LTS | Long-lived stream and services | Pin patch and container image after preflight |
| HTTP | Fastify 5 | Validation, serialization, logging, routes | Match plugin major compatibility |
| Contracts | Zod 4 | Runtime schemas and derived types | JSON-representable wire values; explicit schema target |
| Arithmetic | decimal.js | Exact-source decimal operations | Configure precision/rounding and record engine version |
| Storage | better-sqlite3 + SQLite WAL | Bounded saved snapshots and documents | Single host/process ownership; bounded sync operations |
| AI | `@google/genai`, `@anthropic-ai/sdk`, `openai` behind one provider-neutral seam | Actual bounded tool loop (bring-your-own key) | Person's sealed key or operator key; model chosen from the provider's live list (implemented 12 December 2026; no real provider turn verified yet) |
| Agent access | Hand-written MCP Streamable HTTP endpoint (no MCP SDK) + public chart API | Thin read-only adapter over the same services | Implemented; MCP Apps UI resource not built; no host verified |
| Tests | Vitest (Playwright planned) | Domain/contract fixtures and service/route tests; browser journeys checked manually so far | Tests must verify meaningful behavior |
| Packaging | npm workspaces | Shared engine/contracts and app builds | One lockfile; no monorepo orchestrator initially |
| Hosting | Docker + platform proxy or Caddy/Nginx | HTTPS, static app, REST and WS | Persistent process and local volume |

Node's release table, Vite's guide, Fastify's migration guidance and Lightweight Charts' docs support the baseline runtime/API choices. Review and pin actual versions in the deployed environment; the documentation version displayed online is not a tested dependency lockfile. [Node](https://nodejs.org/en/about/previous-releases) · [Vite](https://vite.dev/guide/) · [Fastify](https://fastify.dev/docs/latest/Guides/Migration-Guide-V5/) · [Charts](https://tradingview.github.io/lightweight-charts/docs).

## Why the shared TypeScript engine matters

The same predicate can run in a worker while the user adjusts a control and on the server when an agent requests evidence. HTTP, SQL, model SDKs, the DOM, and chart instances stay outside the engine package. Inputs are versioned arrays and explicit parameters; outputs are facts, evidence references and completeness states.

The server remains authoritative for accepted/saved facts. Local previews need to acknowledge the same snapshot, policy and engine version before being presented as shared evidence. Sharing a function eliminates one class of divergence; independent arithmetic fixtures still detect shared bugs.

## Dependency preflight

1. Select one supported Node24 patch and a Debian-based image; install the native SQLite driver in that exact image.
2. Create a minimal React/Vite/TS page and chart using the selected 5.x API.
3. Prove latest-bar update, old-bar correction, viewport preservation and disposal.
4. Prove Fastify route/WS plugin compatibility and schema serialization.
5. Prove decimal-string input survives API → engine → evidence without conversion through binary floating-point first.
6. Prove one actual model tool call with the configured SDK/model and bounded response.
7. Only if F15 is selected, prove the minimal MCP App inside the actual host.
8. Commit the lockfile and record exact package versions in the implementation's dependency inventory.

The archive intentionally does not invent future lockfile entries. Public technical sources were reviewed on 10 December 2026; implementation preflight is separate from that research. [Source catalogue](docs/references/SOURCES.md).

## Components deferred until justified

PostgreSQL and shared fan-out become appropriate if multiple server instances must own durable state. A dedicated ingestion service needs explicit leader/ownership behavior. Redis, Kafka, Kubernetes, a separate Python calculation service, vector search and RAG are not dependencies of the proposed competition slice. Add infrastructure when an actual requirement makes its purpose measurable.

An existing, proven Express scaffold is a reasonable implementation substitution if it reduces event risk, but update the decision record and route/schema setup consistently. Framework choice must not alter snapshot semantics or arithmetic contracts.

## Package boundaries

| Package | Allowed dependencies | Must not import |
|---|---|---|
| `contracts` | Zod and transport-only helpers | Application services, browser UI |
| `engine` | Contracts/types, decimal arithmetic | Network, database, model SDK, React |
| `web` | Contracts, engine worker entry, chart/UI packages | Server secrets, database modules |
| `api` | Contracts, engine, provider/storage adapters | Browser component implementation |
| `agent` | Shared service interfaces and protocol adapter | Independent market arithmetic |

See [Coding guide](docs/engineering/CODING_GUIDE.md) for how these boundaries are enforced during implementation.
