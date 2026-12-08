# Native MCP and Agent Integration Spec

## Purpose

Insync should expose a native MCP surface across the whole document workspace, not only inside one document screen. Agents are treated as first-class collaborators with identities, permissions, visible actions, and auditable boundaries.

The design goal is to make agent collaboration feel as natural as inviting another human, while preserving stricter controls than a human user normally needs because agents can automate actions quickly and across many documents. The normative authentication and document-grant contract is [Agent Access Control Contract](../authorization/agent-auth-prd.md).

The core product experience still begins with a normal document. A user creates an Insync document, gets a unique URL, and can send that URL to a human or an MCP-capable AI client. For current ChatGPT, Claude, and Claude Code clients, the user or workspace administrator must explicitly connect Insync once. After that trust step, the document URL selects context and can start a per-document access request without developer assistance.

## Product Principles

* Native Insync MCP tools are first-party capabilities owned by Insync.
* User-added tools are external capabilities explicitly connected by users or admins.
* Per-document agent access is configurable from the document UI.
* Workspace admins can define defaults, limits, and approval requirements.
* No agent can exceed the effective permissions granted by workspace policy, document ACL, document graph inheritance, and MCP token scopes.
* Agent actions must always show agent identity, delegated human owner when applicable, timestamp, and source tool.
* Direct edits remain more restricted than comments and proposals.
* Tool access is allowlisted by default; no ambient external tool access.

## Native MCP Packaging

Native MCP lives in `apps/mcp` and is packaged as the Insync MCP server. The production service runtime is Python. Any TypeScript MCP code in the repo is a temporary spike and must be ported or removed before the backend architecture is considered aligned.

Supported deployment shapes:

* Local stdio MCP server for developer and desktop agent clients.
* Hosted MCP endpoint for document URLs, managed agents, and browser-connected workflows.
* Internal service-to-service MCP path for Insync-managed agents.

Production native MCP is hosted by Insync. Local stdio is a development convenience and should not be required for normal users.

## Single Global MCP Server, Documents as Resources

Insync provides a **single, unified MCP server** rather than dynamically generating thousands of document-specific servers.

The integration architecture aligns with how ChatGPT, Claude, and Claude Code securely handle third-party integrations today:

1. **One-Time Connection:** The user or workspace administrator explicitly connects the global Insync MCP Server (`https://insync.example.com/mcp`) to their agent client once.
2. **Global Discovery:** The connected agent can use `list_documents()` to see available resources (e.g., "Product Spec", "Roadmap").
3. **Document-Scoped Sessions:** When the agent needs to interact with a specific document, it calls `connect_document(doc_123)`. This provisions a temporary, scoped session for that specific document.

This model explicitly avoids the security risks of "autonomous bootstrap flows" where an agent blindly connects to and trusts any `https://evil.com/agent-invite` URL dropped into chat.

Required behavior:

* User creates a document like any normal document app.
* User or workspace administrator explicitly connects the hosted Insync MCP endpoint once.
* User enables the Insync connector in the relevant hosted conversation.
* User shares an Insync document with the agent (e.g., "Summarize the Launch Plan document").
* Agent uses its trusted Insync connection to identify the document.
* Agent calls `connect_document` to obtain a document-scoped session.
* Agent uses this scoped session to call permitted tools and read permitted resources for that document.
* If unauthenticated or under-scoped, the agent receives a prompt to request access.

From the agent's perspective, it is always talking to one trusted, explicitly onboarded MCP server, avoiding the friction and security risks of dynamically installing new servers for every shared document.

Supported MCP capabilities for document URL entrypoints:

* `listTools` for native tools available in the document context.
* `callTool` for scoped tool execution.
* `listResources` for document, comments, proposals, audit summaries, and exported projections.
* `readResource` for permitted resource reads such as current Markdown.
* Future prompt/template listing for document-specific agent workflows.

The agent-facing experience should resemble an account-level Insync connector with document-specific context. Connector registration, OAuth account linking, and document authorization are separate trust decisions. Ownership, hosting, policy enforcement, and audit remain on Insync's side.

