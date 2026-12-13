# Domain model and numerical semantics

**Status:** proposed. The machine-readable wire definitions are in [OpenAPI](../../specs/openapi.yaml).

## 1. Core objects

| Object | Identity and purpose |
|---|---|
| `SeriesIdentity` | Meaning-bearing provider/instrument/interval/source tuple; addressed by opaque `seriesKey` |
| `Bar` | Stable identity and opening time; OHLC decimal strings; known end or null; quality and origin |
| `Query` | Closed vocabulary of deterministic conditions with bounded parameters |
| `Snapshot` | Frozen bars, context, policy, source, cutoff, capture time, revision and engine version |
| `Evidence` | Formula, operands, result, input bar IDs, status and reasons bound to one snapshot |
| `Evaluation` | A bounded operation and its facts/results; distinct from free model prose |
| `Investigation` | Session-owned versioned workspace document |
| `Scenario` | A `next_close` evaluation containing assumptions, immutable baseline references, and results |
| `Proposal` | Suggested typed changes, which are not applied until accepted against a revision |
| `Briefing` | Versioned scenes referring to known views and fact IDs |
| `Share capability` | Expiring read authority over an immutable artifact version and its references |

## 2. Time and price types

`Bar.time` is either `{kind: "instant", timestamp: "...Z"}` for an absolute timestamp or `{kind: "session_date", date: "YYYY-MM-DD"}` for an exchange date. Never silently turn a date into a UTC-midnight instant. `endAt` is an ISO timestamp when the actual interval boundary is known, otherwise null.

Prices, computed financial values, and percentage thresholds use base-10 strings on the wire. Counts, periods, sequence numbers, and `viewRevision` are bounded integers. `dataRevision` is opaque and has no lexical/numeric ordering contract. Invalid/nonfinite input is rejected before evaluation.

