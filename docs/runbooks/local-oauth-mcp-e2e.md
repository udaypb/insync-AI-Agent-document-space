# Local OAuth/MCP end-to-end harness

Run from the repository root after `pnpm install` with Python 3, Rust/Cargo, and Node.js available:

```sh
pnpm e2e:oauth-mcp:local
```

The command builds MCP and sync, starts the services on ephemeral loopback ports, and uses a server-issued demo identity with disposable metadata and checkpoint stores. Set `INSYNC_E2E_BROWSER=1` to include two fresh Chromium contexts with distinct server-issued human identities. See the [sync restart runbook](sync-restart-recovery.md) for setup.

The harness checks PKCE authorization, form-encoded code exchange, refresh rotation, default persona resolution, optional pairing, an agent access request and human approval, canonical Markdown read, an agent comment and proposal, human acceptance, audit attribution, sync restart and grant revocation. It also checks that one session cannot replay another session's document context or forge a session assertion using only the OAuth bearer. A nonzero exit is a failed E2E run.

Two independent human owners approve OAuth connections and persona grants in separate workspaces. Each agent can list, read, comment, and propose in its own document. Both agents receive the same not-found error for foreign and missing document IDs, and attempts to replay a foreign document context leave both documents and their audit histories intact.

The harness also exercises signed document quick links. A proposal-only link cannot write. An explicit edit link can update the current block version, and the audit records the quick-link integration and edit capability. Stale, cross-document, and revoked writes leave canonical Markdown and direct-write history intact. Direct editing through the account OAuth persona remains a separate capability.

Both modes exercise the live sync protocol with a human grant managed by the API. An existing socket downgraded to viewer can receive owner edits and cannot commit a state-bearing Step 2. After revocation, separate original sockets attempt an Update and a Step 2, and a passive original socket waits for a peer edit. The harness checks that both writes leave canonical Markdown and edit audit unchanged, that the passive socket closes without receiving the peer edit, and that a fresh connection receives no initial state. An authorized socket and MCP must both see the peer edit.

The browser run grants the second human editor access through the real API, waits for the owner's initial edit audit to settle, then takes the editor offline and explicitly closes its sync socket. The editor types through the Rich Text UI. The peer browser, canonical MCP projection, and audit response must remain unchanged until reconnect. The harness observes native WebSocket sends and requires a reconnect Sync Step 2 with no normal Update frames carrying the offline change. Both browser projections must converge, and MCP must contain the marker exactly once.

The reconnect must create exactly one finalized edit-history row attributed to the second human, with bucket version 1, the matching line actor, and a compact diff that reconstructs the exact before/after Markdown. A second idle reconnect must leave the complete audit response and canonical projection unchanged throughout a 6.5-second observation window, longer than the five-second audit debounce. The final hard sync restart also preserves the offline edit.

The default browser scenario covers reconnect within an open authenticated editor. Add `INSYNC_E2E_BROWSER_CRASH=1` alongside `INSYNC_E2E_BROWSER=1` for offline browser-process recovery. This option requires browser mode and fails rather than silently skipping it. The crash gate launches an owned Chromium child with a disposable persistent profile, types offline, reconstructs the committed IndexedDB updates to verify the marker, and kills that process with SIGKILL. The replacement process uses the same profile and user; sync is blocked until the editor visibly restores the offline marker. Then peer and MCP must converge exactly once, with an exact human audit diff and no audit changes during a subsequent reload observation window. The newly authenticated page owns the recovered audit bucket; this does not preserve the unsent original page's session identity. It tests committed IndexedDB edits, not keystrokes still pending local persistence or OS/power failure.

Reconnect after credential expiry remains a separate gate. Pre-debounce sync audit durability is covered by `node scripts/e2e-audit-recovery-local.mjs`; see the [recovery runbook](sync-restart-recovery.md). An independent protocol check exercises exact-byte replay and a viewer-forged Step 2.

