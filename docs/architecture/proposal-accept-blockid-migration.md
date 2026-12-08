# Spec: Migrate Proposal Accept to Stable Block-ID + Fingerprint, Add Destructive Confirmation

Status: **implemented in `apps/api/main.py`** (this session). Sync-side caveat below under "Known residual gap" — read it before assuming destructive accept works for `block_patches` proposals.

## Problem

`apps/sync` already exposes a stable-block-ID edit surface:
`PUT /documents/{id}/blocks/by-id/{blockId}` with `expectedFingerprint`, and a
policy-aware merge (`pm_transaction_compiler.rs`) that fails closed on
metadata-affecting changes unless `allow_metadata_affecting_change: true` is
passed through `document_gateway.rs`.

`apps/api/main.py` does not use this surface for proposal acceptance:

- `POST /api/documents/{id}/proposals` still accepts `block_patches` shaped as
  `{blockIndex, beforeMarkdown, afterMarkdown}` (main.py:3565-3578) — no
  `blockId` or `fingerprint` field is required or stored.
- `POST /api/documents/{id}/proposals/{id}/accept` applies each patch via the
  **legacy positional** endpoint `PUT /documents/{id}/blocks/{block_index}`
  (main.py:3656-3663), not `/blocks/by-id/{blockId}`.
- `allow_metadata_affecting_change` is never sent from `main.py` — there is no
  code path that can ever set it `true`. No `accept-destructive` route exists.

Direct agent edits (`/agent-blocks/by-id/{blockId}/edit`, main.py:3198-3266)
already use the correct stable-ID + fingerprint shape. Proposals are the only
remaining caller on the old path, and the legacy positional block-edit route
(main.py:3278+) is already marked disabled for direct edits — proposals are
the last consumer keeping it alive.

## Required Changes

### 1. Proposal patch shape (`POST /proposals`)
Replace `blockIndex` with the required trio used elsewhere in the stack:
- `blockId` (string, required)
- `beforeMarkdown` (string, required)
- `afterMarkdown` (string, required)
- `fingerprint` (string, required) — current fingerprint the agent read before proposing

Reject with `400` if any field is missing or not a string. Keep
`proposalType: "block_patches"` as the discriminator; `full_replacement`
proposals are out of scope for this change (they already use
`baseMarkdownHash` + `/apply-markdown-proposal`, which is a separate,
already-correct path).

### 2. Normal accept (`POST /proposals/{id}/accept`)
For each patch, call:
```
PUT /documents/{docId}/blocks/by-id/{blockId}
{ "nextMarkdown": afterMarkdown, "expectedFingerprint": fingerprint }
```
(no `allow_metadata_affecting_change`, or explicit `false`).

Behavior on response, unchanged from current logic otherwise:
- `409` with a metadata-conflict shape → proposal stays `pending`,
  `reviewState: "metadata_review_required"`, return `409` to the caller with
  the existing `applyReport` shape (main.py:3675-3693 logic carries over
  as-is, just keyed by `blockId` instead of `blockIndex`).
- `409` for a stale fingerprint (block changed underneath the proposal) →
  proposal stays `pending`, `reviewState: "apply_conflict"`, `409` returned.
  This is the fix for "stale proposals must return a conflict and remain
  pending" — today a stale positional index silently reapplies to whatever
  block now occupies that index instead of detecting drift.
