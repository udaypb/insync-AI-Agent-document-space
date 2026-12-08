# Insync 30-Day MVP Spec

## Product Goal

Prove that humans and agents can collaborate in the same live document with visible authorship, reviewable agent proposals, and a shared Rich Text/Markdown document model.

Creating a document in Insync should feel as familiar as in any document editor. The user creates a document, gets a unique URL, and can send that URL to humans or AI agents. After the user or administrator connects Insync to the MCP client once, the document URL identifies context and starts a per-document request-and-approve flow without developer assistance or token copying.

Feature details and category-level scope live in `docs/product/feature-catalog.md`.

Native MCP and agent-tool boundary design lives in `docs/architecture/native-mcp-agent-integrations.md`.

Cross-document search product direction lives in `docs/product/cross-document-search-prd.md`.

## Demo Path

1. Continue as demo user.
2. Create a workspace.
3. Create a document named `Launch Plan`.
4. Write rich text content with headings and bullets.
5. Switch to Markdown and see the same content.
6. Open a second browser session and collaborate live.
7. Connect the hosted Insync MCP endpoint to the client once — install as an app/connector in ChatGPT, add as a remote connector in Claude, or run `claude mcp add` in Claude Code. This is a one-time step per client account; the human is always the one initiating it.
8. Paste the `Launch Plan` document URL into the agent session (Insync already connected). The agent calls `resolve_document_link`, which returns a short-lived user code (e.g. `ABCD-1234`). The agent cannot self-install or knock on the MCP server unprompted.
9. Human enters the code in the Insync document UI, reviews the requested scopes (read / comment / propose edits), and approves. Agent polls and receives a document-scoped token.
10. Agent reads current Markdown.
11. Agent creates a browser-visible comment.
12. Agent proposes a Markdown patch.
13. Human accepts or rejects the patch.
14. Audit trail shows separate human and agent actions.

## P0 Scope

| ID | Capability | Acceptance |
|---|---|---|
| P0.1 | Repo foundation | Monorepo, specs, local dev command, shared package skeleton |
| P0.2 | Demo auth | Continue as demo user and use identity in audit events |
| P0.3 | Workspace/document metadata | Create, list, rename, and open documents |
| P0.4 | Rich Text editor | Headings, bullets, nested bullets, code blocks |
| P0.5 | CRDT collaboration | Two sessions converge over live updates |
| P0.6 | Markdown toggle | Shared state toggles between Rich Text and Markdown |
| P0.7 | Markdown import/export | Import `.md`, export `.md`, reuse MCP serializer |
| P0.8 | Comments | Human/agent comments visible with author, timestamp, and emoji reactions (+1, 👀, ✅) |
| P0.9 | MCP server | List docs, read Markdown, comment, propose edit |
| P0.10 | Proposed edits | Browser review, accept, reject, audit decision |
| P0.11 | Agent identity | Agent name/model shown separately from human owner |
| P0.12 | Audit log | Required collaboration/review actions recorded |
| P0.13 | E2E tests | Playwright covers the core demo and permission failure |

## Access Control Dashboard

At `/dashboard/access`, choose a resource in the searchable workspace tree and use the breadcrumb to return to an ancestor. The selected resource has one **Grant access** action that opens the existing sharing dialog. Its people-and-agents table retains search, type/status/access filters, dates, expiry, and access-management actions, and reloads after the dialog closes. **Permission guide** expands the existing color-coded reference without occupying the main workflow by default. Resource navigation does not display inferred collaborator identities or unverified inheritance badges.

## Workspace Dashboard

At `/dashboard`, the welcome heading and workspace search are centered. The left rail lists only workspaces, folders, and documents shared with the current user, with its own search that does not change the workspace search. The right pane shows all resources in the selected workspace, including resources where the user has a collaborator role. Users can filter by documents, folders, or favorite documents; sort by update time or name; and switch between list and grid views. Folder rows expand in list view, and shared-folder links open the relevant workspace with that folder revealed. Resource actions shown in the list respect the user's role; owner controls are not presented for viewer or commenter items.

