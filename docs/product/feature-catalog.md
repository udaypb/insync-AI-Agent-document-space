# Insync Feature Catalog

## Purpose

This catalog is the product-facing source of truth for Insync features, grouped by category and priority. It complements:

* `docs/product/mvp-spec.md` for the 30-day demo story.
* `docs/product/cross-document-search-prd.md` for staged cross-document search scope.
* `docs/architecture/insync-mvp-spec.md` for architecture constraints.
* `docs/architecture/decision-log.md` for architecture decisions.

The core MVP is not a generic document editor. It is a human-agent collaborative document runtime.

## Priority Definitions

| Priority | Meaning |
|---|---|
| P0 | Required for the 30-day demo and core product proof |
| P1 | Strongly desired after the demo path is stable |
| P2 | Later enterprise/product expansion |

## Category Overview

| Category | Goal | P0 Features |
|---|---|---|
| Foundation | Make the repo runnable and architecture-aligned | Repo foundation, local dev, shared contracts |
| Identity & Permissions | Separate human and agent actors safely | Demo auth, ACL model, MCP token scopes |
| Document Graph | Connect related documents and optionally inherit policy | Not P0 |
| Workspace & Documents | Let users create and find documents | Workspace/document metadata, dashboard shell |
| Editor | Provide a human-friendly writing surface | Rich Text editor, formatting primitives |
| Markdown | Provide agent/technical projection | Markdown toggle, import/export, shared serializer |
| Collaboration | Make live edits converge | CRDT state, WebSocket sync, reconnect, snapshots |
| Agent/MCP | Make agents first-class clients through hosted document URLs | Native MCP tools, agent identity, comments, proposals |
| Agent Tool Governance | Control which agents and tools can act on each document | Not P0 |
| Review Workflow | Keep humans in control of AI edits | Comments, proposed edits, accept/reject |
| Auditability | Make actions traceable | Audit events and audit UI/debug panel |
| Knowledge Discovery | Help users recover knowledge across visible documents | Not P0 |
| Quality & Demo | Prove the workflow repeatedly | E2E tests, demo script, seed data |
| Deployment | Run the app outside local dev | Health checks, env config, staging path |

## P0 Feature List

### Foundation

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.1 | Repo foundation | infrastructure-deployment-engineer | Monorepo exists, apps/packages scaffolded, local dev command exists, README and AGENTS.md exist | In progress |
| P0.1a | Shared type contracts | backend-api-engineer | Shared actor, document, auth, MCP, audit types exist and are consumed by services | Started |
| P0.1b | Architecture docs | principal-architecture-agent | MVP architecture spec, decision log, and feature catalog exist | Started |
| P0.1c | Local health endpoints | infrastructure-deployment-engineer | API, sync, MCP, and worker expose `/health` locally | Started |
| P0.1d | Python backend runtime | infrastructure-deployment-engineer / backend-api-engineer | API, sync, MCP, and worker run as Python services; TypeScript is limited to browser/frontend packages | Started with Python service entrypoints |

### Identity & Permissions

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.2 | Demo auth | backend-api-engineer | User can continue as demo user, user id is available to frontend/API, audit events include user id | Started; browser demo identity only |
| P0.2a | Permission model | principal-reliability-security-agent | Roles `owner`, `editor`, `commenter`, `viewer` are defined and checked on write paths | Not started |
| P0.2b | MCP token scopes | mcp-agent-integration-engineer | Token scopes support list/read/comment/propose/write; default token excludes write | Started; demo prefix/header trust only, not production enforcement |
| P0.2c | Link sharing policy surface | frontend-editor-engineer / backend-api-engineer | Owner can turn document link sharing on/off and choose `read only`, `read + edit`, or `read + edit + delete`; backend/MCP resolver must enforce the selected mode before production use | Started with local editor panel |

### Workspace & Documents

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.3 | Workspace creation | backend-api-engineer | Demo user can create a workspace | Not started |
| P0.3a | Document metadata APIs | backend-api-engineer | Create, list, rename, and open document metadata | Not started |
| P0.3b | Dashboard shell | frontend-editor-engineer | Home screen shows placeholder dashboard, search field, create button, file rows, shared area | Started |