Use decimal.js initialized from strings with an explicit precision/rounding policy, initially 40 significant digits subject to instrument validation. Convert to ordinary numbers only for chart coordinates. Display rounding never controls predicate truth. [decimal.js](https://github.com/MikeMcl/decimal.js).

## 3. Bar quality

Keep these fields independent:

- `phase`: `forming`, `interval_ended`, or `unknown`.
- `observedCoverage`: `partial`, `continuous_connection`, `gap`, or `unknown`.
- `reconciliation`: `pending` or `provider_reconciled`.
- `origin`: `provider_history` or `stream_aggregate`.
- `reasons`: stable explanatory codes.

Hypothetical data is represented in a `next_close` evaluation, never by setting a market bar's origin to hypothetical in an ordinary bars endpoint. Provider history need not pretend our collector was connected; local coverage can remain unknown while provider reconciliation is known.

## 4. Query vocabulary

| Kind | Fields | Meaning |
|---|---|---|
| `return` | `intervals`, `direction`, `thresholdPct` | Strict percentage change over k close-to-close intervals |
| `sma_cross` | `period`, `direction` | Previous/current close relationship to the SMA changes in the selected direction |
| `prior_high_break` | `lookback` | Current close exceeds the highest high of the preceding N bars |

`thresholdPct` is a nonnegative magnitude. Up means `R > threshold`; down means `R < -threshold`. Negative threshold text is rejected instead of silently interpreted a second time.

### Return

`R = 100 × (C[t] / C[t-k] − 1)` needs k+1 closes. Initial normalization requires a strictly positive baseline. A zero/nonpositive unsupported baseline produces unavailable with a reason, never Infinity/NaN. The lookback is a number of eligible bar intervals, not a promise about wall-clock duration.

### SMA crossing

`SMA[t] = sum(C[t-N+1..t]) / N`. Upward crossing requires `C[t-1] <= SMA[t-1]` and `C[t] > SMA[t]`. Downward crossing requires `C[t-1] >= SMA[t-1]` and `C[t] < SMA[t]`. Both averages must exist, so the first crossover generally needs N+1 closes. Warm-up bars can precede the searched range but must remain inside the snapshot and any replay cutoff.

### Prior high

Compare `C[t] > max(H[t-N..t-1])`. Exclude the current high from the reference maximum. The first eligible endpoint needs N preceding bars plus the current bar.

## 5. Evaluation policies and statuses

Default `barPolicy` is `ended_provider_reconciled`; `allow_provisional` is an explicit opt-in and results retain provisional provenance. Default `gapPolicy` is `require_covered_window`; `available_bars` discloses its narrower coverage claim.

**Covered window (implementation, engine 0.2.0).** Under `require_covered_window` a window `bars[from..to]` is covered when no bar in it reports `observedCoverage = gap`, every bar has a known `endAt`, and every adjacent pair is covered:

- When both bars come from the provider (provider history, not a stream aggregate), the next bar may start at or after the previous bar's `endAt` (`nextStart >= endAt`). Provider series skip closed-market periods, weekends and holidays, and those skips are not observation gaps. For `session_date` bars this means any later session date.
- When either bar is a `stream_aggregate`, coverage stays strict: the next bar must start exactly at the previous `endAt` (for `session_date`, the following calendar date). A missing minute in our own collection is a real gap.
- Mixing `instant` and `session_date` bars in one window is never covered.

An uncovered window yields `insufficient_data` with `WINDOW_NOT_COVERED`, never `false`. Coverage, eligibility and warm-up are O(1) range lookups after an O(n) index, so a 5,000-bar evaluation is linear.

**Bollinger fact ids.** Fact ids for Bollinger bands use the prefix `bb{period}` when `k` normalizes to 2 (`2`, `2.0`, `2.00`), and `bb{period}k{k}` otherwise (for example `bb20k2.5`). So `indicators.bb20` matches the ledger ids `bb20.upper`, `bb20.mid` and `bb20.lower`, and two Bollinger overlays with different `k` never share an id.

An individual predicate returns `match`, `no_match`, `insufficient_data`, or `unavailable`. A collection evaluation returns `complete`, `partial`, `insufficient_data`, or `unavailable`. Partial means some requested endpoints were evaluated while others could not be; it is not success over the entire requested scope.

An empty result list with complete status means there were eligible observations but no matches. A request with zero eligible observations produces insufficient data. Keep excluded/provisional/unknown counts separate from false counts.

## 6. Evidence and identity

Evidence contains `snapshotId`, `queryHash`, `inputBarIds`, operands with units, a `formulaId`, the status, an optional numerical result, and reasons. A result's input bars are immutable references in that snapshot. A logical event can persist across revisions, but its evaluated evidence identity includes the snapshot/version so a correction does not overwrite old reasoning.

Hashes detect identity changes; they neither authorize access nor prove source accuracy. Use this explicit serialization convention for the initial implementation: recursively sort object keys lexicographically, preserve array order, emit compact UTF-8 JSON without insignificant whitespace, and keep wire numbers limited to safe integers while financial decimals remain strings. Decimal strings are normalized by the source adapter before freezing. Input strings are not silently rewritten after capture. The fixed ASCII schema property names avoid ambiguous key ordering.

`contentHash = SHA-256({snapshot: metadataWithoutContentHash, bars: allFrozenBarsAscending})`. Include the complete Snapshot metadata other than contentHash; exclude the HTTP envelope, requestId and cursor. Reconstruct from all pages, not just a paginated subset.

`queryHash = SHA-256({engineVersion, primarySnapshotId, inputSnapshotIds, operation})`. Sort and deduplicate inputSnapshotIds; a simple query/scenario contains just its primary snapshot. Normalize operation defaults into explicit policies and remove cursor/limit, which affect pagination rather than the mathematical request. Scope and all mathematical parameters remain in operation. Cache keys must still enforce owner/capability visibility even when numerical identities match.

## 7. Next-close scenario

The scenario references a baseline snapshot and `anchorBarId`. Only observations at/before that baseline are calculation inputs. For N≥2, let S be the preceding N−1 eligible closes and p the assumed next close. `nextSMA=(S+p)/N`; next close is strictly above it when `p>S/(N−1)`.

The engine returns required `positionVsSma`: `above`, `at`, `below`, `insufficient_data`, or `unavailable`. For valid inputs compare `p × (N−1)` with S directly; equality is `at`. Do not infer equality from rounded labels or a false `nextAboveSma` predicate, which can mean either equality or below.

Return the next-above-SMA state separately from new-upward-cross state. A baseline already above its prior SMA cannot create a new upward crossing by increasing p. An unknown prior state yields unknown crossing, even if a next-above condition can be calculated.

Saving a scenario creates no separate scenario record: persist the authorized immutable evaluation, then PATCH the investigation document with `dataMode=scenario`, its baseline `snapshotId`, and `scenarioEvaluationId`, using `expectedViewRevision`. Baseline, assumptions, and results are loaded from that evaluation through `GET /api/v1/evaluations/{evaluationId}`. Validate that the referenced operation is `next_close` and its baseline matches the document's snapshot and series. The same owner/read-capability checks cover the evaluation and every referenced snapshot/evidence object. Exiting the scenario clears its active reference; Undo can restore that reference in a new view revision while it is retained.

A hypothetical close does not define a future OHLC candle, volume, probability, or market timestamp. The UI may label it “next completed bar” without manufacturing a calendar boundary.

## 8. Extensions

Universal claims return counterexample bar IDs. Any valid counterexample disproves the universal statement; no counterexamples plus missing inputs is insufficient; zero eligible bars is no evidence.

Sensitivity fixes the endpoint while varying explicit settings. Its agreement count describes that grid, not confidence. Comparison aligns observed episodes to the detection-close anchor and normalizes each to 0%; original timestamps remain attached. Missing observations and future cutoffs are preserved.

Example fitting enumerates a bounded declared rule family over labelled immutable windows. A candidate suggestion is ordinary query input after acceptance. A briefing uses fact IDs and typed scenes so numerical captions can be recomputed.

## 9. Context ranges

Keep `visibleRange`, optional `selectedRange`, `searchRange`, and optional `warmupRange` distinct. Visible range describes display; search range describes endpoints the user asked to evaluate; warm-up supplies preceding inputs. A pan changes only the intended view unless the user explicitly chooses “Search visible period.”

See [state and concurrency](STATE_AND_CONCURRENCY.md), [API](../backend/API.md), and [feature specifications](../../FEATURES.md).
