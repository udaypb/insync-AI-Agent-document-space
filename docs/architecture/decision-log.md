# Architecture Decision Log

## 2026-10-12 - Scope Document Discovery to One Persona and Cap OAuth Authority

### Decision

Document listing resolves exactly one active persona on the authenticated connection and returns only that persona's covering grants. A single active persona is selected automatically; multiple active personas require `agentProfileId`. OAuth access-token authorization uses the intersection of issued credential scopes and persisted connection scopes. Existing connections cannot be reauthorized for broader scopes without a new connection approval path.

### Context

The shared MCP connection can contain several personas. Previously `documents.list` aggregated their grants, while an OAuth credential with narrow scopes could inherit broader connection scopes. Neither a profile selector nor an MCP transport session ID proves which agent within a shared connection is speaking.

### Options Considered

* Leave document listing connection-wide until verified persona claims exist.
* Filter listing by an explicit profile while treating selection as authorization proof.
* Filter listing by profile now, but state clearly that verified claims and session-bound contexts remain separate requirements.

### Final Choice

Use the third option and fail closed when a connection has multiple active profiles but no selector. Keep the OAuth credential's own scopes as a strict ceiling for every API call.

### Tradeoffs

Multi-persona clients must select a profile to list documents. A session with the shared OAuth bearer can still select another active profile, so this change limits accidental discovery but does not establish trustworthy per-agent identity.

### Follow-up Risks

* Enroll and verify per-agent credentials or require human pairing for clients that cannot attest identity.
* Bind document contexts and audit events to verified persona claims and distinct MCP sessions.
* Prevent same-bearer cross-session context replay before claiming per-session actor attribution.
* Improve the OAuth reauthorization retry path when a scope request is rejected after its code is consumed.


## 2026-10-06 - Preserve Legacy Quick-Link Validation Without Logging Bearer Secrets

### Decision

For quick-link validation, an Authorization bearer with the `temp_agt_` prefix
takes precedence. If the header contains another credential, the endpoint may
use the legacy `token` query parameter. A malformed quick-link bearer fails
validation even when a query token is present. API and nginx request logs record
the path without query values and retain request duration.

### Context

Current MCP clients send quick-link credentials in Authorization headers, but
legacy links still use a query token. An unrelated Authorization header could
mask a valid legacy token. Query-bearing request logs could disclose the bearer.

### Options Considered

* Remove query-token support immediately.
* Always prefer the Authorization header.
* Prefer a recognizable quick-link bearer and use the legacy query token only
  when the header is unrelated.

### Final Choice

Use the third option and sanitize both API and nginx access logs. Focused tests
cover the precedence rule and absence of sentinel credentials in API logs.

### Tradeoffs

Legacy query links remain transferable credentials in URLs. The compatibility
path should be retired when existing clients have migrated.

### Follow-up Risks

* Run `nginx -t` against the generated configuration on the deployment host.
* Continue reviewing any upstream access logs before enabling query logging.

## 2026-09-20 - Short-Circuit Identical Markdown Proposals

### Decision

After validating a proposal's base Markdown hash against the canonical Yjs
projection, return the existing projection when the normalized proposed Markdown
is identical to the current Markdown. Do not rebuild blocks or broadcast a Yjs
update for that semantic no-op.

### Context

Headless compiler experiments found that an unchanged mixed bullet/task-list
Markdown round trip could retain the same visible text and hash while rebuilding
a list block with a new CRDT identity. That can invalidate stable block IDs and
create unnecessary updates for collaborators.

### Options Considered

* Run every proposal through the structural merge compiler.
* Redesign list parsing and merge identity matching before allowing no-op applies.
* Short-circuit exact normalized Markdown equality after the stale-base check.

### Final Choice

Use the short-circuit in the sync document gateway. Stale proposals still fail;
identical current proposals preserve all existing top-level block IDs and emit
no broadcast. The compiler remains responsible for proposals that change text.

### Tradeoffs

This protects semantic no-ops with a small, testable guard. It does not make
Markdown parsing structurally idempotent for changed documents or solve nested
list identity preservation.

### Follow-up Risks

* Add normalization cases for nested lists, marks, links, and code blocks.
* Test live browser and MCP behavior around accepted proposals, including
  reconnect and concurrent edits.

## 2026-09-08 - MCP Connections Use Registered Agent Profiles

### Decision

Represent the durable MCP client connection and the visible agent persona as separate records. `AgentConnection` owns OAuth/token identity and tenant binding. `AgentProfile` owns the human-visible persona name, description, status, and profile id. Permanent grants and document contexts bind to both `connectionId` and `agentProfileId`.

### Context

Users need to connect an MCP client once, then see which agent persona it is registered as before granting workspace, folder, or document access. Treating the raw OAuth connection as the displayed collaborator made multiple personas under one client impossible and made the UI imply a stronger identity boundary than the backend enforced.

### Options Considered

* Keep persona fields on `AgentConnection`.
* Let agents self-declare persona names during MCP calls.
* Add server-owned `AgentProfile` records under each authenticated connection.

### Final Choice

Create a default profile when a connection is created or refreshed, allow humans to create additional profiles in Access Control, and require profile-bound grants and contexts for permanent connected-agent collaboration. MCP may omit `agentProfileId` only when the connection has exactly one active profile; when multiple profiles exist, MCP must pass the selected profile id and the API validates it belongs to the authenticated connection.

### Tradeoffs

This adds one more metadata record and one more user-facing step, but it makes the permission boundary match the UI. It also keeps demo and existing clients working through the default profile while giving production flows a clear path to named personas.

### Follow-up Risks

* The MCP protocol surface should add a dedicated profile-list/select helper so hosted clients can guide users cleanly when `agent_profile_required` is returned.
* Profile rename/history needs a deliberate audit/display snapshot policy before enterprise audit export.
* Shared generated contracts should replace the mirrored Python, MCP TypeScript, and web TypeScript definitions.

## 2026-09-08 - Access Control Owns Permanent Agent Collaborators

### Decision

Use Dashboard -> Access Control as the source of truth for permanent connected-agent collaborators. The Share modal may list connected agents and route users to the selected resource in Access Control, but it does not create permanent connected-agent grants inline. Document quick links remain a separate temporary bearer-link flow.

### Context

Users need to understand the difference between sharing a one-off document link with an agent and adding an OAuth-connected agent as a durable collaborator. Mixing both grant paths inside the Share modal made it unclear whether a user was creating a temporary document credential, a document-only permanent grant, or workspace-wide access.

### Options Considered

* Keep all agent grant actions inside the Share modal.
* Create a new dedicated agent-sharing page.
* Reuse Access Control as the one permanent-grant surface and keep Share focused on handoff.

### Final Choice

Access Control owns permanent agent grants for workspace, folder, and document targets. The Share modal distinguishes quick links from connected agents, lists connected agents automatically, and sends the user to Access Control for permanent collaboration management. Backend authorization remains unchanged: `AgentConnection`, OAuth credential records, grant records, covering-grant resolution, and audit events stay in the API metadata layer.

### Tradeoffs

This reduces modal complexity and gives users one place to reason about broad versus narrow agent access. It adds one extra navigation step from Share when managing permanent grants, but that step lands on the exact resource scope and avoids accidental workspace-wide permission changes from a modal.

### Follow-up Risks

* Access Control needs stronger visual treatment for inherited workspace/folder grants versus direct document grants.
* Full hosted-client E2E tests should cover the complete connect -> Access Control grant -> MCP read/comment/propose -> revoke path.
* Grant creation, revocation, and audit writes still need conditional transactions and an outbox before enterprise production scale.

## 2026-08-24 - Inline Database MCP Tools Use Shared CRDT Model

### Decision

Expose document-scoped inline database MCP tools through the live document Y.Doc and move the pure inline database model into `@insync/shared/document/inline-database`. The web editor and MCP server both import that shared model; MCP discovery lists only databases anchored by `inlineDatabase` nodes in the canonical document fragment.

### Context

The inline database implementation had a browser-side CRDT model and UI, but MCP agents could not discover or edit inline databases. Importing the React/Tiptap node view into MCP would couple server tooling to browser-only dependencies, while storing rows through API metadata would create a second source of truth.

### Final Choice

MCP document-link tools now expose `insync.document.databases.list/read/query` at read capability and row/column mutation tools at edit capability. Mutations call shared model functions against the synced Y.Doc with structured agent origins. The shared package emits `dist` JS/types so compiled MCP can import the model under plain Node.

### Tradeoffs

This keeps the feature narrow and CRDT-native, but direct database mutation audit remains best-effort through the existing agent-operation audit path until the API owns a first-class awaited database audit endpoint. Multi-select cells and view filters/sorts still retain known JSON last-writer-wins behavior.

### Follow-up Risks

* Replace best-effort audit calls with an API-owned permissioned database mutation gateway or awaited audit endpoint.
* Add Markdown placeholder serialization for inline database atoms so Markdown mode/export does not drop embedded databases.
* Move browser column creation/rename through the same duplicate-slug validation used by the shared agent model.
* Generate real `insync-markdown-wasm` bindings in build/deploy instead of relying on the placeholder package stub.

## 2026-08-12 - Server-Backed Human Onboarding Profile

### Decision

Persist human display name, onboarding completion, and product preferences on the server user record after Auth0 login. `/api/auth/me` remains the authoritative identity hydration endpoint, and `PATCH /api/auth/me` updates only the authenticated user's own profile.

### Context

After Auth0 login, the dashboard still rendered demo-oriented copy and some UI surfaces could fall back to localStorage identity labels. Auth0 claims are useful for first hydration, but they should not overwrite a name the user enters during onboarding.

### Final Choice

First-time non-demo users see an onboarding modal for display name, default document view, agent suggestion behavior, and activity digest. The API stores those preferences with `onboardingCompleted=true` and preserves the entered display name across later Auth0 hydrations. Blank display names fall back to the account email. Demo mode remains available through the demo workflow and continues to use demo identity labels only in that mode.

### Tradeoffs

