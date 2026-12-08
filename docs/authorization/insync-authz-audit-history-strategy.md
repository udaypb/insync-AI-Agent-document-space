# InSync Authentication, Authorization, Auditing, and History Strategy

**Status:** Working strategy and steering document
**Repository review:** 2026-10-15 (local working tree; uncommitted changes included)
**Scope:** Human identity, agent identity, tenant isolation, MCP access, real-time authorization, audit management, document history, and implementation direction.

This is a source-inspection assessment of the current working tree, including uncommitted changes. “Implemented” means present in the repository and supported by focused evidence; it does not mean hosted, independently deployed, or enterprise-certified.

## Executive summary

InSync is a multi-tenant collaborative document system in which humans and agents operate on the same live document. Enterprise trust depends on four guarantees:

1. **Authentication:** every human, agent client, service, and sync connection has a verifiable identity.
2. **Authorization:** every action is evaluated against tenant membership, resource ACLs, delegated authority, token scope, document policy, and current grant state.
3. **Auditability:** every security-sensitive action is recorded with separate human and agent attribution, the authorization decision, and the document revision affected.
4. **History:** document changes remain explainable and reversible without creating a second document source of truth.

The governing model is:

```text
Human identity ── authenticates ──► workspace membership
                                      │
Agent client ── OAuth connection ────► delegated authority
                                      │
                                      ▼
                         document/folder/workspace grant
                                      │
                                      ▼
                         capability + policy + role checks
                                      │
                                      ▼
                  canonical Yjs document / Markdown projection
                                      │
                                      ├── audit event
                                      └── history/diff projection
```

The central design choice is to keep **connection authentication** separate from **document authorization**. An OAuth token proves which client connection is calling. It does not, by itself, grant access to a document. A human-approved, expiring grant supplies the resource-specific authority. The effective decision is always an intersection, never a union.

**Identity gap:** A server-owned `AgentProfile` is a durable display and grant subject, but its ID is currently a selector, not proof that a particular CLI/AI session owns it. One OAuth MCP connection can be reused by many sessions. A human-approved session-pairing handshake exists locally, but document tools do not enforce it; verified claims, context binding, and non-replayable attribution are not implemented security guarantees.

InSync’s differentiator is the combination of:

- human and agent collaboration over one CRDT-backed document;
- resource- and capability-scoped agent delegation rather than workspace-wide bearer access;
- authorization checked at the MCP, API, sync, and audit boundaries;
- near-real-time revocation and audit visibility;
- proposal-first agent writes with explicit human decisions;
- history tied to canonical revisions and stable block identity, not a separate Markdown copy.

This document distinguishes **implemented**, **partially implemented**, and **proposed** behavior. It is the steering baseline for closing the remaining enterprise gaps.

## 1. Agent authorization: the core model

InSync currently authorizes the OAuth client connection and a selected server-owned persona's resource grant. The target adds a third, independent step: verify that this particular agent session may claim that persona. The visible persona remains separate from the delegating human.

```text
OAuth client + human subject
          ↓
AgentConnection + selected AgentProfile
          ↓
verified persona claim + bound MCP session (proposed)
          ↓
human authority ∩ tenant policy ∩ resource grant ∩ token scope
          ↓
read | comment | propose | explicitly confirmed write
```

The default connected-agent posture is read/comment/propose. A document URL does not grant access, a conversation id is not a principal, and an agent cannot elevate the human’s current authority. Current events can attribute the selected persona and human delegation context; verified session-level attribution remains pending.

## 2. The enterprise problem InSync must solve

Enterprise customers are not primarily asking whether an agent can edit text. They are asking:

- Which human, client, agent persona, and workspace authorized this action?
- Was the agent allowed to read this document, comment, propose, or write?
- Can access be limited to one tenant, folder, document, section, or operation?
- What happens immediately when a user, grant, token, or workspace membership is revoked?
- Can a reviewer see what changed, who caused it, who approved it, and what document state it changed?
- Can the organization prove that a human did not silently become an agent and that an agent did not silently become a human?
- Can a change be rejected or reverted without overwriting unrelated concurrent work?

InSync answers these questions by making authorization and provenance part of the document runtime, not a UI decoration or a post-hoc log parser.

## 3. Trust model and security principals

The following records are distinct and must remain distinct in storage, APIs, and audit output.

| Principal or record | Purpose | Security meaning |
| --- | --- | --- |
| `HumanUser` | Internal identity mapped from an external IdP subject | Who the person is; not a document permission by itself |
| `Workspace` | Tenant boundary | The isolation domain for members, policies, documents, agents, and audit data |
| `WorkspaceMembership` | Human membership and workspace role | Whether a human may act in a tenant |
| `DocumentAcl` | Resource role: `owner`, `editor`, `commenter`, `viewer` | What the human may do on a document |
| `OAuthClient` | ChatGPT, Claude, Claude Code, or another registered MCP client | Which external client initiated the connection |
| `AgentConnection` | Durable OAuth-bound connection | Which client is acting for which human, in which workspace |
| `AgentProfile` | Server-owned durable agent persona | Display and grant subject; its ID/name is not a credential or session proof |
| `PersonaCredential` (proposed) | Human-approved, revocable proof for one persona | Which agent host/session may claim that persona without trusting a prompt or name |
| `PersonaClaim` (proposed) | Verified binding of credential, persona, connection, and MCP session | Prevents another session from replaying a profile selector or document context |
| `DocumentAccessRequest` | Short-lived human approval request | A pending request for exact capabilities on one resource |
| `DocumentAgentGrant` | Approved, expiring resource grant | The agent’s actual document authority |
| `OAuthCredential` | Access/refresh credential family | How the connection is authenticated and revoked |
| `SyncSession` | Browser, MCP, or service connection to the document runtime | A live transport that must be authorized before it reads or writes |
| `AuditEvent` | Immutable security/provenance record | What happened, who/what acted, why it was allowed, and when |
| `DocumentRevision` | Monotonic canonical document state marker | Which live document state an action read or changed |

