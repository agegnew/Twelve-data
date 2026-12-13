# Troubleshooting runbook

**Status:** anticipated failure procedures for the future implementation, not a record of current application failures.

Start with the request ID, affected series/snapshot, data mode, view revision and a timestamp. Inspect the smallest relevant log/response. Preserve the user's captured evidence while diagnosing the live path.

| Symptom | Likely boundary | First useful action |
|---|---|---|
| Empty chart | History request, identity, dates, ordering | Inspect source response/error, requested interval/range and adapter output; distinguish no data from loading |
| Live price but wrong local high/low | Partial connection or events dropped before aggregation | Check observation start/coverage; ensure every received event updates extrema; reconcile with provider history |
| Connected badge but stale price | Quiet/closed source or delayed provider | Check heartbeat separately from price age; do not infer market status from inactivity alone |
| Candles jump on history load | Viewport anchor lost during prepend | Record old visible time anchor and restore it after merge; do not blindly scroll to realtime |
| Wrong symbol after switching | Old asynchronous request applied late | Compare request and view identities; cancel/discard obsolete results |
| Indicator appears too early | Warm-up or cutoff mistake | Count source closes, not only visible bars; require both prior/current averages for crossing |
| UI and API disagree | Different snapshot, policy or engine version | Compare full evaluation identity and unrounded operands before examining rendering |
| Old answer changes after a correction | Mutable array/reference in snapshot | Verify stored snapshot payload/hash; create a new revision instead of changing old evidence |
| Scenario cannot create a new upward crossing | Previous close already above SMA | Show above/below condition separately; choose an explicitly at-or-below baseline for a crossing demonstration |
| No search matches | True empty result, restrictive rule or missing scope | Show which applies; offer edit/load-earlier rather than inventing a fallback match |
| 409 on a workspace edit | Expected view revision is stale | Fetch current state, preserve the proposal, offer preview/reapply intentionally |
| 401/403 on REST or WS | Expired authority, wrong origin, missing scope/CSRF | Check session bootstrap, exact browser origin and granted resource; never bypass ownership to fix the demo |
| WebSocket works locally, fails through HTTPS | Proxy upgrade, mixed scheme, origin or idle policy | Inspect handshake status and proxy route for `/api/v1/stream`; verify secure browser endpoint |
| 429 from source/model | Credit or request budget reached | Honor retry guidance, stop duplicate requests and keep existing data visible |
| Agent gives prose without evidence | Tool loop not invoked or invalid fact IDs | Check the actual function call/return, server binding and response validation; this does not pass agent parity |
| Agent output belongs to old view | User context changed during request | Keep original answer with Open analyzed view; do not apply it to the new selection |
| SQLite busy or event loop stalls | Long transaction, competing writer, heavy synchronous work | Bound queries/transactions, inspect write ownership and move measured heavy work off the request loop |
| Native SQLite module fails in container | Platform/runtime mismatch | Reinstall/build dependencies inside the pinned target image; do not reuse foreign `node_modules` |
| Saved work disappears on restart | Database path points to ephemeral storage | Verify mounted volume and `TRACE_DATABASE_PATH`; recover from the verified backup if available |
| Briefing contains an old number | Caption copied from prose or dependency not invalidated | Resolve the numeric token through facts; recompute or mark interpretation pending |

## Recovery sequence

1. Reproduce on the same captured input where possible, using a synthetic equivalent if private credentials would leak.
2. Identify whether the defect is in provider data, normalization, engine, service authorization, asynchronous state, or rendering.
3. Repair that boundary and run its named acceptance case from the [test plan](TEST_PLAN.md).
4. Check one adjacent regression path, then return to the [build gate](../../IMPLEMENTATION_PLAN.md).
5. Record an unresolved limitation honestly and disable the incomplete feature if it is optional.

Do not erase a database, disable authorization, replace live data with unlabelled fixtures, or increase provider calls without understanding the failure. The normal recovery action for a delivery sequence mismatch is a scoped resynchronization, not a claim that the upstream exchange stream was complete.

For persistence repair, follow the [deployment restore procedure](DEPLOYMENT.md); retain the original files before changing their state. For unavailable functionality caused by missing source coverage or host support, keep the reason visible and use the documented ordinary-control path.
