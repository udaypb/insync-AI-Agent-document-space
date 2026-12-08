# Permanent Agent Collaborators

Status: production design aligned with current implementation
Last updated: 2026-10-15

This document describes how an agent becomes a permanent Insync collaborator, how that collaborator is managed in Access Control, and which backend checks prevent identity or permission spoofing.

It is intentionally separate from [Quick-Link Agent Access Design](quick-link-agent-access.md). Quick links are temporary bearer URLs for one-off handoff. Permanent collaborators are OAuth-backed, revocable `AgentConnection` records with explicit user-approved `AgentProfile` personas and workspace, folder, or document grants.

### Session pairing foundation (local, not yet an access gate)

After OAuth connection, a Streamable HTTP agent session can call `insync.agent.start_pairing`. It receives a ten-minute code once. The connection owner opens Dashboard → Access Control, finds the pending pairing, enters that code, and chooses an active persona from the same connection. The agent calls `insync.agent.check_pairing` to see the result. The code is hash-stored, a separate MCP pairing service credential authenticates the service assertion, and the deprecated SSE transport cannot pair. This records the human's intended session/persona relationship; it does **not** grant document access or yet prevent existing document tools from selecting a persona with the shared OAuth bearer. Session-bound tool/context enforcement and production-atomic approval remain follow-up work.

## Task: Permanent Agent Collaborators

### Product Manager Agent

- User story: As a workspace owner, I can connect an agent once, then manage its workspace, folder, or document permissions from Access Control without copying secrets into the UI.
- Acceptance criteria:
  - The Share modal explains quick links versus connected agents.
  - Permanent connected-agent grants are created and revoked in Dashboard -> Access Control.
  - Workspace grants are visibly different from document grants.
  - A connected agent cannot access content until an explicit grant covers the requested document.
  - Revocation takes effect on the next MCP/API call.
- Demo impact: A user can demonstrate both flows: copy a document quick link for one-off use, or open Access Control and grant a connected agent persistent scoped access.

### Principal Architecture Agent

- Architecture approach: Keep three layers separate: human Auth0 login, MCP OAuth connection, and Insync resource grants.
- Data model impact: `AgentConnection`, OAuth credential records, document access requests, and `grant` records remain metadata records outside the CRDT document body.
- CRDT impact: Agent reads and proposals use the canonical Markdown/CRDT path. Grants never create an alternate document source.
- MCP impact: MCP remains a protocol adapter. It never accepts caller-supplied identity, scopes, or grant state.

### Principal Reliability/Security Agent

- Permission impact: Every agent tool call intersects OAuth token scope, active connection, tenant, human owner, active covering grant, and required capability.
- Security risks: spoofed agent identity, forged scopes, replayed tokens, cross-workspace grants, stale grants, leaked quick links, and confused human/agent audit attribution.
- Reliability risks: OAuth client refresh, grant expiry, revoked connections, moved documents changing inherited folder grants, and sync service availability for canonical Markdown.
- Audit requirements: Connection creation/revocation, token issue/refresh/revoke, grant create/revoke, access request decisions, reads, comments, and proposals must be auditable without logging bearer secrets.

### QA/Security Agent

- Unit tests: OAuth token validation, connection ownership, grant creation validation, covering grant resolution, revoked/expired grant denial.
- Integration tests: MCP OAuth connect, Access Control direct grant, document list/read/comment/propose, revoke-next-call failure.
- E2E tests: Share modal quick link path, Access Control permanent grant path, workspace versus document grant display.
- Negative tests: wrong audience, wrong connection, wrong workspace, forged header scopes, revoked connection, expired grant, document id mismatch.

## User-Facing Model

