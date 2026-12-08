# Pending Features Spec (post-canonical-compiler / security hardening baseline)

Status snapshot as of current deployed state, after the canonical CRDT/headless
ProseMirror compiler work and the synthetic quick-link security hardening.
This is the master index — deep specs for individual items live in sibling
docs and are linked below. Update this file's status column as items move.

## How to read this doc
- **Owner** is the area responsible: backend, frontend, sync/CRDT, MCP, security or infra.
- **Spec** links to a dedicated doc where one exists; items without one get a spec before implementation starts.
- Priority order within P0 is the build order — items are sequenced so each protects the human-agent collaboration demo and the canonical CRDT/headless-ProseMirror model, which is the patentable core.

---

## P0 — Still Pending

| # | Feature | Owner | Spec | Status |
|---|---|---|---|---|
| 1 | Proposal accept/reject E2E hardening | backend, sync, frontend | [proposal-accept-blockid-migration.md](./proposal-accept-blockid-migration.md) | Backend migration **implemented**: blockId+fingerprint required at creation, accept uses `/blocks/by-id/{blockId}`, stale/metadata conflicts keep proposal pending, `accept-destructive` endpoint added with separate owner-level permission check + distinct audit event. 8 new backend tests, 72/72 passing. Known gap: destructive accept only works for `full_replacement` proposals — sync's by-id block endpoint has no metadata override yet (apps/sync work, not started). Browser+MCP E2E test coverage still pending. |
| 2 | Richer inline text compiler | sync/CRDT | [inline-text-carry-forward-and-stable-block-ids.md](./inline-text-carry-forward-and-stable-block-ids.md) | MVP case (same block/attrs, single text-run) shipped. Multi-run diffs, partial marked-text edits, link/inline-code preservation across smaller spans pending. |
| 3 | Metadata-aware review workflow | backend, sync, frontend | [proposal-accept-blockid-migration.md](./proposal-accept-blockid-migration.md) §3 (destructive accept) | Fail-closed block on backend/sync exists. Explicit human-approval UI flow pending; backend `accept-destructive` endpoint pending. |
| 4 | Comment anchor preservation lifecycle | backend, sync/CRDT | [comment-anchor-preservation.md](./engineering/comment-anchor-preservation.md) | Backend schema fields + creation capture + orphan-report endpoint pending (this session). Sync-side orphan detection (Yjs relative-position resolution) not started. |
| 5 | Agent identity polish | frontend | — (needs spec) | Backend/MCP/audit data already carries agent name, model, human owner. Frontend display polish pending everywhere. |
| 6 | Full Playwright demo suite | frontend, QA | — (needs spec) | Unit/integration + live MCP/browser smoke coverage exists (`scripts/e2e-mcp-browser-collab.mjs`). Full Playwright browser suite over the public demo path pending. |

## P1 — Strong Next Features

| # | Feature | Owner | Notes |
|---|---|---|---|
| 1 | Real Auth0 production browser config | infra, security | Prod currently runs demo-auth mode; no `NEXT_PUBLIC_AUTH0_CLIENT_ID` configured. Needs real Auth0 SPA client ID wired into deploy env. |
| 2 | Agent Access tab completion | frontend, backend | Panel exists. Needs richer owner/admin workflows: per-agent tool grants, revocation UX, pending-request visibility, policy explanation. |
| 3 | Document URL native MCP handoff | backend, MCP, frontend | Quick-link/doc-link path works. Needs productized "paste doc URL into agent → agent requests scoped access → human approves code" flow. |
| 4 | Markdown import/export polish | backend, sync | Canonical export implemented. Import UX, import conflict behavior, and rich-Markdown test coverage pending. |
| 5 | Cross-document search | backend, frontend | Product spec exists. Not P0 unless collaboration demo is already stable. |
| 6 | Mentions for users/agents | backend, frontend, MCP | `@agent` mention parsing exists in comment creation (`main.py` mention-token matching against active agent sessions) but agent watch-loop/notification behavior is future work. |
| 7 | External tool governance | backend, security | User-added tools off by default. Needs workspace approval, document policy, per-tool audit before exposing. |

## Post-MVP

- Git sync / commit-back
- Graph hierarchical access control
- Watermarked agent-to-agent document messages
- Self-updating documents via GitHub/Jira/Linear
- OKF / active knowledge web support
- Full SSO/SCIM/billing/mobile/Word export

---

## Sequencing rationale

**Comment anchor preservation + proposal accept/reject E2E are the next segment.**
Both directly protect the human-agent collaboration demo and the canonical
CRDT/headless ProseMirror model:

- Anchor preservation ensures agent edits never silently destroy audit
  context (a comment whose anchor vanishes with no record is an audit gap —
  exactly the kind of gap that undermines the "every write is
  auditable/compensatable" principle this backend is built on).
- Proposal accept/reject hardening is the mechanism by which agent-authored
  changes are allowed to touch canonical state at all — until it uses stable
  `blockId`+`fingerprint` instead of positional `blockIndex`, accepted
  proposals can silently apply to the wrong block after concurrent edits,
  which is a correctness bug at the center of the multi-agent story.

Everything else in P0 (identity polish, Playwright suite) is UI/QA polish on
top of a backend/sync surface that must be correct first.

## This session's scope

Backend-owned pieces landed or in progress in `apps/api/main.py`:
1. Comment schema: `quotedText`, `quotedNodeId`, `anchorState` captured at
   creation; `GET /comments` filters to `anchorState=active` by default with
   `include_orphaned=true` opt-in.
2. New internal endpoint for the sync service to report orphaned anchors
   (`POST /internal/documents/{id}/comments/{id}/orphan`), service-token
   authenticated, matching the existing `/internal/documents/{id}/edit-event`
   pattern. Emits `comment.anchor_deleted` audit event.
3. Proposal accept blockId+fingerprint migration: see dedicated spec —
   implementation is the next step after this doc.

Out of this session's scope (belongs to other agents):
- Yjs relative-position orphan *detection* algorithm — sync/CRDT agent, in
  `apps/sync`.
- Frontend rendering of orphaned comments, destructive-accept confirmation
  UI, agent identity display polish, Playwright suite — frontend agent.
