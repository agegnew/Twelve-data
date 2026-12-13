# F15 — Interactive chart inside an agent client

**Status:** partly implemented. A read-only MCP endpoint (`POST /mcp`, tools only) and the public agent chart API exist (see [API](../backend/API.md#6-actual-agent-path)). The interactive chart view inside an agent host described here is not built, and no real MCP host has been verified · **Tier:** conditional showcase · **Marginal scope:** approximately 2–4 hours after the app/API work for one host; authorization, hosting, and client incompatibilities may take longer.

## Intent and discovery

Carry the same captured investigation into a compatible agent conversation. Entry: **Use with an agent**. The embedded chart offers focused inspection and **Open full workspace**. This is separate from the essential built-in API-consuming agent in F04.

## Dependencies and contracts

Requires [F04](F04_SNAPSHOTS_AND_AGENT_PARITY.md), [F13](F13_INVESTIGATION_BOARD.md)'s scoped view/edit services where edits are enabled, one actual compatible host, and verified tool/resource authorization. MCP adapts existing services; it does not introduce a second calculation engine. Follow [agent tools](../backend/AI_AND_AGENT_TOOLS.md).

## Implementation steps

1. Run an official minimal MCP Apps example in the chosen target host before committing feature time. Record the host/version/capability outcome.
2. Register authorized read/evaluate tools and a UI resource. Return a useful frozen investigation as the initial structured tool result.
3. Add a separate Vite entry reusing chart/controller/view components with reduced controls and responsive sizing.
4. Send compact context updates containing investigation, snapshot, selected result, scope, and view revision. Verify a subsequent user question uses the selection.
5. Route explicit UI tool calls through the same ownership, limits, and expected-revision checks as the website.
6. Add live network updates only after resource CSP connection domains, CORS where applicable, and scoped authority work in the chosen host.
7. Open the full workspace through a controlled session handoff; never embed provider keys or edit credentials in public links.

Official [MCP Apps quickstart](https://apps.extensions.modelcontextprotocol.io/api/documents/quickstart.html) describes tool-associated iframe UI resources. [Context updates](https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiUpdateModelContextRequest.html) generally reach the model on the next user message and do not automatically trigger a follow-up. [CSP/CORS guidance](https://apps.extensions.modelcontextprotocol.io/api/documents/csp-and-cors.html) defines separate network and resource origins. Pin a tested compatible SDK family.

## States, recovery, and access

Show frozen/loading/live state accurately. Unsupported hosts receive structured facts and an authorized full-workspace link. Denied capabilities explain which operation is unavailable. Local selection remains usable when a model response is pending; a stale response stays pinned to its original context.

Use the same labelled buttons/table alternatives at embedded width. Essential inspection cannot depend on desktop hover or drag; full-workspace handoff is an explicit action.

## Acceptance

Test an actual host, a selection-changing follow-up, snapshot parity, readonly versus edit authority, CSP/network failures, and handoff to the same investigation. Never claim all MCP clients support Apps, or that the embedded view is live until its update path has been verified.

