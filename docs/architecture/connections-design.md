# Connections — Design Document

## Core decision
Connections live entirely in the Yjs document as `ydoc.getMap('connections')`. The Rust sync server propagates them to all peers with zero changes. No new DynamoDB table needed — the ydoc is the store.

## 1. Data model
`ydoc.getMap('connections')   →   Y.Map<connectionId, Y.Map>`

Each connection is a Y.Map with:

| Field | Type | Notes |
| :--- | :--- | :--- |
| `connectionId` | string | UUID, also the key |
| `fragments` | Y.Array | list of fragment objects |
| `label` | string? | e.g. "supports", "contradicts" |
| `color` | string? | hex color, palette slot |
| `createdBy` | string | userId or agentId |
| `createdAt` | string | ISO-8601 |

Each fragment in `fragments`:
```javascript
{
  docId:   string,           // enables cross-doc connections (V2)
  blockId: string,           // stable UUID attribute on the block
  from:    RelativePosition, // serialized Y.RelativePosition JSON
  to:      RelativePosition  // serialized Y.RelativePosition JSON
}
```

Why Y.Map not Y.Array? Connections are an unordered set. Map gives O(1) lookup and clean `map.delete(id)` semantics. Each value is independently observable.

## 2. Fragment reference stability — use Yjs relative positions
Absolute character offsets drift when text is inserted before them. `Y.RelativePosition` anchors to a specific CRDT tree node — it stays correct through any concurrent edits:

```javascript
// On connection creation:
const yPos = Y.createRelativePositionFromTypeIndex(yXmlFragment, absPos)
const serialized = Y.relativePositionToJSON(yPos)  // store this

// On render:
const yPos = Y.createRelativePositionFromJSON(serialized)
const absPos = Y.createAbsolutePositionFromRelativePosition(yPos, ydoc)
```

`blockId` is kept as a fallback anchor. If the block is deleted, `absPos` resolves to `null` → show "detached" state in the sidebar (same pattern as comments' detachedAt).

## 3. API surface (minimal)
- `GET /api/documents/{documentId}/connections` — export/agent introspection, returns raw serialized fragments (clients resolve positions). No DynamoDB write.
- `POST /api/documents/{documentId}/connections` — for agent-created connections via MCP. V1 can skip this if agents write via WebSocket directly.

No new sync-server code. No new DynamoDB schema unless search becomes a requirement (then: PK: `DOCUMENT#{docId}`, SK: `CONNECTION#{connectionId}`).

## 4. Graph — hyperedges from day one
Always N fragments per connection, not binary pairs. `fragments.length === 2` is the common case but the schema handles N. Retrofitting binary→hyperedge later requires migration. Undirected by default; add optional direction per fragment in V2.

## 5. Frontend integration points
- **Selection capture**: on mouseup within a single block, capture `(blockId, relativeFrom, relativeTo)` into ephemeral React state. Reject cross-block selections in V1 with a toast.
- **Creation UI**: floating toolbar over selection. First click → "Start connection" (stores pending fragment). Second selection → "Connect to selection" → writes to `ydoc.getMap('connections')`.
- **Click-to-highlight**: `activeConnectionId` in a ProseMirror plugin state (ephemeral, no Yjs write). Decoration plugin wraps all resolved fragment ranges with dotted-outline class.
- **SVG lines**: same bezier overlay pattern as comment connectors — `view.coordsAtPos(absPos)` for endpoints, redrawn on `ydoc.observe` and scroll.
- **Observing**: `ydoc.getMap('connections').observe(callback)` → debounced at 16ms → invalidates decoration layer.

## 6. Edge cases

| Case | Handling |
| :--- | :--- |
| Block deleted | `absPos` → `null` → show "detached" in sidebar, don't auto-delete |
| Text inserted before range | Transparent — relative position tracks CRDT node, not char count |
| Concurrent creates | No conflict — UUID keys mean two creates = two entries |
| Concurrent delete + label edit | Delete wins (last-writer-wins on Y.Map key removal) — acceptable |
| Many connections | Debounce observe at 16ms; only recompute decorations for active connection |
| Cross-doc | `docId` field reserved, V1 validates same-doc only |