This adds a small profile API before the full account-settings system exists. Preferences are real persisted values, but only onboarding and dashboard identity display consume them immediately.

### Follow-up Risks

* Remaining legacy document/share components still need to be migrated from localStorage display helpers to `useInsyncAuth()` or API-provided actor data.
* Account settings should expose profile/preference edits after onboarding.
* Preference values should be applied in the document editor default-view flow.

## 2026-08-07 - Treat Cross-Document Search As A Derived Projection

### Decision

Build cross-document search in staged releases. Level 1 is permission-filtered keyword search over document titles and the latest derived Markdown/plain-text projection. Level 2 adds a rebuildable index maintained by a worker. Level 3 adds hybrid semantic search and workspace Q&A with citations.

### Context

In-document search and replace is now an editor-local feature. The next product question is how users find knowledge across documents without opening each one. Search must support the workspace product direction without violating the core invariant that the CRDT-backed document remains the only canonical document state.

### Options Considered

* Query active browser/editor state only.
* Store a separate searchable copy as if it were source content.
* Derive searchable projections from canonical document state and metadata.
* Jump directly to semantic/vector search before keyword search and permissions are proven.

### Final Choice

Use derived search projections. The search index stores document ids, workspace ids, authorized metadata, normalized searchable text, snippets or snippet inputs, and stable anchor metadata where available. The index is disposable and rebuildable from canonical CRDT snapshots plus document metadata. Search APIs must resolve caller permissions before returning results or snippets.

### Tradeoffs

Starting with keyword search keeps the first release fast and understandable. It defers richer semantic discovery and workspace Q&A, but avoids building an expensive intelligence layer before ACL filtering, freshness, and result anchors are reliable.

### Follow-up Risks

* Snippet generation can leak content if performed before authorization.
* ACL changes must invalidate or re-filter indexed results quickly.
* Search query logging may capture sensitive document content and must be off by default or privacy-reviewed.
* Result anchors need durable block or section identifiers to survive document edits.

## 2026-07-15 - Derive Line-Level Diff Audit Metadata From Edit Events

### Decision

Store and return `lineChanges` as audit metadata on finalized edit-history events. Each line change derives from the compact event diff and carries the event actor snapshot, actor display name, exact change timestamp, bucket id, and event id. The existing diff modal renders this metadata behind a show/hide toggle.

### Context

The history diff modal needs to show who changed each displayed line and when, without creating a second diff UI or a second document source of truth. Current edit history is already a CRDT-derived audit projection: the sync service computes compact Markdown diffs from canonical Yjs state after an edit bucket settles.

### Options Considered

* Store a separate per-line document history timeline.
* Infer authorship client-side from collaborators or DOM state.
* Attach line-level display metadata to existing audit event diffs.

### Final Choice

Keep Yjs as the only canonical document state. Persist `lineChanges` on edit audit rows and generate fallback line changes from legacy `diff` rows on read. Group adjacent lines by identical actor and timestamp in the existing modal. This is event/bucket-level attribution, not CRDT operation-level blame.

### Tradeoffs

This gives auditable, user-facing line attribution for the current MVP diff window with minimal storage change. It does not prove per-character authorship inside a debounced edit bucket, and accepted proposal content changes still need explicit before/after audit capture if they must show textual diffs rather than decision metadata.

### Follow-up Risks

* Human display names are still demo-header metadata until production login derives identity server-side.
* Direct MCP write audit rows should be normalized to the same canonical actor shape.
* Audit and diff endpoints must remain document-authorized because line metadata exposes document content and actor history.

## 2026-07-14 - Use Managed Human Login With Insync-Owned Authorization

### Decision

Use a managed OIDC authentication provider for human login with Google and provider-managed email login. Store no login credentials in Insync. Persist only an internal `HumanUser` id, provider subject mapping, email, display name, optional avatar URL, verified email status, profile timestamps, workspace membership, document ACLs, grants, and audit events. Use Auth0 for Phase 1 and keep WorkOS AuthKit as the enterprise-later provider candidate behind the same adapter boundary.

### Context

The current web login is a demo flow that writes `insync_session_token` and `insync_user_id` to localStorage, and API/sync paths still trust client-supplied human identity headers in several places. MCP/agent OAuth is more mature and already separates agent identity, connection scopes, document grants, and audit attribution. Human login needs to become production-grade without weakening the document authorization and agent delegation model.

### Options Considered

* Build Insync-native email/password login.
* Use provider JWTs directly on every API and sync request.
* Use provider-hosted login and issue an Insync server-side session.
* Outsource workspace/document permissions to provider orgs or groups.

### Final Choice

Adopt provider-hosted login for humans and keep Insync as the authorization authority. Because the current web app is a static Next export, Phase 1 uses Auth0's SPA/OIDC flow and has the Python API validate Auth0 access tokens behind the same `current_user` adapter. WorkOS AuthKit remains the strategic B2B/enterprise candidate; provider groups may seed future membership flows but are not document ACLs.

### Tradeoffs

This avoids credential storage and accelerates Google/email login, but requires replacing demo auth assumptions across web, API, sync, and OAuth consent. A provider adapter adds a small abstraction now to prevent provider SDK objects from leaking into document permissions, audit, CRDT identity, or MCP delegation.

### Follow-up Risks

* Routes that currently trust `x-user-id` or skip ACL checks must be hardened during migration.
* Sync must authorize before applying CRDT updates and must not trust browser-supplied presence identity.
* CloudFront, local CORS, cookies, JWKS rotation, callback URLs, and secret injection need deployment validation.
* Legacy demo auth must remain local-only and disabled in hosted environments.

## 2026-07-11 - Inline Database CRDT Schema and Agent API Design

### Decision

Use proper `Y.Array<Y.Map>` throughout the inline database data model — columns, rows, views, and select options are all native Y types, not JSON-stringified nested arrays. Expose a name-keyed agent API so agents use column names (not internal IDs) for all read/write operations.

### Context

Adding an inline database as a Tiptap extension required a storage model that supports concurrent multi-agent edits without conflicts. The alternative was to store structural data (column list, view config) as JSON strings on a `Y.Map`, which would be simpler but would make concurrent additions by multiple agents produce last-write-wins conflicts on the same JSON blob.

The agent API design choice was between exposing internal CRDT IDs or human-readable column names. IDs are stable but opaque; agents querying the database state have no natural way to know them without first reading the schema.

### Options Considered

* Store columns/rows/views as JSON strings on `Y.Map` — simpler but LWW-conflicting.
* Use `Y.Array<Y.Map>` for structural arrays — conflict-free concurrent additions, more complex to read.
* Agent API keyed by column ID — stable but requires agents to parse schema before writing.
* Agent API keyed by column name/slug — ergonomic for agents, slug collision possible.

### Final Choice

`Y.Array<Y.Map>` for all arrays (columns, rows, views, select options). Multi-select cell values stored as JSON strings as a pragmatic exception — concurrent edits to the same multi-select cell are rare enough that LWW is acceptable, and proper `Y.Array` per cell would add significant complexity.

Agent API keyed by `nameToSlug(colName)` (lowercase underscored) using column names. All agent mutations pass `origin='agent'` to `ydoc.transact()` for audit attribution.

CRDT schema under `ydoc.getMap('db-${dbId}')`:
```
'title'        → string
'activeViewId' → string
'columns'      → Y.Array<Y.Map {id, name, type, width?, hidden?, options?: Y.Array<Y.Map {id,label,color}>}>
'rows'         → Y.Array<Y.Map {id, [colId]: primitive}>
'views'        → Y.Array<Y.Map {id, name, type, hiddenCols(JSON), filters(JSON), sorts(JSON), groupBy?}>
```

Agent API (exported from `apps/web/src/app/document/inline-database.tsx`):
- `dbGetState(ydoc, dbId)` — full state with column-name keys
- `dbAddRow(ydoc, dbId, values, origin?)` — values keyed by column name, returns rowId
- `dbUpdateRow(ydoc, dbId, rowId, values, origin?)` — partial update by column name
- `dbDeleteRow(ydoc, dbId, rowId, origin?)` — removes row
- `dbAddColumn(ydoc, dbId, col, origin?)` — adds column, returns colId
- `dbQuery(ydoc, dbId, opts?)` — filtered/sorted rows with name-keyed values

### Tradeoffs

Concurrent column additions and row additions are now conflict-free across multiple agents. The name-based agent API is readable and directly scriptable without first fetching a schema map. The tradeoff is that renaming a column changes the agent API key for that column; agents must re-discover the schema after a column rename.

### Follow-up Risks

- Multi-select cells stored as JSON strings will produce LWW conflicts if two agents write the same cell simultaneously; a full `Y.Array` migration is the hardening path.
- The agent API functions need to be wrapped as MCP tool handlers in `apps/mcp/` to be callable from agent sessions.
- Column slug collisions (`my col` and `my_col` both become `my_col`) are not yet detected.

## 2026-06-26 - Accepted Proposals Apply Through Hash-Checked CRDT Gateway

### Decision

Accepted proposed edits apply through the sync service canonical Yjs document gateway using `baseMarkdownHash` and full `nextMarkdown`.

### Context

The browser could accept/reject proposal records, but accepting a proposal did not mutate the document. A robust MVP needs human-approved agent edits to update the same CRDT document used by Rich Text, Markdown, MCP reads, snapshots, and collaboration, while preventing stale proposal application after intervening human edits.

### Options Considered

* Mark proposals accepted without changing document content.
* Apply Markdown directly in the API or browser.
* Apply a loose Markdown patch without a base version.
* Apply full next Markdown through the sync service only when the current canonical Markdown hash matches the proposal base hash.

### Final Choice

MCP proposal creation captures the current sync Markdown hash and stores `baseMarkdownHash` plus full `nextMarkdown`. API accept calls the sync service apply endpoint. Sync reads the current Yjs projection, validates the hash, converts `nextMarkdown` to ProseMirror JSON, replaces the canonical Yjs XML fragment in one transaction, and returns the new projection. API marks the proposal accepted only after sync succeeds.

