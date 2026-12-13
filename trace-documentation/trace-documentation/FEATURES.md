# Feature catalogue

**Status:** F01–F04 and F09 are implemented; F15 is partly implemented (read-only MCP tools, no embedded chart view); every other feature is planned. Implemented is not verified: no real AI provider turn, Twelve Data price WebSocket or MCP host has been verified. See each feature's status line. **Updated:** 12 December 2026.

The product journey is **find → inspect → test → compare → explain/share**. Each feature uses the shared engine, explicit source/quality information, and snapshot identity where analysis must be reproducible. See [architecture](ARCHITECTURE.md), [UX](docs/frontend/UI_UX.md), and the [implementation plan](IMPLEMENTATION_PLAN.md).

## Scope and feature index

| ID | Feature specification | Visible entry | Delivery tier | Principal dependencies |
|---|---|---|---|---|
| F01 | [Live chart, history, indicators](docs/features/F01_LIVE_CHART.md) | Main workspace | Essential (implemented) | Actual provider capabilities |
| F02 | [Visual query](docs/features/F02_VISUAL_QUERY.md) | Question field / Find | Essential for one rule (three families implemented) | F01, normalized series, pure evaluator |
| F03 | [Evidence Lens](docs/features/F03_EVIDENCE_LENS.md) | Result / Inspect selection | Essential (implemented) | F02 facts and bar references |
| F04 | [Snapshots and agent parity](docs/features/F04_SNAPSHOTS_AND_AGENT_PARITY.md) | Pin view / Ask about this view | Essential (implemented; real provider turn not verified) | F01–F03, scoped services |
| F05 | [Claim debugger](docs/features/F05_CLAIM_DEBUGGER.md) | Test → Check a statement | Next | F02–F04 |
| F06 | [Market microscope](docs/features/F06_MARKET_MICROSCOPE.md) | Candle → Look inside | Later | F01/F03, finer data or actual observations |
| F07 | [Temporal diff](docs/features/F07_TEMPORAL_DIFF.md) | Pin view → What changed? | Next | F04, retained snapshots |
| F08 | [Replay](docs/features/F08_REPLAY.md) | Replay from here | Later | F04, cutoff-aware services |
| F09 | [Next-close scenario](docs/features/F09_NEXT_CLOSE_SCENARIO.md) | Test the next close | Preferred signature (implemented) | SMA calculation, F03/F04 |
| F10 | [Teach by example](docs/features/F10_TEACH_BY_EXAMPLE.md) | Find → Teach by example | Experimental | F02 return evaluator, F03/F04, selection |
| F11 | [Sensitivity map](docs/features/F11_SENSITIVITY_MAP.md) | Result → Try nearby settings | Next | F02 percentage-return family, F03/F04 |
| F12 | [Compare moments](docs/features/F12_COMPARE_MOMENTS.md) | Add to compare | First large expansion / alternate signature | F02–F04 |
| F13 | [Investigation board](docs/features/F13_INVESTIGATION_BOARD.md) | Build investigation | Later | F04, allowed view components |
| F14 | [Living briefing](docs/features/F14_LIVING_BRIEFING.md) | Create briefing | Later | F13, facts; F09/F12 or source scene fallback |
| F15 | [External MCP chart](docs/features/F15_MCP_CHART.md) | Use with an agent | Conditional showcase (read-only MCP tools implemented; embedded view planned) | F04/F13, one verified host |
| F16 | [OHLC information limits](docs/features/F16_OHLC_LIMITS.md) | Candle → What is known? | Small extension | F03 |

## Competition commitment

The proposed seven-hour target is F01, one complete SMA-crossing path in F02, F03, and a real API-consuming agent in F04. Add F09 only after those work. F12 can replace F09 as the signature; it does not automatically join it. The final released task can change mandatory scope.

The larger catalogue remains documented so early structures support it. A planned button must not appear as a working feature. Hide unimplemented features in a submission, or put them in a clearly separate roadmap rather than dead controls.

## Common definition of done

A feature is complete only when its normal path and declared failure cases work, every number uses a named data/assumption context, keyboard and non-drag pointer access exist, appropriate ownership/revision checks apply, and its acceptance checks have evidence. The [test plan](docs/engineering/TEST_PLAN.md) is the verification authority; the status lines above record implementation, not completion of every acceptance check.

Every analytical output distinguishes a known negative result from insufficient or unavailable evidence. Every editable proposal uses preview/apply/undo where it changes the investigation. An agent receives the same data scope and quality meaning as a person.

## Marginal effort and boundaries

Feature-spec estimates are planning ranges **after their stated foundations exist**. They exclude integration surprises and production hardening. They must not be added together and described as seven hours. Large late features—microscope, replay, example fitting, embedded client—need independent milestones and their own capability gates.

## Related decisions

- [UI/UX structure](docs/frontend/UI_UX.md)
- [User journeys and recovery](docs/frontend/USER_FLOWS.md)
- [Frontend component/state model](docs/frontend/COMPONENTS_AND_STATE.md)
- [Accessibility acceptance](docs/frontend/ACCESSIBILITY.md)
- [Backlog](docs/delivery/BACKLOG.md)

