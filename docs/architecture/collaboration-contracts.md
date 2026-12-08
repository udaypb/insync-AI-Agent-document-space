# Insync: Human-Agent Collaboration Contracts

This document establishes the exhaustive use cases and technical contracts governing how humans and AI agents interact, acquire locks, and resolve conflicts over a shared CRDT document in the Insync workspace.

---

## 1. Local Development Tunnels (Cloudflare)

To expose local environments for public testing without purchasing a domain, Insync uses Cloudflare Quick Tunnels (`cloudflared`).

1. **Tunnel the Backend API:**
   `npx cloudflared tunnel --url http://localhost:4000`
2. **Start Frontend with Tunneled URL:**
   `NEXT_PUBLIC_API_URL=<generated_api_url> pnpm dev`
3. **Tunnel the Frontend:**
   `npx cloudflared tunnel --url http://localhost:3000`

---

## 2. Exhaustive Collaboration Use Cases

### 2.1 Human and Agent (Non-Overlapping)
- **Scenario**: Human is writing the introduction (Block A). An Agent is tasked with generating a summary at the bottom of the document (Block Z).
- **Behavior**: The agent acquires a write lock on Block Z. The human retains focus on Block A. Edits stream simultaneously via Yjs. Both see each other's cursors.

### 2.2 Human and Agent (Overlapping - Human Override)
- **Scenario**: Agent is actively drafting a paragraph (Block B). The human notices the agent is going off-track, clicks into Block B, and starts typing.
- **Behavior**: The human's cursor entry triggers an **Interrupt**. The agent's lock is instantly revoked. The agent stops streaming direct text and downgrades its remaining output into a "Proposed Edit" that appears in the sidebar, preserving the human's immediate control of the canvas.

### 2.3 Multiple Agents (Section Orchestration)
- **Scenario**: A Product Manager Agent assigns "Agent 1" to write the API specs (Block C) and "Agent 2" to write the Security specs (Block D).
- **Behavior**: Agents acquire separate block-level locks. If Agent 2 attempts to edit Block C, the Sync Server rejects the lock request. Agent 2 must wait or propose a change.

### 2.4 Multiple Humans & Multiple Agents (The "War Room")
- **Scenario**: 3 Humans and 2 Agents are in the document simultaneously.
- **Behavior**: 
  - Humans can edit *anywhere* without requesting locks (standard CRDT convergence).
  - Agents *must* request locks.
  - If Human 1 and Human 2 edit the same word, Yjs resolves it deterministically.
  - If Agent 1 is editing a block, and Human 1 clicks into it, Agent 1 is interrupted.

### 2.5 Agent Commenting & Proposing
- **Scenario**: An Agent is lacking permissions to edit, or decides a change is too subjective.
- **Behavior**: The agent uses the `propose_markdown_patch` or `comment` MCP tool. No lock is required. The proposal appears in the UI for any human with `owner` or `editor` permissions to accept/reject.

---

## 3. Technical Contracts & Protocols

To safely support these use cases, the Sync Server and MCP Service enforce the following strict protocols.

### 3.1 Document Discovery (The Projection Contract)
Because humans see Rich Text and agents see Markdown, the system enforces a stable mapping:
* **Block IDs**: Every paragraph, heading, or list item is assigned a deterministic `data-block-id`.
* When an agent reads the document via the `read_markdown` MCP tool, the markdown is annotated with these IDs (e.g., `<!-- block: abc-123 -->`). This allows agents to target specific sections precisely.

### 3.2 Lock Acquisition (The Awareness Protocol)
Agents do **not** lock the entire document. They utilize the `Y.Awareness` CRDT protocol to broadcast intent.
1. **Request**: Agent broadcasts state: `{ agentId: "X", intent: "write", targetBlock: "abc-123" }`.
2. **Validation**: The Sync Server checks if a Human cursor is present in `abc-123`, or if another Agent holds the lock.
3. **Grant**: If clear, the Sync Server updates the block metadata to `lockedBy: "X"`. The UI renders a visual "Agent Typing" indicator around that block.
4. **Release**: The lock is released automatically when the agent changes its intent to `idle`, or if the WebSocket connection drops.

### 3.3 The Human Override Principle (P0 Rule)
**Human action strictly preempts Agent action.**
* **Preemption**: Human keystrokes and cursor movements are broadcast instantly via `Y.Awareness`.
* **The Interrupt Signal**: If the Sync Server detects a Human's `cursorBlockId` matches an Agent's `lockedBlockId`, it broadcasts an `INTERRUPT_AGENT` event to the MCP Service.
* **Agent Fallback**: The MCP Service intercepts the agent's ongoing write stream. The agent's direct write permissions for that block are temporarily suspended, forcing the agent to route its remaining tokens to the `propose_edit` endpoint.

### 3.4 Yjs Deterministic Resolution
If an agent and human manage to edit the exact same word at the exact same millisecond (bypassing the lock due to network latency), the underlying Yjs CRDT algorithm merges the strings character-by-character. Because the human's local client instantly reflects their keystrokes, the UI remains perfectly responsive, and the agent's text simply weaves around the human's text without overwriting it.