The server registers tools from versioned tool modules. Each tool module must define:

* Tool name.
* Tool version.
* Input schema.
* Output schema.
* Required MCP scopes.
* Required document role.
* Audit event type.
* Side-effect class: `read`, `comment`, `proposal`, `write`, `share`, `admin`.
* Whether human confirmation is required.
* Whether the tool is available globally, per workspace, per document, or per selection.

Native tools are bundled with the app and versioned with the repo. User-added tools are not bundled into `apps/mcp`; they are stored as registry metadata and invoked through a constrained connector runtime.

## Storage Model

### Native MCP Tool Registry

Native tools are code-defined and exported by the MCP service. Tool metadata is also reflected into the API for UI display.

Conceptual storage:

```text
NativeMcpToolDefinition
  toolName
  version
  displayName
  description
  sideEffectClass
  requiredScopes
  requiredDocumentRole
  confirmationPolicy
  availability
  inputSchemaHash
  outputSchemaHash
```

### User-Added Tool Registry

User-added tools are workspace-scoped registrations. They must never receive raw document access unless policy grants it for a specific document or graph scope.

```text
ExternalToolRegistration
  toolRegistrationId
  workspaceId
  ownerUserId
  displayName
  providerType
  endpointRef
  secretRef
  allowedNativeBridgeActions
  createdAt
  disabledAt
```

Secrets live only in a secrets manager. The database stores references, not secret values.

### Agent Identity and Delegated Authorization

Agents are first-class Insync principals delegated by authenticated humans. They do not lease, discover, or impersonate human IdP accounts.

The production flow is:

1. An MCP client is explicitly connected to Insync.
2. Standard MCP OAuth authenticates the human and creates an `AgentConnection` for that OAuth client and agent identity.
3. The OAuth token establishes the connection's maximum scopes but grants no implicit document access.
4. A connected agent requests access to a specific document.
5. An authorized human approves a narrow, expiring `DocumentAgentGrant` inside Insync.
6. Every tool call intersects the connection, delegated human authority, workspace policy, document ACL, document policy, grant, and token scope.


### Token Storage

MCP clients hold short-lived, audience-bound OAuth access tokens. Insync stores connection and grant state independently so revocation and document permission changes take effect without waiting for token expiry.

```text
AgentIdentity
  agentId
  workspaceId
  displayName
  provider
  modelName?
  createdByUserId
  status

AgentConnection
  connectionId
  workspaceId
  agentId
  humanOwnerUserId
  oauthClientId
  oauthSubject
  maximumScopes
  status
  createdAt
  revokedAt?

DocumentAgentGrant
  grantId
  connectionId
  workspaceId
  documentId
  capabilities
  approvedByUserId
  approvedAt
  expiresAt
  revokedAt?

OAuthCredential
  credentialId
  connectionId
  refreshTokenHash
  audience
  grantedScopes
  expiresAt
  revokedAt?
  revokedAt?
```

Default agent tokens must not include direct write or share scopes.

### Per-Document Agent Policy

Each document can define what agents and tools are allowed to do.

```text
DocumentAgentPolicy
  workspaceId
  documentId
  policyId
  defaultAgentMode
  allowedAgentIds
  allowedToolNames
  blockedToolNames
  permissions
    canView
    canComment
    canProposeEdits
    canApplyEdits
    canShareWithAgents
    canRequestAccess
    canUseExternalTools
    canSendWatermarkedMessages
  approvalRules
    requireHumanApprovalForApply
    requireHumanApprovalForShare
    requireHumanApprovalForExternalTool
    requireHumanApprovalForWatermarkedMessage
  createdByUserId
  updatedByUserId
  updatedAt
```

This policy is evaluated after workspace policy and document ACL. It can narrow access, but it cannot grant access that the actor does not otherwise have.

### Document-Linked Watermark Message Store

Watermarked agent messages are document-linked communication records, not document body content.