### Editor

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.4 | Rich Text editor | frontend-editor-engineer | User can type paragraphs, headings, bullets, nested bullets, numbered lists, code blocks, links | Started |
| P0.4a | Editor route | frontend-editor-engineer | Document page exists separate from dashboard and loads editor lazily | Started |
| P0.4b | Formatting toolbar | frontend-editor-engineer | Basic formatting controls are available and keyboard-safe | Started |
| P0.4c | Local draft persistence | frontend-editor-engineer | Editor snapshots draft JSON locally while backend persistence is not implemented | Started |

### Markdown

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.6 | Markdown toggle | frontend-editor-engineer | User can switch Rich Text to Markdown and back for same document | Started |
| P0.6a | Shared Markdown serializer | frontend-editor-engineer | Export and MCP read use the same serializer | Started with shared Rich Text JSON to Markdown projection |
| P0.7 | Markdown import/export | frontend-editor-engineer | Upload `.md` creates document; export downloads `.md` | Not started |

### Collaboration

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.5 | CRDT document state | collaboration-crdt-engineer | Yjs document is canonical live state | Started |
| P0.5a | WebSocket sync | collaboration-crdt-engineer | Two browser sessions editing same document converge live | Not started |
| P0.5b | Reconnect behavior | collaboration-crdt-engineer | Reconnect does not obviously lose edits in demo path | Not started |
| P0.5c | Snapshot path | collaboration-crdt-engineer | Document state can be snapshotted and restored | Not started |

### Agent/MCP

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.9 | MCP server | mcp-agent-integration-engineer | MCP service starts and exposes tool schemas | Started |
| P0.9f | Document URL MCP context | mcp-agent-integration-engineer / backend-api-engineer | After explicit one-time connector setup, a normal document URL selects context and starts a document-scoped access request | Not started |
| P0.9a | `insync.documents.list` | mcp-agent-integration-engineer | Scoped agent can list visible documents | Started with demo seed store |
| P0.9b | `insync.documents.read_markdown` | mcp-agent-integration-engineer | Scoped agent reads latest Markdown projection | Started with shared Markdown projection over demo seed store |
| P0.9c | `insync.documents.comment` | mcp-agent-integration-engineer | Scoped agent creates browser-visible comment | Not started |
| P0.9d | `insync.documents.propose_markdown_patch` | mcp-agent-integration-engineer | Scoped agent creates browser-visible proposal | Not started |
| P0.9e | `insync.documents.apply_markdown` | mcp-agent-integration-engineer | Only write-scoped token can apply Markdown through CRDT path | Not started |
| P0.11 | Agent identity | mcp-agent-integration-engineer | Agent name/model are displayed separately from human owner | Not started |
| P0.11a | Native MCP boundary spec | mcp-agent-integration-engineer / principal-reliability-security-agent | First-party MCP tool surface, scopes, storage model, and external tool boundaries are documented | Started |
| P0.11b | In-Editor Agent Slash Command | frontend-editor-engineer | User can type `/` in the editor to open an agent dropdown, enter a short prompt, and select or provision a named agent identity | Not started |
| P0.11c | Two-Way Agent Identity Binding | mcp-agent-integration-engineer / backend-api-engineer | Unused identities created via the UI can be dynamically claimed by an external agent via the Device Code flow | Not started |

### Review Workflow

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.8 | Comments | backend-api-engineer / frontend-editor-engineer | Human and agent comments appear with author, timestamp, status | Not started |
| P0.10 | Proposed edits | mcp-agent-integration-engineer / frontend-editor-engineer / backend-api-engineer | Agent proposal appears in UI; human can accept or reject | Not started |
| P0.10a | Accept proposal | frontend-editor-engineer / collaboration-crdt-engineer | Accepted proposal updates canonical document state | Not started |
| P0.10b | Reject proposal | frontend-editor-engineer / backend-api-engineer | Rejected proposal does not update document state | Not started |

