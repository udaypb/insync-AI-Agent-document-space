# Bounded collaboration regression simulations

This harness sends real authenticated Yjs protocol frames through the Rust sync server and reads its canonical Markdown gateway. It exercises `Y.XmlFragment("default")` in isolated `insync-doc-benchmark-<UUID>` rooms, matching the editor's document representation. Raw `ws` connections deliberately avoid browser BroadcastChannel shortcuts.

## Run locally

```sh
pnpm --filter @insync/benchmark test
cargo build --manifest-path apps/sync/Cargo.toml
pnpm --filter @insync/benchmark test:integration
node apps/benchmark/run-suite.js --scenario reconnect --repeat 10
```

The integration runner starts the actual debug Rust binary, an ephemeral local HTTP token-validation/audit stub, and clients. It disables S3, requires no credentials or production services, kills its child process on completion, writes one JSON object to stdout, and exits nonzero on any failure. `BENCHMARK_SYNC_BINARY` can select another already-built executable. The stub uses fixed editor/viewer identities; it does **not** test production API authentication, tenant ACLs, or audit persistence.

For an explicitly provisioned test service, invoke the client directly:

```sh
BENCHMARK_TOKEN='<editor token>' \
BENCHMARK_VIEWER_TOKEN='<viewer token>' \
BENCHMARK_SERVICE_TOKEN='<internal token>' \
BENCHMARK_URL='ws://127.0.0.1:4001' \
node apps/benchmark/index.js --clients 4 --edits 20 --seed 20261107 \
  --timeout-ms 10000 --scenario reconnect
```

The direct client creates a fresh synthetic room through the sync service; production APIs that enforce existing document metadata may reject it. Use the isolated runner for reproducible local testing. Do not point it at production.

## Inputs and bounds

- Clients: integer 2–32; default 4. Edits per client: integer 1–100; default 20. Maximum 3,200 unique edit markers per case.
- Seed: unsigned 32-bit integer; default `20261107`. A fixed PRNG, deterministic client IDs, and seeded actor/insertion ordering reproduce the operation schedule. Network delivery timing remains nondeterministic.
- Case deadline: 100–60,000 ms; default 10,000 ms. Every readiness/convergence wait uses the same deadline. A hard watchdog ends the process 500 ms later.
- Received WebSocket frame cap: 1 MiB. Protocol decoder checks truncation/overflow. Output contains metrics and hashes, never document bodies.
- Suite: default ten cases, maximum twelve selected/repeated cases; repetition count 1–10. Each subprocess has a 12-second timeout and 64 KiB output cap. The whole runner has a 180-second hard deadline. Server diagnostic tail is capped at 4 KiB in output.
- Node helper tests cover valid multibyte framing, invalid lengths, deterministic PRNG, and reversed/duplicate update integration.

## Default test matrix

| Scenario | Clients × edits | Exact invariant |
| --- | --- | --- |
| Concurrent paragraphs (three sizes) | 2×10, 4×20, 8×30 | Unique paragraph inserts survive; all canonical XML, decoded state vectors, text and backend Markdown match |
| Same-position collision | 4×20 | Every client inserts into offset zero of the same seeded XML text; every marker occurs exactly once |
| Reordered duplicate replay | 4×20 | Each client's dependent incremental updates are sent in reverse order, each twice; exact marker multiset survives |
| Offline reconnect | 4×20 | One client disconnects before editing; local offline edits rejoin via sync Step2 while the other clients edit |
| Viewer Step2 attack | 2; one attempted insertion | Unauthorized Step2 payload cannot mutate canonical Markdown; viewer remains connected and receives subsequent owner edits |
| Viewer update attack | 2; one attempted insertion | Unauthorized normal update cannot mutate canonical Markdown |
| Invalid token | 2; no permitted attack edits | Rejected client receives zero document frames; canonical state unchanged |
| Malformed frame | 2; one malformed + valid insertion | Overflowing varuint is ignored; a following valid update on the **same socket** reaches the canonical backend |

Permission tests use a same-socket relay barrier (or socket closure) to prove that the attack was processed before verification. Malformed-input tests require a valid subsequent mutation on that same socket, avoiding a false pass from an independently surviving send task. The four negative cases do not claim retention/convergence percentages: those fields are null.

Positive cases additionally restore an encoded snapshot into a fresh Y.Doc and compare XML, decoded state vector and projection. This is an **in-memory snapshot roundtrip**, not disk/S3/restart recovery.

## Result semantics

`schemaVersion: 1` defines one result per case. The suite adds `cases`, `passedCases`, `totalCases`, `passPercent`, and `passed`.

- `expectedTokens` = clients × edits. `observedTokens` counts markers in the first client's projection. `retainedPercent` counts distinct expected markers present there divided by expected markers; passing also requires exact marker multiset equality, so duplicates cannot pass.
- `convergedClients` counts clients matching the first client's XML, text, and decoded/sorted state vector. `convergencePercent` divides this by the case's client count. This alone is insufficient: `backendMatches` independently verifies backend Markdown, and exact expected markers must survive.
- `dispatchMs` measures local operation generation and network enqueue time; it is not server throughput. `convergenceMs` measures time from the end of dispatch until all invariants are observed, including polling and gateway request overhead. `elapsedMs` includes startup/authentication/seeding.
- `updateBytes` counts tracked incremental frames including the initial seed and replay duplicates. It excludes handshake, awareness/barrier, inbound traffic, and manually constructed attack frames; it is not total network usage.
- `snapshotBytes` is the first client's encoded Yjs v1 snapshot size; `snapshotRoundtrip` is reported for the six positive cases.
- Failures have `error` and bounded per-client token counts, XML/projection hashes, decoded state vectors, ready/closed flags, and the last independently observed backend hash/count. Nonzero exit status makes failures machine actionable.

## Limits and follow-up coverage

These are bounded regression experiments on a local debug build, not capacity estimates, production latency SLOs, or evidence comparing CRDTs with operational transformation. No CPU/RSS measurement is collected. Repeated measurements can characterize variance but do not imply production-scale guarantees.

Still required: actual browser/ProseMirror editing and Markdown toggle; deletes and rich-text marks; stale proposal acceptance; permissions/audit through the real API and MCP; large/slow receivers and broadcast lag; cancellation/fault injection; multi-node Redis; process restart and S3 restoration. Authorized offline Step2 changes currently skip edit-audit scheduling in the server and need separate remediation. The reconnect race regression supplies evidence for this particular schedule; passing runs do not prove all disconnect histories are safe.

## Backend fixes exercised

The suite exposed and now guards viewer Step2 write bypass, malformed length overflow, and a reconnect failure. The sync fix ignores read-only Step2 payloads while maintaining receive-only connections, validates length arithmetic, and subscribes to broadcasts before taking a single consistent initial snapshot/state vector. The initial subscription ordering race is source-confirmed; the single original failed reconnect run alone does not uniquely prove that race caused every possible reconnect failure.