```text
AgentWatermarkMessage
  watermarkId
  workspaceId
  documentId
  threadId?
  sourceAgentId
  targetAgentId?
  audience
  body
  bodyContentType
  provenance
    sourceToolName
    sourceMcpSessionId
    permissionDecisionId
  visibility
  createdAt
  expiresAt?
  revokedAt?
```

Storage requirements:

* Watermark messages are stored in metadata/audit storage, not in the CRDT document body.
* Watermark messages are linked to the document URL and MCP context.
* Watermark messages must never be serialized into Rich Text, Markdown export, or normal document snapshots unless a user explicitly exports agent activity.
* Watermark messages are included in audit/activity surfaces and MCP resources only when policy allows.

## UI Feature: Document Agent Access Tab

Every document should eventually expose an Agent Access tab or panel.

Primary controls:

* Agent access mode: `Off`, `View only`, `Comment`, `Propose edits`, `Edit with approval`, `Direct edit`.
* Allowed agents: specific agents or workspace-approved agent groups.
* Allowed native tools: checkboxes for native Insync tools.
* Allowed external tools: disabled by default; selectable from workspace-approved tools.
* Sharing controls: whether this agent can invite/request other agents.
* Watermark controls: whether agents can send document-linked messages to other agents without editing the document.
* Approval rules: require human confirmation for edit, share, or external side-effect tools.
* Audit view: recent agent actions for this document.
* Watermark view: optional document-linked surface for agent-to-agent message threads.

The UI must show effective permission, not only local toggles. If workspace policy or inherited graph policy blocks a capability, the document UI should explain why.

## UI Feature: Link Sharing Access Panel

The first access-control UI is a document-level link sharing panel. It is intentionally simpler than the later Agent Access tab.

Controls:

* Link sharing: `off` or `on`.
* Link mode: `read only`, `read + edit`, or `read + edit + delete`.
* Copy normal document URL.
* Transitive sharing explanation for humans and agents.
* Enforcement status until backend/MCP policy checks are active.

Policy shape:

```text
DocumentLinkSharingPolicy
  enabled
  mode
  allowTransitiveSharing
  updatedAt
  updatedByUserId?
```

The normal document URL can be passed to humans, agents, and downstream recipients. Transitive recipients do not get a new ambient permission class; they inherit only the capabilities permitted by the link mode after workspace policy, document ACL, graph inheritance, agent policy, token scopes, and tool policy are evaluated.

The link policy must eventually be enforced by the API and MCP permission resolver before any document content, resources, write tools, delete tools, comments, proposals, or audit-sensitive metadata are exposed.

## Watermarked Agent-to-Agent Communication

Watermarked communication lets Agent A send a document-linked message to Agent B without modifying the user's document content. It is intended for coordination between agents, not for hidden edits.

Design constraints:

* The document URL is the scope and routing context.
* The rich text document body is never used as the carrier.
* No hidden ProseMirror node, invisible character, comment hack, Markdown marker, or CRDT text mutation is allowed.
* The message lives in a separate document-linked agent activity surface.
* Users/admins can inspect, revoke, retain, or export these messages according to policy.
* The message must be auditable and attributable.
* The message must not create new document artifacts unless a user explicitly promotes it.
* The message must not appear in normal Markdown/Rich Text export.

Examples:

* Agent A tells Agent B: "I already checked the security checklist; focus on launch risks."
* Agent A hands off a retrieval result to Agent B without adding a comment to the document.
* Agent A asks Agent B to request access before reviewing a restricted section.

Non-goals:

* Covert communication hidden inside user content.
* Steganographic encoding in rich text, formatting, whitespace, or document metadata that users cannot inspect.
* Bypassing audit, policy, or retention.
* Using watermark messages as a substitute for comments or proposed edits when the user should see the collaboration.

## Permission Evaluation Order

Every native and user-added tool call must pass the same permission resolver.

Order:

1. Validate the MCP OAuth token signature, issuer, audience, expiry, and scopes.
2. Resolve the active agent connection, agent identity, and delegated human owner.
3. Check tenant match and delegated human workspace membership.
4. Check document ACL and inherited graph ACL.
5. Check the active document grant for this connection and document.
6. Check per-document agent policy.
7. Check tool registry policy and required token/grant scopes.
8. Check requested side-effect class and confirmation requirement.
9. Write audit events for the decision and any side effect.