### Auditability

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.12 | Audit log | backend-api-engineer | Required events are recorded for document, comment, proposal, MCP, token, and permission actions | Not started |
| P0.12a | Audit UI/debug panel | frontend-editor-engineer | Browser exposes enough audit information for demo verification | Not started |
| P0.12b | Comment quotedText snapshot | backend-api-engineer | Every comment record stores a plain-text snapshot of its anchor range at creation time (`quotedText`, max 500 chars) | Not started |
| P0.12c | Comment anchor orphan detection | backend-api-engineer / collaboration-crdt-engineer | Sync service detects when a comment's Yjs relative position collapses or its containing node is deleted and transitions `anchorState` to `orphaned`, populating `orphanedAt`, `orphanedByActorId`, and `orphanedByEventId` | Not started |
| P0.12d | `comment.anchor_deleted` audit event | backend-api-engineer | When a comment is orphaned an audit event is emitted linking the comment, the deleted text snapshot, and the actor/event that caused the deletion | Not started |

### Quality & Demo

| ID | Feature | Owner | Acceptance Criteria | Status |
|---|---|---|---|---|
| P0.13 | E2E demo tests | qa-security-agent | Playwright covers core demo and unauthorized MCP token failure | Not started; manual MCP protocol smoke only |
| P0.13a | Demo script | product-manager-agent | Script documents the exact launch-plan demo path | Not started |
| P0.13b | Seed data | infrastructure-deployment-engineer | Demo workspace and example document can be loaded locally | Not started |

## P1 Feature List

### Editor & Content

| Feature | Acceptance Criteria |
|---|---|
| Basic presence display | Open document shows active human/agent collaborators |
| Simple tables | User can create/edit basic tables and Markdown projection remains sane |
| Inline database | Tiptap atom node with CRDT-native Y.Array\<Y.Map\> schema; 8 column types (title, text, number, select, multi_select, date, checkbox, url); 4 view modes (table, board, gallery, list); inline cell editing; column menus; row detail panel; filter/sort/properties panels; full-width toggle; agent API (dbGetState/dbAddRow/dbUpdateRow/dbDeleteRow/dbAddColumn/dbQuery) callable by MCP using column names not IDs; all agent writes tagged origin='agent' for audit attribution |
| Mermaid blocks | Markdown Mermaid block renders as diagram preview |
| Rich code blocks | Code blocks support language labels and syntax highlighting |
| Table of contents | Document headings produce navigable outline |

### Agent Workflows

| Feature | Acceptance Criteria |
|---|---|
| @ Mentions for Agents/Users | Users and agents can use `@` to mention others anywhere in a shared doc. Connected MCP agents are instructed upon connection to periodically watch for these mentions and hook onto the document. |
| MCP setup guide | User can connect a local agent with scoped token |
| Link-to-agent handoff | After one-time connector setup, user can send a normal document URL to an MCP-capable agent and approve narrow document access without developer assistance or token copying |
| Orphaned comment sidebar | Comments whose anchor range has been deleted appear in a collapsed "Orphaned" section in the comment sidebar, showing the preserved `quotedText` snapshot in a grey blockquote with actor-and-timestamp attribution for the deletion |
| AI review skill placeholder | Agent can produce comments based on current document content |
| Agent action digest | UI summarizes recent agent comments/proposals |
| Agent access request flow | Agent can request document access with a reason; human/admin can approve or deny |
| Link sharing enforcement | API and MCP permission resolver enforce document link policies for humans, agents, and transitive recipients |
| Per-document Agent Access tab | Document owner/admin can choose allowed agents, native tools, external tools, and approval rules for the current document |
| Native tool toggles | Document policy can allow view/comment/propose/edit/share capabilities independently |
| Watermarked agent message preview | Document-linked agent activity surface can show watermarked agent-to-agent messages without modifying document content |

### Agent Tool Governance

| Feature | Acceptance Criteria |
|---|---|
| Native MCP tool registry | First-party Insync tools are listed with scope, side-effect class, confirmation policy, and availability |
| Effective agent policy preview | UI shows whether a tool is allowed and which workspace/document/graph policy controls the decision |
| Agent access audit view | Document UI shows recent agent tool calls, denied attempts, comments, proposals, and edits |

### Knowledge Discovery

| Feature | Acceptance Criteria |
|---|---|
| In-document search and replace | Open document supports fast local find, match navigation, highlighting, replace current, and replace all through editor transactions; viewers can search but cannot replace |
| Cross-document keyword search | Workspace search returns only authorized document title/body matches with snippets, match counts, updated time, and direct navigation to the matching document context |
| Search index projection | Index is derived from canonical CRDT snapshots or Markdown/plain-text projections and can be rebuilt without becoming a second document source of truth |
| Search privacy controls | Search snippets are generated only after authorization; raw query logging is off by default or explicitly privacy-reviewed |

