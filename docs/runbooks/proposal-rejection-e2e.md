# Agent proposal rejection gate

This isolated local gate covers required demo test 9: an OAuth-connected agent
proposes a Markdown edit and a human rejects it. It runs real API, MCP, and Rust
sync services against throwaway metadata and canonical checkpoint directories.
It does not contact production or change the document runtime.

Use Node 22 and installed workspace dependencies. Build the shared contracts,
MCP service, sync service, and browser Markdown WASM package using the repository
setup instructions before running. Chromium must be installed for browser mode.

```sh
pnpm --filter @insync/shared build
pnpm --filter @insync/mcp build
cargo build --manifest-path apps/sync/Cargo.toml
node scripts/e2e-proposal-rejection.mjs
INSYNC_E2E_BROWSER=1 node scripts/e2e-proposal-rejection.mjs
```

The service gate establishes real PKCE OAuth consent, a registered persona, a
proposal-only document grant, and a scoped MCP context. A viewer, an unrelated
human, and an agent cannot reject the pending proposal. Denial leaves the
proposal, document hash, and audit unchanged. The owner rejection persists
`rejected`/`resolved` with a `not_applied` report. Exactly one human decision
audit retains the original registered proposer snapshot. Repeated reject and
accept-after-reject requests return `400 proposal_already_resolved` without
additional audit or content changes. Rejection is allowed for commenter and
higher roles; this test's negative role is viewer.

Browser mode opens two separate Chromium contexts before proposing the change.
The owner opens the Edits panel and clicks the proposal's actual Reject button.
The pending card disappears; both editor texts and the canonical MCP/sync
Markdown and hash remain unchanged. Service-only mode rejects through the human
API and makes no browser verification claim.

The script chooses free loopback ports and cleans up processes and data on exit.
Failures print captured service logs. A separate worktree needs its own installed dependency directories and generated
shared/WASM artifacts; Turbopack rejects dependency symlinks outside its root.
`INSYNC_E2E_SYNC_BINARY` can select an already-built sync binary when another
run owns the shared build target. Run only one browser gate per worktree at a
time because Next writes its development cache there.

This gate does not verify production, commenter UI controls, process restart,
or audit crash durability. Those remain separate checks.