- All patches succeed → proposal `accepted`, audit event as today.
- **No partial application**: if any patch in a multi-patch proposal
  conflicts, none of the already-applied patches for that request should be
  treated as committed at the proposal level — keep collecting
  `apply_results` for the report, but the proposal must not transition to
  `accepted` and must remain `pending` for a retry. (Sync-side block edits
  that already landed before the failing patch are a known limitation of
  applying patches one-at-a-time; if this matters for correctness, consider
  either (a) sequencing patches so blockId collisions are impossible within
  one proposal, or (b) flagging this as a documented residual gap — do not
  silently claim atomicity that doesn't exist.)

### 3. New endpoint: destructive accept
`POST /api/documents/{id}/proposals/{id}/accept-destructive`

- Same auth/role check as `accept` (`editor` role required via
  `_require_doc_access`), **plus** an explicit additional permission check —
  do not reuse the plain `editor` gate as sufficient on its own. Recommend
  gating on a distinct capability (e.g. `documents:accept_destructive`) so
  ACL can restrict who may override metadata fail-closed behavior
  independently of general edit rights.
- Requires proposal `reviewState == "metadata_review_required"` from a prior
  failed `accept` call — reject `409`/`400` if called on a proposal that
  hasn't been through that state (prevents skipping the normal path).
- Sends `allow_metadata_affecting_change: true` on the `by-id` PUT for the
  conflicting patch(es) only.
- Audit event must be distinguishable from normal acceptance: use
  `block.proposal.accepted_destructive` (not `block.proposal.accepted`), and
  the audit payload must include `destructiveConfirmation: true`,
  `confirmingUserId`, `proposalId`, `proposerActor`, and the
  `preservationReport`/`applyReport` — this satisfies "audit records must
  include ... whether destructive confirmation was used."

### 4. Reject
No change — already status/audit-only.

## Non-goals for this spec
- Does not touch `full_replacement` proposals or `/apply-markdown-proposal`.
- Does not change `pm_transaction_compiler.rs` / `blocks.rs` merge logic —
  those already implement the policy this spec wires up.
- Does not implement multi-patch atomic rollback if that turns out to be
  infeasible in the current sync API — must be called out explicitly in
  `docs/architecture/decision-log.md` if left as a known gap rather than
  fixed.

## Test coverage to add
`apps/api/tests/` — extend proposal tests to cover:
- Create proposal with `blockId`/`fingerprint` (reject missing fields).
- Accept with matching fingerprint → applied, `accepted`.
- Accept with stale fingerprint → `409`, proposal remains `pending`,
  `reviewState: apply_conflict`.
- Accept on metadata-affecting patch → `409`, `reviewState:
  metadata_review_required`, proposal remains `pending`.
- `accept-destructive` on a proposal in `metadata_review_required` → applies
  with `allow_metadata_affecting_change: true`, proposal `accepted`, audit
  event is `block.proposal.accepted_destructive` with
  `destructiveConfirmation: true`.
- `accept-destructive` called without prior metadata-review state → rejected.
- `accept-destructive` called by a user without the destructive-accept
  capability → `403`.

## Verification commands
```
python3 -m py_compile apps/api/main.py apps/api/db.py
python3 -m unittest discover apps/api/tests   # 72/72 passing, incl. 8 new tests in test_proposal_accept.py
```
Rust/sync commands unaffected — no `apps/sync` changes were made (see gap below).

## Known residual gap: destructive accept is a dead end for `block_patches`

`apply-markdown-proposal` (used by `full_replacement` proposals) accepts
`allowMetadataAffectingChange` and threads it into
`pm_transaction_compiler.rs::merge_top_level`, which genuinely can override a
fail-closed decision. **The block-by-id edit path does not have this.**
`EditBlockRequest` in `apps/sync/src/blocks.rs` (used by both
`/blocks/{index}` and `/blocks/by-id/{blockId}`) has no
`allow_metadata_affecting_change` field, and `apply_block_edit_impl`'s
metadata check (`node_has_non_markdown_metadata` / `yjs_block_has_non_markdown_metadata`)
has no override branch — it always returns `EditBlockError::MetadataAffectingChange`.

Consequence, implemented and tested as fail-closed (not silently broken):
- `POST /proposals/{id}/accept-destructive` on a `block_patches` proposal
  whose conflict was a metadata-affecting change will call the same
  `/blocks/by-id/{blockId}` endpoint, get the same `409`, and the proposal
  **stays pending** — it reports
  `error: "destructive_accept_unsupported_for_block_patches"` in the conflict
  detail instead of quietly pretending to succeed. An audit event
  (`block.proposal.accept_destructive_failed`) is still recorded.
- `POST /proposals/{id}/accept-destructive` on a `full_replacement` proposal
  works end-to-end today (tested in `test_accept_destructive_succeeds_for_full_replacement_with_override`).

**To close this gap** (apps/sync scope, not backend): add
`allow_metadata_affecting_change: bool` (default `false`) to
`EditBlockRequest`, thread it through `apply_block_edit_impl`, and when true
force the existing structural-fallback branch (`xml.remove_range` +
re-insert) instead of returning `MetadataAffectingChange`. The merge function
`pm_transaction_compiler.rs::merge_top_level` already has the equivalent
override pattern to copy from.

Until that lands, the practical guidance for reviewers is: prefer
`full_replacement` proposals for any change a human might need to
destructively confirm, since only that path can actually be overridden.

## Live verification (this session)

Built `apps/sync` (`cargo build -p insync-sync`, warnings only, no errors)
and ran it alongside `apps/api` locally (real HTTP, no mocks) against a real
document:

- Seeded a doc via `/api/documents/{id}/markdown`, read real `blockId`s and
  `fingerprint`s from `/documents/{id}/blocks`, leased a real agent token via
  `/api/auth/lease` + `/confirm`.
- **Normal accept, `block_patches`**: proposal created with a real `blockId`
  + `fingerprint`, accepted, and the change actually landed in canonical Yjs
  state (`text_only_same_block_carry_forward` strategy) — confirmed by
  re-reading the markdown projection. Audit event captured proposer, deciding
  human, proposal ID, and preservation report correctly.
- **Stale fingerprint**: re-proposing against an already-superseded
  fingerprint produced a real `409 block_changed` from sync, proposal stayed
  `pending`/`apply_conflict` — verified via `GET /proposals`, not just the
  response body.
- **Reject**: confirmed proposal flips to `rejected` and the document content
  is provably unchanged afterward (re-read markdown projection).
- **Destructive accept, `full_replacement`**: real end-to-end success — a
  structural change was accepted with `allowMetadataAffectingChange: true`
  reaching the sync compiler.
- **Bug found and fixed by this live test**: `resultMarkdownHash` in the
  `block_patches` apply report was always `null` — the `/blocks/by-id`
  response has no markdown-hash field (unlike `/apply-markdown-proposal`).
  Fixed by fetching the post-apply projection explicitly
  (`_get_sync_markdown_projection`) when patches applied successfully.
  Re-verified live after the fix: hash now populates.
- **Not exercised live**: the `block_patches` metadata-affecting-change
  branch (`node_has_non_markdown_metadata` in `blocks.rs`) — triggering it
  for real requires a block carrying an actual `table`/`inlineDatabase`/
  `commentMark`/`authorship` node or mark in the live Yjs doc. Markdown-only
  proposals through this session's tooling couldn't produce one (a pipe-table
  markdown string parsed as a plain paragraph, not a `table` node, via
  `insync_markdown_core::markdown_to_prosemirror`). This branch is covered
  only by the mocked unit tests in `test_proposal_accept.py`, not by a live
  trigger. Real coverage needs either a comment attached via the Yjs
  relative-position anchor flow, or a markdown-core fix so pipe tables
  actually parse to `table` nodes.
