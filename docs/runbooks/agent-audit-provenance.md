# Agent audit provenance

New audit records for a connected MCP agent store the persona and integration used when the action happened:

- `agentProfileId` and `personaName` identify the selected persona at event time.
- `connectionId` identifies the durable Insync integration. `connectionCreatedAt` records when it was created.
- `integrationType` distinguishes a connected integration from a quick link or a legacy token.

These fields are snapshots. Renaming or revoking a persona later does not rewrite past events. A human decision on an agent proposal retains the original `proposerActor` in its payload. The document History view and CSV export show the identifiers and allow searching by them.

Quick links and legacy tokens do not have a durable connection and persona, so their IDs are explicitly unavailable. Older audit records may also lack these fields; do not infer their identity from current collaborators. Connector lifecycle events without a selected persona keep a null persona ID. Raw OAuth WebSocket access is rejected until that transport can bind a verified persona; MCP document contexts remain the supported path.

## Reviewing text changes

Open a content edit in the document History sidebar with **Show audit inline**. The review dialog highlights changed words in document context and can switch to **Side by side**. Click a connected agent's name in History to inspect that agent's recorded operations; each operation has its own timestamp. Accepted proposals stay human decisions, with the original agent shown as proposer and included in that agent's review.

Diff detail for new direct agent writes is captured in the sync service during the canonical CRDT mutation. Older metadata-only audit rows, rejected proposals, and oversized edits do not acquire fabricated highlights: the dialog says precise text changes are unavailable. The browser audit feed remains permissioned through the document viewer check.