The resolver returns a signed decision object for audit/debugging:

```text
PermissionDecision
  allowed
  actor
  documentId?
  toolName
  requiredScopes
  matchedScopes
  matchedDocumentRole?
  matchedPolicyIds
  reason
  requiresConfirmation
```

## Native MCP Tool Surface

### Workspace and Discovery

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.workspaces.list` | read | `workspaces:list` | List workspaces visible to the agent |
| `insync.documents.list` | read | `documents:list` | List visible documents |
| `insync.documents.connect` | read | `documents:read` | Create a document-scoped session for an identified document |
| `insync.documents.search` | read | `documents:read` | Search visible document metadata/content projections |
| `insync.documents.get_metadata` | read | `documents:read` | Read document metadata and effective agent policy |
| `insync.documents.request_access` | proposal | `documents:request_access` | Request access to a document with reason and requested role |

### Document Read and Export

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.documents.read_markdown` | read | `documents:read` | Read current Markdown projection |
| `insync.documents.read_selection` | read | `documents:read` | Read current user-shared selection/range |
| `insync.documents.read_comments` | read | `documents:read` | Read visible comments |
| `insync.documents.read_proposals` | read | `documents:read` | Read visible proposed edits |
| `insync.documents.export_markdown` | read | `documents:export` | Export Markdown using shared serializer |

### Review and Collaboration

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.documents.comment` | comment | `documents:comment` | Add an agent-authored comment |
| `insync.documents.resolve_comment` | write | `documents:comment:resolve` | Resolve own or permitted comment |
| `insync.documents.propose_markdown_patch` | proposal | `documents:propose_edit` | Create a reviewable Markdown patch |
| `insync.documents.propose_structured_edit` | proposal | `documents:propose_edit` | Create a reviewable structured CRDT-compatible edit proposal |
| `insync.documents.apply_proposal` | write | `documents:write` | Apply accepted proposal through canonical document path |
| `insync.documents.reject_proposal` | write | `documents:propose_edit` | Mark proposal rejected |

### Direct Editing

Direct editing is off by default and should be reserved for trusted agents or explicit document policy.

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.documents.apply_markdown` | write | `documents:write` | Apply Markdown through versioned CRDT-compatible path |
| `insync.documents.apply_structured_update` | write | `documents:write` | Apply structured update through canonical document path |

### Agent Access and Sharing

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.agent_access.get_policy` | read | `agent_access:read` | Read effective agent policy for document/workspace |
| `insync.agent_access.request_policy_change` | proposal | `agent_access:request` | Request agent/tool access change |
| `insync.agent_access.allow_agent` | admin | `agent_access:manage` | Allow an agent on a document or workspace |
| `insync.agent_access.revoke_agent` | admin | `agent_access:manage` | Revoke an agent from a document or workspace |
| `insync.agent_access.allow_tool` | admin | `agent_access:manage` | Allow a native or external tool for a document |
| `insync.agent_access.revoke_tool` | admin | `agent_access:manage` | Revoke tool access for a document |
| `insync.agent_access.invite_agent` | share | `agent_access:share` | Invite another agent when document policy allows it |

### Inline Database

Inline databases are CRDT-native structured data blocks embedded in documents. They share the same `Y.Doc` as the rich text content and are fully agent-addressable.

Each database is identified by a `databaseId` stored as a Tiptap node attribute. The `databaseId` maps to a `Y.Map` root keyed `db-${databaseId}` within the document's `Y.Doc`.

Agent functions exported from `apps/web/src/app/document/inline-database.tsx` are the canonical client-side interface. MCP tool handlers in `apps/mcp/` should wrap these functions as MCP-callable tools:

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.database.get_state` | read | `documents:read` | Return full database state with column-name-keyed schema and rows |
| `insync.database.query` | read | `documents:read` | Return filtered/sorted rows with optional filter, sort, and limit |
| `insync.database.add_row` | write | `documents:write` | Add a row with column-name-keyed values; returns rowId |
| `insync.database.update_row` | write | `documents:write` | Partial update a row by rowId with column-name-keyed values |
| `insync.database.delete_row` | write | `documents:write` | Delete a row by rowId |
| `insync.database.add_column` | write | `documents:write` | Add a column with name, type, and optional select options |