```mermaid
flowchart TD
  Share["User clicks Share"] --> Choice{"What is the goal?"}
  Choice --> Quick["One-off agent handoff"]
  Choice --> Permanent["Permanent connected agent collaborator"]

  Quick --> Modal["Share modal"]
  Modal --> Token["Create document quick link"]
  Token --> AgentUse["Agent uses opaque temp token"]
  AgentUse --> ValidateQuick["API validates token, document id, capability, expiry, revocation"]

  Permanent --> Access["Dashboard -> Access Control"]
  Access --> Target{"Selected target"}
  Target --> Workspace["Workspace-wide grant"]
  Target --> Folder["Folder grant"]
  Target --> Document["Document-only grant"]
  Access --> Persona["Create or confirm registered agent persona"]
  Persona --> Target
  Workspace --> Grant["Create/revoke grant for AgentConnection + AgentProfile"]
  Folder --> Grant
  Document --> Grant
  Grant --> MCP["MCP tools authorized on each request"]
```

Rules shown in the UI:

- Share modal is for sharing the current resource and for temporary document quick links.
- Access Control is the source of truth for permanent connected-agent collaboration.
- Workspace access is broad; document access is narrow.
- Connected agents are listed by registered persona display name/provider/model, but the backend authorizes by `connectionId`, `agentProfileId`, `workspaceId`, grant, token scope, and capability.

## Permanent Collaborator Flow

```mermaid
sequenceDiagram
  autonumber
  actor User as Human user
  participant Client as MCP client
  participant MCP as Insync MCP server
  participant Auth as Insync OAuth server
  participant Web as Insync web
  participant API as Insync API
  participant Store as Metadata store
  participant Audit as Audit store

  User->>Client: Add Insync MCP server
  Client->>MCP: GET /mcp without token
  MCP-->>Client: 401 + protected resource metadata URL
  Client->>Auth: OAuth authorize with client_id, redirect_uri, resource, scope, PKCE challenge
  Auth->>Web: Redirect to authenticated consent page
  User->>Web: Select workspace and approve connection
  Web->>API: POST /oauth/approve using human session
  API->>Store: Persist OAuth code request state
  Client->>Auth: POST /oauth/token with code and PKCE verifier
  Auth->>Store: Persist AgentConnection, default AgentProfile, and hashed credentials
  Auth->>Audit: connector.token_created
  Auth-->>Client: Access token and refresh token

  User->>Web: Open Access Control
  User->>Web: Create or confirm agent persona
  Web->>API: POST /api/connector/v1/profiles
  API->>Store: Validate human owns active AgentConnection
  API->>Store: Persist AgentProfile
  API->>Audit: connector.agent_profile_created
  User->>Web: Select workspace, folder, or document
  Web->>API: POST /api/connector/v1/grants
  API->>Store: Validate connection owner, active profile, tenant, node, duration, capability
  API->>Store: Persist profile-bound grant
  API->>Audit: connector.access_granted
  API-->>Web: Active grant
```

The OAuth connection does not grant document access by itself. It only creates the durable `AgentConnection` and default `AgentProfile` that can later receive explicit grants. Additional personas under the same MCP connection must be created by the human in Access Control.

## Request-Time Authorization

```mermaid
flowchart TD
  Request["MCP tool call"] --> Bearer["Validate bearer token"]
  Bearer --> TokenChecks{"Token valid?"}
  TokenChecks -- no --> Deny401["401 connector_invalid_token"]
  TokenChecks -- yes --> Conn["Load AgentConnection"]
  Conn --> ConnChecks{"Connection active and same audience/resource?"}
  ConnChecks -- no --> DenyConn["401/403 fail closed"]
  ConnChecks -- yes --> Profile["Resolve active AgentProfile"]
  Profile --> ProfileCheck{"Profile belongs to connection?"}
  ProfileCheck -- no --> ProfileDeny["404/403 agent_profile_*"]
  ProfileCheck -- yes --> Doc["Load requested document"]
  Doc --> Tenant{"Document workspace equals connection workspace?"}
  Tenant -- no --> Hide["404 document_not_found"]
  Tenant -- yes --> Grant["Resolve active covering grant"]
  Grant --> Covering{"Workspace, ancestor folder, direct document, or legacy grant covers document?"}
  Covering -- no --> Required["403 document_access_required"]
  Covering -- yes --> Scope["Intersect token scopes, connection scopes, grant capability, tool requirement"]
  Scope --> Allowed{"Sufficient capability?"}
  Allowed -- no --> ScopeDeny["403 insufficient_document_scope"]
  Allowed -- yes --> Context["Create or validate document context"]
  Context --> Tool["Read/comment/propose through API and canonical sync path"]
  Tool --> Audit["Write explicit agent audit event"]
```

