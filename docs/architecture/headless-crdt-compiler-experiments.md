# Experiments on Insync's Headless CRDT Markdown Compiler

**Date:** 2026-09-17

## Abstract

This report evaluates Insync's current headless compiler path for applying Markdown and block-scoped edits to the canonical Yjs document. Focused in-memory experiments show that the implementation preserves unchanged top-level block identities during ordinary full-document edits, rejects stale full-document and block-scoped writes, retains inline Yjs attributes for supported single-text-run edits, and broadcasts server-originated changes as Yjs updates that converge in a second document. A no-op round trip now preserves block identities without broadcasting, including a mixed bullet/task-list case that originally exposed a projection-stable but identity-unstable rebuild. The implementation is therefore a useful MVP compiler slice, but it is not yet a general ProseMirror transaction compiler and still has projection, metadata, and cross-service contract gaps.

## Motivation

Insync requires one canonical collaborative document while exposing Rich Text, Markdown, MCP, snapshot, and export projections. Markdown cannot become a second source of truth, and server-side agent or proposal writes cannot bypass the CRDT update path. The practical question for this investigation was narrower than proving arbitrary edit equivalence: does the existing sync-service compiler preserve useful CRDT identity, reject stale or unsafe edits, and propagate authoritative updates for the MVP's Markdown and agent workflows?

## System Overview

The canonical state is the Yjs `Y.XmlFragment("default")` held by the sync service. The relevant write paths are:

1. **Full Markdown apply.** `document_gateway::apply_markdown_proposal` reads the current canonical Markdown projection and verifies `baseMarkdownHash`. The Markdown is parsed into ProseMirror JSON, then `try_apply_top_level_merge` preserves a common top-level prefix and suffix while replacing the changed middle range. The resulting Yjs update is broadcast to connected clients.
2. **Block-scoped edit.** `apply_block_edit_by_id` resolves a stable `attrs.blockId` under the room write lock and verifies the caller's block fingerprint. Supported single-text-run edits mutate the existing Yjs text and carry its formatting attributes forward. Structural replacements reject metadata-bearing content when preservation cannot be proven.
3. **Canonical read.** `read_markdown_projection` derives ProseMirror JSON and Markdown from the Yjs document and returns the projection hash used for optimistic concurrency.
4. **Broadcast.** Server-originated writes publish an encoded Yjs sync update on the room broadcast channel, allowing browser or service clients to converge through the same CRDT mechanism.

This is an MVP compiler with targeted identity-preserving behavior. It does not compile arbitrary ProseMirror steps into minimal Yjs operations.

## Experiment Setup

The experiments use in-memory sync-service `AppState` rooms and real `yrs::Doc` instances. No API, browser, Redis, or external persistence service is involved. Five focused tests were added to `apps/sync/src/blocks.rs`:

- A full-document proposal that changes one middle block and checks the IDs of unchanged prefix and suffix blocks.
- A no-op canonical Markdown apply over simple headings, paragraphs, blockquotes, and code blocks.
- A no-op canonical Markdown apply over adjacent bullet and task-list content.
- Replay of the broadcast update from a server-side full Markdown apply into a second Yjs document.
- Replay of the broadcast update from a server-side block edit into a second Yjs document.

Existing compiler, gateway, and block tests provide additional coverage for stale hashes, stale block fingerprints, concurrent edits to different blocks, inline attribute carry-forward, and fail-closed metadata handling.

The verification commands were:

```bash
cargo test --manifest-path apps/sync/Cargo.toml pm_transaction_compiler -- --nocapture
cargo test --manifest-path apps/sync/Cargo.toml document_gateway::tests -- --nocapture
cargo test --manifest-path apps/sync/Cargo.toml blocks::tests -- --nocapture
cargo test --manifest-path apps/sync/Cargo.toml -- --nocapture
```

The focused runs passed with 2 compiler tests, 4 document-gateway tests, and 30 block tests. The final full sync-service run passed all 45 tests with no failures. It emitted two pre-existing warnings: an unnecessary `mut` in the legacy MCP module and an unread `role` field in the socket identity type.

## Results and Observations