An agent may act **on behalf of** a human owner, but it is never represented as that human. `modelName` and client-provided labels are informational; they are never trusted for authorization.

## 4. Authentication modes

InSync supports several authentication modes because enterprise collaboration has more than one trust boundary. They must not be conflated.

### 4.1 Human web authentication

**Target:** managed OIDC/OAuth login through an external identity provider, with InSync retaining authority over workspaces, document ACLs, grants, and audit records.

- Phase 1 target: Auth0-hosted Google and email login behind an Insync provider adapter.
- Enterprise candidate: WorkOS AuthKit behind the same adapter boundary.
- InSync stores an internal `HumanUser`, provider subject mapping, verified email state, display name, memberships, ACLs, and audit references—not passwords.
- The browser uses a server-validated session or access-token flow; production must not rely on localStorage bearer identity.
- Demo identity remains local-only and must be disabled for hosted production.

**Implemented status:** the web client has a demo provider and Auth0 bridge; the repository’s own status report still treats production human session hardening and replacement of demo bearer assumptions as release blockers.

### 4.2 MCP client authentication

**Target and current connector direction:** MCP OAuth 2.1 authorization-code flow with PKCE `S256`.

- The user or workspace administrator explicitly installs/enables the Insync MCP server.
- The client discovers protected-resource and authorization-server metadata.
- Insync authenticates the human connection and creates an `AgentConnection` bound to one selected workspace.
- Access tokens are short-lived and refresh tokens rotate locally. Atomic one-time consumption, reuse-triggered family revocation, and full-family revoke are production targets, not current guarantees.
- OAuth scopes are a capability ceiling. They do not bypass document ACLs or create document grants.
- The MCP bearer resolves to an `AgentConnection`, not to an untrusted conversation id or a caller-supplied agent name.

**Implemented status:** local OAuth registration, consent, PKCE exchange, token validation, refresh rotation, and revocation are covered by repository tests; hosted ChatGPT onboarding and full service-level E2E remain unverified.

### 4.3 Temporary document quick links

Quick links are a currently supported, separate possession-based mode for a one-off handoff, to migrate away from for routine connected-agent collaboration.

- The URL contains an opaque server-issued `temp_agt_*` token.
- The server stores the capability and resource binding; the URL is not a readable scope declaration.
- A quick link may be issued with `read`, `comment`, `propose`, or `edit`; `edit` is a separate, weaker possession-based mode and is not equivalent to a registered OAuth-connected agent.
- The token is document-scoped, capability-scoped, expiring, revocable, and never equivalent to an OAuth connection.
- The document URL alone is not a credential.
- Quick links do not create a permanent connected-agent collaborator.

**Implemented status:** the quick-link surface and validation path exist. The local working tree now issues new links with a separate safe credential ID and hashed bearer, reveals the secret only on mint/rotation, redacts new validation/audit metadata and known legacy token fields on audit reads, revokes the old link on capability change, and rejects quick-link bearers on account-level `/mcp`. Legacy links still use bearer-keyed storage and historical stored audit rows may contain secrets; migration, proxy-log review, rate limiting, and browser/MCP E2E remain. Do not retire existing links until a migration and revocation path is proven.

### 4.4 Permanent connected agents

Permanent collaboration is managed in Dashboard → Access Control.

- A human connects an MCP client once.
- The human creates or selects a server-owned `AgentProfile`.
- The human grants a workspace, folder, or document scope with explicit capabilities.
- Inherited grants are resolved through the resource hierarchy and may only narrow, never elevate, the human’s authority.
- Revocation is separate from deleting the connection and must be visible in the UI and audit stream.

**Implemented status:** connection/profile separation, Access Control ownership, profile-bound grants, profile-filtered document listing, and revocation paths exist locally. A Streamable HTTP session can request human pairing to a persona, but existing document tools do not require it. Profile selection is not verified persona ownership; a shared OAuth bearer can currently select an active profile on its connection.

#### One MCP connection, many personas and sessions

One workspace-bound OAuth MCP endpoint (`/mcp`) authenticates the client connection. It may contain multiple durable `AgentProfile`s. A profile may be used by multiple concurrent short- or long-lived sessions, each with its own MCP transport/session identity. Creating a new session does not create a new persona, and closing a session does not delete the persona. A decommissioned persona is disabled/revoked; its immutable ID is not silently reassigned to a different agent.

```mermaid
flowchart LR
  C[One OAuth AgentConnection] --> P[Durable AgentProfile]
  P --> G[Resource and capability grants]
  P --> K[Human-approved persona credential - proposed]
  K --> A[CLI session A]
  K --> B[CLI session B]
  A --> X[Persona + session-attributed actions]
  B --> X
```

The persona credential must be held by a trusted agent host, not embedded in the model prompt, document, or link. A host-held private key with public-key enrollment is the preferred design candidate; a protected secret or human-mediated pairing is a fallback where an MCP client cannot sign claims. The exact mechanism needs an implementation decision and client-capability validation. Without trusted proof, label actions as connection-attributed, not verified per-agent actions.