---

## 4. Security & Permissions Contracts (AuthN & AuthZ)

Insync enforces a strict, unified permission boundary where agents and humans operate under the exact same authorization constraints. There are no bypass paths for AI.

### 4.1 Authentication Framework (AuthN)
- **Humans**: Authenticate via standard session cookies/tokens (or demo identity during MVP).
- **Agents and MCP clients**: The user or workspace administrator explicitly connects the hosted Insync MCP server once. The client then uses standard MCP OAuth authorization code with PKCE. The MCP server validates the bearer token on every request and resolves it to an `AgentConnection`; it never trusts caller-supplied identity or scope headers.
- **Document access**: OAuth connection scopes are only a capability ceiling. An agent without access to a referenced document creates a short-lived document access request. An authorized human reviews the exact client, agent, document, requested capabilities, and expiry inside Insync. Approval creates an independently revocable `DocumentAgentGrant`.
- **Hosted conversations**: ChatGPT or Claude conversation identifiers are provenance, not authenticated principals. A new conversation receives no permissions beyond the underlying connection and active document grants.
- **Detailed design**: See [Agent Access Control Contract](../authorization/agent-auth-prd.md).
### 4.2 Authorization (AuthZ) & Roles
Access control is checked at the Workspace, Document, and Block level against a strict Access Control List (ACL). **Simply possessing a document's URL grants zero access.** Every API request and WebSocket connection requires a cryptographically verified session that maps to one of four roles on that specific document:
* `owner`: Full rights, including deleting documents and managing permissions.
* `editor`: Can read, comment, and acquire locks to edit the CRDT directly.
* `commenter`: Cannot edit the document (CRDT updates rejected). Can create comments and propose edits.
* `viewer`: Read-only access. Cannot propose edits or comment.

### 4.3 Solving the Permissions Feature (Agent Scopes)
Agent identity is strictly decoupled from the human owner. An agent token acts on *behalf* of a human, but its actions are uniquely auditable.
- **Delegation Limits**: An agent can never exceed the permissions of its human owner. If the human is demoted to `viewer`, the agent's write scopes instantly fail.
- **Scopes**: By default, MCP tokens are highly restricted to prevent rogue agents from defacing documents.
  - `documents:list`: Can view available documents.
  - `documents:read`: Can read Markdown projections.
  - `documents:comment`: Can leave comments.
  - `documents:propose_edit`: Can suggest patches (safe).
  - `documents:write`: *Must be explicitly granted.* Allows direct CRDT lock acquisition.

### 4.4 Enforcement Layers
1. **The MCP Middleware (Tool Level)**: The `apps/mcp` service intercepts every single `call_tool` request. Before executing a tool like `propose_edit`, the middleware checks (a) if the token holds the `documents:propose_edit` scope, and (b) if the `humanOwnerUserId` still holds the `commenter` or `editor` role on the specific document. If either check fails, it throws an MCP `ToolError`.
2. **API Layer**: The `apps/api` service validates the JWT/MCP token on every REST request.
3. **Sync Server Layer**: The `apps/sync` WebSocket server intercepts incoming Yjs update binaries. Before broadcasting a CRDT update, it verifies the client's connection token has `editor` role or `documents:write` scope. Unauthorized updates are silently dropped to prevent malicious manipulation.

---

## 5. Block-Level Version History & Rollback

Because agents will frequently manipulate, rewrite, or append to specific sections of a document, users must be able to restore the document to a previous state safely. Reverting an entire document because an agent messed up a single paragraph is unacceptable. 

Insync solves this using **Node-Identity Operations** rather than **Positional Snapshots**.

### 5.1 Persistent Block IDs (Node Identity)
Every structural element in the ProseMirror editor (paragraphs, list items, headings) is assigned a persistent, unique HTML attribute (e.g., `id="block-abc-123"`). 
If an agent or human drags, drops, or copies that paragraph to a completely different position in the document, the `id` moves with it. History is tied to the *Block*, not the *Index Position*.

### 5.2 Operation-Level History (Git Blame for Text)
The Yjs engine does not take periodic "snapshots" of the text. It maintains a mathematical, deterministic log of every single insertion and deletion operation.
Because agents use distinct MCP Auth tokens, every operation they perform is permanently tagged with `author: "agentId"`. 

### 5.3 The Revert UX Flow
1. **Selection**: A human clicks into a specific paragraph and selects **"View Block History"**.
2. **Scoping**: The UI reads the `id` of that block (e.g., `block-abc-123`). It queries the Yjs history state for all operations that occurred strictly *within the boundaries of that Node ID*.
3. **Audit Trail**: The UI renders a "Git Blame" style view. It highlights text based on the operation's author tag (e.g., Human text is blue, Agent text is purple). It lists the exact timeline of changes for that specific block.
4. **Revert**: The human clicks **"Revert Agent Changes"**. The Yjs engine calculates the inverse operations for the agent's edits *inside that block only* and applies them. 
5. **Convergence**: The reverted block syncs across all connected clients. The rest of the document (including recent human edits elsewhere) remains completely untouched and safe.
