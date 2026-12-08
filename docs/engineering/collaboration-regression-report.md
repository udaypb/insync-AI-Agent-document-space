# Insync collaboration tests: what we tried and what happened

**Tested November 7, 2026.** We ran these checks against a real local Rust sync server. A small local service supplied test identities, so the results cover document synchronization and the sync server's write checks. They do not measure the deployed service.

## The result in one minute

We simulated people editing the **same document at the same time**. Each edit added a unique marker, such as `B2E7Z`, so we could tell whether an edit was lost or duplicated. After sending the edits, we compared every client's document with the server's Markdown version. We gave each test **10 seconds** to reach the expected result.

- **Before the fixes:** 7 of 10 checks passed (**70%**). A read-only client could change the document through a reconnect message; a malformed message broke its receiving connection; and one reconnect test left one of four clients out of sync.
- **After the fixes:** 10 of 10 checks passed (**100%**). Across the six editing checks, **580 of 580 unique edits** appeared exactly once, every client matched, and the server's Markdown matched too.
- **Repeat checks:** The reconnect test passed **10 more times**. Six save-and-restore checks **in memory** also matched. This does **not** test recovery after restarting the server.

These percentages mean **tests passed in this local run**. They are not estimates of production reliability.

![Seven of ten checks passed before the fixes; ten of ten passed after](collaboration-results/scenario-pass.svg)

## What each test did

For the first six tests, “pass” means **all expected markers appear exactly once**, all clients hold the same document, and the server returns the same Markdown. The numbers in the input column are the exact workload used in the recorded run.

| Test | Input | Expected output | Before | After |
| --- | --- | --- | --- | --- |
| Two editors type together | 2 editors add 10 markers each | All 20 markers; 2 of 2 clients match | Pass | Pass |
| Four editors type together | 4 editors add 20 markers each | All 80 markers; 4 of 4 clients match | Pass | Pass |
| Eight editors type together | 8 editors add 30 markers each | All 240 markers; 8 of 8 clients match | Pass | Pass |
| Editors type at the same spot | 4 editors insert 20 markers each at the start of the same text | All 80 markers appear once; 4 of 4 clients match | Pass | Pass |
| Messages arrive twice and out of order | 4 editors add 20 markers each; their update messages are replayed twice in reverse order | All 80 markers appear once; 4 of 4 clients match | Pass | Pass |
| One editor disconnects and returns | 4 editors add 20 markers each while one is offline, then that editor reconnects | All 80 markers; 4 of 4 clients match | **Fail:** only 3 of 4 matched | **Pass:** 4 of 4 matched |
| Read-only client tries a reconnect write | 1 editor seeds the document; 1 viewer sends one forged reconnect update | The viewer's text does not appear; the viewer can still receive changes | **Fail:** viewer changed the document | Pass |
| Read-only client tries a normal write | 1 editor and 1 viewer; viewer sends one normal update | The viewer's text does not appear | Pass | Pass |
| Client uses a bad token | 1 editor and 1 client with an invalid token | Invalid client receives no document state; document stays unchanged | Pass | Pass |
| Client sends a broken message | 1 editor sends a 13-byte malformed length, then a valid edit on that same connection | Server rejects the broken message and accepts the following edit | **Fail:** receiving task panicked | Pass |

The six editing tests account for **20 + 80 + 240 + 80 + 80 + 80 = 580** unique markers. All six also passed an in-memory save-and-restore check. The chart below shows how long each editing case took **after its last edit was sent** to reach the expected result in one local run. The tests used different amounts of work, so these bars do not show how performance changes with client count alone.

![Time from the last sent edit until all clients and the server matched](collaboration-results/convergence-time.svg)

## Fixes and next actions

**P0** means address before relying on a backend restart or a complete audit trail. **P1** means the next reliability and security checks. The first production cutover depends on item 4's rollout gate.