```mermaid
sequenceDiagram
  participant H as Human owner
  participant A as CLI session A
  participant B as CLI session B
  participant X as Untrusted session
  participant I as InSync MCP/API
  H->>I: Approve persona credential and resource grants
  A->>I: Claim profile with proof on MCP session A
  I-->>A: Verified claim A
  B->>I: Claim same profile with proof on MCP session B
  I-->>B: Verified claim B (concurrent use allowed)
  X->>I: Claim same profile with ID/name only or wrong proof
  I-->>X: Deny or require human pairing; no takeover
  A->>I: Open document by normal URL; authorize claim + grant
  I-->>A: Document context bound to session A
  X->>I: Replay A's context
  I-->>X: Deny; audit attempt without secret
```

This sequence is the **target**, not the current implementation. A repeated claim with the *same valid enrolled credential* should create a distinct session claim, not steal the earlier session. A different or revoked credential must not claim the persona automatically. Contexts and subsequent tool calls must be bound to the verified claim and MCP session, then reauthorized against current grants. Merely passing `agentProfileId` never satisfies that proof.

#### Normal document links over the existing MCP connection

The user should paste a normal InSync document URL into the agent conversation after connecting the account-level MCP server once. The agent must explicitly invoke an `open_document(url)`-style MCP tool; MCP cannot automatically inspect chat text. The tool parses only allowlisted InSync URL forms, resolves the document inside the connection's tenant, and checks the claimed persona's current grant before returning a context. If access is absent, it offers a human-approved access request, not a tokenized per-document MCP endpoint. The normal URL is a locator, never a credential. Temporary `temp_agt_*` quick links remain a separate legacy/one-off mode until OAuth-only parity, migration, and E2E checks justify retirement.

### 4.5 Internal service authentication

Service-to-service calls must use workload identity, signed service credentials, or a rotated internal service token. They must not be confused with end-user or agent credentials.

- `apps/mcp` calls the authoritative Python API for authorization.
- The MCP service may call the sync gateway as an internal peer, but the end-user authorization decision remains API-owned.
- Internal credentials identify the service; the request context carries the already-validated actor, connection, grant, and operation metadata.
- Internal service credentials must be rotated and excluded from logs.

**Implemented status:** shared internal service-token plumbing exists for local/hosted service calls; production workload identity, rotation, and formal service authorization remain hardening work.

### 4.6 Browser and sync-session authentication

Every document WebSocket/session must be authenticated before joining a room. The sync service must derive the actor and tenant from the validated credential and server-side context; it must not trust browser-supplied user ids, roles, agent names, or workspace ids.

The live session is not a permission grant. It is a transport through which the current permission decision is enforced.

## 5. Agent authorization enforcement

Agent authorization has two independent layers.

### Layer A: authenticate the connection

The OAuth token proves:

- the registered client;
- the authenticated human subject;
- the Insync workspace selected during consent;
- the token audience, issuer, expiry, and scopes;
- the active or revoked state of the connection.

### Layer B: authorize the resource action

The API then evaluates:

```text
valid token
AND active AgentConnection
AND matching workspace tenant
AND active human membership
AND human role on the resource
AND document/folder/workspace agent policy
AND active grant for this connection and resource
AND required OAuth scope
AND required grant capability
AND current revision/confirmation requirements
```

The effective authority is the minimum of all applicable ceilings.

| Action | OAuth scope | Grant capability | Human ceiling |
| --- | --- | --- | --- |
| List visible documents | `documents:list` | Active list/read grant | Viewer or higher |
| Read Markdown | `documents:read` | `read` | Viewer or higher |
| Create/reply to comments | `documents:comment` | `comment` | Commenter or higher |
| Propose a Markdown patch | `documents:propose_edit` | `propose_edit` | Commenter/editor according to policy |
| Apply a direct Markdown edit | `documents:write` | `write` | Editor/owner plus explicit document policy |
| Manage grants | Not an agent default | Not an agent default | Owner or workspace administrator |

The default agent mode is **read + comment + propose**, not direct write. Direct write is an exceptional capability and requires content-bound confirmation, a current canonical revision, an operation id, and idempotent application through the CRDT gateway.

## 6. Multi-tenant collaboration

### 6.1 Tenant boundary

The workspace is the hard tenant boundary.

- A connection is bound to one workspace selected during OAuth consent.
- Workspace, folder, document, grant, comment, proposal, sync room, and audit queries must carry the resolved tenant context.
- A caller cannot select a different workspace by changing a request argument.
- Cross-workspace and unauthorized object references return a non-enumerating `404` where appropriate.
- List operations return only resources already visible to the principal.
- A human working across workspaces uses separate selected contexts/connections; Insync does not infer tenant from an untrusted tool argument.

### 6.2 Resource hierarchy

Authorization resolves from the narrowest applicable scope:

```text
workspace grant
  └── folder grant
        └── document grant
              └── optional block/operation policy
```

An inherited grant is convenient, not sovereign. A document policy can narrow it. A resource move, ownership change, membership change, or connection revocation invalidates existing contexts on their next authorization check.

### 6.3 Multiple humans and agents

Humans and agents may collaborate concurrently. They use the same canonical Yjs document, while comments, proposals, grants, and audit records remain API-owned metadata.

- Human and agent actors are displayed separately.
- Two agent connections do not share identity merely because they belong to the same human owner.
- A proposal records the agent context that created it; the human who accepts or rejects it is a different actor.
- Multiple agents may read/comment/propose concurrently, subject to grants and policy.
- Direct-write concurrency is controlled by canonical revision checks and CRDT-compatible application, not last-write-wins replacement.

