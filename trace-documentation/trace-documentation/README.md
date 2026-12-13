# Trace

## Market investigations people and agents can inspect together

Trace is a full-stack charting workspace for the Twelve Data hackathon. A user finds a market event, follows its evidence, tests a stated assumption, and asks an agent about the same captured data. Every calculated claim retains its source, scope, and inputs.

**Package version:** documentation 1.1 · **Prepared:** 11 December 2026 · **Updated from the code:** 12 December 2026 · **Status:** design, contracts and build plan for an application that now exists beside this pack (`apps/`, `packages/`).

## Implementation status (12 December 2026)

| | |
|---|---|
| **Implemented** | F01 live chart (curated Twelve Data symbols and intervals, synthetic DEMO/USD, SMA/EMA/RSI/Bollinger), F02 three rule families, F03 evidence plus observed outcomes, F04 snapshots, share links and the bring-your-own-key agent (Gemini, Anthropic, OpenAI) with a number firewall, F09 next-close scenario, and the read-only public agent API and MCP endpoint (part of F15). |
| **Verified** | Vitest: engine and API pass (226 tests); in the whole-repository run one web chart test timed out under parallel load and passes alone (details in the [validation report](docs/references/VALIDATION_REPORT.md)). The app was exercised in a browser on the synthetic fixture and on the Twelve Data demo key. |
| **Not verified** | A turn against a real AI provider (no key was available; tests use a scripted provider). The Twelve Data price WebSocket (the demo key is refused, so the server polls REST). MCP with a real agent host. |
| **Planned** | F05–F08, F10–F14, F16, the embedded F15 chart view, language interpretation and view proposals. These answer 422 `FEATURE_NOT_ENABLED`. |

