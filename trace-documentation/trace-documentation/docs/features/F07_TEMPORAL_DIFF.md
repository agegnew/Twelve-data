# F07 — What changed since this answer?

**Status:** planned · **Tier:** next · **Marginal scope:** approximately 1–2 hours for values/quality and one rule after immutable snapshot services.

## Intent and discovery

Explain how newer observations differ from a saved analysis while leaving the earlier evidence intact. Entry: **Pin view**, then **Compare → What changed?**. The inspector presents original capture time, newer capture time, and a concise change list.

## Dependencies and contracts

Requires [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md), stable series/bar identities, retained snapshot payloads, and the shared evaluator for derived facts. Both snapshots require authorized access. Compare compatible series identities and explicit scopes; a timeframe or adjustment change is a context difference, not simply a new price.

## Implementation steps

1. Capture A and later B, recording source, settings, policy, and revision in both.
2. Resolve stable bar IDs and classify new bars, changed existing values, removed/unavailable values if applicable, and quality-state changes.
3. Label provider corrections separately from local provisional-bar reconciliation and later market movement.
4. Re-evaluate the same rule where scopes permit. Preserve A's result; associate B's result with B.
5. Link each changed fact to its changed inputs. Where scope expanded, distinguish a newly observed outcome from a revised historical outcome.
6. Offer Open original, Open newer, and Refresh investigation. Refresh creates a new acknowledged document state rather than mutating A.

## UI states, recovery, and access

An empty diff says No changes in this compared scope. Missing/expired snapshots explain unavailable comparison; incompatible identity explains which setting changed and offers separate views. Display “Earlier value → newer value” with units and source times, not a single unlabeled latest number.

Use ordinary snapshot selectors, change-list rows, and Open buttons for keyboard/touch access. Focusing a change highlights affected bars in the selected snapshot. No timeline drag is required. Preserve the focused row across rendering when possible.

## Acceptance

- A later price does not make a correctly captured historical fact false.
- Provider corrections and new arrivals appear in distinct categories.
- Same-context identical snapshots yield no changes.
- Each comparison preserves both source values and their quality.
- An unauthorized second snapshot cannot be diffed through indirect IDs.
- Refresh uses `expectedViewRevision`; a stale diff cannot overwrite a newer investigation.

General natural-language “insight invalidation” is outside the first slice. Begin with explicit fact dependencies and one deterministic rule so every reported change can be traced.

