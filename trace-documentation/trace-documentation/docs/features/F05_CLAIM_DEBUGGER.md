# F05 — Claim debugger

**Status:** planned · **Tier:** next · **Marginal scope:** approximately 45–90 minutes for one formal claim family after F02–F04. Estimate excludes new rule families and unrestricted language understanding.

## Intent and discovery

Test a statement against explicit data and show its witnesses or counterexamples. **Explore tools → Test → Check a statement** offers a preset: “Every eligible close in this selected period is above SMA20.” The inspector shows the formal interpretation before evaluation.

## Dependencies and contracts

Uses [F02](F02_VISUAL_QUERY.md), [F03](F03_EVIDENCE_LENS.md), and [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md). The evaluation request references snapshot, period/range, indicator parameters, bar/gap policy, and claim quantifier. The same authorized evaluation service returns counterexample IDs, evaluated/unknown counts, and evidence. A subjective claim needs a proposed measurable definition that the user can inspect.

## Implementation steps

1. Add one universal-claim preset and a typed claim configuration.
2. Resolve required preceding warm-up, even when outside the selected period.
3. Evaluate each required observation as true, false, or unknown under the declared policy.
4. If a known false observation exists, return Contradicted with counterexamples. If none exists but required evidence is missing, return Insufficient evidence. If all required observations are known and true, return Supported in this period.
5. Treat zero eligible observations as No eligible evidence, not vacuous support.
6. Render exception rows and Show first exception. Highlight the exact close/average operands through the ordinary inspector.

## UI states and recovery

Separate “all available bars” from “complete period coverage.” Display excluded and unknown counts alongside the verdict. Unknown historical coverage cannot become a numerical confidence score. Missing warm-up offers Load earlier; unsupported language offers the preset or an editable interpretation. Revisions preserve the original claim result and offer a fresh evaluation.

Keyboard users activate the preset, range inputs, exception list, and previous/next actions. Touch users tap the same controls. No hover or chart drag is needed to inspect a counterexample.

## Acceptance

- One known counterexample disproves the universal claim even if other observations are unknown.
- No counterexample with missing required input remains unresolved.
- Empty scope returns no evidence.
- Equality follows the strict above rule and is a counterexample.
- A later market move cannot rewrite a historical snapshot's verdict.
- Each counterexample has the same evidence in UI and API.

Future claim types must declare their quantifier, scope, unknown-handling, and witness policy; they cannot reuse a universal verdict algorithm blindly.