Effective authorization is an intersection:

```text
valid OAuth access token
AND active AgentConnection
AND exact MCP resource/audience
AND active AgentProfile owned by that AgentConnection
AND connection workspace matches document workspace
AND delegated human owns or may administer the target
AND active covering grant exists
AND grant has required capability
AND connection token has required OAuth scope
AND document context belongs to the same connection
AND write/proposal path uses the canonical CRDT gateway
```

## Backend Records

### AgentConnection

```text
connectionId
ownerUserId                # authenticated human who approved OAuth
workspaceId                # tenant boundary selected at consent
oauthClientId
agentId
agentName
provider
modelName?
scopes
status                    active | revoked
createdAt
expiresAt?
revokedAt?
```

### AgentProfile

```text
agentProfileId
connectionId
workspaceId
humanOwnerUserId
displayName
description?
provider
modelName?
status                    active | revoked
isDefault
createdAt
updatedAt
revokedAt?
```

`AgentProfile` is the visible persona a human grants to a resource. Today the MCP client selects a profile by `agentProfileId`; the API checks that it is active and belongs to the authenticated connection, but does not prove which agent inside a shared connection selected it. If a connection has one active profile, MCP may omit `agentProfileId` and the API selects it for compatibility. If a connection has multiple active profiles, MCP `list`, `request_access`, and `connect` must include the intended `agentProfileId`. Verified per-agent enrollment and MCP-session binding remain required before profile selection can be treated as identity proof.

### OAuthCredential

```text
credentialId
connectionId
accessTokenHash
refreshTokenHash
audience
scopes
status                    active | consumed | revoked | expired
createdAt
expiresAt
rotatedAt?
revokedAt?
```

Raw access tokens and refresh tokens are returned once and are never stored as plaintext.

### Agent Grant

```text
grantId
connectionId
agentProfileId
agentId
agentName
humanOwnerUserId
workspaceId
nodeType                  workspace | folder | document
nodeId
capability                read | comment | propose_edit | edit
status                    active | revoked | expired
createdAt
expiresAt
approvedByUserId
revokedByUserId?
revokedAt?
accessType                oauth
```

Workspace grants cover documents in that workspace. Folder grants cover descendant documents. Document grants cover only that document. More capable covering grants win for the same persona, but every operation still intersects with the OAuth token scopes.

## Spoofing Controls

### What the backend refuses to trust

- Browser-supplied `x-user-id`, `x-user-display-name`, or agent display name for authorization.
- MCP tool arguments that claim a workspace, human owner, scope, role, or capability.
- MCP tool arguments that claim display identity; `agentProfileId` is only a selector and is validated against the authenticated connection.
- Model names, provider labels, or conversation IDs as security principals.
- Document URLs as credentials.
- Quick-link `cap` query parameters as policy.
- Client-provided redirect URIs that were not registered exactly.

### What the backend validates

- Auth0 or demo-local human identity before human-owned Access Control mutations.
- OAuth client registration and exact redirect URI matching.
- PKCE S256 verifier for authorization-code exchange.
- MCP resource/audience binding.
- Hashed access/refresh token lookup and expiry.
- Active `AgentConnection` status and workspace boundary.
- Human owner of the connection before direct grant or revoke.
- Target node existence and same workspace before grant creation.
- Maximum grant duration of 24 hours.
- Covering grant status/expiry on every document operation.
- Context ownership: a document context must belong to the same connection using it.
- Required tool scope and grant capability for each MCP tool.

