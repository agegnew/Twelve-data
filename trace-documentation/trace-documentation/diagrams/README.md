# Editable architecture and workflow diagrams

The Markdown documents are the explanatory source. These `.mmd` files contain identical Mermaid blocks for editing or rendering with a compatible Mermaid viewer. They are text diagrams, not screenshots. Final visual layout has not been render-tested in this documentation pass.

| Diagram file | Subject | Source document |
|---|---|---|
| [01-architecture.mmd](01-architecture.mmd) | 2. Runtime topology | [ARCHITECTURE.md](../ARCHITECTURE.md) |
| [02-architecture.mmd](02-architecture.mmd) | 4. Core request path | [ARCHITECTURE.md](../ARCHITECTURE.md) |
| [03-state-and-concurrency.mmd](03-state-and-concurrency.mmd) | 7. Data mode transitions | [docs/architecture/STATE_AND_CONCURRENCY.md](../docs/architecture/STATE_AND_CONCURRENCY.md) |
| [04-ai-and-agent-tools.mmd](04-ai-and-agent-tools.mmd) | Required built-in agent consumer | [docs/backend/AI_AND_AGENT_TOOLS.md](../docs/backend/AI_AND_AGENT_TOOLS.md) |
| [05-components-and-state.mmd](05-components-and-state.mmd) | State stores | [docs/frontend/COMPONENTS_AND_STATE.md](../docs/frontend/COMPONENTS_AND_STATE.md) |
| [06-ui-ux.mmd](06-ui-ux.mmd) | Selection and gesture model | [docs/frontend/UI_UX.md](../docs/frontend/UI_UX.md) |
| [07-user-flows.mmd](07-user-flows.mmd) | 1. First investigation | [docs/frontend/USER_FLOWS.md](../docs/frontend/USER_FLOWS.md) |
| [08-user-flows.mmd](08-user-flows.mmd) | 3. Agent handoff and stale-response recovery | [docs/frontend/USER_FLOWS.md](../docs/frontend/USER_FLOWS.md) |

When changing a diagram, update both the embedded block and its standalone copy. Keep the explanation in the source document; arrows alone do not define authorization, persistence or timing guarantees. See the [validation report](../docs/references/VALIDATION_REPORT.md).