Favorites is a collapsible dashboard section for both documents and workspaces. Favorites persist per authenticated human through `/api/favorites` rather than browser storage; a user can bookmark only resources they can read, and revoked resources are excluded from the list. The workspace heading and document rows expose bookmark controls. Both landing-page demo buttons issue or reuse a server-issued demo session before entering `/dashboard`.

## Link Sharing Scope

The first access-control surface is document link sharing. Owners can turn link sharing on and choose one of three modes:

* `read only`
* `read + edit`
* `read + edit + delete`

The document URL is intentionally shareable with other humans, agents, or downstream recipients. Transitive sharing is allowed by the link model, but every recipient's effective capabilities must remain capped by the selected link-sharing mode and any stricter workspace, document, graph, or agent policy.

The current UI may store this policy locally during early implementation. It is not a security boundary until API routes, MCP discovery, MCP tool calls, audit events, and delete paths all resolve the same policy server-side.

## Non-Goals for 30 Days

* Git commit-back.
* Billing.
* Full SSO.
* SCIM.
* Graph-based hierarchical access control.
* User-added external tool registry.
* Multi-agent sharing workflows.
* Watermark-based agent-to-agent messaging.
* Full Word export.
* Mobile UI.
* Slack/Jira integrations.
* Advanced universal search. Lean cross-document keyword search is tracked as P1 after the core demo path is stable.

## Native MCP Product Direction

Insync will host a native MCP surface for first-party document collaboration tools. These tools work across the app, not just within a single document, but each call must still resolve effective permissions for the requested workspace, document, agent, and tool.

The document URL is the primary agent handoff surface. A user should be able to paste an Insync document link into an MCP-capable agent or LLM session. When the agent calls or resolves that URL, Insync presents hosted MCP capabilities for that document: tool listing, tool calls, resource listing, and resource reads. From the user's perspective, native Insync MCP should behave like an MCP server that is already installed and scoped by the document URL.

This means:

* No separate user-side MCP server installation is required for native Insync tools.
* Each document URL maps to a document-scoped MCP context.
* The same hosted MCP service can also expose workspace-level discovery when policy allows it.
* Agents can call MCP `listTools`, `callTool`, `listResources`, and `readResource` against the Insync-hosted endpoint.
* The document URL must not bypass auth or policy; anonymous, invited, delegated, and token-authenticated access must all resolve through the same permission model.
* If an agent lacks access, the hosted MCP surface should expose a safe request-access path rather than leaking document content.

P0 focuses on safe agent collaboration:

* List visible documents.
* Read current Markdown projection.
* Add visible comments.
* Propose edits.
* Let humans accept or reject proposals.
* Record agent identity and audit trail.
* **Agent Authentication**: Agents authenticate with scoped Insync agent tokens as first-class collaborators on documents.

Post-P0, each document should expose an Agent Access tab where document owners or admins can choose which agents and native tools are allowed for that document. External user-added tools remain off by default until workspace approval and document policy allow them.

## Feature: @ Mentions for Users and Agents

Users and agents can mention other users or agents anywhere within a shared document using the `@` symbol. 
When an agent is mentioned, if it is connected to the document via MCP, it should hook onto the document. As part of the native MCP connection lifecycle, agents will be instructed to periodically watch the document for these mentions to respond or take action accordingly. This built-in mention-watching behavior ensures agents remain responsive to asynchronous collaboration requests.

## P1 Feature: Cross-Document Search

Users need a fast way to find knowledge across documents they are allowed to read. The first release should be lean keyword search over document titles and the latest plain-text or Markdown projection, returning permission-filtered results with snippets and direct document navigation.

The search index is a derived projection, not a document source of truth. It must be rebuildable from canonical CRDT snapshots and metadata. Semantic search, workspace Q&A, external integration search, and cross-document replace are later stages after authorization, stable anchors, and index freshness are reliable.

