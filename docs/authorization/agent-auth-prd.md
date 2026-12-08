# Agent Access Control Contract

> Status: approved target architecture, not current production behavior.
> Last updated: 2026-06-27.
> The executable demo still has the gaps recorded in [Agent Auth Implementation Status](agent-auth-implementation-status.md).
> Quick-link agent sharing is defined separately in [Quick-Link Agent Access Design](quick-link-agent-access.md).
> Permanent connected-agent collaboration is defined in [Permanent Agent Collaborators](permanent-agent-collaborators.md).

## 1. Decision Summary

Insync uses two separate authorization layers:

1. **Connect Insync to the MCP client once.** ChatGPT, Claude, Claude Code, or another MCP client is explicitly configured by the user or workspace administrator and authenticates the Insync user with the standard MCP OAuth 2.1 authorization-code flow with PKCE.
2. **Grant an authenticated agent access to a document.** When that connected client references a document it cannot access, it creates a short-lived document access request. The user reviews and approves that request inside Insync. Approval creates a narrow, expiring document grant; it does not install a connector or expose a bearer token to the user.

A document URL identifies the requested document. It is not a credential, does not install an MCP server, and does not by itself grant access.

Insync also supports an explicit quick-share MCP URL generated from the document Share modal. That URL contains an opaque server-issued `temp_agt_*` token and is governed by the separate [Quick-Link Agent Access Design](quick-link-agent-access.md). The selected quick-share capability is stored server-side and is not visible in the URL.

Permanent connected agents are managed from Dashboard -> Access Control, not from copied document links. Access Control creates and revokes explicit workspace, folder, or document grants for an OAuth-backed `AgentConnection`; the Share modal links users into that source-of-truth surface.

This separation is required because current hosted chat products do not automatically trust and install arbitrary MCP servers discovered from a pasted webpage. ChatGPT requires an app/connector to be created or published and selected for the conversation. Claude requires a remote connector to be added and enabled. Claude Code requires an MCP server configuration. Once Insync is connected, ordinary document access can use the same in-chat request-and-approve experience on every supported client.

## 2. Product Outcome

### User story

As an Insync user, I can connect Insync to my preferred agent client once, paste an Insync document link into a conversation, approve the agent's precise document request inside Insync, and then let the agent read, comment, or propose edits without copying secrets or granting workspace-wide access.

### Acceptance criteria

- The user explicitly connects or enables the Insync MCP server once per client account or managed workspace.
- OAuth authenticates the Insync human account and establishes an `AgentConnection`.
- Pasting a document URL never grants access on its own.
- An authenticated but unauthorized agent can call only the access-request tools for that document.
- The request shown in Insync names the client, agent, document, requested capabilities, delegated user, expiry, and risk level.
- Only a human authorized to share the document can approve the request.
- Approval creates a document-specific, capability-specific, expiring grant.
- Denial, expiry, replay, revocation, insufficient scope, and cross-workspace access fail closed.
- Every request, decision, token event, and document action is audited with separate human and agent identity.
- Reads use the canonical Markdown projection and accepted proposals mutate only through the hash-checked CRDT gateway.

### Non-goals

- Automatically installing an MCP server from a pasted document URL.
- Treating a ChatGPT or Claude conversation ID as an authenticated identity.
- Leasing or sharing a human IdP account with an agent.
- Issuing workspace-wide access because a user shared one document link.
- Allowing direct document writes by default.
- Replacing MCP OAuth with a proprietary device-code protocol.

## 3. Supported Client Behavior