### Tradeoffs

Full-document Markdown replacement is less granular than semantic patching, but it is deterministic, conflict-aware, auditable, and avoids pretending to merge ambiguous diffs. Stale proposals return `proposal_stale` instead of silently overwriting newer document state.

### Follow-up Risks

The next hardening step is better proposal UX for stale proposals: show current/base mismatch, allow agent or human rebase, and eventually support structured operations or verified diffs on top of the same hash-checked gateway.

## 2026-06-26 - Browser Proposal Sidebar Uses API Records

### Decision

Render proposed edits in the browser from `/api/documents/:documentId/proposals` and send accept/reject decisions to the API service instead of using local mock proposal state.

### Context

MCP proposal creation now writes API records with agent identity and audit events, but the editor sidebar still rendered `MOCK_PROPOSALS`. That meant MCP-created proposals could exist in the backend without appearing in the human review surface.

### Options Considered

* Keep mock proposals as a visual placeholder.
* Read API proposals but keep accept/reject local-only.
* Use API proposals as the live sidebar source and persist accept/reject through the API.

### Final Choice

The editor uses a proposal hook with SWR polling, renders pending API proposals, and calls the API accept/reject endpoints. The API persists decision status, decision timestamp, and deciding user ID before returning the updated proposal.

### Tradeoffs

The UI now reflects real agent-created records, but accepting a proposal currently only resolves the proposal status. Applying accepted proposal content to the canonical CRDT document remains a separate required slice.

### Follow-up Risks

The accept path must next apply proposal content through the canonical CRDT write gateway and record that document mutation as an auditable human-approved agent edit.

## 2026-06-26 - Standalone MCP Comments and Proposals Use API Write Paths

### Decision

Route standalone MCP comment and proposed-edit tools through the API service comment/proposal endpoints instead of returning local placeholder success responses.

### Context

After MCP reads were moved to the canonical sync Markdown gateway, the remaining standalone MCP write-like tools still reported success without creating browser-visible records or audit events. That left agent comments and proposals outside the product review model.

### Options Considered

* Keep placeholder MCP success responses until the full token service exists.
* Let MCP write directly to local files or browser-facing stores.
* Make MCP call the API service and require an MCP bearer token plus explicit comment/proposal scopes.

### Final Choice

MCP now POSTs comments and Markdown proposals to the API service, forwarding the bearer token, agent identity headers, and required scope. The API validates the token shape/scope for the MVP demo path, stamps server-side agent actor metadata, persists the records, and emits the existing audit events.

### Tradeoffs

This removes the fake MCP action path and makes the browser-visible review model the integration boundary. The current token validation is still MVP-grade: demo `mcp_token_*` tokens are scoped by forwarded metadata rather than persisted/revocable token records.

### Follow-up Risks

Replace demo token validation with persisted MCP token records, document visibility checks, workspace/role enforcement, and audit event payloads that include stable event types in addition to UI action text.

## 2026-06-25 - Standalone MCP Reads Use Sync Markdown Gateway

### Decision

Route `insync.documents.read_markdown` in the standalone MCP service through the sync service Markdown gateway instead of maintaining an MCP-local Markdown projection.

### Context

MCP reads must reflect the same live Yjs document state that browser collaboration uses. The previous standalone MCP implementation returned hardcoded Launch Plan Markdown, which made MCP a separate read path and could diverge from active browser edits.

### Options Considered

* Keep hardcoded/demo Markdown in the MCP service.
* Let MCP read a separate metadata/API text field.
* Make MCP call the sync service projection endpoint backed by the canonical Yjs room.

### Final Choice

MCP calls `GET /documents/:documentId/markdown` on the sync service via `SYNC_URL`. The returned payload includes the document ID, canonical room ID, projection type, projection source, and Markdown content.

### Tradeoffs

This makes MCP reads dependent on sync service availability, but it keeps browser, export, and agent-read paths converging on the same canonical document state instead of adding another source of truth.

### Follow-up Risks

The standalone MCP service still needs token-scope enforcement against real token records, document visibility checks, and comment/proposal write paths through the permissioned API service. Accepted proposal application must continue through the CRDT write path, not direct Markdown overwrite.

## 2026-06-21 - Free-Tier Infra: EC2 + nginx + KeyDB instead of Fargate + ALB + ElastiCache

### Decision

Replace ECS Fargate, NAT Gateway, Application Load Balancer, and ElastiCache with a single EC2 t2.micro instance running Docker Compose, nginx as a reverse proxy, and KeyDB as the Redis-compatible cache.

### Context

The original AWS CDK stacks used Fargate (4 tasks), a NAT Gateway, an ALB, and an ElastiCache t3.micro — totalling ~$95/month at minimum. This is cost-prohibitive for a dev/MVP environment where the service is public-facing and doesn't require the isolation that private subnets provide.

### Options Considered

* Keep Fargate + ALB + NAT but reduce task sizes.
* Move to AWS Lightsail (~$3.50–10/month, but less CDK-composable).
* Single EC2 t2.micro with Docker Compose + nginx + KeyDB.

### Final Choice

Single EC2 t2.micro in a public subnet (no NAT), nginx for path-based routing, KeyDB per-node as a drop-in Redis replacement.

**CDK stack changes:**
- `NetworkStack`: `natGateways: 0`, public subnets only, ECS cluster removed.
- `DataStack`: ElastiCache and its subnet group/security group removed. DynamoDB and S3 unchanged.
- `ServiceStack`: Full rewrite — EC2 t2.micro with UserData that installs Docker + Compose, writes `docker-compose.yml` (keydb, api, sync, mcp, worker, nginx) and `nginx.conf`, then starts all services. IAM role grants DynamoDB read/write and S3 read/write. `albDnsName` export kept as EC2 public DNS so `WebStack` requires no changes.
- `WebStack`: No changes (CloudFront still routes `/api/*`, `/ws/*`, `/mcp/*` to the backend origin).

### Tradeoffs

- **Cost**: $0/month for first 12 months (t2.micro free tier), ~$10/month after (EC2 + S3/CloudFront).
- **Scale**: One instance handles ~5–20 concurrent users comfortably. Scaling path: convert to ASG, KeyDB auto-discovers peers via EC2 tags, active-active replication kicks in with zero code changes.
- **No private subnets**: Services are reachable directly but security groups restrict inbound to 80/443/22 only. Acceptable for a public app at this scale.
- **t2.micro RAM constraint**: 1 GB shared across 6 containers (api, sync, mcp, worker, nginx, keydb). Node.js services should run with `--max-old-space-size=128`. Rust sync service is very lean.

### Follow-up Risks

- `docker-compose.yml` uses `build: context:` paths that require source code on disk. Before `docker-compose up` works in production, services must be either pushed to ECR and pulled by image tag, or source code must be copied from S3 at instance boot.
- UserData runs once at first boot. Updates to config require SSH + manual `docker-compose pull && docker-compose up -d`, or a new EC2 instance via CDK replace.

## 2026-06-14 - MCP Agent Actions and No-Bypass Write Guard

### Decision

Expose MCP comment and Markdown proposal tools as scoped, auditable agent actions, but keep `insync.documents.apply_markdown` non-mutating until a canonical CRDT write gateway exists.

### Context

The audit plan for MCP must verify token scopes, distinct agent identity, audit-safe response shapes, and no document-state bypass. The current MCP service is demo-adapter backed and can safely create comment/proposal records, but it cannot yet update the live Yjs document state.

### Options Considered

* Let MCP overwrite Markdown directly in the demo adapter.
* Hide direct write support until CRDT writes are implemented.
* Register the direct write tool, require `documents:write`, emit an audit event, and return a blocked non-mutating result.

### Final Choice

Register the MVP MCP tools and require the matching scope for each. Comments and proposals return agent-authored records plus audit events. Direct Markdown apply requires `documents:write` but returns `not_applied` with `crdt_write_gateway_required` so MCP cannot create a second source of truth.

### Tradeoffs

Agents can exercise the intended write authorization surface before mutation support exists, but direct apply is not yet useful for changing content. The proposal path remains the safe MVP route for agent-authored document changes.

### Follow-up Risks

The backend/API and CRDT services must provide a permissioned mutation gateway before `apply_markdown` can change document content. That gateway must preserve snapshot/version checks and write audit events without last-write-wins overwrites.

## 2026-06-13 - Monorepo Service Boundaries

### Decision

Use a pnpm monorepo with separate apps for web, API, sync, MCP, and worker services plus shared packages for contracts, editor helpers, CRDT helpers, and test utilities.

### Context

Insync needs separate browser, service, sync, and agent-client responsibilities. Combining these too early would make it easy to bypass permission checks or create separate document state paths.

### Options Considered

* Single Next.js app with API routes.
* Monorepo with explicit service boundaries.
* Polyrepo split by service.

### Final Choice

Use the monorepo with explicit service boundaries.

### Tradeoffs

The monorepo has more initial scaffolding than a single app, but it preserves the target ECS/Fargate deployment shape and keeps MCP/sync concerns separate.

### Follow-up Risks

Need shared contracts quickly so services do not drift.

## 2026-06-13 - CRDT Choice for MVP

### Decision

Use Yjs for the 30-day MVP canonical live document state.

### Context

The Insync architecture is CRDT-first. The MVP needs browser collaboration, Markdown projection, MCP projection, snapshots, and convergence without building a CRDT from scratch.

### Options Considered

* Yjs.
* Automerge.
* Custom CRDT.
* Last-write-wins document saves.

### Final Choice

Use Yjs.

### Tradeoffs

Yjs is mature and has editor ecosystem support. A Rust/Yrs production stack remains an option later, but Yjs is the fastest credible MVP path.

### Follow-up Risks

Snapshot format and Markdown projection must be defined before MCP write support.

## 2026-06-13 - AWS-Native Target Architecture

### Decision

Align the target architecture to ECS Fargate, DynamoDB, S3, ElastiCache Redis, CloudFront, and edge auth.

