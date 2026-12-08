# Sync restart recovery

Sync hydrates a room on its first authorized access and checkpoints the full
Yjs state before broadcasting a change or returning a successful gateway write.
The checkpoint includes CRDT identities, deletions, pending updates, and the
pending browser edit-audit buckets. A verified actor snapshot, stable bucket ID
and version, before/latest Markdown, and history snapshot are committed in the
same atomic write as Yjs before a browser update is broadcast. Browser and
service credentials are not stored in checkpoints. Audit-history snapshot
objects still have their own format and lifecycle.

Use one sync writer per checkpoint store. Native local runs use
`INSYNC_SYNC_SNAPSHOT_DIR` (default `.insync-sync`). Docker Compose mounts the
`sync_data` volume. Production uses the bucket named by `BUCKET_NAME`, with
conditional writes under `canonical/`.

## Verify the restart path locally

```sh
python3 -m pip install -r apps/api/requirements.txt
pnpm exec playwright install chromium
INSYNC_E2E_BROWSER=1 pnpm e2e:oauth-mcp:local
```

The test starts loopback services with throwaway metadata and checkpoint
directories. It accepts an agent proposal, kills sync, and compares the
first post-restart MCP Markdown and hash before a browser joins. Two fresh
browser contexts then open the document and check convergence with MCP.
The script kills sync again and checks the browser edit's recovered hash.
Omit `INSYNC_E2E_BROWSER=1` to run the service-only version.

## Verify persisted offline edits after browser process death

```sh
INSYNC_E2E_BROWSER=1 INSYNC_E2E_BROWSER_CRASH=1 pnpm e2e:oauth-mcp:local
```

The optional gate owns and SIGKILLs a headless Chromium process after reconstructing
its committed IndexedDB Yjs updates and confirming the offline insertion has not
reached MCP, audit or the independent peer. It reopens the same disposable profile
with sync blocked, proves local hydration, then allows reconnect and verifies exact
Markdown/hash stability, peer convergence, human attribution and no duplicate audit
after reload. The subsequent sync restart also preserves the recovered edit.
Only the authenticated identity of the replacement page is retained in the recovery
audit; the original unsent page session is not preserved. Pending IndexedDB writes,
profile deletion, another user opening the profile and OS/power loss are outside
this gate. The harness does not launch or terminate a user's existing browser.

## Verify audit recovery before debounce

```sh
cargo build --manifest-path apps/sync/Cargo.toml --locked
node scripts/e2e-audit-recovery-local.mjs
cargo test --manifest-path apps/sync/Cargo.toml --locked
```

The process regression uses disposable local metadata/checkpoint stores and a
real authenticated WebSocket edit. It kills sync before the five-second audit
debounce, restarts with the API unavailable, then restores the API and requires
one correctly attributed audit row before reopening the document. It checks
canonical content, exact bucket/version/diff, credential absence, and replay
across another restart.

At startup, sync scans canonical checkpoints for pending buckets; recovery does
not require browser or MCP access. Discovery repeats every 30 seconds, paginates
S3 listings, verifies key/room bindings, and skips corrupt objects while each
corrupt room remains unavailable. Discovery and delivery run independently;
S3 list/object reads each have a two-second deadline. Delivery checks loaded
rooms every five seconds after the previous pass and waits for five seconds of
local edit inactivity. Live timing uses a monotonic clock; recovered pending
buckets are immediately eligible. API outages can extend delivery latency.

Failed API posts or history uploads leave the bucket pending for later passes.
History uploads have a three-second deadline and use version-qualified keys
(`snapshots/<document>/<event>-v<version>.ysnap`), so
a late upload cannot overwrite the history snapshot for a newer version.
Stable bucket IDs and versions reuse the API's existing idempotent history row.
A successful delivery is acknowledged by another atomic checkpoint; a crash
between post and acknowledgement safely replays that version. Concurrent newer
versions remain pending, and acknowledgement does not broadcast a document edit.
Historical replay uses identity verified when the edit committed, even if the
original browser credential has since expired or been revoked. The current
`INTERNAL_SERVICE_TOKEN` must be configured for delivery. Equal-version API
retries can refresh the row's delivery timestamps; they do not add another row.

Pending buckets are retained through outages, including rotated editing
sessions. Delivered buckets remain available for same-page session grouping and
are pruned on later editing after ten minutes of inactivity. Storage use can
grow during a prolonged delivery outage. Checkpoints are larger than raw Yjs
updates because they include pending history payloads. Single-writer storage
constraints continue to apply.

## First production rollout

The broad AWS deployment path now has a **temporary release lock**, not an
export validator. `infra/aws/deploy.sh` checks both `InsyncServiceStack` and
`InsyncDataStack` in `us-east-1` before builds, uploads, CDK or SSM. Either
existing stack blocks the run. Only an explicit missing-stack response for both
allows initial provisioning; discovery/authentication/transport errors deny.
There is no operator override and a nonempty `canonical/` prefix does not bypass
the lock or prove complete capture.

