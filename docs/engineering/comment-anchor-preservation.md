# Backend Engineering Scope: Anchored Comment Preservation on Deletion

**Feature refs:** feature-requests.md §10, feature-catalog.md P0.12b / P0.12c / P0.12d
**Owner:** backend-api-engineer, collaboration-crdt-engineer
**Priority:** P0 (tied to P0.8 Comments and P0.12 Audit log — ship together)
**Status:** Not started

---

## Problem

When a text range with an attached comment is deleted — by a human or an agent — the comment loses its anchor. Without intervention the comment still exists in the database but its context is gone. In an audit context this is a gap: there is no way to reconstruct what the comment referred to.

This scope closes that gap at the data and event layer. Frontend rendering is a separate scope.

---

## Scope for This Ticket

### 1. Schema changes

Add the following fields to the `Comment` record (DynamoDB item or equivalent):

| Field | Type | Set when | Notes |
|---|---|---|---|
| `quotedText` | `string` | At comment creation | Plain-text snapshot of the anchor range, max 500 chars, truncated with `…` if longer |
| `quotedNodeId` | `string` | At comment creation | Yjs node ID of the block containing the anchor at creation time |
| `anchorState` | `"active" \| "orphaned"` | Creation → `"active"`; updated on orphan detection | Default `"active"` |
| `orphanedAt` | `ISO 8601 string \| null` | On orphan | Timestamp of when the orphan was detected |
| `orphanedByActorId` | `string \| null` | On orphan | Actor ID (human or agent) whose edit collapsed the anchor |
| `orphanedByActorType` | `"human" \| "agent" \| null` | On orphan | For fast filtering without a join |
| `orphanedByEventId` | `string \| null` | On orphan | Audit event ID of the edit/patch that caused the deletion |

No existing fields change. All new fields are optional/nullable except `quotedText`, `quotedNodeId`, and `anchorState`.

---

### 2. Comment creation — capture `quotedText` and `quotedNodeId`

**Path:** `POST /api/documents/:id/comments`

At comment creation time, before persisting the record:

1. Receive `anchorFrom` and `anchorTo` as Yjs `RelativePosition` objects (serialised JSON) from the caller.
2. Resolve these positions against the current authoritative Yjs document state on the server.
3. Extract the plain text of the resolved range using the Yjs text helpers.
4. Truncate to 500 characters, appending `…` if truncated.
5. Identify the Yjs node ID of the containing block node.
6. Store `quotedText`, `quotedNodeId`, `anchorFrom` (relative position), `anchorTo` (relative position), and `anchorState: "active"` on the record.

The `quotedText` snapshot is immutable after creation. It must never be updated even if the document content later changes.

**Validation:**
- `anchorFrom` and `anchorTo` must be valid serialised Yjs relative positions — reject with `400` if they cannot be deserialised.
- If the resolved range is empty (from === to), store `quotedText: ""` and still proceed — an empty anchor is valid (e.g. a cursor comment).
- Max request body: existing limits apply; `anchorFrom`/`anchorTo` are compact JSON objects, not a concern.

---

### 3. Anchor orphan detection — sync service integration

**Owner:** collaboration-crdt-engineer (primary), backend-api-engineer (audit event emission)

**Where this runs:** The Yjs sync service, on every document update broadcast.

**Algorithm:**

```
on_yjs_update(document_id, update_bytes):
    apply update to authoritative Y.Doc

    for each comment where anchorState == "active" and document_id matches:
        resolved_from = Y.createAbsolutePositionFromRelativePosition(comment.anchorFrom, ydoc)
        resolved_to   = Y.createAbsolutePositionFromRelativePosition(comment.anchorTo,   ydoc)

        if resolved_from is null or resolved_to is null:
            # Node no longer exists in the Yjs tree
            mark_orphaned(comment, triggering_actor, triggering_event_id)
        elif resolved_from.index == resolved_to.index:
            # Range collapsed to zero width — content deleted
            mark_orphaned(comment, triggering_actor, triggering_event_id)
```

