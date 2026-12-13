# Implementation backlog

The task statuses in this backlog and [tasks.csv](tasks.csv) are the 11 December plan and have not been updated task by task. Code for F01–F04 and F09 now exists, but several acceptance checks (for example B-010's observed real provider tool call) are not verified; see the [README status](../../README.md#implementation-status-12-december-2026). The owner role is the solo builder; responsibilities can be assisted by allowed AI tools. This is not a claim that several people may compete together. The final task controls required scope.

The [CSV](tasks.csv) carries dependency IDs, feature mapping, acceptance and status for importing into a task board. Competition values allocate the same 420 minutes as the build plan; they are not independent measured estimates. Expansion ranges assume named foundations and exclude broader production hardening.

## Competition allocation

| Task | Work | Features | Budget | Dependency |
|---|---|---|---:|---|
| B-001 | Inspect final task and deploy shell | F01,F04 | 25 min | — |
| B-002 | Normalize historical data and source identity | F01 | 35 min | B-001 |
| B-003 | Ingest stream with provisional bars and recovery | F01 | 35 min | B-002 |
| B-004 | Build chart navigation, history and one indicator | F01 | 30 min | B-002,B-003 |
| B-005 | Implement SMA-cross engine and independent fixtures | F02 | 25 min | B-002 |
| B-006 | Connect rule controls, markers and results | F02 | 25 min | B-004,B-005 |
| B-007 | Build evidence inspector and operand highlighting | F03 | 20 min | B-006 |
| B-008 | Capture immutable snapshot and policies | F04 | 15 min | B-002,B-005 |
| B-009 | Implement session-scoped evaluation service | F04 | 15 min | B-008 |
| B-010 | Connect real bounded agent read/evaluate loop | F04 | 20 min | B-007,B-009 |
| B-011 | Implement isolated next-close calculation | F09 | 25 min | B-005,B-008 |
| B-012 | Add scenario controls and matching API result | F09 | 35 min | B-007,B-009,B-011 |
| B-013 | Complete discovery, recovery and accessible path | F01,F02,F03,F04,F09 | 30 min | B-010 |
| B-014 | Verify critical deployed integration risks | F01,F02,F03,F04,F09 | 25 min | B-013 |
| B-015 | Rehearse coherent demo and known-limit explanation | F01,F02,F03,F04,F09 | 15 min | B-014 |
| B-016 | Protect submission and defect buffer | F01,F02,F03,F04 | 45 min | B-015 |

**Total: 420 minutes.** The conditional F09 block becomes core-repair time if chart → finding → evidence → actual agent access is not ready. Other tasks must not depend on a cancelled signature feature. A verified starter may free time, but do not spend that time before it exists.

## Expansion tasks

| Task | Work | Features | Additional scope | Dependency |
|---|---|---|---|---|
| B-017 | Add return and prior-high rule families | F02 | 60–120 min | B-005,B-006 |
| B-018 | Add bounded claim debugger | F05 | 45–90 min | B-007,B-008 |
| B-019 | Add fixed-endpoint sensitivity grid | F11 | 45–90 min | B-017,B-007,B-008 |
| B-020 | Compare two observed episodes | F12 | 60–120 min | B-006,B-007,B-008 |
| B-021 | Build one editable investigation layout | F13 | 60–120 min | B-020,B-010 |
| B-022 | Add three fact-bound briefing scenes | F14 | 45–90 min | B-021 |
| B-023 | Explain candle information limits | F16 | 30–60 min | B-007 |
| B-024 | Compare frozen revisions | F07 | 60–120 min | B-008,B-007 |
| B-025 | Implement common-cutoff historical replay | F08 | 120–240 min | B-008,B-009 |
| B-026 | Add explicit microscope resolution levels | F06 | 180–360 min | B-004,B-007 |
| B-027 | Fit bounded rules to labelled examples | F10 | 90–180 min | B-017,B-008 |
| B-028 | Verify and embed one MCP-compatible chart host | F15 | 120–240 min | B-009,B-010,B-021 |

B-022 uses F12 already required by B-021, or the defined source/quality fallback scene. F11 requires the return family in B-017. F15 remains blocked until a real compatible host and its authorization are proven.

## Acceptance and tracking

Update status only with evidence: a running vertical slice, selected test results and the relevant deployed behavior. A task can be split when a final requirement changes its size; preserve requirement/feature mapping and revise the plan rather than hiding uncompleted work.

For each completed task record commit, behavior, validation, limits and next dependency. Use [Test plan](../engineering/TEST_PLAN.md) and individual [feature specifications](../../FEATURES.md). No application task is marked complete by documentation validation.

## Sequencing rationale

The feed and source identity precede calculations. One trusted query precedes result exploration. Evidence and frozen context precede agent and scenario claims. Comparison precedes the richer board/briefing path. Replay and microscopy each require their own coverage/time semantics. This order avoids building visible controls before their facts exist.
