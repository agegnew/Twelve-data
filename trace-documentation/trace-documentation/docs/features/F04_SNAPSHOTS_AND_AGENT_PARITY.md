# F04 — Immutable snapshots and agent parity

**Status:** implemented: immutable snapshots, read-only share links, snapshot describe, Twelve Data indicator verification (API only; no UI calls it), and the real agent tool loop with bring-your-own key (Gemini, Anthropic, OpenAI). Vitest covers the agent with a scripted provider. **Not verified:** a turn against a real AI provider, because no key was available. · **Tier:** essential · **Scope:** one actual read/evaluate agent workflow. The competition plan allocates 50 minutes after chart/evidence services exist; external MCP UI is separate F15 scope.

## Intent and access

Give the person and agent the same named evidence while live data continues changing. Entrances are **Pin view**, **Ask about this view/selection**, and **Use with an agent**. User-facing labels show capture time and scope; identifiers stay in Technical details.

## Dependencies and contracts

Requires F01–F03, source/quality identity, bounded immutable storage, owner/session authority, and separate `dataRevision`, `viewRevision`, `snapshotId`, and `requestId`. The snapshot captures values, warm-up inputs, cutoff, selected/visible/search ranges, rule/policy, and engine version. See [domain model](../architecture/DOMAIN_MODEL.md), [API](../backend/API.md), and [agent tools](../backend/AI_AND_AGENT_TOOLS.md).

## Implementation steps

1. Submit the browser's requested context and revisions to the capture service.
2. Atomically capture a consistent data high-water mark. If the requested revision is unavailable, return a conflict or explicitly acknowledge a newer capture; never claim exact parity silently.
3. Freeze values rather than retaining mutable-array references. New source corrections produce new revisions/snapshots.
4. Display the acknowledged captured context and bind evaluation to it.
5. Implement a bounded built-in model/tool consumer: `readSnapshot`, `readEvidence`, and `evaluateRule`, with scope bound server-side.
6. Render numerical facts/evidence references from returned tool results. A real tool invocation and follow-up are required; a JSON panel alone is not a completed integration.
7. Keep stale-view answers attached to their original snapshot and offer Open analyzed view.

## States and access

Show Capturing, Ready, Expired/unavailable revision, Agent working, Tool failed, and Answer for earlier view distinctly. On model failure, manual analysis remains usable, but the agent acceptance gate remains incomplete. A wrong-session ID is denied, not replaced with a global current view.

All capture/share/open-view actions are ordinary labelled buttons usable by keyboard and touch. Read-only sharing binds to a snapshot or exact document version and referenced evidence. It does not grant editing or automatically expose later investigation versions.

## Acceptance

- Browser and API return equivalent facts for the same snapshot/query/policy/engine.
- Independent arithmetic fixtures confirm correctness rather than parity alone.
- Changing symbol during an agent request cannot draw the answer on the new symbol.
- Two sessions cannot inspect or mutate each other's private data.
- Warm-up bars exist even when outside the visible range.
- Later provider corrections do not alter saved operands.
- A real allowed tool invocation and selection-changing follow-up succeed in the implemented consumer.