## Post-MVP Agent Communication Feature: Watermarked Agent Messages

Agents may need to communicate with each other about a document without modifying the user's rich document content. Insync should support document-linked, watermarked agent-to-agent messages as a separate communication surface attached to the same document URL.

Requirements:

* Agent A can send a message to Agent B using the same document URL context.
* The message is stored outside the canonical rich text/CRDT document body.
* No visible paragraph, hidden rich text marker, comment, or document section is inserted into the user's editable content.
* The rich text document must not be corrupted, conflicted, reflowed, or marked dirty by agent-to-agent watermark messages.
* The watermark must carry provenance: source agent, target agent or audience, document id, timestamp, policy decision, and optional thread id.
* Users/admins can inspect and audit watermarked agent messages from a document-linked surface.
* Document owners/admins can disable or restrict agent-to-agent messaging per document.
* Watermarked messages must obey the same effective permission resolver as other MCP actions.

This feature is not part of the 30-day P0 demo unless core comments, proposals, audit, and CRDT collaboration are already stable.

## Post-MVP Feature: Self-Updating Documents (Agents as Maintainers)

The ultimate "killer feature" of Insync is treating agents not just as writers, but as **document maintainers**.
By granting background agents MCP access to both Insync documents and external tools (GitHub, Jira, Linear), documents become "self-updating."

Requirements:
* Agents can subscribe to external webhooks or poll external state (e.g., a merged PR).
* When an external reality changes, the agent detects contradictions in the Insync document and automatically pushes a "Proposed Edit" to fix it.
* Humans are notified (e.g., "Agent proposed an edit to keep this doc in sync with PR #142") and can accept/reject the change.
* This eliminates "stale document rot" and ensures the document is literally "in sync" with external systems.

## Post-MVP Format Feature: Active Knowledge Web & Open Knowledge Format (OKF) Support

Insync must support the **Open Knowledge Format (OKF)** along with simple Markdown to improve data sharing, seamless agent interoperability, and enable an **Active Knowledge Web**.

Requirements:
* Instead of just passive bi-directional links, agents actively weave the knowledge web. If a user is typing about a topic, an agent can suggest linking to or importing from relevant existing OKF documents.
* Agents can propose cross-document refactoring (e.g., updating a core guideline proposes patches to 50 downstream docs).
* Allow users and agents to package documents into OKF packs or simple Markdown bundles.
* There is **no schema registry** required; our approach remains flexible and lightweight.
* This ensures our document structure is highly portable and easily readable by various downstream analytics tools and LLMs, similar to the approach described in the [Google Cloud OKF Blog Post](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing).

## Post-MVP Permission Feature: Graph Hierarchical Access Control

Insync documents may later be connected into explicit document graphs. When graph connections exist, admins or authorized users should be able to apply hierarchical access controls from a selected document node.

Supported policy shapes:

* Current document only.
* Current document plus directly attached nodes.
* Current document plus all descendants below the current graph level.
* Current document plus descendants up to a specified depth.

Rules:

* Graph propagation applies only through explicit document graph edges, never through incidental links or text references.
* Inherited access must be explainable in the UI, showing the source document and policy that granted access.
* Explicit deny or narrower direct ACLs must have a defined precedence model before implementation.
* Propagated ACL changes must create audit events for the policy change and affected document set.
* MCP tokens and agent access must respect the resolved effective permission, including inherited graph permissions.
* Cycles in the graph must be detected and must not cause infinite propagation.

## Role Review Notes

### Product Manager Agent

The first demo must stay centered on live human-agent document collaboration, not generic AI drafting.

### Principal Architecture Agent

The key invariant is one canonical CRDT state with Rich Text, Markdown, MCP, snapshot, and export projections.

### Principal Reliability/Security Agent

Permission and audit primitives must be present before MCP writes are enabled.

### QA/Security Agent

E2E coverage must include multi-browser and MCP flows before the demo is considered stable.