Current connector delegation remains more owner-oriented than the target enterprise model: a shared editor or commenter may be able to use a document in the browser without yet being able to delegate an agent on that document. The target is to permit delegation only from the human’s current membership/role and tenant policy, never from possession of a document link.

## 7. Real-time authorization of agents

“Real-time authorization” means authorization state changes affect live collaboration quickly and predictably; it does not mean a cached login decision is trusted forever.

### 7.1 Required enforcement points

1. **Connection:** validate token, audience, workspace, and connection state before MCP initialization or WebSocket room join.
2. **Tool/API request:** resolve current grant, role, policy, scope, and context for every operation.
3. **Mutation:** verify current document revision, proposal hash, capability, and operation binding before applying.
4. **Broadcast:** only distribute accepted CRDT updates to authorized room members.
5. **Revocation:** mark connection/grant inactive and invalidate authorization caches immediately.
6. **Audit:** write the permission decision and resulting action as one correlated operation.

### 7.2 Revocation behavior

For connector API operations, the current minimum is fail-closed on the next authorization check. Open WebSocket sessions currently retain the identity/permissions obtained at handshake; immediate socket eviction is not yet implemented. The enterprise target is stronger:

- publish connection/grant/membership changes to an authorization invalidation channel;
- evict hot-path authorization cache entries;
- close or downgrade affected WebSocket sessions;
- prevent queued MCP operations from committing after revocation;
- make the revocation event visible in the browser and audit stream;
- retain the prior decision for forensics without allowing it to authorize new work.

No access token, browser session, context, or cached ACL may outlive a server-side revocation decision for longer than the documented propagation SLA.

### 7.3 Human priority and agent awareness

Agent awareness/intent may improve collaboration UX, but it is not an authorization substitute. A human’s presence can cause an agent to yield or route a change to proposal review; the server still enforces permissions and CRDT correctness regardless of presence state.

## 8. Audit management

### 8.0 Logging is not auditing

Operational logs explain service behavior and failures. They may contain request ids, latency, status, and sanitized route metadata, but must not contain bearer tokens, refresh tokens, cookies, user codes, or document content by default. Security audit records prove authorization and provenance; document history explains content change. These are separate stores/projections with separate retention and access controls.

### 8.1 Audit is a first-class security record

The target audit contract is append-only, tenant-scoped, immutable after commit, and queryable by authorized humans or compliance integrations. Audit events are not ordinary application logs. The current repository has multiple audit/history paths with different durability and attribution guarantees; unifying them is required before calling the result immutable or compliance-grade.

Every event should carry:

```text
eventId
eventType
createdAt
workspaceId
documentId?
actorType = human | agent | service
actorId
actorDisplayName?
agentId?
agentName?
agentProfileId?
humanOwnerUserId?
connectionId?
oauthClientId?
personaCredentialId? (identifier only)
personaClaimId?
mcpSessionId?
grantId?
requestId?
proposalId?
operationId?
baseCanonicalRevision?
resultingCanonicalRevision?
permissionDecisionId
toolName?
sourceIp/device metadata where policy permits
previousState?
newState?
safe reason/result metadata
```

Sensitive bearer tokens, refresh tokens, cookies, authorization headers, request secrets, and user codes never appear in audit payloads.

### 8.2 Events that must be recorded

**Identity and access**

- human login, logout, session revocation, provider-link changes;
- OAuth client registration, consent, token issue, refresh, reuse detection, revoke;
- agent connection create/revoke;
- agent profile create/rename/disable;
- access request create, approve, deny, expire, supersede;
- grant create, change, and revoke;
- workspace membership and document ACL changes.

**Document collaboration**

- document/workspace creation and ownership changes;
- human edit bucket and agent edit operation;
- agent Markdown read;
- comment/thread create, reply, resolve;
- proposal create, accept, reject, expire;
- direct write attempt, allow/deny, and result;
- export/import and snapshot/restore;
- authorization failures and stale-revision conflicts.

### 8.3 Commit semantics

For security-sensitive transitions, the state change and a durable audit outbox record must commit atomically. Publication to a live audit feed may be asynchronous, but there must be no successful approval, revocation, grant change, token rotation, or proposal decision without a durable corresponding event.

The audit pipeline must support:

- idempotency by `operationId`/event key;
- ordered views per workspace/document where required;
- immutable storage and retention policy;
- redaction and tenant-scoped export;
- reconciliation for outbox delivery failures;
- correlation across request → decision → document mutation → browser update.

### 8.4 Real-time audit UX

The browser should show a near-real-time activity stream for the document and workspace. Each row must make the human/agent distinction obvious and link the action to the document revision or proposal decision.

The UI is a projection. The API/audit store is authoritative. A dropped live notification must not lose the audit record.

## 9. History and recovery management

### 9.1 One canonical document state

Yjs/yrs-backed document state is the canonical live content. Rich Text, Markdown, MCP Markdown, export, search, diff, and snapshot views are projections.

Comments, proposals, grants, audit records, and authorization state are API metadata. They are not embedded as a second content source in the document body.

### 9.2 Proposal and write history

An agent proposal carries:

```text
proposalId
connectionId / agentProfileId
documentId / workspaceId
baseMarkdownHash
baseCanonicalRevision
nextMarkdown
requested capability
createdAt / expiresAt
```

Acceptance:

1. Reauthorize the human decision and proposal state.
2. Recheck the current document hash/revision.
3. Apply through the sync service in one CRDT-compatible transaction.
4. Record the operation receipt and resulting revision.
5. Mark the proposal accepted and write the human decision audit event.

