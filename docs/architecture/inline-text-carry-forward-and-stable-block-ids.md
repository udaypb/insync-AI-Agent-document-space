# Inline Text Carry-Forward and Stable Block IDs

## Purpose

This spec defines the next compiler layer after top-level block preservation.
The goal is to keep Yjs and ProseMirror as the document engines while adding an
Insync semantic policy for safe agent text edits.

```text
agent/human Markdown intent
  -> permission gate
  -> canonical Yjs room read
  -> ProseMirror JSON projection
  -> Insync change classifier
  -> safe PM/Yjs mutation or metadata-affecting rejection
  -> audit + Rich Text/Markdown/MCP projections
```

## Scope

The MVP implementation supports same-block text replacement for a single text
run. The compiler may carry semantic text attributes forward when the block
shape is unchanged and the replacement changes only the text.

Out of scope for this slice:

- Table rewrites.
- Inline database nodes.
- Multi-run inline mark diffs.
- Splitting or merging blocks.
- Arbitrary raw ProseMirror steps from agents.
- Raw Yjs updates from agents.

## Policy

| Change shape | Behavior |
|---|---|
| Same block type, same block attrs, one old text run, one new text run | Mutate the existing Yjs text child and carry existing text attributes forward. |
| Same block but mark changes | Treat as metadata-affecting for now; use block fallback/report or require confirmation in UI. |
| Block count/type/attrs change | Structural fallback/report; future browser/proposal UI must require explicit confirmation when metadata is present. |
| Tables, anchors as nodes, inline DB, custom nodes | Metadata-affecting; do not silently erase. |
| Missing or stale fingerprint | Reject. |
| Positional-only direct edit | Reject for agent direct edit. |

## Stable Block ID Contract

Direct agent writes must target a stable `blockId`, not a positional index.

- Sync assigns `attrs.blockId` to top-level content blocks that do not have one.
- `read_blocks` returns that stable block id.
- API forwards `blockId` to sync.
- Sync resolves `blockId` inside the same write lock used for fingerprint validation.
- Positional indexes may remain for display and legacy proposal review, but they
  are not authoritative for direct agent writes.

This avoids the stale-resolution race where MCP resolves `blockId -> index`,
then a human inserts a block above before sync validates the write.

## Carry-Forward Report

Every direct block edit response should include a preservation report:

```json
{
  "strategy": "text_only_same_block_carry_forward",
  "blockId": "b...",
  "blockIndex": 1,
  "textOnlySameBlock": true,
  "replacedTopLevelBlock": false,
  "carriedForwardAttributeKeys": ["commentId", "anchorId"],
  "fallbackReason": null
}
```

The report is not a substitute for durable audit. API must copy it into the
`mcp.direct_write` audit payload.

## Browser Markdown Mode

Browser Markdown mode now uses the canonical API/sync compiler for committed
edits. Local HTML/Markdown conversion is still allowed as a draft/preview
fallback, but it is not the authoritative write path.

```text
Browser Markdown tab
  -> GET /api/documents/{docId}/markdown
     -> API enforces human editor/viewer permission
     -> sync reads canonical Y.XmlFragment("default")
     -> sync returns Markdown + markdownHash
  -> user edits draft
  -> POST /api/documents/{docId}/markdown
     { baseMarkdownHash, nextMarkdown }
     -> API enforces human editor permission
     -> sync compares baseMarkdownHash to current canonical projection
     -> sync applies top-level PM merge in one Yjs transaction
     -> sync broadcasts Yjs update to browser sockets
     -> API writes human audit event
```

Conflicts return `409` and leave the user's Markdown draft intact. The browser
shows a conflict banner rather than overwriting the draft.

If the changed Markdown span would replace current blocks containing
non-Markdown metadata, sync returns `409 metadata_affecting_change` before
mutation. The browser shows a metadata-specific conflict banner and leaves the
draft intact.

## Sync Handshake and Broadcast

API/MCP writes can seed or mutate a Yjs room before any browser connects. The
sync websocket server authenticates first and discards pre-auth Yjs frames, so
it must proactively send the current server state after auth:

```text
Browser opens websocket
  -> browser may send pre-auth Yjs sync frame
  -> sync ignores document frames until auth
  -> browser sends auth frame
  -> API validates user/token for document
  -> sync sends full authenticated Yjs update
  -> sync sends normal Sync Step 1
  -> browser mounts editor after IndexedDB + first websocket sync
```

Server-side writes also broadcast a Yjs update:

```text
API/MCP write
  -> mutate room.doc in sync
  -> encode current Yjs state as update
  -> publish update on room broadcast channel
  -> connected browsers converge without reload
```

The current implementation sends a full state update for correctness. A future
optimization can broadcast transaction-level deltas once the sync compiler has a
stable update-capture abstraction.

## E2E Requirements

Required product-level tests:

- Two browser sessions observe a direct MCP text edit on the same document.
- Two agents edit different blocks concurrently and both edits converge.
- Two agents edit the same block concurrently and one receives a stale conflict.
- A text-only edit carries comment metadata forward and audit records old/new text.
- A structural edit with metadata is blocked.
- Quick-link `propose_edit` cannot call direct edit, append, or rewrite.
- Real quick-link `read`, `comment`, `propose_edit`, and `edit` capabilities expose only the expected MCP tools.
- Public quick-link validation does not return capability/scopes; internal MCP validation does.

## Current Implementation Status

| Area | Status |
|---|---|
| Text-only same-block compiler | Implemented for the MVP single-text-run path in sync. The sync report identifies whether the edit carried text attributes forward or fell back to block replacement. |
| Stable sync block IDs | Implemented for top-level sync blocks via `attrs.blockId`; by-id direct edit resolves the block under the same Yjs write lock as fingerprint validation. |
| API direct write gateway | Implemented for `/agent-blocks/by-id/{blockId}/edit`; legacy positional direct edit now fails closed with `stable_block_id_required`. |
| MCP direct edit | Implemented against the by-id API path. `textReplacement` is compiled by reading canonical blocks and still requires the current fingerprint. |
| Browser Markdown canonical write path | Implemented through `POST /api/documents/{documentId}/markdown`; commits are optimistic against `baseMarkdownHash` and run through the sync compiler. |
| Metadata-affecting Markdown guard | Implemented for changed top-level spans that contain comments, anchors, authorship, tables, inline DB nodes, custom attrs, or unsupported marks; sync rejects before mutation. |
| Full browser + MCP E2E | Implemented as `scripts/e2e-mcp-browser-collab.mjs`; verified quick-link capability boundaries, public/internal validation behavior, two browser sessions observing an MCP quick-link direct edit, and stale direct write failure. |