This local test uses a synthetic human approval at the API boundary, not browser consent or the Codex CLI. Live OAuth consent still requires an explicit human approval. Session IDs are service-authenticated MCP assertions, not cryptographic proof of the underlying agent process; host-held credentials and multi-replica atomic token/pairing transitions remain separate hardening work. Pre-binding document contexts must be reconnected after rollout.

## Harness duration checks

Run `pnpm test:e2e-utils` for the focused polling regressions. Service readiness,
audit polling, and the idle-reconnect observation window use monotonic elapsed
time, so host wall-clock adjustments cannot prematurely exhaust their budgets.
A timeout remains a failed check; request and assertion errors propagate.

The November 18 investigation reproduced intermittent missing-audit timeouts,
then completed clean browser runs without a service change. Large wall-clock
jumps appeared in failed-run logs, but their causal role was not measured.
The duration fix prevents a demonstrated clock-adjustment failure in polling;
it does not establish the cause of every earlier timeout or prove audit crash
durability. Reproduce any recurrence with service logs before changing sync.

## Account persona direct edits

Run `cargo build --manifest-path apps/sync/Cargo.toml`, `pnpm --filter @insync/mcp build`, then `node scripts/e2e-persona-direct-edit.mjs`. Add `INSYNC_E2E_BROWSER=1` to verify two real browser editors converge after the MCP write; build the browser WASM artifact first with `wasm-pack build packages/markdown-wasm --target web --out-dir pkg`. This gate starts isolated loopback services with disposable state and uses real PKCE OAuth and server-issued human sessions.

OAuth clients must explicitly request `documents:write`. The consent page requires a separate direct-edit checkbox, and the server requires `confirmedDirectEdit: true` when approving that authorization. Default OAuth scopes retain read/comment/propose only. Existing connections keep their scope ceiling; revoke and reconnect a connection to approve broader OAuth scopes.

A human must separately grant a named persona edit access to the resource. Create/update grant and write access-request approval require `confirmDirectEdit: true`; the browser prompts with the persona and resource before submitting. Neither OAuth consent nor a grant alone provides edit permission. `insync.documents.connect` must explicitly request write scope; omitted requested scopes still exclude write.

`insync.documents.apply_markdown` requires `contextId`, current `baseMarkdownHash`, and `nextMarkdown`. It uses the existing hash-guarded canonical CRDT gateway, with trusted MCP session/context assertions and current persona grant checks. Successful writes emit `mcp.direct_write` under the registered agent identity. Stale hashes, mismatched sessions/resources, grant downgrade and revocation fail without a successful write audit. The new gate verifies canonical Markdown, exact persona attribution, unchanged audit on a stale retry, and denial after revoking the active context's grant. The HTTP regressions cover foreign owners and context assertions. No production authenticated check is implied by these local gates.

The direct-edit browser fixture is a plain document initialized through the authenticated human Markdown gateway. Both already-open browser editors must show the appended paragraph after the MCP apply and match each other. The existing metadata guard can reject a full Markdown apply on a browser-normalized PRD template with `metadata_affecting_change`; comments, tables, authorship and custom attributes must be preserved. This gate does not waive that guard or verify structural rewriting of those templates. Use proposals or supported targeted edits where full Markdown apply reports metadata review required.

The gate also checks two persona operations separated by a human Markdown mutation.
Each trusted operation diff must reconstruct its own canonical input and output
(normalizing a missing terminal newline), identify the named persona, and leave existing
baseline, first-operation and intervening human text outside the second operation's
changed lines. The first audit record remains unchanged. Stale and revoked attempts
must preserve audit history, and revocation must preserve final canonical Markdown.
Browser mode requires both editors to converge after the intervening human and
second persona edits. This checks operation attribution, not per-character CRDT
provenance or authenticated production behavior.

The crash fixture clears only Chromium tab-session restore metadata before launch;
IndexedDB and origin authentication storage remain in the same profile. It asserts
that startup pages are blank before installing sync routing, preventing a restored
tab from uploading edits before the local-hydration assertion.