If the base is stale, return a conflict; do not silently overwrite current work. Rejection is metadata-only and must not mutate content.

### 9.3 Stable block identity

Structural blocks should retain stable ids so history can follow a paragraph, heading, or list item when it moves. Block ids support targeted proposals, comments, diff anchors, and future block-level revert.

This is not a claim that every character has a perfect author identity. Current history is primarily event/bucket-level attribution with line-change metadata. Per-character blame and inverse operation UX remain future hardening work.

### 9.4 Snapshots and restore

Snapshots are recovery projections of canonical CRDT state, not alternate sources of truth.

- Snapshot creation records the canonical revision and source state vector.
- Restore creates a new auditable CRDT operation or restore revision; it does not delete history.
- A restore requires explicit human authority and a reason.
- All connected clients converge on the resulting state through the sync path.
- Snapshot retention, encryption, integrity checks, and point-in-time recovery are infrastructure requirements for enterprise production.

### 9.5 Audit versus history

| Concern | Audit management | Document history |
| --- | --- | --- |
| Primary question | Who was authorized to do what? | What content state changed? |
| Canonical owner | API audit store/outbox | Yjs/yrs document state and derived revisions |
| Actor data | Human, agent, service, connection, grant | Actor snapshot attached to edit event/diff |
| Mutation | Append-only event | CRDT update or explicit restore operation |
| Security role | Compliance, forensics, access review | Review, diff, rollback, collaboration |
| Retention | Policy- and compliance-driven | Snapshot/history/recovery policy |
| Failure rule | Never silently drop a security event | Never replace state without revision/convergence checks |

## 10. What is implemented now

The repository contains a substantial trusted-connector slice. The following statements are supported by `docs/authorization/agent-auth-implementation-status.md`, related tests, and the current service code.

### Implemented or substantially implemented

- `apps/mcp` is the supported MCP service with Streamable HTTP at `/mcp`.
- MCP transport sessions retain their own bearer context; caller-supplied scopes are not trusted. A caller-supplied profile selector is checked against the connection but is not yet a verified persona claim.
- The Python API is authoritative for connector connections, access requests, grants, contexts, authorization, and agent identity.
- Connector bearer values are returned once at provisioning and persisted as hashes.
- Local OAuth authorization-code + PKCE, exact redirect matching, resource binding, workspace-bound consent, access-token expiry, refresh rotation, and revocation are covered by tests.
- Local token validation now intersects credential scopes with connection scopes, checks connection expiry, and rejects broader-scope reauthorization; hosted E2E is still unverified.
- `AgentConnection` and server-owned `AgentProfile` are separate; grants and contexts bind to the selected profile.
- Profile-filtered document listing exists locally: one active profile can be selected implicitly; multiple profiles require `agentProfileId`. This isolates grant views by selector but does not prove which agent session selected it.
- The document page advertises the account-level `/mcp` endpoint; invalid legacy document quick links return a clear error rather than triggering account OAuth against a mismatched protected resource. One-off tokenized quick links still exist.
- Access requests expire after 10 minutes; approved grants default to 8 hours and cannot exceed 24 hours.
- Connection revocation cascades to active grants; grant or ownership changes invalidate contexts on their next use.
- Canonical Markdown reads go through the Rust sync gateway; proposals carry a base Markdown hash and are applied through a hash-checked CRDT path.
- Comments/proposals and audit records preserve separate human and agent attribution.
- Dashboard → Access Control is the source of truth for permanent connected-agent collaboration.
- Temporary quick-link access is separate from permanent OAuth-connected agents.
- Legacy unauthenticated sync MCP and caller-controlled legacy agent-auth paths are disabled by default.
- Focused Python connector/OAuth, MCP, web, and sync tests cover invalid tokens, grants, scopes, connection isolation, stale proposals, profile selection, and human/agent audit attribution. They do not prove per-session persona ownership.

### Partially implemented or not yet production-ready

- Human login still has demo/local bearer assumptions; production provider-backed session enforcement is not complete across every path.
- The shared workspace-membership, document-ACL, role, and document-agent-policy resolver is not yet the universal enforcement path.
- Hosted ChatGPT OAuth onboarding is not verified.
- OAuth authorization-code consumption and refresh rotation are not yet atomic one-time transactions; credential revoke is not full-family revoke. Reuse detection and family invalidation need implementation and adversarial tests.
- Per-persona credential enrollment, trusted persona claim, MCP-session binding of contexts, and cross-session replay prevention are not implemented. A shared OAuth bearer is connection authentication, not per-agent authentication.
- Human-approved pairing is implemented as a local enrollment handshake, not as a document authorization gate. Cross-process atomic approval and live-session attestation remain unresolved.
- A normal document-URL `open_document` MCP tool is not implemented; the agent currently needs explicit tool arguments/context flow. Do not treat pasted chat text as automatically available to the MCP server.
- Full API + sync + MCP + web E2E is not automated for connect → grant → read → comment/propose → accept/reject → revoke.
- Authorization state transitions and audit writes still need transactional idempotency and an audit outbox.
- Shared/generated contracts are not yet the single type source across Python, MCP, and web.
- Real-time cache invalidation and live-session disconnect on revocation need explicit implementation and verification.
- Older/legacy paths and in-memory token/session behavior need removal or durable replacement before enterprise exposure.
- Prior security reviews identified ownership checks, unknown-workspace behavior, document mutation authorization, folder authorization, and token persistence as items that must remain in the release audit until verified closed.
- Legacy quick-link records and historical audit data may still contain bearer material; new issuance/response paths are redacted locally, but migration and external log verification are pending.
- History supports CRDT-derived edit/diff metadata, but full snapshot/restore, block-level inverse operations, and comprehensive audit/history UI are not complete.

