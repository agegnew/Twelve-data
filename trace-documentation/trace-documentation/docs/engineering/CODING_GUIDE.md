# Coding and review guide

**Status:** implementation conventions for the future repository. The archive contains documentation and contracts, not application code.

## Work in vertical slices

Finish a small data → calculation → UI → API → verification path before adding another feature family. Follow [Implementation plan](../../IMPLEMENTATION_PLAN.md) and [Backlog](../delivery/BACKLOG.md). The initial implementation is solo; role labels describe responsibilities, not additional competitors.

## Domain rules

- Keep provider parsing, HTTP, persistence, rendering and model SDK calls outside `packages/engine`.
- Keep prices/financial thresholds as validated decimal strings at transport boundaries. Counts, `viewRevision` and sequence counters are bounded integers; `dataRevision` is an opaque string.
- Make missing evidence explicit. Avoid default zeroes for absent prices, volumes, indicators or timestamps.
- Treat snapshot values as immutable. Copy or content-address them; never point saved evidence at the live mutable array.
- Use one canonical query definition. Add a rule by defining its schema, warm-up, coverage policy, evaluator, evidence representation and independent fixtures together.
- Avoid identity derived only from a ticker. Series includes interval, source, adjustment/session and price basis.

## UI rules

Use a ChartController for imperative chart updates. Keep the market buffer outside broad React state; small reactive selectors feed controls and current evidence. Process incoming observations before paint batching. Store evidence IDs separately from chart-library data objects.

Every asynchronous path carries request/context identity. Aborting a request is helpful, but stale-response checks are still required. A user edit increments viewRevision; market updates increment dataRevision. Do not increment user-intent revision on every quote.

Every gesture has a visible alternative. Unavailable tools explain the prerequisite. Tooltips supplement labels; they do not hide core operations. Include loading, empty, insufficient, stale, error and recovery states with the feature.

## Service rules

Validate transport schema and then semantic permission/scope. Do not trust owner/session IDs supplied by a client or model. A read-only share is scoped to an immutable version and its references. Use `expectedViewRevision` for an applied edit and a conflict response for stale intent.

Write bounded queries and responses. Avoid a separate arithmetic implementation inside the MCP adapter, model prompt, chart callback or database query. Keep expensive scans out of synchronous request paths when measurement shows they block live handling.

## Proposed script contract

The implementation should provide `dev`, `build`, `typecheck`, `lint`, `test`, and `test:e2e` at the root, with workspace scripts beneath them. These names are a future contract, not commands that can run in this documentation-only ZIP. See [Setup](SETUP.md).

## Change checklist

- Identify the requirement/feature ID and the smallest usable outcome.
- Update canonical schemas before downstream examples when contract fields change.
- Add a meaningful fixture for a numerical/state failure mode, rather than mirroring implementation internals.
- Keep docs, examples, tool descriptions and UI labels aligned.
- Record dependencies/attribution when adding a package.
- Verify locally and on the deployed path relevant to the change.
- Record unresolved limits honestly; do not mark an entire feature complete for a static UI.

## Definition of done

The scoped feature has working source data, deterministic domain behavior, appropriate UI, relevant API/tool behavior, recovery states, and its selected acceptance evidence. The deployed result is accessible through the expected origin and session boundary. Any measured performance claim identifies dataset/device/method. The submission includes known limits and reproducible instructions.
