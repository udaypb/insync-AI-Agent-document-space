# Headless ProseMirror CRDT Transaction Compiler

## Purpose

Insync's durable moat is a hidden document runtime where human and agent edits converge through the same canonical mutation path:

```text
human/agent/import intent
  -> permission gate
  -> headless ProseMirror/Tiptap transaction model
  -> Yjs CRDT mutation
  -> Rich Text, Markdown, MCP, export, and snapshot projections
```

Markdown is an interface projection and proposal language. It is not canonical state.

## Current Gap

The browser rich-text editor already writes through Tiptap/ProseMirror bound to Yjs. MCP reads already come from the sync service's canonical Yjs room and serialize to Markdown.

The remaining weak path is proposal acceptance and full-document agent rewrite:

```text
nextMarkdown
  -> markdown_to_prosemirror
  -> clear Y.XmlFragment
  -> insert parsed document
```

That is correct enough for plain text, but it can erase CRDT element identity and metadata that Markdown cannot represent.

## Target Model

All mutation sources must compile into typed, permission-checked collaboration operations:

| Source | Input | Compiler output |
|---|---|---|
| Human rich text | ProseMirror transaction | Yjs-backed PM transaction |
| Human Markdown mode | Markdown text | Parsed PM diff compiled to Yjs mutation |
| MCP comment | comment intent | Comment operation with actor/audit |
| MCP proposal | Markdown patch or block patch | Pending proposal, no content mutation |
| Accepted proposal | stored proposal + current PM/Yjs state | PM/Yjs mutation with human decision audit |
| MCP direct edit | block id/fingerprint + Markdown replacement | Scoped PM/Yjs mutation |

## MVP Compiler Slice

The first compiler implementation is a top-level block merge for full-document Markdown proposals:

1. Read current Yjs XML as ProseMirror JSON.
2. Parse proposed Markdown into ProseMirror JSON.
3. Compute the longest unchanged prefix and suffix by structural PM-node equality.
4. In a single Yjs transaction, remove only the changed middle span and insert the proposed middle nodes.
5. Preserve unchanged top-level Yjs elements and their CRDT identity.
6. Return the canonical Markdown projection and a preservation report.

This replaces full-fragment clear/reinsert and preserves unaffected blocks.

## Implementation Status

| Area | Status | Notes |
|---|---|---|
| Proposal acceptance | Implemented for MVP slice | Sync service now computes unchanged top-level prefix/suffix and mutates only the changed middle span in one Yjs transaction. |
| Preservation report | Implemented | Apply response includes counts for preserved, removed, inserted, and full-fragment replacement status. |
| Direct MCP block edit | Implemented for stable by-id scoped block edits | MCP requires `expectedFingerprint`; API forwards stable `blockId` to sync, and sync resolves it inside the write lock before applying the edit. |
| Direct MCP append | Implemented for scoped append | MCP sends append through the API gateway instead of writing to sync directly. |
| API write gateway | Implemented for block edit/append | API validates doc-link or agent token has `documents:write`, calls sync internally, and emits `mcp.direct_write` audit events. |
| Last-write-wins block edit | Removed from sync block edit path | Sync rejects block replacement without an expected fingerprint. |
| Full MCP rewrite gateway | Implemented for permissioned optimistic rewrite | MCP now calls the API gateway with bearer auth; API validates `documents:write`, calls sync internally, and emits `mcp.direct_write`. |
| Inline transaction compiler | Implemented for first text-only slice | Same-block, same-attrs, single-text-run edits mutate the existing Yjs text node and carry existing text attributes forward. Other changed blocks still use fallback behavior/reporting. |
| Metadata preservation policy | Defined for first slice | Text attrs can carry forward only for text-only same-block edits. Mark changes, block attr changes, tables, anchors, inline DB nodes, and custom nodes are metadata-affecting and must not be silently erased in browser flows. |
| Shared browser Markdown compiler | Implemented for committed Markdown writes | Browser Markdown mode reads canonical Markdown/hash and posts commits through the API gateway to sync's top-level PM/Yjs merge compiler. Local conversion remains a draft/preview fallback only. |
| Browser sync hydration after API/MCP seed | Implemented | After websocket auth, sync sends the current canonical Yjs state before normal sync negotiation; browser mount waits for IndexedDB plus first websocket sync, with a bounded offline fallback. |
| Server-side write broadcast | Implemented for MVP | Sync broadcasts an authenticated Yjs update after API/MCP Markdown commits and by-id block edits so already connected browser sessions converge without reload. |
| Metadata-affecting Markdown rejection | Implemented for changed top-level spans | If a canonical Markdown apply would replace current blocks carrying comments, anchors, authorship, tables, inline DB nodes, custom attrs, or unsupported marks, sync returns `409 metadata_affecting_change` before mutation. |
| Canonical Markdown export | Implemented | Browser export fetches the canonical Markdown projection at click time and falls back to the local draft only if that fetch fails. |

## Required Invariants

- Do not treat Markdown as canonical state.
- Do not expose raw Yjs updates or arbitrary ProseMirror steps to agents by default.
- Do not apply direct MCP edits unless the saved grant or quick-link capability includes `edit`.
- Do not mutate document content when a proposal is only created or rejected.
- Do not accept stale full-document proposals when the base Markdown hash differs.
- Preserve unchanged top-level CRDT elements during full-document proposal acceptance.
- Preserve agent proposal identity and human accept/reject identity in audit.

## Remaining Work After MVP Slice

- Extend inline text diffing beyond single text runs and avoid whole-block replacement when a safe ProseMirror text transaction can preserve all metadata.
- Extend metadata-affecting detection deeper than changed top-level spans, including richer raw-Yjs metadata coverage for browser Markdown commits.
- Stable sync-service block IDs are now stored as canonical top-level PM attrs; future work can map them to lower-level Yjs clocks for diagnostics, but direct writes no longer depend on positional indexes.
- Add an explicit destructive-confirmation/review workflow if product wants to allow structural Markdown rewrites over metadata-bearing content.
- Replace MVP full-state server-write broadcasts with captured transaction deltas once the sync service owns a clean update-capture helper.
- E2E tests proving proposal accept, quick-link rewrite, and richer metadata-bearing browser edits all observe the same CRDT state.

## Implemented Collaboration Flow

```text
Human Rich Text edit
  -> Tiptap/ProseMirror transaction
  -> y-prosemirror mutates Y.XmlFragment("default")
  -> authenticated sync websocket applies/broadcasts update
  -> API/MCP/browser projections read the same Yjs room

Human Markdown commit
  -> API permission check + baseMarkdownHash
  -> sync parses Markdown to PM JSON
  -> sync compiles top-level PM merge into one Yjs transaction
  -> sync broadcasts Yjs update
  -> audit records human Markdown commit

MCP quick-link edit
  -> validate opaque quick-link token through API
  -> saved backend policy determines cap/scope; URL does not expose policy
  -> MCP reads stable blockId + fingerprint
  -> edit goes through API write gateway
  -> sync resolves blockId under write lock
  -> sync applies text-only carry-forward or rejects stale/metadata-affecting change
  -> sync broadcasts Yjs update
  -> audit records agent direct write
```