Current history behavior is near-real-time activity history, not a lossless operation ledger: browser edits flush after roughly five seconds of inactivity, edit buckets can roll over after inactivity, and the open history surface polls rather than consuming an immutable event stream. Whole-document bucket diffs can mix concurrent collaborators’ changes. Snapshot upload exists, but room startup hydration and an operational worker-based compaction/recovery lifecycle remain incomplete.

## 11. Proposed target architecture

### 11.1 Authorization decision service

Create one shared authorization resolver used by API routes, MCP tool handlers, WebSocket admission, sync mutation gateways, exports, and audit queries.

Its input is a server-derived principal plus resource/action/context. Its output is an immutable decision object:

```text
allow | deny
decisionId
principal
workspaceId
resourceId
action
matchedRole
matchedScopes
matchedGrant
policyVersion
expiresAt
reasonCode
```

The decision object is attached to the audit event and operation context. It is not client-provided.

### 11.2 Authorization cache and invalidation

Use a short-lived cache only for performance. The source of truth remains the API metadata store.

- Cache key includes tenant, connection, profile, resource, action, and policy version.
- Membership, ACL, grant, connection, or policy changes publish invalidation events.
- Sync sessions subscribe to invalidation and close/downgrade immediately when required.
- Cache TTL is shorter than the documented revocation SLA.

### 11.3 Agent write modes

| Mode | Default | Human action | Safe boundary |
| --- | --- | --- | --- |
| Read | Yes | None after grant | Canonical Markdown projection |
| Comment | Yes if granted | None after grant | API metadata, agent actor |
| Propose | Yes if granted | Accept/reject | Hash/revision-checked CRDT apply |
| Direct write | Currently unavailable to default OAuth-connected agents; legacy `edit` quick links remain a separate possession-based mode | Target: explicit enable/confirmation | Target: content-bound, idempotent CRDT operation |
| Share/manage access | No | Human owner/admin only | Human API, never agent default |

### 11.4 Audit and history planes

Keep three correlated but separate planes:

1. **Authorization plane:** identity, roles, scopes, grants, policy, decisions.
2. **Audit plane:** immutable events and outbox delivery.
3. **Document plane:** canonical CRDT state, revisions, snapshots, projections, diffs.

The planes correlate through `workspaceId`, `documentId`, `connectionId`, `agentProfileId`, `proposalId`, `operationId`, and canonical revision. None becomes a hidden replacement for another.

## 12. Work required to reach the enterprise bar

### Known P0 authorization risks to close first

These are concrete review items, not abstract future enhancements:

- Enforce `can_write` on every sync state-changing frame, including the sync Step 2/update path, and test viewer/commenter reconnect behavior.
- Add resource ACL checks to audit lookup, agent-session listing, mentions, history, export, and every other authenticated read route.
- Keep the locally implemented credential/connection scope intersection effective on every path, and verify grant/context narrowing and hosted behavior; a narrower token must never inherit broader connection authority.
- Verify persona claims and bind every document context to its MCP session; deny profile-selector impersonation and cross-session context replay.
- Remove bearer secrets from quick-link audit/read payloads; expose only a safe credential identifier and store only hashes where possible.
- Reauthorize or disconnect open WebSocket sessions after expiry, grant revocation, membership changes, or profile changes.
- Make connector and grant storage reads strong/conditional enough that the documented revocation SLA is real, not merely eventual-consistency best effort.

| Priority | Work item | Done when | Current state |
| --- | --- | --- | --- |
| P0 | Replace demo human auth | All hosted browser/API/sync routes use provider-validated sessions; demo mode is local-only | Partial |
| P0 | Centralize tenant + ACL resolver | Every read, write, export, MCP call, WebSocket join, and sync mutation uses the same fail-closed resolver | Partial |
| P0 | Productionize MCP OAuth | Hosted discovery, PKCE, refresh rotation, revoke, wrong-audience, and multi-client flows pass service E2E | Local slice implemented; hosted unverified |
| P0 | Enforce verified persona claims | Human-approved credential or explicit session pairing proves the persona; actions/contexts bind to a distinct MCP session; selectors alone cannot impersonate | Profile records/grants implemented; proof and session binding proposed |
| P0 | Complete scoped grant lifecycle | Workspace/folder/document grants, subset approval, expiry, revoke, inheritance, and ownership changes are transactional and audited | Partial |
| P0 | Authorize live sync | WebSocket admission, presence, every update frame, and broadcast enforce current tenant/role/grant state | Partial; handshake/update gaps remain |
| P0 | Add revocation invalidation | Revocation evicts caches, terminates/downgrades affected sessions, and blocks queued operations within the stated SLA | Proposed |
| P0 | Add audit outbox + idempotency | Access and proposal state changes commit atomically with durable events; retries cannot duplicate or lose effects | Proposed |
| P0 | Complete proposal decision path | Accept/reject, stale conflict, operation receipt, browser update, and audit all pass full-stack E2E | Partial |
| P0 | Complete security regression suite | Cross-tenant, wrong-connection, wrong-profile, expired/revoked, replay, under-scope, and enumeration tests pass | Partial |
| P1 | Open normal document links through one MCP connection | `open_document(url)` treats the URL as a locator and returns an authorized context or human access-request path | Proposed |
| P0 | Remove unsafe legacy paths | Disabled compatibility code is removed or isolated behind an explicit local-only build/runtime boundary; quick-link direct edit is hardened or explicitly retired | Partial |
| P1 | Make contracts generated/shared | Python, MCP, web, and Rust boundary types derive from one versioned contract | Proposed |
| P1 | Ship audit activity UI/export | Authorized users can filter by workspace/document/actor/action and export redacted events | Partial |
| P1 | Ship history/recovery UX | Users can inspect revisions, compare actor-attributed diffs, create a restore revision, and see its audit event | Partial |
| P1 | Add durable snapshots and restore | Snapshots are encrypted, integrity-checked, retained by policy, and restore through the CRDT path | Partial |
| P1 | Add enterprise IdP controls | SSO/domain policy, group-to-membership provisioning, session policy, and admin review are supported | Proposed |
| P1 | Add SIEM/compliance delivery | Audit events stream to a customer-controlled sink with delivery status and replay | Proposed |
| P2 | Add advanced provenance | Block-level inverse operations, stronger operation-level blame, policy simulation, and delegated-agent analytics | Proposed |