### Context

The town hall architecture emphasizes horizontal scale, low operational overhead, no RDS/Aurora/EC2 dependency, and durable CRDT snapshots.

### Options Considered

* AWS-native services.
* PostgreSQL-backed app.
* Single VM deployment.

### Final Choice

Use AWS-native service boundaries, while allowing local adapters for MVP development.

### Tradeoffs

Local development needs adapter seams. The upside is that local shortcuts cannot become implicit production architecture.

### Follow-up Risks

Permissions and audit events must be modeled before persistence adapters harden.

## 2026-06-13 - MCP Read-Only First Slice

### Decision

Implement the first agentic integration as a temporary stdio MCP spike with scoped read-only document listing and Markdown read tools.

### Context

Insync needs agents to become first-class document clients, but write/comment/proposal flows must not bypass permissioning, agent identity, audit, or the future CRDT update path. The current app is still using seed document data and local editor drafts, so the first safe integration is read-only.

### Options Considered

* Implement all MCP tools at once.
* Add read-only MCP tools over the official TypeScript SDK.
* Expose ad hoc HTTP debug endpoints and call them MCP later.

### Final Choice

Use the official MCP TypeScript SDK with stdio transport for the spike only. Demo tokens carry explicit scopes, and Markdown projection is extracted into `@insync/shared`.

### Tradeoffs

This gave a fast real MCP surface without opening unsafe write paths. It is not the final backend runtime. The MCP service must be ported to Python with the rest of the backend services.

### Follow-up Risks

The next MCP slices must add comments and proposals through shared service paths, then route accepted edits through the canonical CRDT path instead of direct Markdown overwrites.

## 2026-06-15 - Python Backend Runtime

### Decision

Use Python for backend services: API, sync, MCP, and worker. Keep TypeScript only for the browser app and browser-specific shared/editor packages.

### Context

Insync's backend needs to be owned as Python services. The initial TypeScript service stubs were scaffolding convenience and the TypeScript MCP implementation was a speed spike, not a durable architecture choice.

### Options Considered

* Keep all services in TypeScript.
* Use TypeScript frontend with Python backend services.
* Rewrite the browser app away from React/Next.

### Final Choice

Keep the web app in Next.js/TypeScript and move all backend service entrypoints to Python. The Python backend will own API, permissions, MCP, sync, worker jobs, audit, and storage adapters.

### Tradeoffs

The frontend still needs TypeScript because it is a browser React app. The backend now has two temporary surfaces during migration: Python service scaffolds and the older TypeScript MCP spike. The spike must not become production architecture.

### Follow-up Risks

The Python MCP service still needs a real MCP SDK/protocol implementation, not just HTTP discovery. Shared contracts must be generated or mirrored cleanly between TypeScript frontend types and Python backend models.
## 2026-06-27 - Agent Auth Documentation Must Separate Demo and Production Paths

### Decision

Treat the current MCP token-prefix middleware, in-memory lease/device-code flows, and forwarded identity/scope headers as demo adapters only. Documentation and acceptance reports must distinguish these paths from production agent authentication and authorization.

### Context

A protocol smoke proved that an MCP client can authenticate with the demo prefix, discover tools, read canonical Markdown, and send an agent-shaped comment. The same smoke found incorrect local audit attribution, no compatible local proposal route, no durable token lifecycle, no document authorization resolver, and process-global MCP token state.

### Final Choice

Maintain [Agent Auth Implementation Status](../authorization/agent-auth-implementation-status.md) as the executable source of truth. Keep the device-flow PRD as a target design until persisted credentials, per-request validation, effective permissions, revocation, audit attribution, and automated E2E tests are implemented.

### Follow-up Risks

- Concurrent MCP sessions can share process-global authentication state.
- Demo compatibility tokens trust caller-provided identity and scopes.
- Python and TypeScript API auth/proposal behavior remains divergent.
- Agent-auth completion cannot be claimed until negative and browser-visible E2E tests pass.

## 2026-06-27 - Separate MCP Connection OAuth from Document Access Grants

### Decision

Use standard MCP OAuth authorization code with PKCE for the one-time client-to-Insync connection. Use a separate Insync application-level access request and approval code to grant that authenticated connection narrow access to one document.

### Context

Current ChatGPT and Claude hosted conversations require users or workspace administrators to explicitly add, install, or publish a remote MCP connector. Claude Code similarly requires an MCP server configuration. A pasted document URL can identify context after that trust step, but it cannot safely or reliably install an arbitrary MCP server. Hosted clients may also reuse an OAuth connection across conversations, so a conversation identifier is provenance rather than an authorization principal.

### Options Considered

* Automatically install and trust MCP from document link metadata.
* Use OAuth device authorization as the only authentication flow for every client.
* Lease human IdP identities to agents.
* Use standard MCP OAuth for the account connection and a distinct per-document grant workflow.

### Final Choice

Adopt the two-layer model documented in [Agent Access Control Contract](../authorization/agent-auth-prd.md): explicit connector registration and OAuth account linking, followed by an expiring `DocumentAgentGrant` approved inside Insync. The document URL is a resource identifier, not a credential or installation mechanism. Agents are separately attributable principals delegated by humans; they never claim human accounts.

### Tradeoffs

Users must complete one client-specific trust action before document links can invoke Insync tools. In return, the design works with current hosted and CLI clients, preserves OAuth interoperability, supports immediate document-grant revocation, and avoids treating untrusted chat metadata as identity.

### Follow-up Risks

* Platform plan, administrator, publishing, and connector UI requirements can change.
* The current repo has no production OAuth authorization server or durable connection/grant store.
* The deployed MCP route and transport must be consolidated before hosted-client testing.
* Per-document request codes require atomic state transitions, rate limiting, expiry, and replay protection.

## 2026-06-27 - Implement Trusted Connector V1 Behind the Python Authorization API

### Decision

Use one TypeScript MCP protocol service backed by the authoritative Python API. Persist connection hashes, document access requests, grants, and opaque document contexts; reauthorize every document operation through the API. Disable the older sync-embedded MCP and header-trusting lease paths by default.

### Context

The standalone MCP service previously had a hard-coded document list, process-global bearer state, and caller-controlled identity/scope headers. It also read sync directly, so there was no single document authorization boundary. The product requires one trusted Insync connector with document-specific access rather than a server per document.

### Options Considered

* Create one MCP endpoint and bearer token per document.
* Keep the existing MCP service and add UI-only document selection.
* Put connection, grant, and context authorization in the Python API and keep MCP as a protocol adapter.

### Final Choice

The API owns connector identity and authorization. MCP captures one bearer per transport session, validates it through the API during initialization, and exposes list/request/check/connect/read/comment/propose tools. `connect` returns a non-secret context identifier, not another bearer token. Access requests expire after 10 minutes; grants default to 8 hours and are capped at 24 hours. Reads and proposals retain the canonical sync Markdown/hash path.

### Tradeoffs

This creates a testable local connector and closes the highest-risk session and header-trust gaps without changing the CRDT document model. Developer provisioning still returns an opaque token because the repository has no selected OAuth authorization provider. Owner-only checks are fail-closed but do not yet implement the full ACL role model.

### Follow-up Risks

* Hosted ChatGPT onboarding remains blocked on standards-based OAuth authorization code with PKCE and resource metadata.
* Approval, grant, revocation, and audit writes need conditional transactions and an outbox.
* Connector contracts are duplicated across Python, MCP TypeScript, and web TypeScript.
* Full browser-visible connector E2E coverage is still required.

## 2026-06-28 - Harden OAuth Consent and Unify Hierarchical Agent Grants

### Decision

Require dynamically registered OAuth clients, exact redirect URIs, PKCE S256, explicit MCP resource binding, authenticated workspace selection, and canonical workspace-bound AgentConnection records. Use one hierarchical grant resolver for workspace, ancestor-folder, document, and legacy document-scope grants.

### Context

The first OAuth draft accepted arbitrary clients and redirects, allowed unauthenticated consent fallback, and created connections that lacked the fields required by document authorization. The first hierarchical grant draft also wrote `nodeId + capability` records while list/connect/context paths still expected `documentId + scopes`.

### Final Choice

OAuth consent now redirects into the authenticated web app. The API validates the selected workspace before issuing a code. Hierarchical grants validate connection ownership, tenant boundaries, node existence, and a maximum 24-hour duration. Document listing and contexts derive effective scopes from the highest active covering grant and re-evaluate that grant on every operation.

### Follow-up Risks

* Human identity remains the local demo bearer model until the production IdP is integrated.
* OAuth and grant state transitions still require DynamoDB conditional transactions and an audit outbox.
* Hosted ChatGPT and Claude OAuth interoperability is not yet verified.

## 2026-07-01 - Bucket Human Edit History by Actor and Editor Page

### Decision

Create a history entry only after five seconds of editing inactivity. Reuse and update that entry for the same authenticated actor and page-lifetime editor instance until five minutes of inactivity. A page reload, a different actor, or a five-minute gap starts a new entry.

### Context

The first history implementation persisted an `Editing…` placeholder immediately and kept one edit session for the entire document room. A failed finalizer left permanent live rows, multiple editors could share attribution and cancel each other's timers, reload reused the prior room session, and the first diff could use an empty baseline. Local diff rendering also depended on optional S3 snapshots.

### Options Considered

* Keep the placeholder and add stale-row cleanup.
* Create one immutable entry for every CRDT update.
* Bucket by document only.
* Bucket by authenticated actor and a page-lifetime editor instance, with an inactivity rollover.

### Final Choice

The browser hydrates IndexedDB before connecting, then sends a random `editorInstanceId` in its authenticated WebSocket hello. The sync service authorizes the actor before exchanging document state and keeps independent buckets keyed by stable actor identity plus editor instance. Each bucket accumulates only that authenticated editor stream's immediate canonical before/after deltas, preventing an interleaved collaborator's change from being attributed to the wrong user. Inverse replacement operations are folded so ordinary typing and reverts produce a compact net actor diff. A debounced final-only, conditional upsert persists that diff, location, status, bucket version, and latest-edit timestamp. Rich Text, Markdown, and MCP continue to derive from the canonical Yjs document; history remains an audit projection and is never a document source of truth.