| Client surface | One-time connection | Authentication | Use inside a chat/session |
|---|---|---|---|
| ChatGPT hosted chat | User/admin creates or installs the Insync app; published app is the target no-developer experience | OAuth authorization code + PKCE | User selects/enables Insync for the conversation; tool calls carry the linked OAuth token |
| Claude hosted chat/Desktop | User/admin adds the hosted Insync remote connector | OAuth through Claude's connector flow | User enables Insync tools in the conversation |
| Claude Code | User runs or accepts `claude mcp add --transport http insync https://mcp.insync.example/mcp` once | `/mcp` starts the supported browser OAuth flow | The configured server is available to later CLI sessions according to its configured scope |
| Other MCP clients | Client-specific explicit server configuration | Standards-compliant MCP OAuth where supported | Client must deliberately enable or invoke Insync tools |

Current platform references:

- [ChatGPT Developer Mode](https://developers.openai.com/api/docs/guides/developer-mode)
- [ChatGPT Apps SDK authentication](https://developers.openai.com/apps-sdk/build/auth)
- [Claude remote MCP connectors](https://support.anthropic.com/en/articles/11175166-about-custom-integrations-using-remote-mcp)
- [Claude Code MCP](https://docs.anthropic.com/en/docs/claude-code/mcp)
- [MCP authorization specification](https://modelcontextprotocol.io/specification/draft/basic/authorization)

Platform availability, plan eligibility, administrator controls, and connector UI may change. They are onboarding constraints, not Insync authorization rules.

## 4. Identity and Session Model

### 4.1 Principals

- `HumanUser`: authenticated Insync user who owns or delegates access.
- `OAuthClient`: ChatGPT, Claude, Claude Code, or another registered MCP client.
- `AgentConnection`: the durable link between one OAuth client, one Insync human subject, and one agent identity.
- `AgentIdentity`: the actor displayed in comments, proposals, presence, and audit.
- `Conversation`: untrusted client UI context. It is provenance only unless the platform supplies a cryptographically verifiable session identifier.

### 4.2 Hosted chat sessions

A ChatGPT or Claude conversation is not the security principal. Hosted clients commonly reuse the same account-level OAuth connection across multiple conversations, and Insync cannot assume that a model-provided conversation ID is stable or authentic.

Therefore:

- MCP bearer tokens resolve to an `AgentConnection`, not directly to a conversation.
- A conversation may be recorded as `externalSessionRefHash` for audit correlation only.
- Authorization is evaluated from the connection, delegated human, workspace membership, document ACL, document policy, grant, token scope, and tool requirements.
- Client-side tool confirmation is additional user protection, not a substitute for Insync authorization.
- Starting a new chat does not silently broaden access. Existing unexpired grants may continue for the same connection; workspace policy may instead require a new request.
- Unless a verified session binding exists, the approval screen must disclose that the grant applies to this connector across its conversations until expiry or revocation, not only to the chat currently visible to the user.

### 4.3 Default grant lifetime

For the MVP:

- Read, comment, and propose-edit grants expire after 8 hours.
- A workspace may configure a shorter duration, with a maximum of 24 hours.
- Direct write and sharing are excluded from the default grant.
- Direct write, when implemented, requires `documents:write`, an editor-or-owner role, document policy approval, and per-action human confirmation.
- Revocation takes effect on the next request; no cached allow decision may outlive revocation.

## 5. End-to-End Sequence

```mermaid
sequenceDiagram
    autonumber
    actor User as "Human user"
    participant Client as "ChatGPT, Claude, or Claude Code"
    participant MCP as "Insync MCP resource server"
    participant Auth as "Insync OAuth authorization server"
    participant API as "Insync authorization API"
    participant Editor as "Insync document UI"
    participant Sync as "Canonical CRDT/Markdown gateway"
    participant Audit as "Audit store"

    rect rgb(242, 246, 250)
        Note over User,Auth: One-time client connection
        User->>Client: Add, install, or enable Insync MCP
        Client->>MCP: Discover protected resource metadata
        MCP-->>Client: Authorization server and required scopes
        Client->>Auth: Authorization request with PKCE
        Auth->>User: Sign in and consent
        User->>Auth: Approve baseline connection scopes
        Auth-->>Client: Authorization code
        Client->>Auth: Exchange code with PKCE verifier
        Auth-->>Client: Short-lived access token and refresh token
        Auth->>Audit: Record connection and token issuance
    end

    rect rgb(248, 247, 242)
        Note over User,Audit: Document access from a hosted or CLI conversation
        User->>Client: "Summarize this Insync document URL"
        Client->>MCP: request_document_access(documentId, capabilities)
        MCP->>API: Validate token and evaluate effective access
        alt Existing valid grant
            API-->>MCP: Access allowed
        else No valid document grant
            API->>API: Create single-use request and user code
            API->>Audit: Record access_requested
            API-->>MCP: requestId, userCode, verificationUri, expiry
            MCP-->>Client: Ask user to approve code in Insync
            Client-->>User: Display document, capabilities, code, and expiry
            User->>Editor: Open document and submit or match code
            Editor->>API: Read request details using human session
            API-->>Editor: Client, agent, document, capabilities, expiry
            User->>Editor: Approve
            Editor->>API: approve(requestId)
            API->>API: Recheck approver rights and create document grant
            API->>Audit: Record access_approved and grant_created
            User->>Client: Return to conversation and confirm approval
            Client->>MCP: check_document_access(requestId)
            MCP->>API: Resolve request for same AgentConnection
            API-->>MCP: Approved grant
        end
        Client->>MCP: read_markdown(documentId)
        MCP->>API: Authorize connection, grant, role, scope, and policy
        API-->>MCP: Permission decision
        MCP->>Sync: Read canonical Markdown projection
        Sync-->>MCP: Markdown and markdownHash
        MCP->>Audit: Record agent document read
        MCP-->>Client: Document Markdown
        Client-->>User: Respond in the current conversation
    end
```

The user code is an application-level document request code. It is not an OAuth bearer token and is not the OAuth 2.0 Device Authorization Grant. Standard MCP OAuth remains responsible for authenticating the client and user.

Hosted clients are not assumed to poll while a user is in another tab. The reliable flow is: present the approval link/code, let the user approve in Insync, then call `check_access` when the user returns or retries the task. A client may perform bounded polling when its runtime supports it, but correctness cannot depend on background execution.

## 6. Public Protocol Contract

### 6.1 OAuth and MCP endpoints

The production deployment must expose:

```text
GET  /.well-known/oauth-protected-resource
GET  /.well-known/oauth-authorization-server
GET  /oauth/authorize
POST /oauth/token
POST /oauth/revoke                   # RFC 7009 token-family revocation
POST /oauth/register                 # DCR fallback when enabled
GET|POST /mcp                        # Streamable HTTP MCP endpoint
```

Requirements:

- Authorization-code flow with PKCE `S256`.
- Standards-compliant protected-resource and authorization-server metadata.
- Client ID Metadata Documents where supported, with Dynamic Client Registration as a compatibility path.
- Exact redirect URI validation.
- The OAuth `resource` value carried into the access token audience.
- Short-lived, signed access tokens; rotating refresh tokens; hashed refresh-token storage.
- Per-request signature, issuer, audience, expiry, connection-status, and scope validation.
- `WWW-Authenticate` and MCP `mcp/www_authenticate` challenges for missing or insufficient authorization.
- Streamable HTTP is the production transport. SSE may remain temporarily for compatibility.

OAuth scopes establish the connection's capability ceiling but do not bypass document ACLs or create document grants. The default non-write connection may request:

```text
documents:list
documents:request_access
documents:read
documents:comment
documents:propose_edit
offline_access               # only when refresh is supported
```

Document operations additionally require both token scope and a current document grant.

OAuth scopes and document-grant capabilities are separate namespaces with this fail-closed mapping:

| OAuth scope ceiling | Required grant capability |
|---|---|
| `documents:list` | Active grant; lists only granted documents |
| `documents:read` | `read` |
| `documents:comment` | `comment` |
| `documents:propose_edit` | `propose_edit` |
| `documents:write` | `write` |

Unknown scopes or capabilities never map implicitly.

### 6.2 MCP tools

| Tool | Required token scope | Required document grant | Side effect |
|---|---|---|---|
| `insync.documents.list` | `documents:list` | Returns only documents with an active grant for this connection | Read |
| `insync.documents.request_access` | `documents:request_access` | None; request policy must allow requests | Creates pending request |
| `insync.documents.check_access` | `documents:request_access` | Request must belong to the same connection | Read |
| `insync.documents.read_markdown` | `documents:read` | `read` | Read canonical projection |
| `insync.documents.comment` | `documents:comment` | `comment` | Creates agent comment |
| `insync.documents.propose_markdown_patch` | `documents:propose_edit` | `propose_edit` | Creates proposal using canonical Markdown hash and CRDT revision |
| `insync.documents.apply_markdown` | `documents:write` | `write` plus content-bound confirmation | Future; do not register for MVP |

`request_access` returns a structured result:

```json
{
  "requestId": "dar_01...",
  "status": "pending",
  "documentId": "doc_01...",
  "requestedCapabilities": ["read", "comment"],
  "reason": "Summarize and leave review comments",
  "riskLevel": "low",
  "userCode": "Q7KM-P2RD",
  "verificationUri": "https://app.insync.example/access/agent",
  "verificationUriComplete": "https://app.insync.example/documents/doc_01...#agentAccessCode=Q7KM-P2RD",
  "expiresIn": 600,
  "pollInterval": 5
}
```

The tool must return an existing unexpired pending request for the same connection, document, and capabilities instead of creating request spam.

### 6.3 Human authorization API

```text
POST /api/agent-access/requests/resolve
GET  /api/agent-access/requests/:requestId
POST /api/agent-access/requests/:requestId/approve
POST /api/agent-access/requests/:requestId/deny
GET  /api/documents/:documentId/agent-grants
POST /api/agent-grants/:grantId/revoke
GET  /api/agent-connections
POST /api/agent-connections/:connectionId/revoke
```

All endpoints require a human session plus object-level authorization. Request inspection and resolution require access to the exact workspace and document. Grant listing, approval, denial, and revocation require the document's share or grant-management permission. Connection listing/revocation is restricted to the connection owner or a workspace administrator. Cross-tenant object references return `404`.

The document page reads the code from the URL fragment, removes it from browser history, and posts `{ "userCode": "Q7KM-P2RD" }` to `resolve`; codes must not be placed in query strings, access logs, analytics, or referrers. The page uses `Referrer-Policy: no-referrer` and loads no third-party resources before clearing the fragment. Resolution is rate limited and returns request details only after the server verifies the human may view the target document.

Approval and denial use CSRF protection, an `Idempotency-Key` header, and an expected request version. Approval accepts:

```json
{
  "approvedCapabilities": ["read", "comment"],
  "expiresInSeconds": 28800,
  "expectedVersion": 3
}
```

The approved capabilities must be a subset of the requested capabilities and the approver's effective ceiling. Success returns the resulting grant. Denial accepts an optional non-sensitive `reasonCode` and returns the terminal request. Repeating either operation with the same idempotency key returns the original result.

`check_access` is idempotent and returns one of:

```text
pending      requestId, expiresAt, pollInterval
approved     requestId, grantId, grantedCapabilities, grantExpiresAt, grantStatus
denied       requestId, decidedAt
expired      requestId, expiredAt
superseded   requestId, replacementRequestId?
```

It never returns another connection's request. An approved request remains `approved`; grant revocation is reflected separately as `grantStatus = revoked`.

## 7. Persisted Records

```text
AgentConnection
  connectionId
  workspaceId
  oauthClientId
  oauthSubject
  humanOwnerUserId
  agentId
  agentName
  provider
  status                 active | revoked
  createdAt
  lastUsedAt
  revokedAt?

DocumentAccessRequest
  requestId
  requestSecretHash
  userCodeHash
  connectionId
  workspaceId
  documentId
  requestedCapabilities
  reason
  riskLevel
  version
  status                 pending | approved | denied | expired | superseded
  requestedAt
  expiresAt
  decidedByUserId?
  decidedAt?
  approvedCapabilities?
  grantId?
  supersededByRequestId?

DocumentAgentGrant
  grantId
  connectionId
  agentId
  humanOwnerUserId
  workspaceId
  documentId
  capabilities
  status                 active | revoked | expired
  approvedByUserId
  approvedAt
  expiresAt
  revokedByUserId?
  revokedAt?

OAuthCredential
  credentialId
  connectionId
  tokenFamilyId
  predecessorCredentialId?
  replacementCredentialId?
  refreshTokenHash
  grantedScopes
  audience
  expiresAt
  rotatedAt?
  consumedAt?
  reuseDetectedAt?
  revokedAt?
```

Access tokens may be self-contained signed tokens, but revocation-sensitive fields must resolve through an authoritative connection/grant store. Raw access tokens, refresh tokens, request secrets, and user codes must never be stored in logs or plaintext persistence.

Refresh rotation atomically consumes the presented credential and creates its replacement. Reuse of an already consumed refresh token marks `reuseDetectedAt` and revokes the complete token family and connection. `/oauth/revoke` invalidates the presented token family. Revoking an `AgentConnection` atomically disables the connection, all refresh-token families, and all active document grants; already issued access tokens fail on the next request because connection status is checked per request.

An `AgentConnection` is tenant-bound to exactly one workspace selected during OAuth consent. It cannot enumerate or request documents in another workspace. A human using multiple workspaces creates or switches to a separate connection through reauthorization; Insync does not infer a tenant from an untrusted tool argument.

## 8. Effective Authorization

Every MCP operation evaluates all applicable constraints. An allow decision is the intersection, never the union, of:

```text
valid OAuth token
AND active AgentConnection
AND matching workspace tenant
AND active delegated human membership
AND sufficient delegated human document role
AND document agent policy permits the action
AND active DocumentAgentGrant for this connection and document
AND token contains the required scope
AND grant contains the required capability
AND tool-specific confirmation is satisfied
```

Role ceiling:

| Human role | Maximum agent capability |
|---|---|
| `viewer` | Read |
| `commenter` | Read, comment |
| `editor` | Read, comment, propose; direct write only when policy explicitly permits |
| `owner` | All configured capabilities, including grant/revoke |

The document policy may narrow this ceiling. It can never elevate it.

The canonical role vocabulary is `owner | editor | commenter | viewer`. Existing adapter values are migrated as follows: `edit -> editor`, `comment -> commenter`, `read -> viewer`, `none -> no access`, and `propose -> commenter` plus an explicit propose capability. `admin` is a workspace role, not a document role; it maps to owner-level document administration only after the workspace-admin check succeeds.

## 9. Approval Rules

- Requests expire after 10 minutes and are single-use.
- The displayed user code has at least 40 bits of entropy and is stored only as a hash.
- Request lookup is rate limited by account, IP, connection, document, and code prefix.
- `riskLevel` is computed by Insync from requested capabilities and policy; clients cannot choose it. The client-supplied reason is length-limited, rendered as plain text, and treated as untrusted input.
- The approval screen is loaded from the authenticated Insync origin and shows the exact document title and workspace.
- Approvers must reauthenticate for direct-write or sharing grants.
- Approval rechecks the human's current workspace membership and document role in the same transaction that creates the grant.
- The request is bound to one `AgentConnection`; another connection cannot poll or consume it.
- `pending` may transition exactly once to `approved`, `denied`, `expired`, or `superseded`; transitions are atomic and idempotent.
- Denial returns no information about other users, documents, or available agent identities.
- There is no endpoint that lists unused human identities or allows an agent to claim a human account.

### 9.1 Required editor states

The document's Agent Access surface must support multiple requests and show:

- `pending`: client, agent, delegated user, exact document, requested capabilities, effective capability ceiling, reason, and countdown;
- `approving` or `denying`: one in-flight decision per request with duplicate submission disabled;
- `approved`: granted capabilities, expiry, recent actions, and revoke control;
- `denied`, `expired`, or `superseded`: terminal request reason without leaking additional document metadata;
- `failed`: retryable transport error that does not imply the authorization decision failed or succeeded;
- `insufficient_authority`: the current human cannot approve and is told which role is required.

The user may approve a strict subset of the requested capabilities. Decline must persist a denial; dismissing or refreshing the UI must not change request state.

## 10. Audit Contract

Required events:

```text
agent_connection_created
agent_connection_revoked
agent_access_requested
agent_access_approved
agent_access_denied
agent_access_expired
agent_grant_revoked
oauth_token_issued
oauth_token_refreshed
oauth_token_revoked
agent_document_read
agent_comment_created
agent_proposal_created
agent_direct_write
human_proposal_accepted
human_proposal_rejected
```

Every agent-authored event includes:

```text
actorType = agent
agentId
agentName
provider
modelName?                    # informational, never trusted for authorization
connectionId
humanOwnerUserId
workspaceId
documentId?
grantId?
oauthClientId
externalSessionRefHash?      # provenance only
toolName?
permissionDecisionId
eventType
createdAt
```

Human approval, denial, and revocation events include:

```text
actorType = human
userId
displayName
workspaceId
documentId?
requestId?
grantId?
connectionId?
approvedCapabilities?
expiresAt?
previousState
newState
reasonCode?
correlationId
eventType
createdAt
```

Proposal acceptance and rejection are human-authored events. They record `actorType = human`, the deciding user, and the originating `agentId`, `connectionId`, `grantId`, and `proposalId` as subject/provenance fields. The resulting CRDT mutation preserves both the human decision identity and the agent proposal identity.

Authorization state changes and their audit outbox records are committed atomically. Audit publication may be asynchronous, but approval, denial, revocation, token rotation, and grant creation must not commit without a durable corresponding outbox record.

Sensitive token, code, cookie, and authorization-header values are prohibited from audit payloads.

## 11. Error Contract

| Condition | Protocol response | Stable error code |
|---|---|---|
| Missing or invalid OAuth token | `401` plus OAuth challenge | `authentication_required` |
| Valid connection but no document grant | MCP structured access-request result | `document_access_required` |
| OAuth scope or mapped grant capability absent | `403` | `insufficient_scope` |
| Human role or document policy blocks action | `403` | `document_action_forbidden` |
| Request expired | `410` | `access_request_expired` |
| Request belongs to another connection | `404` | `access_request_not_found` |
| Token, connection, or grant revoked | `401` or `403` according to layer | `access_revoked` |
| Proposal base hash is stale | `409` | `proposal_stale` |

Responses must not reveal whether an inaccessible document exists beyond information already encoded in a link supplied by the user.

## 12. Canonical Document Boundary

Authorization does not create a second document state path:

- `read_markdown` reads the Markdown projection from the canonical Yjs room.
- Comments and proposals are metadata records with agent identity and audit events.
- Proposals carry `baseMarkdownHash + baseCanonicalRevision + nextMarkdown`. The canonical revision is derived from the Yjs state vector or an equivalent monotonic sync-service revision.
- Acceptance revalidates both the Markdown hash and canonical revision, then applies through the sync service. A Markdown-only replacement must not erase marks, attributes, authorship, or other CRDT state that the Markdown projection cannot represent.
- Proposal acceptance uses a stable `operationId`. The sync service returns a durable idempotent apply receipt; proposal status and audit finalization use an outbox/reconciliation path so a retry cannot apply the same mutation twice or leave an applied proposal permanently pending.
- Direct writes, when enabled, use the same permissioned CRDT mutation gateway and canonical revision checks.
- A direct-write confirmation is single-use and bound to `connectionId`, `grantId`, `documentId`, `baseCanonicalRevision`, a digest of `nextMarkdown`, `operationId`, and expiry. Changing any bound field requires new confirmation.
- Access requests, grants, OAuth credentials, and audit records never live in the CRDT document body.

## 13. Verification Gate

The feature is not complete until automated integration and browser tests prove:

1. OAuth metadata discovery, PKCE login, refresh rotation, and logout/revocation.
2. Missing, invalid, expired, wrong-audience, and under-scoped tokens fail.
3. A hosted-style MCP client can request access and receive a safe code.
4. Only an authorized human can view and approve the matching request.
5. Wrong-document, wrong-workspace, wrong-connection, expired, denied, and replayed requests fail.
6. Approval creates only the displayed capabilities and expiry.
7. Two concurrent clients retain distinct identities, grants, and audit attribution.
8. A new conversation cannot obtain more access than the underlying connection and grants allow.
9. The approval UI discloses whether a grant is connector-wide across conversations or bound to a verified external session.
10. Revocation is effective on the next tool request.
11. Agent read, comment, and proposal actions are browser-visible and correctly attributed.
12. Accepted proposals update the canonical CRDT path once, preserve non-Markdown CRDT state, and return `409 proposal_stale` when either the Markdown hash or canonical revision is stale.
13. Retrying after a sync apply/API finalization failure reconciles the same operation without a duplicate mutation.
14. Logs and audit records contain no tokens, codes, cookies, or authorization headers.

## 14. Implementation Plan

1. Select one authoritative API/auth runtime and remove compatibility trust in forwarded identity/scope headers.
2. Implement MCP OAuth metadata, authorization code + PKCE, client registration compatibility, token verification, refresh rotation, and revocation.
3. Persist `AgentConnection`, access requests, grants, and credential hashes in the target metadata store.
4. Update shared contracts: add `documents:request_access` to `McpScope`; add connection, request, grant, and OAuth audit events; add `connectionId`, `grantId`, provider/client identity, and `permissionDecisionId` to MCP tool context. `offline_access` remains an OAuth protocol scope, not an MCP tool scope.
5. Add `request_access` and `check_access` MCP tools and the human resolution, approval, denial, grant, and connection-management API/UI.
6. Put one effective-authorization resolver in front of every MCP tool and API write.
7. Make MCP authentication request-local; remove process-global token state.
8. Complete audit attribution and canonical proposal acceptance E2E coverage.
9. Publish Insync as a reviewed connector/app for the non-developer onboarding path while retaining documented custom-connector setup for development and enterprise pilots.

## 15. Current Repository Delta

The current repository does not yet satisfy this contract:

- The MCP service accepts bearer tokens by prefix rather than cryptographic validation.
- Authentication is process-global rather than request-local.
- Device-code and lease demos are separate in-memory systems.
- The editor watches lease requests while the TypeScript API exposes different device-code endpoints.
- Token formats and Python/TypeScript authorization behavior differ.
- There is no durable connection, grant, expiry, rotation, or revocation store.
- There is no complete document ACL resolver on MCP paths.
- Hosted ChatGPT/Claude OAuth metadata and callback compatibility are not implemented.

Treat [Agent Auth Implementation Status](agent-auth-implementation-status.md) as the source of truth until the verification gate passes.


## 17. Synthetic Quick Links

Synthetic quick links are the no-login sharing path for document-scoped MCP access. They are intentionally separate from OAuth connected-agent grants, but they still use backend authorization policy, opaque token validation, expiry, revocation, and audit. See [Quick-Link Agent Access Design](quick-link-agent-access.md).