The contracts in [specs](specs/README.md) mark each HTTP operation implemented or planned. Known differences between code and contract are listed in the [validation report](docs/references/VALIDATION_REPORT.md#known-code-and-contract-differences).

## Start here

1. Read [Product requirements](docs/product/PRODUCT_REQUIREMENTS.md) to understand the target and the boundary between organizer requirements and our design.
2. Read [Architecture](ARCHITECTURE.md) and [Stack](STACK.md) for the implementation decisions.
3. Read [Features](FEATURES.md) and [UI/UX](docs/frontend/UI_UX.md) to understand the connected user journey.
4. Follow [Implementation plan](IMPLEMENTATION_PLAN.md), beginning with the feed and chart foundation.
5. Use [API](docs/backend/API.md), [domain model](docs/architecture/DOMAIN_MODEL.md), and the [OpenAPI contract](specs/openapi.yaml) while implementing.
6. Use [Test plan](docs/engineering/TEST_PLAN.md), [Deployment](docs/engineering/DEPLOYMENT.md), and [Submission checklist](docs/delivery/SUBMISSION_CHECKLIST.md) before demonstrating the result.

## Product promise

**Find → inspect → test an assumption → verify through an agent.**

The live chart remains the central surface. Results, comparisons, scenarios, and briefings appear as the investigation develops. Ordinary controls and a visible tool browser make every advanced feature discoverable without knowing a prompt.

The competition slice is F01–F04—chart, one search rule, evidence, snapshots/agent access—with F09, the hypothetical next-close experiment, added only after the core works. The full catalogue preserves all sixteen ideas as staged product work. See [scope and dependencies](FEATURES.md).

## Technology decisions

| Area | Selected direction |
|---|---|
| Browser | React, Vite, TypeScript, Lightweight Charts 5.x |
| UI | Tailwind CSS, selected Radix primitives, Zustand |
| Calculations | Shared pure TypeScript engine, decimal.js, browser worker |
| Server | Node 24 LTS, Fastify 5, Zod 4, REST and browser WebSocket |
| Persistence | SQLite via better-sqlite3, local persistent disk, one server instance |
| AI | Bring-your-own key for Gemini, Anthropic or OpenAI behind one provider-neutral server adapter; optional operator keys |
| Agent access | Snapshot-bound agent turns; public read-only chart API, `/llms.txt` and a read-only MCP endpoint |
| Hosting | One persistent Docker service behind HTTPS |

Read [Stack](STACK.md) for tradeoffs and [Setup](docs/engineering/SETUP.md) for the development workflow, commands and environment variables. The supplied event feed must still pass preflight.

## Document map

| Topic | Documents |
|---|---|
| Product and scope | [Requirements](docs/product/PRODUCT_REQUIREMENTS.md), [feature catalogue](FEATURES.md), [open questions](docs/delivery/OPEN_QUESTIONS.md) |
| Architecture | [Overview](ARCHITECTURE.md), [data pipeline](docs/architecture/DATA_PIPELINE.md), [domain model](docs/architecture/DOMAIN_MODEL.md), [state/concurrency](docs/architecture/STATE_AND_CONCURRENCY.md), [decisions](docs/architecture/DECISIONS.md) |
| Backend | [API](docs/backend/API.md), [stream protocol](docs/backend/WEBSOCKET_PROTOCOL.md), [database](docs/backend/DATABASE.md), [AI/tools](docs/backend/AI_AND_AGENT_TOOLS.md) |
| Frontend | [UI/UX](docs/frontend/UI_UX.md), [user flows](docs/frontend/USER_FLOWS.md), [components/state](docs/frontend/COMPONENTS_AND_STATE.md), [accessibility](docs/frontend/ACCESSIBILITY.md) |
| Engineering | [Setup](docs/engineering/SETUP.md), [coding guide](docs/engineering/CODING_GUIDE.md), [security](docs/engineering/SECURITY.md), [tests](docs/engineering/TEST_PLAN.md), [performance](docs/engineering/PERFORMANCE.md), [deployment](docs/engineering/DEPLOYMENT.md), [troubleshooting](docs/engineering/TROUBLESHOOTING.md), [attribution](docs/engineering/LICENSING_AND_ATTRIBUTION.md) |
| Delivery | [Build plan](IMPLEMENTATION_PLAN.md), [backlog](docs/delivery/BACKLOG.md), [task CSV](docs/delivery/tasks.csv), [coding handoff](docs/delivery/CODING_HANDOFF.md), [demo](docs/delivery/DEMO_SCRIPT.md), [submission](docs/delivery/SUBMISSION_CHECKLIST.md) |
| Contracts | [OpenAPI](specs/openapi.yaml), [WebSocket JSON Schema](specs/websocket.schema.json), [SQL schema](specs/schema.sql), [example index](examples/README.md), [environment template](.env.example) |
| References | [Sources](docs/references/SOURCES.md), [glossary](docs/references/GLOSSARY.md), [diagram index](diagrams/README.md), [documentation validation](docs/references/VALIDATION_REPORT.md) |

## Architectural invariants

- **One engine:** the server's accepted facts and browser previews share calculation definitions.
- **Frozen evidence:** a snapshot never points to mutable live values.
- **Separate revisions:** market updates, user edits, and asynchronous requests have different identities.
- **Explicit uncertainty:** missing inputs and partial observation coverage remain visible.
- **Separate scenarios:** hypothetical inputs cannot enter observed OHLC.
- **One replay cutoff:** chart, indicators, comparisons, and tools receive the same eligible data.
- **Session ownership:** one person's investigation is not another person's global chart state.
- **Bounded AI:** models request known operations; the service owns arithmetic, authorization, and validation.

## Event preparation

The official full-stack brief describes an individual, seven-hour challenge with a live chart and agent-readable API. AI tools are allowed. The published schedule uses Dubai time: task/feed at 12:12, freeze at 19:12, demos at 19:45 on Sunday 13 December. Final released requirements take precedence over this plan. [Official event](https://luma.com/5zttjw0j) · [Organizer page](https://twelvedata.com/hackathon).

Permission to use AI does not answer whether prewritten competition code is allowed. Track the unresolved preparation rule in [Open questions](docs/delivery/OPEN_QUESTIONS.md). No document in this pack claims that permission has been granted.

## Working with the pack

Extract the ZIP and open this README. All internal links are relative. Mermaid diagrams are embedded in the Markdown, with editable `.mmd` copies in [diagrams](diagrams/README.md). The JSON/YAML/SQL files are the contracts, updated from the code; keep them consistent with it.

The `.env.example` file contains placeholders only. The application's `package.json`, lockfile and Dockerfile are in the repository root, outside this documentation folder. [Setup](docs/engineering/SETUP.md) lists the working commands.

The [validation report](docs/references/VALIDATION_REPORT.md) records the checks performed on these documents and specifications. Host compatibility, live-feed behavior, a real AI provider turn and measured performance remain open gates.

## Change policy

Keep the canonical field names in the contracts, source decisions in [Architecture decisions](docs/architecture/DECISIONS.md), and acceptance criteria in feature/test documents synchronized. A documented requirement should have an implementation task and a verification method. Use [Coding guide](docs/engineering/CODING_GUIDE.md) when making a change.

Project licensing has not been selected. Preserve dependency notices and supplied-feed conditions; see [Licensing and attribution](docs/engineering/LICENSING_AND_ATTRIBUTION.md). This archive assigns no license to future code.