1. [x] **Stop viewer writes through reconnect messages — fixed.** The server used to accept a read-only client's reconnect update as a document edit. It now ignores that update and keeps the viewer connected to receive changes. **Proof:** the forged-write test failed before and passed after.
2. [x] **Reject broken message lengths safely — fixed.** A 13-byte message made the receiving task panic. The server now rejects malformed lengths without panicking. **Proof:** the parser test passes, and a valid edit sent on the same connection after the bad message reaches the document.
3. [x] **Make the initial sync consistent — fixed for this test.** The server now starts listening for changes before it takes the initial document snapshot. **Proof:** the reconnect test went from 3 of 4 matching clients to 4 of 4, then passed 10 more runs. The first failure's exact cause was not isolated, so this test stays in the release suite.
4. [x] **P0: Restore documents after a server restart.** Verified a hard process restart with the local store and an isolated S3 bucket. Two fresh browser contexts displayed the restored document and converged after a browser edit. MCP read the same Markdown hash after each restart. **Production rollout remains gated** on capturing and validating live rooms from the pre-checkpoint service. See the [restart runbook](../runbooks/sync-restart-recovery.md).
5. [x] **P0 offline edit auditing, verified November 16.** A distinct server-issued human identity receives an editor grant, types while its sync socket is closed, and reconnects through Step 2. The peer browser and MCP converge. Exactly one version-1 edit-history row records that human and a diff that reconstructs the Markdown change. An idle reconnect preserves the audit response beyond the five-second debounce. The offline edit also survives an abrupt sync restart. Rerun with `INSYNC_E2E_BROWSER=1 pnpm e2e:oauth-mcp:local`. See the [local harness runbook](../runbooks/local-oauth-mcp-e2e.md).
6. [x] **P1 open-socket revocation, verified locally November 16.** Against the real API, a revoked editor's original socket received a peer update before the fix. The same regression now verifies that separate existing sockets cannot commit Update or Step 2 frames, that an idle revoked observer receives no later peer state, and that reconnect discloses no snapshot. Authorized peers and MCP converge, rejected edits produce no edit audit, and a downgrade to viewer preserves reads. Production requires the checkpoint cutover in item 4.
7. [x] **P1 slow-client document catch-up, verified locally November 17.** The real WebSocket handler previously closed an authorized reader after 160 committed inserts and a deletion overran its queue. The same socket now receives a canonical Yjs update, matches the server's Markdown and state vector, and receives both an edit committed during recovery and a subsequent live edit. Revocation, authorization service failure, and a fenced room block catch-up state. Missed presence frames can be skipped. Rerun with `cargo test --manifest-path apps/sync/Cargo.toml slow_socket`.
8. [x] **P1 two-workspace agent isolation, verified locally November 17.** Two owners approve separate OAuth connections and grants. Their agents can act on their own documents. Foreign and missing document IDs now produce the same response, and replaying another connection's context cannot read, comment, or propose. The harness checks canonical changes and agent/human audit attribution after acceptance, plus grant revocation across open sessions. It also verifies proposal-only denial, a fingerprint-guarded edit, edit audit attribution, and revocation through a signed document quick link. See the [local harness runbook](../runbooks/local-oauth-mcp-e2e.md).

9. [x] **Human actor-history resource visibility, verified locally November 18.** An unrelated server-issued human session was denied a private document's audit endpoint but could retrieve its history by querying the owner's actor key. Actor history now filters each event through current document, workspace, or folder access. Authorship grants no continuing access after revocation or ownership transfer. Missing/deleted resources, malformed event bindings, and conflicting explicit workspace IDs are hidden. Folder ancestors are resolved within the original workspace before consuming grants. Real HTTP regressions also cover agent actor keys, inherited shares, cycles, unchanged stored history, and `since`. Rerun with `python3 -m unittest discover -s apps/api/tests -p test_actor_history.py -q`. Production verification remains subject to the safe cutover gate in item 4.

10. [x] **Pre-debounce edit-audit crash durability, verified locally November 19.** The old process recovered canonical text after a hard kill before the five-second debounce but lost its edit audit. The version-2 checkpoint now atomically includes verified actor/page buckets with Yjs state. Startup discovers and retries pending audits without a client reopening the document. A real-process regression kills sync after canonical visibility, restarts while the API is down, restores the API, and requires one finalized history row with the exact verified actor and canonical diff. Another hard restart preserves that row; checkpoints contain no browser or service credentials. Rerun after building sync with `node scripts/e2e-audit-recovery-local.mjs`. Production deployment remains subject to item 4's live-room capture gate.

Account OAuth persona direct editing now supports explicit OAuth write consent, a separately confirmed persona/resource edit grant, and a write-scoped context. The `insync.documents.apply_markdown` tool reuses the canonical CRDT gateway with a current Markdown hash and agent audit attribution. Local service coverage verifies consent, default denial, canonical apply, stale rejection and revocation; see the account persona gate in the [local harness runbook](../runbooks/local-oauth-mcp-e2e.md).

## How to rerun the checks

From the repository root:

```sh
cargo build --manifest-path apps/sync/Cargo.toml
cargo test --manifest-path apps/sync/Cargo.toml
node --test apps/benchmark/protocol.test.js
node apps/benchmark/run-suite.js > /tmp/insync-collaboration-results.json
node apps/benchmark/run-suite.js --scenario reconnect --repeat 10 > /tmp/insync-reconnect-results.json
```

The runner starts its own sync server and temporary identity service. It uses a fresh document for each test, prints JSON results, and exits with an error if a check fails. It accepts **2–32 clients**, **1–100 edits per client**, and a **100–60,000 ms** per-test deadline; this recorded suite used **2–8 clients**, **1–30 edits per client**, and **10,000 ms** per test. An input of `--clients 33` was rejected with exit code 1. The full suite has a three-minute deadline.

The recorded [before results](collaboration-results/before-2026-11-07.json), [after results](collaboration-results/after-2026-11-07.json), [independent QA run](collaboration-results/qa-after-2026-11-07.json), and [10 reconnect repetitions](collaboration-results/reconnect-repeat-2026-11-07.json) are available for inspection. The full Rust sync suite passed **47/47** tests, the benchmark helper passed **2/2**, and selected API tests passed **55/55**; the selected API tests use a simulated sync connection. Run `python3 docs/engineering/collaboration-results/render_charts.py` to regenerate the SVG charts from the recorded results.