## Security Boundary Diagram

```mermaid
flowchart LR
  subgraph Browser["Human browser"]
    Auth0["Auth0 login"]
    Web["Insync web UI"]
  end

  subgraph AgentClient["Agent client"]
    Claude["Claude / ChatGPT / Claude Code"]
  end

  subgraph Insync["Insync backend"]
    OAuth["OAuth authorization server"]
    MCP["MCP protocol adapter"]
    API["Authorization API"]
    Resolver["Effective grant resolver"]
    Sync["Canonical CRDT / Markdown gateway"]
    Audit["Audit writer"]
  end

  Auth0 --> Web
  Web -->|human session / Auth0 token| API
  Claude -->|OAuth PKCE| OAuth
  OAuth -->|hashed credentials + connection| API
  Claude -->|Bearer access token| MCP
  MCP --> API
  API --> Resolver
  Resolver --> Sync
  API --> Audit
  MCP --> Audit

  Web -. "does not choose agent identity" .-> API
  Claude -. "does not choose scopes or user id" .-> MCP
  Sync -. "no auth records in CRDT" .-> API
```

## Audit Events

Permanent connected-agent flows require these events:

| Event | Actor | Trigger |
|---|---|---|
| `connector.token_created` | human | OAuth token issuance creates an agent connection |
| `connector.token_revoked` | human | Human revokes a connection |
| `connector.access_granted` | human | Access Control creates a workspace/folder/document grant |
| `connector.grant_revoked` | human | Access Control revokes a grant |
| `connector.access_requested` | agent | Agent requests document access instead of receiving a direct grant |
| `connector.access_approved` | human | Human approves a pending request |
| `connector.access_denied` | human | Human denies a pending request |
| `mcp.document_read` or equivalent | agent | Agent reads canonical Markdown |
| `comment.created` with agent actor | agent | Agent creates a comment |
| `proposal.created` with agent actor | agent | Agent creates a proposed edit |

Audit actor identity is explicit:

```text
human actor: actorType=human, userId, displayName
agent actor: actorType=agent, agentId, agentName, connectionId, humanOwnerUserId
```

Tokens, authorization headers, refresh tokens, quick-link token values, and user codes must never be written to audit payloads.

## UI Ownership

### Share modal

- Shows current human sharing controls.
- Shows document quick-link controls only for document targets.
- Lists connected agents automatically.
- If no agents are connected, shows a single action to open Access Control for that document/folder/workspace.
- Does not create permanent connected-agent grants inline.

### Access Control

- Is the source of truth for permanent agent collaborators.
- Lets a user select workspace, folder, or document scope.
- Lists active connected-agent grants and pending requests.
- Creates direct grants through `POST /api/connector/v1/grants`.
- Revokes grants through `POST /api/connector/v1/grants/{grantId}/revoke`.

## Current Implementation Status

Implemented:

- OAuth authorization server metadata, protected-resource metadata, dynamic registration, authorization code + PKCE, token exchange, refresh, and revocation.
- `AgentConnection` creation through OAuth approval.
- Access Control direct grants for `workspace`, `folder`, and `document` nodes.
- Hierarchical covering grant resolver.
- MCP request-time validation through the Python API.
- Separate quick-link path with opaque document-scoped tokens.
- UI routing that treats Access Control as the permanent collaborator management surface.

Known hardening gaps:

- OAuth/grant/audit state transitions still need conditional transactions and a durable outbox for production scale.
- The current permission ceiling for direct grants is owner-oriented; richer workspace-admin/share-manager roles are still future work.
- Full hosted-client E2E coverage across ChatGPT, Claude, and Claude Code is not automated.
- Some legacy demo paths remain for local workflows and must stay disabled or fail closed in hosted production.