`mark_orphaned` writes `anchorState`, `orphanedAt`, `orphanedByActorId`, `orphanedByActorType`, `orphanedByEventId` in a single atomic update to the comment record, then emits the audit event (§4).

**Identifying the triggering actor:**
The Yjs update is tagged with the client ID of the actor who sent the update. The sync service maps client IDs to actor records for the purpose of awareness (live cursors); use the same mapping here. If the update cannot be attributed (e.g. server-side snapshot restore), set `orphanedByActorId: "system"` and `orphanedByActorType: null`.

**Performance:**
- Only comments with `anchorState == "active"` are checked.
- Batch the resolution: resolve all active comments for the document in one pass over the Yjs state after applying the update.
- If a document has no active comments, skip entirely.
- Do not block the update broadcast on this check — run it as a post-broadcast async step. The orphan transition does not need to be synchronous with the edit.

---

### 4. Audit event — `comment.anchor_deleted`

Emitted immediately after `mark_orphaned` succeeds.

**Event shape:**

```json
{
  "eventType": "comment.anchor_deleted",
  "documentId": "doc_abc123",
  "commentId": "cmt_xyz456",
  "quotedText": "The original sentence that was deleted, preserved here...",
  "anchorState": "orphaned",
  "orphanedAt": "2026-07-12T14:32:00Z",
  "orphanedByActorId": "usr_123 | agent_456",
  "orphanedByActorType": "human | agent",
  "orphanedByEventId": "evt_edit_789"
}
```

This event goes into the same audit log as all other P0.12 events. It must be emitted even if the frontend is not yet rendering orphaned comments — the audit record is the primary output.

---

### 5. Comments API — return orphaned comments

**Path:** `GET /api/documents/:id/comments`

Changes:
- By default, return only `anchorState == "active"` comments.
- Accept an optional query param `include_orphaned=true` that also returns `anchorState == "orphaned"` comments.
- When returning an orphaned comment, always include `quotedText`, `orphanedAt`, `orphanedByActorId`, `orphanedByActorType`, and `orphanedByEventId` in the response body.
- Never strip `quotedText` from active comments — the frontend may want to show it on hover even for live comments.

**No breaking changes** to callers that do not pass `include_orphaned=true`.

---

### 6. Acceptance criteria

| # | Criterion |
|---|---|
| 1 | `POST /api/documents/:id/comments` with a valid anchor range stores `quotedText` and `quotedNodeId` on the created record |
| 2 | `quotedText` is truncated to 500 chars with `…` when the anchor range text exceeds that limit |
| 3 | When an agent or human edit deletes or collapses the anchor range of an active comment, the sync service transitions `anchorState` to `"orphaned"` and populates all four orphan fields |
| 4 | A `comment.anchor_deleted` audit event is emitted for each comment orphaned by an edit, linked to the actor and edit event that caused it |
| 5 | `GET /api/documents/:id/comments` returns only active comments by default; adding `include_orphaned=true` returns orphaned comments with full orphan fields |
| 6 | `quotedText` is never mutated after creation, even if the document content changes |
| 7 | Orphan detection does not block the Yjs update broadcast — it runs async after the update is applied |

---

### 7. Out of scope for this ticket

- Frontend rendering of orphaned comments in the sidebar (separate frontend scope, see feature-catalog.md P1 "Orphaned comment sidebar")
- Re-anchoring a comment if deleted content is restored via undo
- Purging or archiving orphaned comments (no TTL in P0)
- Searchability of `quotedText` (P2 / universal search)

---

### 8. Dependencies

| Dependency | Status | Notes |
|---|---|---|
| P0.8 Comments (comment data model and `POST /comments` API) | Not started | This ticket extends it — should be designed together |
| P0.12 Audit log (event persistence) | Not started | `comment.anchor_deleted` event goes into the same store |
| P0.5 CRDT document state (Yjs authoritative doc on server) | Started | Orphan detection requires the server to hold and query the live Yjs doc |
| Yjs relative position API | — | Use `Y.createRelativePositionFromTypeIndex` (create) and `Y.createAbsolutePositionFromRelativePosition` (resolve) from the `yjs` package |