### Deployment

| Feature | Acceptance Criteria |
|---|---|
| Public staging deployment | Demo app is reachable from a staging URL |
| Basic logs | API, sync, MCP, comments, proposals, audit events produce structured logs |
| Smoke test command | One command verifies deployed health endpoints |

### Document Graph & Permissions

| Feature | Acceptance Criteria |
|---|---|
| Document graph edges | Users can explicitly connect documents as graph nodes without implying access inheritance by default |
| Hierarchical graph ACL preview | Admins can preview which attached nodes or descendants would receive inherited access before applying a policy |

## P2 Feature List

### Enterprise

| Feature | Notes |
|---|---|
| Full SSO | Replace demo auth with real provider |
| SCIM | Enterprise user/group provisioning |
| Billing | Usage or account management |
| Tenant admin console | Workspace-level settings and audit review |
| Hierarchical graph access controls | Admins or authorized users can apply ACLs from a graph node to directly attached nodes, all descendants below the current level, or a bounded depth; inherited grants must be explainable and audited |
| Workspace agent policy templates | Admins can define default agent/tool modes applied to new workspaces or document classes |

### Integrations

| Feature | Notes |
|---|---|
| Git sync | Pull Markdown from repo and commit back after P0/P1 stability |
| Slack integration | Comments/actions bridged into Slack |
| Jira/task integration | Extract action items into task system |
| Wiki export | Export or publish to external wiki surface |
| Word/PDF export | Rich document export pipeline |
| User-added external tool registry | Workspace admins can register external MCP/tool connectors; document owners can allow approved tools per document |
| Multi-agent sharing | Agents can invite or share with other agents only when document policy and `agent_access:share` allow it |
| Watermarked agent-to-agent messaging | Agent A can send Agent B a document-linked message through the document URL/MCP context without modifying rich text, comments, proposals, exports, or CRDT document body |

### Intelligence Layer

| Feature | Notes |
|---|---|
| Universal search | Search across workspaces, documents, comments, proposals, audit events, and agent actions after the P1 cross-document keyword search surface is stable |
| Hybrid semantic search | Combine keyword and embedding search over authorized document chunks with citations back to source documents |
| Reviewer recommendations | Suggest reviewers based on document content |
| Style-guide review | Agent checks writing against team style guide |
| Workspace Q&A | Agent answers questions across visible document corpus |
| Personal writing style | Agent drafts in user-specific style based on selected docs |
| Self-Updating Documents | Agents act as maintainers, polling external states (Jira/GitHub) and pushing Proposed Edits to keep documents in sync with reality |
| Active Knowledge Web (OKF) | Use Open Knowledge Format (OKF) to let agents weave a knowledge web, suggesting links or proposing cross-document refactors |

## Implementation Sequence

1. Finish P0.1 foundation: commit specs, service stubs, shared contracts.
2. Implement P0.2/P0.3 demo auth and workspace/document metadata.
3. Build the real editor route without making Markdown or React state canonical.
4. Add Yjs-backed sync and snapshots.
5. Add Markdown projection and import/export.
6. Add MCP read/comment/propose tools with scoped tokens.
7. Add proposal accept/reject through the same CRDT path.
8. Add audit persistence and browser-visible audit panel.
9. Add Playwright E2E tests for two browsers plus MCP.
10. Harden local/staging deployment and demo script.
11. Add P1 cross-document keyword search once the permission resolver and document projections are reliable.

## Current Status Summary

| Area | Current State |
|---|---|
| Repo foundation | Started |
| Architecture docs | Started |
| Feature catalog | Created |
| Dashboard UI | Started with static placeholder dashboard |
| Shared contracts | Started |
| CRDT helpers | Started |
| API/sync/MCP/worker | Python health/discovery stubs started; previous TypeScript MCP is a temporary spike |
| Real editor | Started with Tiptap rich-text route and local draft persistence |
| Real collaboration | Not started |
| MCP tools | Read-only list/read tools implemented over stdio with scoped demo tokens; comment/proposal/write tools not implemented |
| Permissions/audit | Types started; behavior not implemented |
| E2E tests | Not started |
