# Test plan and acceptance evidence

**Status:** the Vitest suite now exists (`packages/engine/test`, `apps/api/test`, and tests beside `apps/web/src` code); the runs observed on 12 December 2026 are recorded in the [validation report](../references/VALIDATION_REPORT.md#application-test-runs-observed-12-december-2026). The cases below are not individually marked passed, and browser checks so far were manual (no Playwright suite). Parsing documentation or schemas verifies the specification files, not a working service, browser or live feed.

## 1. Test layers

1. **Engine unit tests:** small independently calculated inputs, explicit precision and boundary semantics.
2. **Contract/service tests:** ownership, snapshot identity, revision conflicts, bounds and deterministic responses.
3. **Provider adapter tests:** captured/redacted payload shapes or synthetic equivalents, merge/reconnect/coverage behavior.
4. **Browser acceptance:** a few complete journeys through real components and the deployed origin.
5. **Live integration smoke:** actual authorized feed, actual model tool call, actual proxy and restart behavior.

Use Vitest for engine/service checks and Playwright for the essential browser journeys. A fixture-backed browser run must be labelled accordingly. Keep all synthetic input clearly distinguishable from real market evidence.

## 2. Independent arithmetic fixtures

These examples are small enough to verify by hand. Store them as fixtures when implementing tests; decimal strings on the wire should remain decimal inputs in the evaluator.

| Fixture | Input | Independent expected result |
|---|---|---|
| Return over five intervals | Closes `100,103,98,102,104,110` | Six closes; `100 × (110/100 − 1) = 10%` |
| Strict downward threshold | Closes `100,97`; down magnitude `3` | Return is exactly `−3%`; strict `R < −3` is false |
| SMA3 upward crossing | Closes `3,2,1,4` | Previous close 1 ≤ previous SMA 2; current close 4 > current SMA `7/3`; match |
| SMA20 next-close boundary | Prior closes: `120`, then nineteen `100`s | Previous SMA 101; last-19 sum 1900; boundary 100 |
| Scenario equality | Same prior data; assumed close `100` | Next SMA 100; strictly above is false; no upward crossing |
| Scenario above boundary | Same prior data; assumed close `100.01` | Next SMA `100.0005`; above and new upward crossing are true |
| Prior-high breakout | Previous highs `102,103,101`; current close 104, high 110 | Reference max 103; 104 > 103, so match; current high excluded |
| Normalized comparison | Anchor close 100; following closes 105,95 | Relative returns `0%, +5%, −5%` |
| Received extrema | Within one bucket: `100,105,98,102` | Local O/H/L/C `100/105/98/102`, even if only two frames render |

For repeated decimals, compare the configured decimal result/rounding policy and logical predicate; do not make rounded display text the oracle. Add zero/nonpositive-baseline cases with explicit unavailable outcomes.

## 3. Acceptance catalogue

| ID | Failure tested | Expected outcome |
|---|---|---|
| TC-001 | Return lookback off by one | `k` intervals use `k+1` closes and correct endpoints |
| TC-002 | SMA warm-up missing | Crossover needs both averages; insufficient history is explicit |
| TC-003 | Exact equality / decimal rounding | Strict predicates agree with independent decimal arithmetic |
| TC-004 | Zero or unsupported nonpositive denominator | Unavailable result; no Infinity, NaN or false match |
| TC-005 | Breakout uses current high | Reference window excludes the current candle |
| TC-006 | Empty universal claim / unknown observations | No eligible evidence or insufficient evidence, never vacuous support |
| TC-007 | Descending/duplicate history and ambiguous timestamps | Adapter applies defined normalization or rejects ambiguity |
| TC-008 | Intermediate ticks omitted before paint | Received extrema survive aggregation and paint coalescing |
| TC-009 | Disconnect, late observation, sequence gap | Visible degraded state, bounded recovery, overlap resync without hidden duplication |
| TC-010 | Provider correction after capture | Original snapshot/evidence unchanged; new revision separately visible |
| TC-011 | User changes symbol/rule during async work | Old reply remains attached to its original context |
| TC-012 | Two sessions reference each other's IDs | Reads and mutations rejected; no shared global current chart |
| TC-013 | Stale expected view revision | Conflict response; no partial workspace mutation |
| TC-014 | Pinned share followed by private edits | Recipient sees only authorized immutable version and references |
| TC-015 | Scenario equality, prior-state crossing, insufficient bars | Above-SMA and new-crossing states calculated separately |
| TC-016 | Scenario mutates observed data | Under a fixed fixture, canonical observed bars and the base snapshot remain unchanged; ignore request-envelope timestamps/IDs |
| TC-017 | Replay cutoff inside a candle | Completed data eligibility uses bar end; tools/indicators share cutoff |
| TC-018 | Comparison gap or unfinished episode | Zero anchor and original references preserved; path stops at available cutoff |
| TC-019 | Sensitivity changes endpoints / invalid small lookbacks | Fixed endpoint, bounded unique axes, unknown cells distinct |
| TC-020 | Briefing rule edit leaves old numbers | Fact-bound text recomputes; optional interpretation invalidated |
| TC-021 | Wrong Origin, expired authority, oversized payload | Transport/input checks reject safely; bounded logs/queues |
| TC-022 | Model unavailable or invalid plan | Presets/evidence remain usable; malformed plan has no effects |
| TC-023 | Keyboard/touch cannot reach advanced action | Visible route and non-drag alternative complete the journey |
| TC-024 | Restored/deployed process loses captured state | Supported backup/restart retains tested artifacts and scopes |
| TC-025 | Actual agent consumer never invokes a tool | Gate remains incomplete until a real bound read/evaluate call succeeds |
| TC-026 | UI/API calculate the same snapshot differently | Same snapshot, engine version, policy and operands produce equivalent facts |

## 4. Core end-to-end journeys

**Journey A — investigation:** load a real or explicitly fixture-backed series, pan left, run the SMA preset, inspect a result, select an operand, return to latest. Assert that live updates never steal the historical viewport.

**Journey B — agent context:** capture a selection, ask a supported question, observe a real tool request, inspect its evidence, then change selection before a second response completes. Assert that only the acknowledged snapshot is used.

**Journey C — next-close experiment:** open an explicit baseline, enter equality and a value above the boundary, inspect separate above/crossing states, exit the scenario. Compare actual bars before and after.

**Journey D — degraded source:** interrupt the feed, preserve the current chart with source age/transport state, restore it, and verify rebase/overlap recovery. Repeat with a rate-limit response using a controlled adapter fixture rather than deliberately exhausting paid credits.

## 5. Evidence to record

For each executed check, record test ID, commit, environment, dataset identity, expected/actual result, and a short reproduction if it fails. Distinguish unit, fixture integration, deployed and live-source evidence. Do not mark an entire feature complete from one happy-path screenshot.

The seven-hour minimum covers the implemented core's meaningful checks, with particular attention to TC-001/002/003, TC-008–013, TC-015/016, TC-021/022/023, and TC-025/026. Tests for deferred features remain pending until their feature is built. Broaden testing only to resolve a concrete risk or a required gate; protect the submission buffer.

## 6. Useful invariants

Adding a later observation cannot mutate an old immutable snapshot. Moving a viewport cannot change a query's explicit scope. An unknown input cannot become a false predicate. Raising a strict return threshold cannot create extra matches for the same fixed return values. Identical inputs and engine version must produce the same deterministic facts, although model prose may vary. These invariants provide stronger protection than tests that simply duplicate implementation formulas.