### Tradeoffs

Persisting compact diffs makes current history usable without cloud snapshot storage and makes reload deterministic, at the cost of larger audit rows. Five minutes is an Insync product choice that groups one editing session. A bucket diff is a normalized actor-scoped audit projection rather than a directly replayable global patch; canonical snapshots remain the restoration boundary.

### Follow-up Risks

* Multi-instance sync still requires shared ownership/Redis coordination around in-memory debounce buckets.
* The generated sync-to-API service token should move to managed secret rotation.
* Sync-process restart still needs canonical room snapshot hydration.
* Compact diff size needs a retention/overflow policy for very large edit sessions.

## 2026-08-16 - Hierarchical Workspace Sharing Grants

### Decision

Use durable resource grants for human sharing across `workspace`, `folder`, and `document` resources. Resolve effective document access dynamically from the highest role among workspace grant, ancestor-folder grant, direct document grant, and legacy document collaborator rows. Direct sharing mutations require owner authority; viewers, commenters, and editors cannot re-share unless a future explicit share-management permission is added.

### Context

The dashboard needed separate “Workspaces shared with you” and “Files and folders shared with you” sections. The prior implementation only had document collaborators and a placeholder ACL map, so workspace/folder share UI could copy links but could not create named grants or produce reliable shared-with-me dashboard data.

### Options Considered

* Extend the existing document collaborator table to folders and workspaces.
* Use the placeholder ACL map as the source of truth.
* Add typed resource grants with forward resource indexes and reverse user indexes.

### Final Choice

Add `resource_grants` as the sharing metadata model. `GET /api/shared-with-me` returns explicit workspace, folder, and document shares for the authenticated user. Workspace grants apply to all resources in the workspace. Folder grants apply to descendant folders and documents. Document grants apply only to that document. More permissive covering grants win; inherited access is not materialized into child grants.

### Tradeoffs

Dynamic resolution avoids stale inherited grants and keeps document CRDT state untouched, but every authorization path must call the shared resolver. Direct folder/document shares remain visible in the dashboard even when the parent workspace is also shared so users can see what was explicitly shared with them.

### Follow-up Risks

* Move and reparent operations change inherited access dynamically; they emit audit events, but there is not yet a user-facing access-diff preview.
* Resource grant writes need conditional transactions and richer subject support before production scale.
* E2E browser tests should cover share modal invite, shared workspace navigation, revocation, and direct folder/document shares.

## 2026-08-25 - Synthetic Quick-Link Agent Access Policy

### Decision

Keep synthetic MCP document quick links as no-login bearer links, but make the URL an opaque reference only. Store the selected read/comment/propose/edit capability in backend quick-share policy and token records, validate the token on every MCP/API action, and expose capability/scopes only to MCP through internal service-token validation.

### Context

The Share modal needed a low-friction way to copy an MCP link for an agent without OAuth setup, while still allowing the human to choose whether the agent can read, comment, propose edits, or directly edit. Encoding `?cap=edit` in the URL made access policy visible and replayable, and anonymous doclink writes needed stricter validation, revocation, and auditability.

### Final Choice

Quick links use `/mcp/doc/{documentId}?token=temp_agt_...`. The API stores per-document quick-share policy with `activeTokenId`, capability, expiry, lifecycle actor, and enabled/revoked state. MCP validates the opaque token with `GET /api/agent-link/validate` and `x-insync-service-token` before deriving tools. API action bearers use `doclink:{capability}:{documentId}:{token}` and must match the backend token record. Public validation returns sanitized metadata without capability or scopes.

### Tradeoffs

The link remains easy to share and requires no login at use time, so possession of the URL is still sensitive. The risk is bounded by opaque token entropy, 24-hour max expiry, per-token revocation, capability ceilings, strict token/document format validation, and audit events for create/update/rotate/revoke/use.

### Follow-up Risks

* Browser-to-MCP E2E coverage still needs to exercise the full copied-link path in a deployed-like environment.
* Quick-share policy records should move into the final production metadata table/index design with conditional writes before enterprise scale.
* User-facing copy should eventually make bearer-link sensitivity clearer without making the flow heavy.

## 2026-10-15 - Reveal-Once Quick-Link Credentials

### Decision

New document quick links have a non-secret credential ID and a separately generated bearer. Store only the bearer hash, return the secret only when minted or rotated, and expose only the safe ID in policy reads, validation metadata, MCP tool results, and new audit events. An existing active link cannot be revealed again; the human rotates it to obtain a fresh copy. Changing capability revokes the prior link before issuing the replacement. Known legacy token fields are redacted on document/actor audit reads. Account-level `/mcp` rejects quick-link bearers; possession-based links use `/mcp/doc/{documentId}` only.

### Context and options

The previous `tokenId` was itself the `temp_agt_*` bearer and appeared in document policy reads, audit metadata, validation output, and temporary MCP context IDs. Options were to keep revealable tokens with narrower UI permissions or separate the identifier and secret. The latter closes more disclosure paths without changing the document-scoped capability model.

### Tradeoffs and follow-up risks

Existing links remain valid through a compatibility lookup, so legacy records still use the bearer as a database key and historical stored audit rows may still contain it. They need migration as links expire or rotate, even though current audit responses redact known fields. The copied URL remains a bearer URL and may reach browser/proxy/CDN logs; the normal-document-URL OAuth flow is the longer-term replacement. This change does not provide per-agent persona proof, session binding, or production-ready OAuth token-family revocation.

## 2026-10-15 - Human-Approved MCP Session Pairing Foundation

### Decision

Let one OAuth-authenticated Streamable HTTP MCP session request a short-lived pairing code. The connection owner enters that code in Access Control and chooses an active `AgentProfile` on the same connection/workspace. The code is disclosed once and only its hash is stored. Pairing creation/polling requires a dedicated `MCP_PAIRING_SERVICE_TOKEN`, separate from the sync service credential; deprecated SSE cannot pair. Pairing alone grants no document capability.

### Context and options

A single OAuth connection can host multiple CLI sessions and personas. A client-supplied `agentProfileId` selects a record but does not prove which session is using it. Generic MCP clients do not necessarily support host-held signing keys, so explicit human pairing is the practical fallback. A cryptographic host-held persona credential remains an alternative for capable clients.

### Tradeoffs and follow-up risks

This records a human-approved session/persona relationship, not proof of the underlying model or process. Existing document tools still accept profile selectors without checking pairing, so this is **not yet an authorization boundary**. The API trusts an MCP-service assertion of session ID but does not verify live transport registration; restart/close behavior must fail closed when enforcement is added. Pairing transitions and attempt limits are best-effort across API replicas until metadata adapters support conditional writes. Add session-bound contexts, current-claim checks, revocation, and audit correlation before describing per-agent actions as verified.

## 2026-10-15 - Document-Tool Actions Derive Persona From the Paired Session, Not the Tool Argument

### Decision

`list_documents`, `request_access`, and `connect_document` (`ConnectorService.verified_profile_for_session`) now resolve the acting `AgentProfile` strictly from the calling MCP session's approved pairing (above), keyed by `(connectionId, sessionId)`. A caller-supplied `agentProfileId` is only checked for agreement with the bound persona — a mismatch is rejected (`session_profile_mismatch`) rather than honored. A session with no live approved pairing fails closed (`session_not_paired`). `main.py` requires the `x-insync-mcp-session-id` header on these three HTTP routes (`mcp_session_id_required` if absent). `apps/mcp/src/connector-api.ts` sends its private, server-generated per-instance session id — never a model-supplied tool argument — on every connector-v1 request, not only pairing calls. Because `connect_document` stamps the verified `agentProfileId` onto the minted `Context`, every downstream contextId-scoped call (read, comment, propose) inherits the session-verified persona without separate enforcement.

### Context and options

The prior pairing foundation (above) let a human approve which persona a session should act as, but no document-tool code path checked it — any caller holding the connection's shared OAuth bearer could still pass any `agentProfileId` belonging to that connection as a plain tool argument and act as it, regardless of pairing state. Alternatives considered: require the pairing-restricted `MCP_PAIRING_SERVICE_TOKEN` on every document-tool call too (rejected — conflates "who may create/poll pairings" with "which persona is this call," and the connection bearer is already the real trust boundary for those routes); keep a silent single-active-profile fallback for unpaired sessions (rejected — contradicts "fail closed for unpaired sessions" and would leave the MCP flow silently insecure by default). Existing unit tests that call the service directly without a session id keep working via an explicit `session_id=None` legacy path, documented as a trusted/internal-caller affordance, not a production HTTP path — `main.py` never omits the header when forwarding a real MCP request.

### Tradeoffs and follow-up risks

This closes self-asserted and tool-argument persona switching and cross-session impersonation on one shared connection bearer — covered by new tests in `apps/api/tests/test_connector_auth.py` (unpaired rejection, argument-cannot-override-binding, two-session isolation, revocation invalidates a live pairing, HTTP-level header enforcement) and a header-forwarding test in `apps/mcp/src/connector-api.test.ts`. It does **not** add host-held proof of transport-session liveness: the session id is plaintext in request headers, so a party with wire access to a legitimate session's traffic (bearer + session id) can still replay it — that requires the still-open P0.1 host-held credential path. `ConnectorService._pairing_lock` remains a process-local `threading.RLock`; cross-replica atomicity for concurrent pairing create/approve is still unproven. Do not describe this change as closing session replay, forged headers, or multi-instance deployment gaps.

## 2026-10-17 - Server-Issued Demo Sessions After Production Auth Regression

### Decision

Keep production acceptance of caller-chosen `dev:` bearers disabled. The public demo entry point instead obtains a 256-bit opaque `insync_demo_` bearer from `POST /api/auth/demo-session`. The API persists its hash, a server-generated subject, a fixed user ID, status, and expiry before returning the secret once. Each request checks the stored record. The browser keeps this credential separate from any legacy `dev:` value and waits for `/api/auth/me` before entering the workspace.

