# Implementation plan

**Status:** planned · **Documentation version:** 1.0 · **Date:** 11 December 2026

This plan turns the [architecture](ARCHITECTURE.md) and [feature catalogue](FEATURES.md) into build gates. As of 12 December 2026 an application implementing F01–F04 and F09 exists beside this pack; see the [README status](README.md#implementation-status-12-december-2026). Feature completion must be recorded only after implementation and verification.

## 1. The competition commitment

The initial entry is **F01 live chart + F02 one SMA-crossing rule + F03 evidence + F04 snapshot-bound agent access**. Add **F09 next-close testing** only after the core gate passes. Keep required challenge capabilities ahead of optional features.

The [official full-stack event page](https://luma.com/5zttjw0j) publishes a 12:12 task/feed release and 19:12 freeze on Sunday 13 December 2026, Dubai time, followed by demos at 19:45. The final task may change concrete requirements. AI-tool allowance does not itself establish permission to bring prewritten submission code; record the organizer's actual instruction before treating preparation as competition implementation.

## 2. Kickoff decisions

During the first 25 minutes, record these answers in [Open questions](docs/delivery/OPEN_QUESTIONS.md):

1. What exact schema, timestamp units, identifiers, and error messages does the supplied feed use?
2. Is historical OHLC available, and how much history/which intervals are permitted?
3. Are streaming values prices, quotes, or authoritative candles? What source/basis connects them to history?
4. Which instruments must work, and which will be active during the demonstration?
5. Is a specific agent protocol/client required, or may the built-in tool-consuming panel demonstrate the API?
6. What code, hosting, dependencies, assets, and submission artifacts are permitted or required?

Deploy an empty shell early. A local chart should not be the first evidence that the deployment path works.

## 3. Exact seven-hour budget

All times below are **Asia/Dubai**. Allocations are estimates, not measured implementation times.

| Time | Minutes | Work and exit condition |
|---|---:|---|
| 12:12–12:37 | 25 | Resolve kickoff constraints, inspect data, choose mandatory scope, deploy shell |
| 12:37–14:17 | 100 | F01: history, live adapter, one indicator, backfill/navigation, data states, reconnect |
| 14:17–15:27 | 70 | F02/F03: one predicate, result navigation, independent arithmetic fixture, evidence |
| 15:27–16:17 | 50 | F04: capture, session scope, API, one real agent tool invocation and follow-up |
| 16:17–17:17 | 60 | F09: numeric assumption control, boundary, isolated scenario result; drag handle only if ready |
| 17:17–17:47 | 30 | Tool discovery, useful empty/error states, keyboard/touch access, visual refinement |
| 17:47–18:27 | 40 | Core acceptance checks, deployed recovery, numerical boundaries, demo rehearsal |
| 18:27–19:12 | 45 | Protected repair/submission buffer, actual README status, final commit and freeze |
| **Total** | **420** | **One coherent investigation flow** |

## 4. Milestone gates

### M0 — scaffold and contract

Create the proposed workspace layout, implement environment validation, choose a tested dependency lockfile, and bring up process/readiness endpoints. Define the provider capability map before pretending every feature has data. Gate: an empty deployed app can establish a session and report initialization status.

### M1 — real chart and data

Implement provider normalization, bounded stream buffering, historical overlap merge, one indicator, browser deltas, historical navigation, and source/quality labels. Gate: a real series stays usable while the user pans and the connection recovers. Unknown coverage remains visible.

### M2 — exact finding

Implement SMA and crossover math in `packages/engine`, then the worker/server adapters, scope controls, result IDs, and inspector. Gate: the user finds a supported event and can inspect both the previous and current calculation inputs. Passing browser/API parity alone is insufficient; an independently calculated fixture must agree.

### M3 — captured context and real agent

Implement immutable snapshot capture and ownership, then read/evaluate routes. Connect the selected model adapter to bounded tools. Gate: the model actually requests a permitted tool, receives the snapshot-bound result, and answers with evidence references. Switching the visible chart while that request is pending cannot redirect the old response to the new chart.

### M4 — one signature experiment

Implement a separate F09 scenario rooted in an explicit completed-bar snapshot. Evaluate **next close above/below SMA**, with **new crossing** as a separate state. Gate: moving the assumption changes the condition across its mathematical boundary and leaves all observed bars unchanged.

### M5 — delivery

Run the applicable [test plan](docs/engineering/TEST_PLAN.md), make the final URL usable, and rehearse the [demo](docs/delivery/DEMO_SCRIPT.md). Update the [submission checklist](docs/delivery/SUBMISSION_CHECKLIST.md) from observed results. Feature flags hide unfinished functionality rather than displaying dead controls.

## 5. Cut decisions

| Gate failure | Required decision |
|---|---|
| Real feed/history unreliable at 14:17 | Cancel signature expansion; finish required data behavior |
| Engine/evidence incomplete at 15:27 | Keep one rule and deterministic text; spend integration time on correctness |
| Chart → finding → evidence → real agent incomplete at 16:17 | Reassign the entire scenario block to the core flow |
| Numeric scenario works but dragging is unstable | Ship number input and step controls |
| External MCP host setup fails | Keep the ordinary API/built-in agent unless the final brief mandates that host |
| Model provider fails | Presets and evidence remain usable; agent acceptance stays incomplete until a real consumer succeeds |
| 18:27 reached | Stop new feature families; repair, document, package and submit |

A supplied starter may save time. Reallocate that surplus only after it is demonstrated. Two-episode comparison is an alternative signature investment, with a modest window and no briefing editor; it is not an automatic addition to F09.

## 6. Full-product expansion order

| Milestone | Features | Dependency gate |
|---|---|---|
| E1: inspect more claims | F05, F16 | Existing facts/inspector; known and unknown inputs represented correctly |
| E2: compare observations | F12, F07 | Frozen snapshots, stable event/bar identity, explicit alignment/correction policy |
| E3: explain through editable views | F13, F14 | Known widget vocabulary; F09/F12 for scene 3 or a source/coverage fallback |
| E4: explore settings and examples | F11, F10 | F02 percentage-return family, bounded candidates, preview/apply/undo |
| E5: inspect time and detail | F08, F06 | Common cutoff, provider calendar/interval capabilities, recorded coverage where needed |
| E6: carry the workspace into an agent | F15 | Existing API/session semantics and one verified compatible host |

The full roadmap spans several focused work periods. Its thin-slice estimates assume shared foundations and exclude production hardening. Use the [backlog](docs/delivery/BACKLOG.md) to track dependency-complete tasks rather than beginning all branches at once.

## 7. Definition of a completed milestone

A milestone has working UI and service behavior, explicit loading/empty/error states, evidence for its meaningful acceptance checks, a usable deployed path where applicable, and documentation that matches the implementation. Record remaining limitations precisely. A screenshot, a passing schema parse, or a mock response does not establish completed application behavior.