Agent interaction rules:

* Agents use **column names** (not internal IDs) for all read/write operations. The `nameToSlug()` function normalizes names to lowercase underscore keys.
* All agent writes must pass `origin='agent'` to `ydoc.transact()` for audit attribution.
* Column renames change the agent API key for that column; agents should re-fetch schema via `dbGetState` after any structural change.
* `dbGetState` returns the full schema (column names, types, options) and all rows without requiring a prior schema lookup.
* Multi-select cells are stored as JSON strings; concurrent writes to the same multi-select cell by multiple agents will produce last-write-wins behavior.

CRDT conflict-free operations:
* Concurrent row additions from multiple agents (Y.Array append) — **conflict-free**.
* Concurrent column additions — **conflict-free**.
* Concurrent select option additions — **conflict-free**.
* Concurrent updates to the same cell — last-write-wins (acceptable for MVP).

### Watermarked Agent Messages

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.agent_messages.send_watermark` | share | `agent_messages:send` | Send a document-linked message from one agent to another without changing document content |
| `insync.agent_messages.list_watermarks` | read | `agent_messages:read` | List permitted watermarked message threads for the document |
| `insync.agent_messages.read_watermark` | read | `agent_messages:read` | Read a permitted watermarked message |
| `insync.agent_messages.revoke_watermark` | admin | `agent_messages:manage` | Revoke a watermarked message from the document-linked surface |

### Audit and Activity

| Tool | Side Effect | Required Scope | Purpose |
|---|---:|---|---|
| `insync.audit.list_document_events` | read | `audit:read` | Read audit events for a visible document |
| `insync.audit.list_agent_events` | read | `audit:read` | Read actions performed by an agent |

## User-Added Tools

Users or admins can add external tools to a workspace, but those tools are not automatically available to agents.

Rules:

* Workspace admin approval is required for external tools by default.
* Document owners can allow or block approved external tools per document.
* External tools receive scoped document excerpts or tool-specific payloads, not broad workspace access.
* External tools cannot call native write/share/admin tools directly.
* External tool outputs that affect documents must return as comments or proposals unless the document policy explicitly allows direct edits.
* External tool calls must be logged with tool registration id, agent id, document id, payload class, and result summary.

Examples:

* A Jira tool can create a ticket from selected action items only after user confirmation.
* A Slack tool can draft a message from a document summary but cannot send without confirmation.
* A security scanner tool can comment or propose checklist edits but cannot silently rewrite content.

## Boundary Rules

Non-negotiable boundaries:

* Native MCP is not a debug API.
* MCP write tools must go through the same canonical document update path as humans.
* Agent sharing is separate from human sharing and requires explicit policy.
* Multi-agent access is explicit; one agent cannot delegate document access to another unless policy permits `agent_access:share`.
* Watermarked agent messages must not mutate, hide inside, or corrupt the rich text document.
* User-added external tools cannot expand their own permissions.
* Tool output cannot override system permissions or app policy.
* Every side-effecting tool call requires audit.
* Every rejected permission decision should be explainable without leaking private document data.

## MVP Sequencing

P0:

1. `insync.documents.list`
2. `insync.documents.read_markdown`
3. `insync.documents.comment`
4. `insync.documents.propose_markdown_patch`
5. Proposal accept/reject through browser UI
6. Audit events for agent actions

P1:

1. Document Agent Access tab.
2. Document-level native tool toggles.
3. Agent access requests.
4. Agent policy read APIs.

P2:

1. User-added external tool registry.
2. Multi-agent invitation/sharing workflows.
3. Watermarked agent-to-agent messaging.
4. Graph-aware inherited agent access policies.
5. Admin policy templates and workspace-level controls.