### Execution checklist by category

#### Human authentication

- [ ] Replace demo/local bearer identity with provider-validated production sessions.
- [ ] Enforce authentication consistently across web, API, MCP consent, WebSocket, export, and background routes.
- [ ] Validate issuer, audience, expiry, signing-key rotation, callback URLs, cookies, CSRF, and logout behavior.
- [ ] Define enterprise SSO, domain policy, offboarding, and future SCIM requirements.

#### Agent authentication and authorization

- [ ] Complete hosted MCP OAuth discovery, PKCE, token exchange, refresh rotation, and revocation.
- [ ] Make code/refresh consumption atomic and detect reuse; revoke the credential family on replay or human revocation.
- [x] Intersect credential scopes with connection scopes and enforce connection expiry in the local OAuth validation path; verify hosted behavior separately.
- [ ] Enforce the grant/context ceiling consistently on every agent action and test a narrower refreshed credential.
- [ ] Keep `AgentConnection`, `AgentProfile`, delegated human, and conversation provenance separate.
- [ ] Enroll a human-approved per-persona credential or pair a specific session; never treat `agentProfileId` or a name as proof.
- [ ] Bind verified persona claims and document contexts to individual MCP sessions; allow concurrent valid sessions for one persona and deny cross-session replay.
- [ ] Add a normal-URL `open_document` MCP tool over the existing account-level connection, with allowlisted parsing, tenant/grant checks, and human request flow.
- [ ] Complete workspace, folder, and document grant creation, approval, expiry, inheritance, and revocation.
- [ ] Keep read/comment/propose as the default connected-agent posture.
- [ ] Harden or explicitly retire quick-link `edit` access as a separate possession-based mode.
- [ ] Require content-bound confirmation, current revision, and idempotent CRDT application for direct writes.

#### Multi-tenant collaboration and ACLs

- [ ] Centralize the tenant, membership, role, ACL, grant, and document-policy resolver.
- [ ] Enforce tenant/resource authorization on every API, MCP, history, export, search, and background read.
- [ ] Prevent workspace switching through caller-supplied ids or tool arguments.
- [ ] Verify cross-tenant, wrong-connection, wrong-profile, and unauthorized-object requests fail closed without enumeration.
- [ ] Define delegation rules for shared editors/commenters, not only workspace owners.

#### Real-time authorization and sync

- [ ] Enforce write authorization on every WebSocket and sync state-changing frame, including handshake/update paths.
- [ ] Authorize presence, room admission, broadcasts, and CRDT mutations using server-derived identity.
- [ ] Publish grant, membership, policy, and connection changes to an authorization invalidation channel.
- [ ] Evict authorization caches and terminate/downgrade affected live sessions within a documented SLA.
- [ ] Prevent queued or in-flight operations from committing after revocation.
- [ ] Verify concurrent human and agent edits converge without last-write-wins replacement.

#### Logging and audit management

- [ ] Separate operational logs, security audit events, and document history schemas.
- [ ] Remove bearer tokens, refresh tokens, cookies, user codes, and document content from logs and audit payloads; replace legacy quick-link `tokenId` exposure with a safe identifier.
- [ ] Define and version the canonical audit event envelope and actor snapshot.
- [ ] Correlate verified persona, credential identifier, claim, and MCP session in audit without logging proof material.
- [ ] Add durable audit outbox writes for approvals, grants, revocations, token events, proposals, and document mutations.
- [ ] Make audit transitions idempotent, ordered where required, retryable, and tenant-scoped.
- [ ] Add near-real-time audit activity UI with filtering, redaction, retention, and export controls.
- [ ] Add SIEM/compliance delivery with delivery status and replay.

#### History, provenance, and recovery

- [ ] Keep Yjs/yrs as the only canonical document state; treat Markdown, diffs, and snapshots as projections.
- [ ] Persist canonical revisions, proposal base hashes, operation ids, and resulting revisions.
- [ ] Improve edit attribution so concurrent bucket diffs do not imply false authorship.
- [ ] Preserve stable block ids for comments, proposals, diffs, and targeted history.
- [ ] Implement encrypted, integrity-checked snapshots with startup hydration and compaction.
- [ ] Add explicit, auditable restore operations that converge through the CRDT path.
- [ ] Define retention, deletion, legal-hold, and tenant-scoped history export policies.

#### Proposals and human review

- [ ] Ensure every proposal records agent connection, profile, grant, base hash, and canonical revision.
- [ ] Recheck authorization and document freshness at acceptance time.
- [ ] Make proposal application, status transition, audit, and browser notification crash-safe and idempotent.
- [ ] Ensure rejection and stale-base conflicts never mutate document content.
- [ ] Show agent identity, requested capability, diff, expiry, and human decision in the browser.

