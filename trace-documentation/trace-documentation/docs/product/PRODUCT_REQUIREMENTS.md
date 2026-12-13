# Product requirements

**Status:** proposed product requirements, 11 December 2026. Official event requirements and our implementation choices are distinguished below.

## Problem and intended user

A developer, analyst, or technically curious market observer can see a chart but still struggle to express an exact question, inspect why an event matched, or give an agent the same context. Trace makes the investigation explicit: a named range, a measurable condition, traceable inputs, and a captured data version.

The first user is an individual exploring a chart. The first agent consumer reads the same saved context through a scoped service. Collaboration, portfolio execution, order placement and investment advice are outside this product scope.

## Organizer requirements versus design choices

| Category | Requirement or decision | Evidence/status |
|---|---|---|
| Event | Individual participation, seven-hour build, any stack/AI tools | Organizer pages, rechecked 11 December |
| Human experience | Live candles, smooth navigation/history and indicators | Official full-stack brief |
| Agent experience | Same charts and their meaning accessible through an API | Official full-stack brief |
| Submission | Running production result demonstrated at the announced time | Organizer pages |
| Product choice | Visual rule search and evidence inspector | Our proposed differentiation |
| Product choice | Immutable snapshots, shared engine, next-close experiment | Our architecture and signature interaction |
| Product choice | SQLite, React/Fastify, model adapter | Our stack decisions |
| Unresolved | Exact feed, mandatory client/protocol, preparation-code rules | Confirm from final task/organizer guidance |

Sources: [Official full-stack event](https://luma.com/5zttjw0j) and [organizer hackathon page](https://twelvedata.com/hackathon). No numerical scoring weights are assumed.

## Product objectives

- Make one useful investigation possible through visible ordinary controls.
- Make each numerical finding inspectable through operands and source bars.
- Let an agent consume the same named facts and quality constraints.
- Keep navigation responsive during market updates.
- Expose unknowns and hypothetical inputs where they affect interpretation.
- Preserve a narrow, demonstrable competition slice while supporting the complete feature roadmap.

## Functional requirements

| ID | Requirement | Main features | Verification |
|---|---|---|---|
| FR-01 | Display and navigate an allowed live/history series with one indicator | F01 | Pan/backfill/update/reconnect journey |
| FR-02 | Evaluate a measurable rule over a disclosed scope | F02 | Independent arithmetic + result navigation |
| FR-03 | Link every calculated finding to exact inputs | F03 | Operand → bar inspection |
| FR-04 | Capture context and serve matching facts to a real agent consumer | F04 | Tool invocation + snapshot parity |
| FR-05 | Evaluate next-close assumptions without modifying observations | F09 | Boundary cases + isolation |
| FR-06 | Compare observed events with explicit anchor and normalization | F12 | Zero anchor, original timestamps, gap/cutoff checks |
| FR-07 | Provide additional interpretation/exploration through existing facts | F05–F08, F10–F11, F13–F16 | Per-feature acceptance specifications |
| FR-08 | Keep users' investigations and share authorities separate | F04/F13/F15 | Session and read-only tests |
| FR-09 | Provide discoverable keyboard/touch paths and meaningful recovery | All UI | Accessibility and usability checks |

## Quality requirements

Numerical definitions are explicit. Indicators declare warm-up and provisional-input rules. Missing required inputs yield an insufficient/unavailable state. Data corrections preserve old snapshots. Asynchronous work cannot overwrite changed intent. Performance is evaluated on a disclosed device, dataset and update rate. Proposed targets live in [Performance](../engineering/PERFORMANCE.md); they are not measured achievements.

## Scope boundaries

**Competition target:** F01, one F02 SMA-cross rule, F03, F04, then F09 if the gate passes. Required final-task behavior takes priority over this allocation. A polished baseline still needs real history, meaningful agent access and production deployment.

**Next product expansion:** return/breakout rules, F12 comparison, F05 claim check, F11 sensitivity, F13/F14 board and briefing, F16 information-limit explanation.

**Conditional/later:** F06 finer-data microscope, F07 historical diff, F08 replay, F10 bounded example fitting, F15 embedded client. Their dependencies are documented individually, and none is automatically promised inside the seven-hour budget.

**Not a feature in this version:** trading/order execution, buy/sell recommendations, a general financial-causality engine, predictive accuracy claims, unlimited generated dashboards, broad collaboration/accounts, exchange-complete tick reconstruction from OHLC, or universal MCP-host compatibility.

## User success scenarios

1. A new user chooses a preset, finds a crossing, and inspects the current and preceding close/SMA relationship without a tutorial.
2. The user changes a hypothetical next close and sees above/below-SMA state change while actual candles stay untouched.
3. An agent invokes a scoped tool and returns evidence from the same snapshot; a later chart change does not move that old evidence onto a new instrument.
4. A network interruption leaves the chart visible with an honest state and recovers through reconciliation.

## Release acceptance

A feature is complete only when its data, engine, UI, API if applicable, failure recovery, and acceptance checks work together on the deployed build. “UI visible,” “model said something,” and “API returned JSON” are useful intermediate evidence, not end-to-end completion.

Map implementation tasks to [Backlog](../delivery/BACKLOG.md), and record any scope change in [Decisions](../architecture/DECISIONS.md) plus the relevant feature/test documents.