| Experiment | Result | Observation |
| --- | --- | --- |
| Top-level middle-block replacement | Pass | Unchanged prefix and suffix block IDs were retained; the edited block received a new identity. The preservation report matched the actual retained regions. |
| Simple canonical no-op apply | Pass | Markdown hash and top-level block IDs remained stable, with no inserted or removed blocks reported. |
| Mixed bullet/task-list no-op apply | Fixed by no-op guard | Markdown and its hash remain unchanged; the sync service now returns the existing projection without rewriting Yjs or emitting a broadcast, preserving all block IDs. |
| Full Markdown server broadcast | Pass | Replaying the emitted Yjs update into a second empty document produced the same authoritative Markdown projection. |
| Block-edit server broadcast | Pass | Replaying the emitted Yjs update into a second empty document produced the same authoritative Markdown projection. |
| Optimistic concurrency | Pass in existing tests | Full-document writes reject stale Markdown hashes. Block-scoped writes reject stale fingerprints for the target block while allowing independent edits to different blocks. |
| Inline metadata preservation | Pass for the supported path | Single-text-run edits carry existing Yjs text attributes forward. Structural block replacement fails closed when metadata is detected and cannot be safely mapped. |

The positive results support a bounded claim: ordinary top-level Markdown proposal application and stable-ID block edits can preserve useful CRDT identity and distribute their authoritative result through Yjs updates. They do not establish that every Markdown-equivalent projection is structurally idempotent, which is why identical normalized Markdown now short-circuits before the compiler attempts structural replacement.

The mixed-list result is especially instructive. Projection equality is weaker than CRDT structural equality. Adjacent bullet and task-list Markdown can pass through parsing and serialization without changing visible Markdown while changing the ProseMirror/Yjs grouping used by the merge algorithm. The implemented no-op guard avoids that rebuild after the stale-base check, treating identical canonical Markdown as a semantic no-op.

## Limitations

1. **The compiler is intentionally partial.** Top-level common-prefix/common-suffix replacement and selected text edits are supported. Arbitrary ProseMirror steps, deep structural moves, and general mark-aware tree diffs are outside the current implementation.
2. **List identity relies on the no-op guard.** The mixed bullet/task-list experiment demonstrates why identical canonical Markdown must short-circuit before structural merge. Non-identical list normalization cases still need broader coverage.
3. **Top-level metadata detection is projection-based.** The Yjs-to-ProseMirror projection can omit raw Yjs text attributes. The full-document merge therefore may not detect every metadata-bearing range that the block-edit path's raw-Yjs scan would reject.
4. **Destructive proposal acceptance is inconsistent across services.** The architecture proposal describes an `allowMetadataAffectingChange` override, and the API sends it, but the sync service request type does not accept or apply that field. Unknown JSON fields are ignored, so metadata-bearing full replacements remain fail-closed despite the documented override.
5. **Browser Markdown paths need end-to-end confirmation.** Some web editor commit and export paths still appear to use the local Markdown draft. The API also enforces the browser commit's stale-base check only when the optional base hash is supplied. These paths can weaken the claim that every Markdown operation uses the canonical gateway contract.
6. **The MCP proposal schema is not fully aligned.** API block proposals expect `blockId` and `fingerprint`, while the MCP service still advertises or validates `blockIndex` in parts of its contract. Stable-ID guarantees cannot hold end to end until those schemas agree.
7. **A legacy MCP path remains risky if enabled.** The Rust sync service's legacy MCP implementation derives proposal text from `xml.get_string()` rather than the canonical Markdown projection. It should remain disabled or be migrated before being treated as a supported write path.
8. **The experiments are service-local.** They prove update replay and projection convergence between Yjs documents, not the complete API-to-sync-to-browser workflow, reconnect behavior, authorization, audit emission, or two-browser UI convergence.

## Next Steps

1. Add more no-op normalization cases for nested lists, marks, links, and code blocks.
2. Extend full-document safety checks to inspect raw Yjs metadata before replacing structural content.
3. Align the destructive-accept contract: either implement and test `allowMetadataAffectingChange` in the sync service or remove the unsupported claim and field from upstream callers.
4. Route browser Markdown commit and export through the canonical gateway with a required base hash for writes.
5. Align MCP and API block proposal contracts on stable `blockId` plus `fingerprint`, and retire or migrate the legacy Rust MCP projection path.
6. Add cross-service and browser tests covering MCP proposal creation, human acceptance, two-client convergence, stale proposal rejection, metadata-bearing edits, and audit attribution.

## Conclusion

Insync's current headless compiler demonstrates the essential architecture rather than a fake overwrite path: canonical Yjs state is projected to Markdown, checked writes are translated back into Yjs mutations, and server-originated updates can converge in another CRDT client. Its strongest behavior is stable top-level preservation around localized edits and fingerprint-protected block writes. The next correctness threshold is to make structural identity stable across all supported Markdown normalizations and to close the contract gaps around metadata overrides, browser commits, and MCP block proposals.