#### Contracts, operations, and verification

- [ ] Generate shared contracts for Python, MCP, web, and Rust service boundaries.
- [ ] Remove or isolate unsafe legacy auth and sync paths behind local-only controls.
- [ ] Add full-stack E2E coverage for connect → grant → read → comment/propose → accept/reject → revoke.
- [ ] Add negative tests for scope narrowing, replay, expiry, revocation, cross-tenant access, and unauthorized sync frames.
- [ ] Verify hosted ChatGPT/Claude-style MCP onboarding and multi-client behavior.
- [ ] Document the revocation SLA, audit retention SLA, recovery RPO/RTO, and known limitations.

## 13. Non-negotiable invariants

1. A document URL is never a credential.
2. A conversation id is never an authorization principal unless cryptographically bound by the client platform.
3. OAuth authentication never bypasses document ACLs or grants.
4. An agent never inherits more authority than the delegated human and document policy allow.
5. Default agent access is read/comment/propose; direct write is opt-in.
6. Every accepted agent change passes through the canonical CRDT path.
7. Human and agent authorship remain distinct in UI, audit, and history.
8. Tenant and object authorization are checked before content is returned or mutated.
9. Revocation is fail-closed and has a documented propagation SLA.
10. Audit state changes are durable, idempotent, redacted, and tenant-scoped.
11. History is derived from canonical document state; Markdown is never a second source of truth.
12. Rejection, stale base, or authorization failure never silently mutates document content.
13. `agentProfileId`, agent name, and normal document URL are selectors/locators, never identity proof or authority.
14. One persona may have concurrent sessions; each verified claim and document context is session-bound and independently revocable.

## 14. Steering decisions

The project should use these decisions to resolve future design debate:

- **AuthN provider:** managed OIDC for humans; MCP OAuth 2.1 + PKCE for external agent clients; workload identity/service credentials for internal services.
- **AuthZ authority:** InSync owns workspace, ACL, grant, policy, and audit decisions even when an external IdP supplies human identity.
- **Agent identity:** `AgentConnection` authenticates the client; `AgentProfile` is the durable visible actor; a verified claim/pairing must bind a specific MCP session to that profile before claiming per-agent identity. Neither is a human account.
- **Agent handoff:** connect the account-level `/mcp` once, then use a normal document URL as a locator in an explicit tool call; do not mint per-document MCP servers for routine collaboration.
- **Default agent posture:** proposal-first; direct write requires explicit policy and confirmation.
- **Tenant model:** one connection is bound to one selected workspace; no argument-based tenant switching.
- **Real-time model:** hot-path checks plus invalidation events; no indefinite cached allows.
- **Audit model:** append-only events with atomic outbox records and near-real-time projections.
- **History model:** canonical CRDT revisions, stable block identity, derived diffs, and explicit restore operations.

## 15. Evidence and related project work

Normative and implementation references:

- [Agent Access Control Contract](agent-auth-prd.md)
- [Agent Auth Implementation Status](agent-auth-implementation-status.md)
- [Claude auth implementation handoff and task list](../tasks/claude-agent-auth-handoff.md)
- [Permanent Agent Collaborators](permanent-agent-collaborators.md)
- [Quick-Link Agent Access Design](quick-link-agent-access.md)
- [Human Login Management Design](human-login-management-design.md)
- [Collaboration Contracts](../architecture/collaboration-contracts.md)
- [Agent Document Thread Flows](../architecture/agent-document-thread-flows.md)
- [Architecture Decision Log](../architecture/decision-log.md)

Code anchors for implementation review include [`apps/api/auth.py`](../../apps/api/auth.py), [`apps/api/oauth.py`](../../apps/api/oauth.py), [`apps/api/connector_auth.py`](../../apps/api/connector_auth.py), [`apps/mcp/src/index.ts`](../../apps/mcp/src/index.ts), [`apps/sync/src/sync.rs`](../../apps/sync/src/sync.rs), [`apps/sync/src/document_gateway.rs`](../../apps/sync/src/document_gateway.rs), and [`apps/worker/src/main.rs`](../../apps/worker/src/main.rs).

Relevant Codex task history used to cross-check direction includes **Audit MCP and update UI**, **CRDT Sync Compiler Research**, **Test Insync MCP connection**, **Login and auth management workstream**, and **MCP Event Streaming Rules**. The repository documents above are the durable source of truth; task conversations are supporting evidence, not authorization policy.

## 16. Definition of done

This strategy is realized when a clean local or hosted run can demonstrate:

1. A human signs in through the configured IdP and enters one workspace.
2. The human connects an MCP client through OAuth; a particular session verifies or is explicitly paired to an agent profile.
3. Two sessions may use the same persona concurrently, while a different/unpaired session cannot claim it or replay either session's context.
4. The agent opens a normal document URL through the existing MCP connection and sees only granted documents and capabilities.
5. The agent reads current Markdown, comments, and proposes a patch.
6. The browser shows the agent identity and the pending proposal in near real time.
7. A human accepts or rejects the proposal; only acceptance mutates the canonical CRDT document.
8. Two browser sessions converge on the same document state.
9. Revoking the grant blocks the next MCP call and terminates or downgrades the live session within the stated SLA.
10. Audit distinguishes persona, credential/claim, MCP session, grant, agent action, human decision, and resulting document revision without exposing secrets.
11. History/diff shows what changed and supports an explicit, auditable restore without erasing prior evidence.
