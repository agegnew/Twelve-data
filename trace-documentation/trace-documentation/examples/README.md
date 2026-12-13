# Synthetic contract examples

Every payload in this folder is **illustrative** and uses the synthetic 21-bar fixture. No provider quote was fetched and no model/tool invocation is claimed. Two responses were produced by running the real code on that fixture (noted below); the agent-turn and AI-settings responses are hand-written. `synthetic_fixture` and `DEMO/USD` identify the sample; the `provider_history` bar origin demonstrates how a simulated normalized historical response would be represented.

## Read the connected example

1. [Snapshot capture request](request-snapshot-capture.json) and [capture response](response-snapshot-capture.json) acknowledge one frozen context.
2. [Snapshot response](response-snapshot.json) contains 21 complete synthetic one-minute bars and their quality/source identity. The search covers only bar21; earlier bars are warm-up.
3. [Query request](request-query.json) and [response](response-query.json) show an upward SMA20 crossing at bar21.
4. [Next-close request](request-next-close.json) and [response](response-next-close.json) evaluate one assumed subsequent close. This value is above its hypothetical SMA but is **not a new upward crossing**, because the preceding close is already above its average.
5. [Agent request](request-agent-turn.json) and [agent response](response-agent-turn.json) show the implemented envelope, including the extension fields `turnId`, `provider`, `model`, `latencyMs`, `toolLatencyMs`, `facts` and `numberCheck`. **The response is synthetic and hand-written**: no model was called, `example-model-id` is a placeholder rather than a real model ID, and the latencies are made up. Its tool results and facts match the fixture. A real provider turn remains an acceptance gate.
6. [Observed outcomes](response-outcomes.json) for the bar21 match, produced by the engine's `forwardOutcomes` on the fixture. Every horizon (5, 10, 20 bars) is `insufficient_data`, because the snapshot ends at bar21.
7. [Agent chart description](response-agent-chart.json): the `GET /api/v1/agent/chart` shape, produced by `describeLive` in `apps/api/src/agentApi.ts` on the fixture with SMA20, RSI14 and Bollinger(20, 2). `dataRevision`, `asOf` and `ageSeconds` were fixed for reproducibility and `contentHash` recomputed for them. The RSI's last digit (…638) reflects rounding at 40 significant digits; the exact value is 76.36 repeating.
8. [AI settings view](response-ai-settings.json): what `GET /api/v1/ai/settings` returns after a person stores their own key. It never contains a key: `keyHint` is `…` plus the last four characters (here a placeholder `wxyz`).
9. [Stale-view error](error-stale-view.json) demonstrates conflict recovery without overwriting another revision.

## Independent arithmetic

Closes 1–19 are 100.00, close20 is 99.00 and close21 is 102.00. The previous SMA20 is 99.95, the current SMA20 is 100.05, so the previous close is at/below its average and the current close is above. The upward-cross predicate is true.

For a hypothetical next close of 101.00 after bar21, the previous19 sum is 1901.00 and the new SMA20 is `(1901 + 101) / 20 = 100.10`. The above-SMA state is true. A new upward crossing is false because bar21 was already above its SMA. The boundary is exactly 1901/19; the decimal display is rounded to the declared 40-significant-digit fixture precision.

[Arithmetic expectations](arithmetic-expectations.json) records these independently calculated values. It does not substitute for implementation tests. [Domain model](../docs/architecture/DOMAIN_MODEL.md) defines decimal and hash semantics.

## WebSocket sequence

[Hello](ws-hello.json) establishes a connection epoch. [Subscribe](ws-subscribe.json) is a client request. [Series snapshot](ws-series-snapshot.json) uses server sequence2 and supplies revision1. [Bars delta](ws-bars-delta.json) uses sequence3 and advances to revision2 with one provisional forming bar. Server sequence counts only server frames, not the intervening client request.

The application stream snapshot is a transport rebase, distinct from the immutable analysis snapshot. Updating the live buffer from the delta must not mutate the saved analysis sample. See [WebSocket protocol](../docs/backend/WEBSOCKET_PROTOCOL.md).

## Deliberately invalid payloads

The five files beginning `invalid-` are expected to fail schema validation: negative return-threshold magnitude, zero SMA period, provisional inputs for the restricted next-close API, a hypothetical origin passed as an observed market bar, and an RSI period above 100. [Validation cases](validation-cases.json) maps every positive/negative example to its schema and expected outcome.

Schema validity alone cannot establish arithmetic, permissions, ownership, cutoff correctness or server behavior. For example, a zero denominator is a semantic unavailable case even when its decimal string is syntactically valid.

## Hash reproduction

Snapshot contentHash uses all 21 frozen bars plus snapshot metadata excluding contentHash itself. The response envelope and cursor are excluded. Query hashes include engineVersion, primarySnapshotId, sorted unique inputSnapshotIds and the normalized operation with explicit policies and no pagination fields. Objects are key-sorted recursively; arrays retain order; JSON is compact UTF-8. Financial values remain strings. The examples use the exact convention defined in the domain/API documentation.

## Authentication in a real implementation

The payloads do not contain cookies, CSRF tokens, share tokens or provider keys. Obtain the browser session through the documented bootstrap and use the issued CSRF header for mutations. A share token (`tsh_…`) is a separate read-only authority. These payload files are documentation, not runnable network requests.
