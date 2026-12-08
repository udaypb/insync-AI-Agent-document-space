# Cross-Document Search PRD

## Status

Planned P1 capability. In-document search and replace remains a separate editor-local feature.

## Problem

Users need a fast way to find knowledge across the documents they are allowed to read. Cross-document search must not weaken Insync's core model: one canonical CRDT document state, with Rich Text, Markdown, export, MCP, and search as derived projections.

## User Story

As a workspace user, I can search across documents I can access, inspect useful snippets, and open a result directly in the relevant document context so I can recover knowledge without manually opening each document.

## Product Principles

* Search is permission-filtered before results or snippets are returned.
* Search indexes derived projections; it never becomes a document source of truth.
* Results favor speed and clarity over complex ranking in the first release.
* Snippets show enough context to choose a result, but never leak content from unauthorized documents.
* Editor-local find/replace stays client-side and does not depend on the cross-document index.

## Release Levels

### Level 1: Lean Keyword Search

Scope:

* Search document titles and latest plain-text or Markdown projection for documents visible to the user.
* Return document title, workspace, updated time, match count, and short highlighted snippets.
* Expose a permissioned search API such as `GET /api/workspaces/:workspaceId/search?q=...`.
* Add a workspace-level search UI from the dashboard or command palette.
* Opening a result navigates to the document and, where possible, scrolls to the matching block or section.

Acceptance criteria:

* Users only see results for documents they can read.
* Empty, very short, and oversized queries are handled gracefully.
* Results return within an interactive budget for the demo corpus.
* Snippets are generated after authorization.
* Search returns no persisted user query logs unless explicitly added with privacy review.

### Level 2: Indexed Search

Scope:

* Maintain a derived search index from CRDT snapshots or Markdown/plain-text projections.
* Use SQLite FTS or MiniSearch locally, with a production-ready engine such as OpenSearch, Typesense, Meilisearch, or another approved managed index when scale requires it.
* Add filters for workspace, owner, updated date, document type, comments, proposals, and audit events.
* Add stable anchors so result clicks land near the matching heading, paragraph, comment, or proposal.

Acceptance criteria:

* Index updates are eventually consistent after document edits.
* Stale index entries are detected and refreshed or hidden.
* Reindexing can rebuild the index from canonical CRDT snapshots and metadata.
* ACL changes invalidate or re-filter affected results quickly enough to prevent content leakage.

### Level 3: Hybrid Semantic Search

Scope:

* Chunk documents by stable document structure and generate embeddings from authorized derived text.
* Combine keyword search with semantic ranking.
* Support workspace Q&A over visible documents with citations back to source documents and snippets.
* Add agent-facing search tools only after the human search surface and ACL model are proven.

Acceptance criteria:

* Answers cite accessible source documents and sections.
* Embedding chunks are deleted or access-filtered when documents or permissions change.
* Semantic search never exposes hidden content through summaries, snippets, citations, or ranking side channels.

## Architecture

The canonical document remains the CRDT-backed editor state. Cross-document search consumes derived projections:

1. Browser/API/sync writes update the canonical CRDT state.
2. A worker reads snapshots or projection events.
3. The worker derives normalized searchable text and stable anchors.
4. The search index stores document id, workspace id, authorized metadata, chunk text, and anchor metadata.
5. The search API resolves the caller's effective permissions before returning result metadata or snippets.

The index is disposable. If it is corrupted or stale, it can be rebuilt from canonical document snapshots and metadata.

## Security And Privacy Requirements

* Enforce workspace and document read authorization for every search request.
* Generate snippets only from documents the caller can read.
* Avoid storing raw search queries in logs by default.
* Rate-limit search endpoints to protect shared infrastructure.
* Treat comments, proposals, and audit events as separate searchable surfaces with explicit inclusion decisions.
* Recompute or invalidate indexed ACL metadata after permission changes.

## Non-Goals For First Release

* Regex search across all documents.
* Cross-document replace.
* Agent autonomous corpus edits based on search results.
* Full semantic Q&A.
* Searching external integrations such as Slack, Jira, Google Drive, or GitHub.

## Open Questions

* Should Level 1 search include comments and proposals, or only document body and title?
* What is the first production index target after the local implementation?
* How precise do result anchors need to be before the editor has durable block ids?
* Should workspace admins be able to disable query telemetry entirely even after analytics are introduced?