### Context and options

The 2026-10-17 deploy disabled demo bearer auth while the landing page still advertised demo access, so workspace reads and creation failed with 401. Re-enabling `dev:` would restore the old flow but allow client-chosen identity impersonation. Hiding the demo entry would not restore the requested workflow. Server-issued opaque sessions preserve a working demo without trusting a client-supplied subject.

### Tradeoffs and follow-up risks

Old `dev:` values cannot prove ownership of legacy demo documents; the browser retains them separately for possible manual recovery but never sends them as production credentials. Demo sessions expire after 30 days and clearing the browser token on logout does not revoke a copied bearer. The public issuance endpoint needs trusted-edge rate limiting, quotas, cleanup/retention rules, and abuse monitoring before an unrestricted launch. This is a demo path, not enterprise identity or ACL completion.

## 2026-10-20 - Per-User Favorites as Permission-Filtered Metadata

### Decision

Store document and workspace favorites as per-user metadata in the existing JSON and DynamoDB adapters. `POST /api/favorites` requires current read access; `GET /api/favorites` resolves each item through current permissions and omits revoked or deleted resources; `DELETE /api/favorites/{resourceType}/{resourceId}` removes only the caller's bookmark. The dashboard replaces browser-local stars and recent quick access with a collapsible Favorites section.

### Context and options

The previous document-only stars were stored in a browser-wide localStorage key, so they did not follow the user across devices and were not isolated by account. Keeping local storage or adding a separate document-content field would be simpler but would not meet persistent per-user favorites and would unnecessarily couple bookmarks to the CRDT document.

### Tradeoffs and follow-up risks

Favorite reads resolve metadata and permissions item by item; pagination or a batched authorization lookup may be needed at scale. This metadata does not grant access or modify document content. The DynamoDB adapter has unit-level implementation but has not been exercised against a live table in this change.

## 2026-10-24 - OAuth Token Endpoint Accepts Standard Form Bodies

### Decision

Accept `application/x-www-form-urlencoded` on `/oauth/token` and `/oauth/revoke`, as used by standard OAuth clients. Retain JSON input for existing Insync callers. Reject malformed, duplicate, oversized, or unsupported request bodies with controlled OAuth errors. Mark token endpoint responses `Cache-Control: no-store` and `Pragma: no-cache`.

### Context and options

The live Codex MCP OAuth connection reached consent, but its standard form-encoded authorization-code exchange received a 502 because the API parsed only JSON. Supporting form encoding at the endpoint preserves interoperability without changing the authorization-code, PKCE, or refresh-token validation paths. Requiring client-specific JSON would not be a viable OAuth interface.

### Tradeoffs and follow-up risks

JSON remains a compatibility path, so both content types need regression coverage. This corrects transport parsing, not the separate token-family and pairing atomicity gaps; those require conditional metadata writes before multi-replica enterprise use.

## 2026-10-24 - Bind Document Contexts to the Approved MCP Session

### Decision

Persist the server-held MCP session ID on each new document context, but omit it from the tool result. Every context read, comment, reply, and proposal checks that ID and revalidates its approved session/persona pairing. Connector document-tool routes require both the MCP session header and the MCP service's separate credential, so an OAuth bearer alone cannot assert a transport session through direct API calls. Contexts minted before this binding fail closed on these routes.

### Context and options

The OAuth bearer is shared across multiple MCP sessions on one connection. Pairing already protects listing and context creation, but a second session could replay the first session's context ID to read or act as its persona. Binding and rechecking the context closes that cross-session replay path while allowing multiple sessions to use the same persona through their own separately minted contexts.

### Tradeoffs and follow-up risks

The MCP service asserts the session ID to the API; the service credential authenticates that assertion but does not cryptographically prove transport liveness within the MCP process or protect a compromised MCP service. Host-held per-session proof and atomic pairing/token transitions remain separate work. The local OAuth/MCP harness covers same-bearer, same-persona context replay denial, forged direct-HTTP session headers without the service credential, and the complete proposal acceptance path.

## 2026-11-07 - Deploy the Web Release Without Restarting Sync

### Decision

Deploy the current release through `InsyncWebStack --exclusively`. All changed runtime source in this release is in `apps/web`; MCP and other service changes are tests or local configuration only. Preserve the running API, sync, MCP, and worker processes.

### Context and options

The all-stack `infra/aws/deploy.sh` force-recreates backend containers. The sync service still does not hydrate live rooms from canonical snapshots on restart, so that path risks losing in-memory document state. The web-only CDK change set updates only the static asset deployment and invalidates CloudFront. The current CloudFront origin already matches the live service instance.

### Tradeoffs and follow-up risks

This releases every changed production UI path while avoiding a sync restart. Backend services stay on their existing revision. Before any future backend or all-stack deployment, implement and verify canonical room snapshot hydration or another safe restart procedure, including a live collaboration recovery test. The previous web bucket contents and stack configuration were backed up before this release for rollback.

## 2026-11-07 - Gate Sync Changes With Bounded Canonical Socket Simulations

### Decision

Exercise the real Rust sync binary through authenticated raw WebSockets and the canonical `default` Yjs XML fragment. Use a scoped local token-validation fixture, exact marker/XML/state-vector/backend-Markdown assertions, fixed input bounds, deadlines, machine-readable results, and nonzero failure exits. Keep production API/MCP authorization and restart recovery as separate gates.

### Context and options

The previous load script used an unrelated Yjs text field, omitted the auth handshake, waited a fixed three seconds, and could report success despite a failed convergence check. We considered extending that script with client-only sync or using raw protocol clients against the Rust backend. The latter tests the actual collaboration path and exposed viewer Step 2, malformed-frame, and reconnect failures.

### Tradeoffs and follow-up risks

The local HTTP fixture makes the suite repeatable without deployed credentials but does not prove real tenant grants or audit persistence. In-memory snapshot replay does not prove S3 hydration after restart. The suite measures only bounded local cases; it cannot establish capacity or latency guarantees. Add real API/MCP identity tests and restart recovery before treating this as a full collaboration release gate.

# 2026-11-07 — Registered-human sharing search

- **Context:** The Share dialog used the virtual agent identity pool and allowed arbitrary email strings. The requested picker needs to identify existing Insync humans.
- **Options:** Reuse the agent pool; accept free-form email; query registered user metadata; add a dedicated user index now.
- **Decision:** Use an authenticated, human-only search over registered users. Return only ID, display name, and email, exclude disabled accounts and the caller, and require selection from the results. Bound the interim DynamoDB scan to four pages.
- **Tradeoff and follow-up:** The bounded scan may miss users in a larger installation. Add an indexed directory with organization membership before organization-scoped sharing ships.

## 2026-11-09 — OAuth connection needs no mandatory persona code

- **Context:** OAuth consent already creates a workspace-bound agent connection and default persona, but MCP document tools required a second Access Control pairing code before even listing grants or requesting access.
- **Options:** Keep mandatory code; persist an automatic per-session pairing; resolve the existing default persona when no explicit pairing is approved.
- **Decision:** OAuth MCP sessions use the single active default persona without a code. An approved explicit pairing remains authoritative for an alternative persona; model-supplied profile IDs cannot select identities. Pending legacy codes do not block normal OAuth use. Document grants and session-bound contexts remain separate, and contexts recheck persona and grants on every call.
- **Tradeoff and follow-up:** A default-persona change may switch the identity used by later list/request calls; existing contexts for the old persona fail closed. Revoked or locked explicit pairings also fail closed. Dynamic OAuth client names are self-declared registration metadata, not verified client identity. Concurrent explicit pairing transitions still need atomic metadata writes across API replicas.

## 2026-11-11 — Expose read-only MCP session identity

- **Context:** Automatic default persona resolution removed the code prompt, but an MCP client had no explicit way to inspect the persona chosen by the server after OAuth.
- **Options:** Include identity in document-list output; trust a model-supplied persona ID; add a session-bound read-only identity tool.
- **Decision:** `insync.agent.whoami` calls a dedicated API route requiring the OAuth bearer plus the MCP service credential and server-held session ID. The API resolves the current persona with the same logic as document tools and returns only connection and persona identifiers/display names. It needs no document grant.
- **Tradeoff and follow-up:** The response reflects the active persona at call time. A later default change or approved explicit pairing can change the identity; existing document contexts recheck identity and fail closed. Registered client display names are self-declared metadata. The deprecated SSE transport lacks the service credential, so this tool is supported for Streamable HTTP sessions.

## 2026-11-11 — Snapshot agent persona and integration in audit events

- **Context:** Agent document events showed a name but often lost the verified persona and connected integration identifiers while passing through API audit conversion and sync edit history. A later persona rename could also change the name shown for an older event.
- **Options:** Join current profiles when reading history; trust agent-supplied IDs; snapshot the authorized actor at event creation.
- **Decision:** New connector events record `agentProfileId`, `personaName`, `connectionId`, and the connection's `createdAt` as `connectionCreatedAt` from the authorized context. Agent actors also record `integrationType`. Proposal decisions preserve the original proposer snapshot. History and CSV display the stored values. Raw OAuth WebSocket access fails closed because it has no verified persona and previously combined grants across profiles.
- **Tradeoffs and follow-up:** Historic records cannot be backfilled accurately. Quick links and legacy tokens have no registered persona or connected integration, so their audit actors explicitly record unavailable IDs and their actual integration type. Connector lifecycle events without a selected persona similarly keep a null persona ID. Add a verified persona context to any future direct WebSocket agent transport before restoring that path.

## 2026-11-12 — Keep client identifiers out of persona names

