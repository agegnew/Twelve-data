# F08 — Replay with one cutoff

**Status:** planned · **Tier:** later · **Marginal scope:** approximately 2–4 hours for one timeframe after cutoff-aware snapshot/evaluation services. Faithful recorded replay adds observation-history storage.

## Intent and discovery

Inspect a sequence using only eligible supplied data at the selected cutoff. Entry: candle/result → **Replay from here**, also in Compare. Keep Replay kind, cutoff, Play/Pause, Next bar, time input, and Return to live visible.

## Dependencies and contracts

Requires [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md), source-defined interval ends/session rules, cutoff-aware access, and calculation services. Data mode is replay; chart/comparison/briefing remains a separate view mode. Distinguish the wire kinds `historical_current_revision` and `recorded_observations`. Every tool response carries or resolves the same cutoff.

## Implementation steps

1. Capture a replay source and establish a cutoff as part of its authoritative evaluation context.
2. Filter inputs before any indicator, predicate, comparison, or agent calculation. An ended candle is eligible only when its end is at or before the cutoff.
3. Exclude an unfinished higher-interval candle whose eventual OHLC contains later information; if a partial view is supported, mark its data and policy explicitly.
4. Advance to the next eligible bar and recompute/cache dependent facts. Prune future results, selections, and compare paths.
5. Use one controller for play/pause/time input and preserve a return context. Scope asynchronous jobs to cutoff and request IDs.
6. Restore live mode deliberately and request fresh acknowledged state, without inserting replay or hypothetical data into it.

## Meaning and limitations

Today's historical bars may already include later corrections. Label that experience **Historical replay using current data**. True as-known-then replay requires observation timestamps and retained revisions. Source calendars define session closures; unknown interval boundaries disable precise replay for that capability. Restricting supplied data cannot remove historical outcomes already present in an AI model's training.

## States and access

Show paused, playing, awaiting eligible data, insufficient warm-up, unknown boundaries, and end of available history. Keep the chart visible during recalculation. A source/coverage explanation and Next bar/time input make recovery possible without dragging a scrubber. Keyboard/touch users can operate all controls; reduced motion does not prevent stepping.

## Acceptance

- End-time filtering prevents future highs/lows leaking through.
- Indicators, search results, evidence, comparisons, and tools share the cutoff.
- Rewind cannot leave a future result selected or exposed in agent context.
- Late responses for an old cutoff cannot overwrite the new one.
- Return to live restores normal source state and follow behavior intentionally.
- Replay kind and source revision remain visible and shareable with the saved investigation.