The standalone `bootstrap.sh` also denies before config writes, token rotation,
image pulls or restarts when `/opt/insync/docker-compose.yml` exists, when Docker
lists a sync container (running or stopped, identified by service label, image
or name), or when Docker inventory fails. A fresh/replacement host must also
prove the metadata table empty through a consistent unfiltered scan. Any record,
continuation key, malformed result or scan failure denies. This deliberately
blocks upgrades even after checkpoint-capable binaries exist, until a verified
cutover implementation replaces the lock. Raw CDK service/data updates bypass
the top-level guard and are unsupported until then. Existing S3/bootstrap copies
must not be used to work around it; this repository change cannot retroactively
protect an older script already downloaded on a host.

The independent frontend-only path remains available when no backend rollout
is needed: build `@insync/web` and run `npx cdk deploy InsyncWebStack --exclusively
--require-approval never` from `infra/aws`. Do not use broad `deploy.sh` for that
operation.

Read-only checks and focused regression tests:

```sh
bash infra/aws/bootstrap.sh --preflight-deploy
# On the target host (also refuses existing services):
bash /tmp/bootstrap.sh --preflight-bootstrap
node --test scripts/deployment-preflight.test.mjs
```

The first two commands only check prerequisites; an expected denial is not a
successful deployment or proof of document recovery. The tests use disposable
paths and fake AWS/Docker subprocesses to verify no mutation command is reached
for existing/unknown stacks, existing sync/data, or discovery failures, and that
verified empty initial-install preflights pass.

The pre-checkpoint service holds live Yjs rooms in memory. Historical audit
objects can miss browser edits and gateway writes. Before running
`infra/aws/deploy.sh`, establish a way to capture every live canonical room
while the old sync process stays online. Quiesce writes for the cutover, back
up the metadata and canonical Yjs state, and validate the captured state on an
isolated instance. Compare inventories, canonical state and Markdown before
switching traffic. A successful health check alone cannot validate document
recovery.

Once the checkpoint build is running, keep checkpoint storage and metadata
intact during upgrades. The audit-durability build reads legacy version-1
checkpoints and writes checksummed version-2 envelopes at the same
`canonical/<sha256-room-id>.yjs-v1` keys. The filename retains its original
suffix; inspect the header to identify the envelope version. Version 2 embeds
the room ID, canonical Yjs update, and audit outbox. Missing/malformed audit
state or a mismatched room binding denies hydration.

A rollback must use a build that reads version 2. Do not deploy the older
version-1-only binary after version-2 writes. Any conversion requires quiesced
writers and verified preservation of both canonical Yjs state and pending
audit records; stripping the envelope would lose pending attribution.

## Storage failures

An unavailable or invalid checkpoint prevents the room from opening. An
uncertain save fences the room for the lifetime of the process. Investigate the
storage error, preserve the checkpoint and any S3 versions, and confirm the
prior writer has stopped before restarting. The restarted writer loads the
stored checkpoint. Verify the document with a fresh browser and an authorized
Markdown read before reopening normal editing.

## Verify signed quick-link expiry and credential rotation

```sh
cargo build --locked --manifest-path apps/sync/Cargo.toml
node scripts/e2e-sync-credential-expiry-local.mjs
```

This disposable local API/sync gate waits for a real signed quick-link credential
to expire. It verifies denied reads, writes and new handshakes; explicit owner
rotation; retained Yjs replay with peer convergence; exact audit reconstruction;
and denial on a second protected document. No production credentials are used.
It verifies signed quick-link rotation separately from human Auth0 renewal.

## Browser credential lookup during reconnect

Each connected browser socket obtains its own credential. A pending lookup is
invalidated by disconnect, replacement or editor teardown; its result cannot
authenticate a later socket. A failed or empty lookup closes only the current
socket so the provider can retry with its existing backoff and a fresh lookup.
The mounted editor ID remains stable across those retries for audit attribution.
No credentials or credential-provider errors are logged by this handler.

Run `pnpm --filter @insync/web test -- src/lib/__tests__/sync-auth.test.ts`
for delayed lookup, replacement, teardown and transient failure regressions.
The Chromium OAuth/MCP harness covers ordinary offline reconnect separately.
These reconnect checks do not establish Auth0 refresh behavior after actual token
expiry. The optional browser-process crash gate above separately verifies recovery
of committed IndexedDB updates; pending writes and OS/power loss remain outside
that gate.

The crash fixture clears only Chromium tab-session restore metadata before launch;
IndexedDB and origin authentication storage remain in the same profile. It asserts
that startup pages are blank before installing sync routing, preventing a restored
tab from uploading edits before the local-hydration assertion.