- **Context:** Some OAuth clients register without a readable name, and older connections stored the generated `insync_client_` ID as a display name. Different surfaces then showed different names for the same persona.
- **Options:** Rename every stored profile; hide the ID only in the roster; project a readable name consistently from the existing profile and connection data.
- **Decision:** Use the server's readable profile name for MCP identity, access requests, and agent activity. Anonymous default profiles receive a stable `Default <Animal>` name derived from their profile ID. Legacy opaque labels are replaced when read and rendered. Explicit custom names remain intact, including when a custom profile becomes the default.
- **Tradeoffs and follow-up:** Historical event payloads and protocol identifiers remain unchanged for audit evidence. Older events with only an opaque name display a generic agent label; their original persona name cannot be inferred. Connection and persona IDs remain visible only where explicitly presented as audit identifiers.
# 2026-11-15 — Revalidate open sync sockets on document writes

- Context: A WebSocket authenticated once could retain a cached `can_write` decision after its document permission was revoked.
- Options: cache authorization for the socket lifetime; push revocation messages to every sync replica; revalidate against the authoritative API before each state-bearing frame.
- Decision: revalidate Yjs Update and reconnect Sync Step 2 frames before applying them. Fail closed if the API cannot confirm write access. Audit Step 2 when it changes the Markdown projection.
- Tradeoffs: this adds an API request per write frame and makes edits temporarily unavailable during API outages. It closes the stale-open-socket window without introducing a second permission cache.
- Follow-up risk: measure write-frame authorization latency under load and verify revocation on an already-open browser socket in the full-stack harness.

## 2026-11-16 — Canonical Yjs checkpoints for sync restart recovery

- **Context:** Cold rooms previously started empty. Debounced audit snapshots were tied to browser edit history and did not cover every browser or gateway mutation.
- **Options:** Recover from historical audit objects, journal each CRDT update, or checkpoint the complete Yjs state at the room write boundary.
- **Decision:** Checkpoint the full Yjs v1 state in the existing S3 bucket or a local persistent directory. Hydrate on first authorized access. Stage each mutation under the room lock and persist before publishing. Use atomic file replacement locally and conditional S3 writes. Storage errors fail closed. Preserve the separate audit snapshot format.
- **Tradeoffs and follow-up:** Snapshot encoding and storage I/O add latency to each changed write. The design supports one sync writer per store. Measure hosted write latency before expanding the collaboration load. Verify export and cutover of existing in-memory rooms before the first production deployment. See the [sync restart runbook](../runbooks/sync-restart-recovery.md).

## 2026-11-16 — Gate offline edit auditing with authenticated browser reconnect

The protocol suite proved convergence with fixture identities. Sync Step 2 auditing still needed coverage through the browser, API identity, and persisted audit history. We considered relying on Rust unit tests, extending raw protocol fixtures, and extending the local OAuth/MCP harness.

The browser check uses two distinct server-issued human sessions and an API editor grant. It observes native WebSocket sends while the editor types through the UI, then requires the peer browser and MCP to converge after Sync Step 2. It verifies the audit actor and exact diff and checks that idle reconnect preserves the audit row. An independent protocol test exercised exact-byte replay and a viewer-forged Step 2.

Chromium and the local web server add runtime to the optional browser check. Coverage is limited to an open editor's offline reconnect. Browser-process crash recovery, expired credentials, and audit delivery if sync crashes before the debounce remain unverified.

## 2026-11-16 — Revalidate live WebSocket reads

After the real API revoked a collaborator's document grant, the open socket still received subsequent room updates. We considered expiring a cached permission, distributing revocation events, and rechecking each transfer with the API.

Sync revalidates the same credential and actor before initial state, outbound frames, presence publication, and CRDT writes. DynamoDB uses consistent reads for human grants, collaborator records, workspace ownership, and document ancestry. Folder ancestry reads use the document's workspace key. An existing viewer can receive state and a viewer Step 2 cannot mutate it.

Revalidation adds API traffic to active rooms. Idle sockets detect revocation on the next protected operation. A transfer authorized before a concurrent revocation can finish, including a write already persisting its checkpoint. Measure hosted latency after the checkpoint cutover. Rollback uses the previous checkpoint-capable build and restores its earlier WebSocket authorization behavior.

## 2026-11-17 — Recover a lagging sync reader from canonical Yjs state

The bounded room broadcast reports lag when a reader falls behind. The send loop previously exited, which closed an otherwise authorized socket. We considered relying on client reconnect, increasing the channel capacity, and refreshing the reader from the current room state.

Sync subscribes again before reading the room, encodes a full Yjs update from committed state, and checks the socket's current read permission and identity before sending. Commits publish under the room write lock, so updates committed after the snapshot are queued for the same socket. The recovery is a read and creates no edit audit event.

Recovery sends a full update and can repeat if the client keeps falling behind. The refresh skips old awareness frames, which are ephemeral. Measure snapshot size and catch-up latency under hosted load after the checkpoint cutover. To roll back, use the previous checkpoint-capable build. Lagging sockets will again have to reconnect.

## 2026-11-17 — Scope MCP document lookup before ownership checks

An OAuth connection could tell whether a known document ID belonged to another workspace. The connect route checked ownership first and returned a different error for a real document than for a missing one. We considered masking all ownership errors or checking the document against the connection workspace before checking ownership.

The connect route checks the workspace on the same document record it uses for authorization. Foreign and missing documents both return `404 document_not_found`. Connections in the document's workspace still need the human owner, the approved persona, and a current grant. Signed quick-link writes record the capability that authorized the action in new audit events.

The change requires no metadata or document-state migration. Older quick-link audit events keep their recorded values. A rollback restores the distinguishable connect response and the previous audit capability default. Direct writing through the account OAuth persona requires its own authorization and confirmation flow.


## 2026-11-18 — Authorize each actor-history event against its current resource

- **Context:** Human actor-history queries authenticated the requester but returned every event indexed under the requested actor. A different human could read private document history through that index despite being denied document audit access.
- **Options considered:** Restrict queries to the caller's own actor key; authorize by historic authorship; filter every result through the existing current resource permissions.
- **Decision:** Treat human and agent actor keys as search filters only. Resolve each event's canonical `documentId`, including `workspace:` and `folder:` pseudo-document keys, then require a current recognized read role and an existing containing workspace. Hide missing, malformed, deleted, and explicitly conflicting workspace bindings. Keep response shape, ordering, `since`, redaction, and stored audit records unchanged. Scope folder ancestor lookups to the initial folder's workspace before applying inherited grants.
- **Tradeoffs:** Historical authors cannot read resources they no longer have permission to access. Unbound legacy events are hidden rather than inferred from actor identity or payload. Per-event ACL reads add cost; no permission cache is introduced. As with other resource reads, an already-authorized response can finish during a concurrent revocation.
- **Follow-up risks and rollback:** Measure actor-history query cost as history grows. Prefer a forward fix or temporarily disable this endpoint if a release defect appears; reverting the authorization filter would restore private-history exposure. No document state or metadata migration is required.


## 2026-11-18 — Use monotonic budgets for collaboration harness waits

- **Context:** The browser revoke-to-audit gate intermittently timed out with no new edit-event POST. Subsequent clean runs passed without changing sync. Failed logs showed wall-clock jumps, but no measured elapsed-time counterexample established their causal role.
- **Options considered:** Increase timeouts; change audit scheduling without a proven service defect; use monotonic duration budgets and retain strict audit assertions.
- **Decision:** Use monotonic elapsed time for service readiness, eventual assertions, and the idle-reconnect observation window. Test a forward wall-clock adjustment deterministically and preserve real timeout and request failures. Keep the canonical state, authorization, and production audit scheduling unchanged.
- **Tradeoffs and follow-up:** This fixes a demonstrated harness failure under clock adjustment, not every historical timeout. Audit delivery before a sync crash during debounce remains unverified. Capture full service logs and elapsed timing if a missing-audit failure recurs. Roll back only the harness helper/call sites; no data migration or service deployment is needed.

## 2026-11-18 — Explicit account persona direct editing

Decision: add opt-in `documents:write` to supported OAuth scopes without changing default scopes. Require separate human OAuth confirmation and a named persona/resource edit grant confirmation, then an explicitly write-scoped MCP context. Reuse the existing whole-document Markdown hash guard and CRDT rewrite gateway for `insync.documents.apply_markdown`; all authorizations intersect issued token scope, current connection scope, current persona grant, and original context scope. The API derives the agent actor from that context.

Context/options: signed quick links already support direct editing, while account OAuth deliberately stopped at proposals. Considered widening defaults, a second write state, or reusing the permissioned canonical gateway. Chose explicit consent plus gateway reuse. Grants and OAuth consent remain independent; previously issued narrow tokens/contexts cannot acquire write implicitly. Current grant downgrade/revocation is checked on each request. Connector folder inheritance now stops at foreign workspace ancestry before consuming its grant IDs.

Tradeoffs/rollback: full-document apply requires the current Markdown hash and can conflict with concurrent edits. Block-specific account tools and scope upgrade UX remain future work; existing connections must be revoked and reauthorized for broader scopes. Roll back the opt-in tool/consent changes as a unit; no canonical data format or storage migration changes. Production release remains subject to the canonical room capture gate in the restart runbook.


## 2026-11-19 — Gate proposal rejection through live clients

Context: the OAuth/MCP demo gate covered acceptance, while rejection had only API tests with mocked sync. The independent audit durability run owns sync changes; this gate must not duplicate that work.

Decision: add a dedicated isolated local gate using real API, OAuth persona, MCP and canonical sync services. Service mode checks rejection and permission/retry boundaries; browser mode uses the actual Reject control and two editor sessions. Require canonical Markdown/hash to remain unchanged and the decision audit to distinguish the human reviewer from the original agent proposer. Keep runtime contracts unchanged, including commenter rejection permission.

Options considered: extend the shared collaboration harness, rely on API mocks, or add an independent gate. The separate gate avoids concurrent edits to the shared recovery harness and makes the missing P0.10/P0.13 rejection criterion directly executable.

Tradeoffs and rollback: minimal process/OAuth setup is duplicated until test fixture extraction can be done separately. Remove the dedicated gate/runbook to roll back; no service deployment or data migration is needed. Local gates do not establish production authenticated behavior.
## 2026-11-19 — Atomically checkpoint browser edit audit intent

- **Context:** A real authenticated WebSocket edit survived SIGKILL and canonical recovery, but its audit disappeared when sync died before the five-second debounce. The delayed bucket existed only in memory.
- **Options considered:** Flush before every edit; add a separate post-commit spool; atomically include pending audit intent in the canonical checkpoint. Immediate API writes couple editing to API availability; a separate spool leaves a crash window between content and attribution.
- **Decision:** Write a version-2 checksummed checkpoint envelope with the canonical Yjs update, room binding, and verified actor/page audit buckets. Commit both before broadcast. Retain version-1 reads. Recover pending rooms on startup without client access, deliver through the existing authenticated internal endpoint, and retain undelivered versions across failures. Acknowledge only the delivered revision under the canonical writer lock. Persist actor snapshots rather than bearer or service credentials.
- **Tradeoffs:** Larger full checkpoints and additional writes for acknowledgements; recovered history can appear after the original edit. Existing single-writer and conditional S3 fencing constraints remain. Audit delivery uses the existing stable bucket/version upsert, so replay preserves one history row; an ambiguous equal-version replay may refresh legacy API edit timestamps.
- **Rollback and follow-up risks:** Old binaries cannot read version-2 envelopes: preserve a compatible reader and checkpoints on rollback; prefer a forward fix. Production rollout still requires a verified export of all live pre-checkpoint rooms, isolated hydration and inventory reconciliation before restarting sync. Health checks alone cannot satisfy that gate.


## 2026-12-01 — Temporarily lock broad AWS upgrades before canonical cutover

- **Context:** The production pre-checkpoint sync process still owns live rooms in memory, its canonical S3 inventory is empty, and the documented bootstrap force-recreates services. Documentation alone did not prevent a successful health-check deployment from destroying uncaptured state.
- **Options considered:** Trust a nonempty S3 prefix or operator acknowledgement; implement full live-room capture immediately despite the old service lacking sanctioned inventory/export; or deny broad upgrades until verified cutover exists.
- **Decision:** Add a conservative release lock before any broad deploy build/upload/CDK/SSM mutation. Require both service and data stacks explicitly absent for initial provisioning; unknown discovery fails closed. Standalone bootstrap separately requires no prior compose/sync container and a consistently verified empty metadata table before configuration, credentials or containers change. No bypass variable or fabricated capture manifest is accepted. These checks do not validate capture completeness.
- **Tradeoffs:** All broad upgrades remain blocked, including future checkpoint-capable deployments, until a real capture/quiesce/reconcile/hydrate cutover implementation replaces the lock. Broad deploy also rejects frontend-only stack arguments; the documented exclusive web-stack command remains the frontend path. Raw service/data CDK commands and older downloaded bootstrap copies cannot be protected by this repository script gate and are unsupported bypasses.
- **Rollback and follow-up risks:** No data migration or runtime contract changes. Preserve the lock while implementing sanctioned capture against the existing live process, writer quiescence, complete inventory reconciliation and isolated hydration. Do not remove it simply to unblock a release. Rollback of scripts must not restart services or reinstate the unsafe preflight-free deployment path.


## 2026-12-02 — Bind asynchronous browser authentication to its socket

Context: a token lookup started on socket A could resolve after reconnect and send its credential through mutable `provider.ws` to socket B. Independent QA reproduced this with deferred promises; no server permission bypass was demonstrated. Token lookup failures also escaped as unhandled rejections.

Options: retain the mutable socket closure, change transport/auth contracts, or guard each existing authentication attempt. Decision: capture socket and generation, discard results after disconnect/replacement/disposal, and contain lookup/send failures. Close only the current open socket on failure or empty credentials, allowing provider backoff and a fresh lookup. Preserve the mounted editor identity, canonical Yjs/IndexedDB state and existing auth frame. No data/API/MCP schema changes.

Tradeoffs: refresh latency is still subject to server auth timeout and reconnect policy. Actual Auth0 credential expiry and browser-process crash remain separate verification gaps. Rollback reverts helper/editor wiring without a migration; it restores the stale-completion risk.

## 2026-12-02 — Verify committed offline browser edits with a process crash

- **Context:** Open-tab reconnect and sync crash recovery do not demonstrate survival of a browser process holding unsent edits. The editor already persists the canonical Yjs document in IndexedDB.
- **Options considered:** Graceful page close/reload; introducing new runtime persistence; or testing the existing persistence through actual process death.
- **Decision:** Add an opt-in isolated Chromium SIGKILL gate. Require a completed IndexedDB transaction whose updates reconstruct the offline insertion, restart the same disposable profile with sync blocked, then verify canonical convergence and exact human audit after reconnect. Use a separately running peer to exclude recovery through a surviving same-profile browser.
- **Tradeoffs:** This verifies persistence that has committed, not pending writes or machine/power failure. Recovered edits are attributed to the newly authenticated page of the same user; original unsent page/session provenance is not preserved. Runtime document, authorization and MCP contracts do not change.
- **Rollback/follow-up:** Remove the optional gate/docs if needed without data migration. Credential-expiry reconnect remains separate; production cutover still requires complete canonical capture and the existing deployment lock stays in place.


## 2026-12-03 — Verify signed quick-link expiry and explicit credential rotation

- **Context:** Ordinary reconnect and mocked expiry tests do not establish that existing signed-link sockets lose access when the real API validates an expired credential.
- **Options considered:** Mock token validation, extend the shared browser harness, or add a standalone real API/sync Yjs gate. The standalone gate avoids competing browser-crash harness work and exercises server expiry directly.
- **Decision:** Verify an authorized pre-expiry edit, real API `token_expired`, denied inbound/outbound/new-handshake state, and explicit owner rotation. Replay retained CRDT state through Step 2, require peer convergence without duplication, verify public audit actors/bucket revisions and exact canonical diff reconstruction, and deny access to a seeded second document without side effects. No runtime, permission or canonical-state contracts change.
- **Tradeoffs:** This is signed quick-link rotation, not human Auth0 refresh or a browser credential-refresh UX. A stable actor/page audit bucket summarizes its whole canonical interval, which can include an intervening peer edit; the gate does not establish exclusive per-line authorship for concurrent intervals. Full live-room inventory/capture remains a prerequisite to production service restart.
- **Rollback:** Remove the standalone test and its task documentation without a migration. Preserve the production rollout lock and existing checkpoint readers.


## 2026-12-06 — Verify Auth0 composition and document-move agent isolation

- **Context/options:** isolated socket mocks alone do not cover application credential wiring; same-owner workspace moves need real OAuth permission checks. Considered hosted-only checks versus application composition and real local service gates.
- **Decision:** compose the production Auth0 bridge/API credential getter/socket authenticator at the controlled external SDK boundary; separately exercise real API/MCP/sync move isolation with a named persona and explicit write grant. Require exact denial codes and unchanged canonical/review/audit responses after denied operations.
- **Tradeoffs:** these are verification-only additions. Auth0 SDK cache expiry, hosted silent renewal and browser socket authorization after a move are outside these gates. Restoring a document to its source workspace restores the still-live grant; a move is not an implicit grant revocation.
- **Rollback/follow-up:** remove optional tests/docs without state migration. Hosted renewal needs a signed-in test account; full backend rollout still requires verified canonical capture/cutover.

## 2026-12-06 — Render audit diffs from recorded operations

- **Context:** The document History modal showed detached insert/delete blocks. Direct agent rewrite, append, and stable-block gateways recorded actor and operation metadata but no changed text. Coalescing browser edit buckets across an intervening actor could also assign that actor's content to another person's interval.
- **Options considered:** Reconstruct changes from the current document, compare snapshots around each event, or record a diff within the canonical sync mutation. Current text and adjacent snapshots can contain unrelated concurrent edits. Recording within the mutation gives the operation's actual before and after Markdown.
- **Decision:** The sync gateway returns a terminal-newline-normalized Markdown diff for each successful direct write. The API attaches a bounded copy to the authenticated audit event and does the same for an accepted proposal's human decision event, retaining the agent proposer snapshot. Browser audit buckets rotate when their recorded latest Markdown is not the next edit's before state. The web History view uses one normalized diff model for event, agent, and document selections in inline and side-by-side layouts. Agent filtering uses verified IDs, and historical rows without exact detail display an unavailable state.
- **Tradeoffs:** A browser bucket still summarizes a contiguous debounce interval rather than each keystroke. Agent history shows each recorded operation in its own document-context section; exact highlights are not projected onto an arbitrarily newer document revision. Diffs above the audit row size cap retain the audit event without text detail. Existing rows are not backfilled.
- **Rollback/follow-up:** Revert the diff UI and gateway detail fields without changing canonical Yjs data. Keep the bucket rotation and paginated metadata query fixes because undoing them restores incorrect interleaved attribution or hides older audit pages. Validate the hosted review flow after the production canonical-state cutover gate is cleared.

## 2026-12-07 — Enforce current read access for mention polling

- **Context/options:** A real HTTP request by an authenticated outsider returned a private document's mention comment body and thread. Global human authentication did not establish document access. Considered filtering returned comments versus enforcing the existing document permission boundary before reading them.
- **Decision:** Require the existing current-document viewer authorization before validating the mention query or loading comments, matching neighboring comments and agent-session routes. Inherited folder access remains supported; revoked and sibling access fail immediately. Existing quick-link route denial stays unchanged.
- **Verification:** A real HTTP regression covers outsider denial, owner reads, inherited viewer reads, sibling isolation, grant revocation, missing documents and invalid quick-link denial. The separate real persona gate reconstructs two exact operation diffs around an intervening human mutation and verifies convergence plus stale/revoked no-audit behavior. No canonical state, identity or audit schema changes.
- **Rollback/follow-up:** No migration. Retain the authorization check; removing it restores the disclosure. Production API rollout still requires the sanctioned complete canonical export/cutover; do not bypass the release lock to ship this fix.
