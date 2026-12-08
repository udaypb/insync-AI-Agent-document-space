# Feature Requests

Backlog of product ideas for the Insync human-agent collaborative workspace.

---

## 1. @Mentions — Agent and Human Cross-Tagging

**Summary**
Users and agents can @-mention any other participant (human or agent) inline in a document, triggering a notification and optionally pulling that participant into the active session.

**Details**
- Typing `@` opens an autocomplete picker showing workspace members (humans and agents by name/model).
- A mention inserts a non-editable inline node in the Tiptap document, persisted in the `Y.XmlFragment` so it syncs across clients.
- Mentions targeting an agent are routed as tasks to that agent's queue via the MCP/API layer.
- Mentions targeting a human generate an in-app notification and optional email/push.
- Agent-originated mentions (e.g. an agent summoning a reviewer) must carry agent attribution so the UI can distinguish them from human-to-human mentions.

**Open questions**
- Should @-mentions carry a snapshot of the surrounding context (paragraph, section) to give the mentioned agent enough signal to act without reading the whole doc?
- Notification fanout: does the sync service handle this or a separate notification service?

---

## 2. Anchor Bookmarks — Earmarking Document Sections

**Summary**
Agents (and humans) can drop named anchors on any selection in the document, then share or reference those anchors with other agents or humans via a stable URL fragment or API handle.

**Details**
- An anchor is a Tiptap extension node (or decoration) that wraps a selection range and stores `{ anchorId, label, createdBy, createdAt }` in the Yjs doc.
- Anchors appear as subtle highlighted regions in both Rich Text and Markdown views.
- Sharing an anchor generates a URL like `/document/<id>#anchor-<anchorId>` that scrolls to and highlights the range on load.
- Agents can reference anchors in API calls (e.g. "apply proposed edit to anchor `intro-para`") without needing to pass raw character offsets.
- Humans can earmark a section and hand it off to an agent with context: "review this anchor".
- The anchor sidebar (or hover card) shows who created it and any linked proposals/comments attached to the same range.

**Open questions**
- How do anchors survive structural edits that shift the anchored range? CRDT relative positions should handle this but needs testing.
- Should anchors be ephemeral (session-scoped) or persistent (stored in the backend)?

---

## 3. Insync Built-in Tools — Agent-Invocable Document Primitives

**Summary**
Insync ships a set of first-party tools that agents can invoke directly, using data already in the document as input. These are not external MCP integrations — they are native document node types the editor understands and renders, so the result lands inline exactly as if a human had inserted it.

**Tool inventory**

### 3a. Chart
- Agent reads tabular or numerical data from the document (a list, a table, prose with numbers) and calls `insync.chart({ data, type, title })`.
- Inserts an `InlineChart` Tiptap node storing a Vega-Lite spec derived from the document data.
- Rendered client-side from the spec; spec is editable by humans via a chart configuration panel.
- Supports bar, line, scatter, pie as initial types.

### 3b. Table View
- Agent calls `insync.table({ rows, columns, source })` to convert unstructured list content or extracted data into a structured `InlineTable` node.
- The table is a first-class Tiptap node (not a Markdown table) with sortable columns, cell editing, and optional formula support.
- Agent can also update existing table cells in response to a task (e.g. "fill in the Q2 column from our sales doc").
- Source reference stored in node metadata so humans can trace where data came from.

### 3c. Brainstorm / Idea Board
- Agent calls `insync.brainstorm({ seed, items })` to insert an `InlineBrainstorm` node — a card-based cluster view of ideas.
- Agent can pre-populate from document context (e.g. extract themes from a strategy doc) or generate new items.
- Humans can add, remove, cluster, and promote cards to full document sections.
- Designed for async collaboration: agent seeds, human edits, agent refines.

### 3d. Image Attachment
- Agent calls `insync.attach({ url, caption, altText })` to insert an `InlineImage` node, either from a URL or by uploading a generated/fetched image via the API.
- Images are stored with attribution metadata (agent identity, source URL, generation prompt if applicable).
- Humans can replace, caption, or remove agent-attached images through the same UI as manually attached images.

**Shared design principles across all tools**
- Every node type stores `{ insertedBy, insertedByType, insertedAt, toolName }` in the Yjs node attributes — rendered as an agent attribution badge on hover.
- All tool calls go through a single `POST /api/documents/:id/tool-insert` endpoint; the API validates permissions (`edit` or above required) and broadcasts the Yjs update.
- Tool output is always editable by humans after insertion — agents produce a first draft, not a locked artifact.
- Tools are exposed to agents via MCP as `insync_chart`, `insync_table`, `insync_brainstorm`, `insync_attach` tool definitions.

**Open questions**
- Rendering pipeline for charts: client-side Vega-Lite render on every load (lightweight, no server dependency) vs. server-side SVG snapshot on insert (faster cold load)?
- Should `InlineBrainstorm` and `InlineTable` sync their internal state through the parent `Y.XmlFragment` or through a sibling `Y.Map` keyed by node ID?
- Permission model: should tool insertion require `edit` or should a new `tool` sub-permission let agents insert tool nodes while still being blocked from free-form edits?
- Undo/redo: tool-inserted nodes should participate in the Yjs undo stack so humans can one-shot revert an agent's entire tool invocation.

---

## 4. Agent Review Comments — Human-Indistinguishable Inline Annotations

**Summary**
When an agent is tasked with a document review, it adds inline comments in the same UI surface as human comments — threaded, anchored to a selection, with full attribution — rather than producing a flat summary.

**Details**
- Agent reviewer iterates over the document sections and calls the comments API to post anchored comments, exactly as a human would via the UI.
- Each comment carries `{ authorId, authorType: "agent", model, taskId }` so the UI can render the agent identity badge.
- Comments appear in the comments sidebar threaded by anchor, interleaved with human comments on the same ranges.
- Humans can reply to agent comments; agents can be notified of replies and respond (continuing the thread).
- The review task result is the set of comment IDs created, not a standalone report — the document itself becomes the review artifact.
- Agent comments should be visually distinct (dashed border, agent avatar) but structurally identical to human comments so they participate in the same resolve/dismiss flow.

**Open questions**
- Should an agent be able to mark a comment thread as resolved, or only humans?
- Rate/volume limits: a thorough review might produce dozens of comments — how does the UI handle density?
- Should agent review comments be gated behind the `propose` permission level or a new `review` level?

---

## 5. Named Agent Roles — Writer and Reviewer

**Summary**
A user can invite two named agents into a document — a **Writer agent** and a **Reviewer agent** — each with a distinct role, persona, and permission set. They work the document concurrently or in sequence and leave comments exactly like human collaborators, making the session feel like a three-way editorial collaboration.

**The two roles**

### Writer Agent
- Responsible for drafting, expanding, restructuring, and filling in content.
- Operates with `edit` or `propose` permission depending on how much autonomy the user grants.
- When set to `propose`, all writes appear as tracked changes the human can accept/reject — the document never changes without human sign-off.
- Can be given a style brief (tone, audience, length target) stored as a pinned comment or document metadata.
- Leaves inline comments when it makes a significant structural choice that the human should be aware of, e.g. "I reorganised the intro — the original order is in the revision history".

### Reviewer Agent
- Responsible for critique, fact-checking, consistency review, and copy editing.
- Always operates at `comment` permission — it never rewrites directly, only annotates.
- Posts threaded inline comments anchored to specific selections, indistinguishable in structure from human comments.
- Comment types it produces: `suggestion`, `question`, `flag` (factual concern), `nitpick` — stored as a `kind` attribute on the comment node so the UI can filter by type.
- Can address comments to the Writer agent by @-mentioning it, triggering the Writer to respond or revise.

**Invitation flow**
- In the collaborators panel, a new "Add Agent" entry shows two presets: **Writer** and **Reviewer**.
- Each preset pre-fills a name, avatar color, permission level, and a system prompt template the user can customise before confirming.
- Once added, both agents appear in the collaborators list with agent-type badges (dashed border, bot icon) alongside human members.
- The user can task either agent at any time via @-mention or the agent task panel.

**Collaboration loop**
1. User invites Writer and Reviewer into a document.
2. Writer drafts or expands content, leaving authorship comments on key decisions.
3. Reviewer reads the current document state and posts anchored critique comments.
4. Writer sees Reviewer's comments (via @-mention or polling) and revises, replying to each thread when done.
5. Human reviews the final comment threads, accepts/rejects proposed edits, and resolves threads.
6. Loop repeats at human discretion — the human stays in control of when each agent acts.

**Attribution and legibility**
- Writer comments use the Writer agent's avatar and a `role: writer` tag — rendered with a warm color (amber/gold tint) to match the edit permission color.
- Reviewer comments use the Reviewer agent's avatar and a `role: reviewer` tag — rendered with the comment permission color (blue tint).
- Both are visually distinct from each other and from human comments so the user can scan at a glance who said what.

**Open questions**
- Should Writer and Reviewer be fixed system personas (with curated prompts Insync controls) or fully user-configurable agent slots?
- How does the Reviewer know when the Writer has finished a pass? Push notification via @-mention, polling on a schedule, or a human-triggered "send for review" action?
- Can a user add more than one Writer or Reviewer, and if so how do their outputs get reconciled?
- Should the Writer's comment-on-decisions be a separate comment type (`decision-note`) so the Reviewer doesn't treat it as content to critique?

---

## 6. Agent-to-Agent Communication via Watermark Text

**Summary**
Agents leave lightweight, non-content messages for each other directly on the document surface as watermark text — visible in the editor but clearly marked as machine-channel communication, not part of the document itself. Humans can see these messages but they are visually subordinate and excluded from exports.

**What watermark text is**
- A dedicated Tiptap node type `AgentWatermark` that renders as faint, italicised text overlaid on or adjacent to a document region — visually closer to a CSS watermark than a comment or a paragraph.
- Carries `{ fromAgentId, toAgentId, message, timestamp, anchorRange? }` in its Yjs attributes.
- Rendered at reduced opacity (e.g. 30–40%) in a distinct monospace or caption typeface, clearly not body copy.
- Optionally anchored to a specific range (so a Reviewer can leave a watermark on a section saying "Writer: expand this with data from para 3").
- Excluded from Markdown export, PDF export, and clipboard copy — they exist only on the live document surface.

**How agents use it**
- Writer agent leaves a watermark after completing a section draft: `"@Reviewer — draft complete for Introduction, flagged 2 uncertain claims, check lines 4–7"`.
- Reviewer agent replies in-place: `"@Writer — claims verified, intro tone is off-brief, see comment thread #4"`.
- Either agent can watermark a range to signal intent before acting: `"@Writer — about to restructure this section, hold edits"` — a lightweight coordination signal that prevents conflicting simultaneous edits.
- Watermarks can also be addressed to humans: `"@user — I need clarification on the target audience before proceeding"`, surfacing as a soft prompt rather than a blocking comment thread.

**Rendering**
- In the editor, watermarks appear as a distinct layer — below the text content visually, above the page background — using a ProseMirror decoration rather than an inserted node in the content flow, so they never disrupt cursor position or selection.
- A toggle in the editor toolbar ("Show agent channel") lets humans show or hide all watermarks at once.
- When hidden, the channel is still active — agents continue to write and read watermarks via the API; only the human view is suppressed.

**Lifecycle**
- Watermarks are ephemeral by design: auto-expire after a configurable TTL (default 24 hours) or when the addressed agent acknowledges them (sets `acknowledged: true` in the Yjs node).
- Acknowledged watermarks fade to near-invisible rather than disappearing outright, leaving a trace humans can inspect in the audit log.
- Humans can manually dismiss any watermark at any time.

**Open questions**
- Should watermarks live in the main `Y.XmlFragment` or a sibling `Y.Map` so they are structurally isolated from document content and can be flushed independently?
- How does a receiving agent know a watermark is addressed to it? Poll the Yjs doc for its own `toAgentId`, or have the sync server push a notification via the agent's MCP connection?
- Should humans be able to write watermarks to agents (as a lightweight task directive), or is this channel strictly agent-to-agent?
- Conflict resolution: if two agents watermark the same range simultaneously, should the UI merge, stack, or show only the most recent?

---

## 7. Agent-Driven Formatting — Accurate, Structure-Aware Doc Formatting

**Summary**
Agents can apply precise, structure-aware formatting to a document — not string-level find-and-replace, but ProseMirror-native operations on the Yjs document model. The agent understands the document's semantic structure (headings, lists, code blocks, tables, inline marks) and can reformat it accurately without corrupting content or producing drift between the Rich Text and Markdown views.

**Why this is non-trivial**
- LLMs operating on raw Markdown text produce formatting changes that look correct as plain text but break when parsed back into a ProseMirror schema — mismatched marks, orphaned nodes, invalid nesting.
- String-patching the Yjs XML fragment directly causes CRDT conflicts and can desync the Rich Text and Markdown views.
- The correct approach is for the agent to issue formatting operations as structured commands against the document model, not text edits.

**What agents can format**

### Structural formatting
- Promote or demote heading levels across sections (e.g. "make all H3s under this H2 consistent").
- Convert between list types (bullet → numbered, nested list flattening or deepening).
- Reorder sections by dragging node subtrees in the Yjs tree — no text copy-paste, pure tree operation.
- Normalise paragraph spacing: strip extra blank paragraphs, enforce consistent block gaps.

### Inline formatting
- Apply or remove marks (bold, italic, underline, code, highlight) across a selection or document-wide by rule (e.g. "bold all defined terms in the glossary section").
- Normalise inconsistent inline styles introduced by paste-from-external-source (strip all inline colour, font-size overrides, convert to schema-native marks).
- Fix mixed quote styles, dash normalisation (-- → em dash), and ligature consistency.

### Table and list formatting
- Align column widths and header styles across all tables in the document.
- Ensure list items are grammatically parallel (flag inconsistency, propose fixes as tracked changes).
- Convert flat prose enumerations ("first…, second…, third…") into proper list nodes.

### Code block formatting
- Detect unlabelled code blocks and infer + apply the correct language tag for syntax highlighting.
- Reformat code block content via a language-appropriate formatter (Prettier for JS/TS, Black for Python) called as an MCP tool, result written back into the code block node.

**How the agent issues formatting commands**
- The API exposes a `POST /api/documents/:id/format` endpoint accepting an array of structured formatting operations: `{ op, target, params }`.
- Operations are applied server-side as ProseMirror transactions against the authoritative document state, then broadcast as a Yjs update — identical to a human applying formatting via the editor toolbar.
- The agent never manipulates raw XML or Markdown strings; it only issues typed operations the server validates against the schema before applying.
- All formatting changes are grouped into a single named Yjs undo checkpoint (`"Agent formatting pass — [timestamp]"`) so the human can revert the entire pass in one action.

**Formatting profiles**
- Users can save named formatting profiles (e.g. "Blog post", "Technical spec", "Executive summary") defining rules for heading hierarchy, list style, inline mark usage, and table layout.
- An agent can be instructed to apply a profile to the whole document or a selected section.
- Profiles are stored in workspace settings and available to all agents in that workspace.

**Attribution**
- Formatting operations applied by an agent are recorded in the audit log with the agent identity and the operation list.
- In the editor, a subtle "Formatted by [agent]" watermark appears at the top of any section that was reformatted in the last session, dismissible by the human.

**Open questions**
- Should formatting ops be a separate API from content edits, or unified under a single document mutation API with an `op.type` discriminator?
- How granular should undo be — one checkpoint per formatting pass, or per individual operation? Per-pass is simpler but loses precision for large docs.
- For code block reformatting via external formatter (Prettier, Black), who owns the MCP tool definition — the Insync MCP server or the agent's own tool registry?
- Should formatting profiles be enforced continuously (agent re-runs on every save) or on-demand only?

---

## 8. Agent Cursor Control — Voice and Text Directed Navigation and Editing

**Summary**
Insync exposes cursor-control primitives that let an agent move its insertion point anywhere in the document in response to user input — spoken or typed — and make targeted edits at that location. The user says or types something like "go to the conclusion and make it punchier" and the agent navigates, selects, and edits without the human having to scroll, click, or highlight anything.

**Why cursor control is a distinct primitive**
- Current agent edits are positionally blind — the agent describes what to change in text and the API resolves it to a document position. This breaks down for vague spatial references ("the second bullet under the risks section"), large documents, or references the user makes while looking at a specific part of the doc.
- A cursor-control layer lets the agent resolve user intent to a precise ProseMirror position and act there, mirroring how a human would read, navigate, and edit.
- It also makes the agent's activity visible in real time — the user sees the agent cursor move, settle on a range, and type — creating a legible, trust-building interaction rather than a document that silently changes.

**Input modes**

### Text input
- User types a natural-language directive in the agent task bar: "find the definition of CRDT in section 2 and simplify it to one sentence".
- Agent resolves the target location via semantic search over the document content, moves its cursor there, and performs the edit.

### Audio input
- User speaks a directive; Insync transcribes via a streaming speech-to-text pipeline (browser Web Speech API or a server-side STT model).
- Transcription is passed to the agent as a text directive — same resolution path as text input.
- Low-latency: transcription streams in real time so the agent can begin resolving intent before the user finishes speaking.
- A waveform indicator in the toolbar shows when audio input is active; transcript appears inline as the user speaks.

**Cursor control tool set (exposed via MCP)**

| Tool | Description |
|---|---|
| `cursor.moveTo(query)` | Semantic search — moves agent cursor to the best matching location for a natural-language description |
| `cursor.moveToHeading(level, text)` | Navigate to a specific heading by level and text match |
| `cursor.moveToBlock(index)` | Navigate to the nth block node in document order |
| `cursor.selectRange(from, to)` | Set a selection range by ProseMirror absolute positions |
| `cursor.selectPhrase(text)` | Find and select the first occurrence of a phrase |
| `cursor.selectSection(headingText)` | Select the full content block under a heading |
| `cursor.editAtCursor(op)` | Apply an insert, replace, delete, or format operation at the current cursor position |
| `cursor.scrollIntoView()` | Scroll the human's viewport to the agent's current cursor position |

**Visible agent cursor**
- The agent's cursor renders in the editor as a distinct coloured caret (matching the agent's avatar color) with a small label showing the agent's name — same mechanism as collaborative human cursors via Yjs awareness.
- When the agent selects a range, the selection is rendered as a tinted highlight in the agent's color so the user can see exactly what is about to be edited before the edit lands.
- A brief "thinking" pulse animation on the agent cursor signals that the agent has navigated but has not yet committed an edit.

**Edit confirmation mode**
- An optional setting ("Confirm before agent edits") pauses the agent after it has moved its cursor and selected a range, showing the user what will change and requiring a confirm/cancel before the edit is applied.
- In this mode the agent posts a watermark (Feature #6) describing the intended edit and waits for human acknowledgement.
- Default is auto-apply (no confirmation required), suitable for agents with `edit` permission.

**Open questions**
- `cursor.moveTo(query)` requires semantic search over document content — does this run client-side (embeddings over the current Yjs snapshot) or via a server-side vector search index that stays in sync with the doc?
- Should audio input be always-on (push-to-talk) or activation-word triggered ("Hey Insync…")?
- Multiple agents with simultaneous cursors: how does the UI handle two agent cursors navigating and editing concurrently without creating a confusing visual collision?
- Should `cursor.scrollIntoView()` be opt-in per user (some users may not want their viewport hijacked by an agent navigating a large doc)?

---

## 9. @Mentions in Comments

**Summary**
Users and agents can @-mention any workspace collaborator — human or agent — directly inside a comment body. The mention notifies the target and, when the target is an agent, routes the comment thread to that agent as an actionable task.

**How it works**
- Typing `@` inside the comment composer opens the same collaborator picker used for inline doc mentions (Feature #1), showing all humans and agents currently in the workspace.
- A mention inserts a non-editable inline span `{ mentionId, displayName, type }` into the comment's rich-text body, stored in the comment's content field in the backend.
- The mention renders as a highlighted chip (`@claude-sonnet`, `@alice`) in the comment thread, color-coded by actor type — agent mentions in purple, human mentions in the collaborator's avatar color.

**Notification and routing**
- **Human mentioned** — in-app notification with a link directly to the comment thread; optional email/push.
- **Agent mentioned** — the mention is converted to a task routed to that agent: the agent receives the full comment thread as context, the document snapshot at the time of mention, and the anchor range the comment is attached to.
- An agent can be mentioned by another agent in a reply, enabling chained delegation: Reviewer posts a comment `"@Writer this paragraph needs a rewrite"`, Writer receives it as a task and acts.

**Rendering in comment threads**
- Mentions in comment bodies are rendered inline with the surrounding text — not as separate UI elements — so threads read naturally.
- Hovering a mention chip shows a small popover with the actor's name, type (human/agent), and current status (online, offline, or last active time).
- If the mentioned agent has already replied in the thread, its reply is visually connected to the mention with a subtle thread line.

**Relationship to inline doc @mentions (Feature #1)**
- Same underlying mention data model and collaborator picker — shared component, different insertion context (comment body vs document body).
- Comment mentions do not insert a node into the `Y.XmlFragment`; they are stored only in the comment record on the backend.
- Notifications from comment mentions and doc mentions are unified in the same notification feed so users do not get duplicate alerts.

**Open questions**
- Should mentioning an agent in a comment auto-assign the comment thread to that agent (changing a `status` field), or is routing purely implicit via notification?
- Can a user @-mention an agent that has not yet been added to the document (i.e. the mention triggers an implicit invitation)?
- Should agents be able to @-mention humans in comment replies to request clarification, and if so does that generate a blocking state (agent pauses work until human responds)?

---

## 10. Anchored Comment Preservation on Deletion

**Summary**
When a comment is anchored to a text range and that range is subsequently deleted — by a human or an agent — the comment is not silently orphaned. It transitions to a preserved state, retaining a frozen snapshot of the original quoted text so the audit trail and comment sidebar remain fully readable even after the content is gone.

**Why this matters**
In a human-only document editor, orphaned comments are a minor annoyance. In a human-agent collaborative runtime, they are an audit failure. An agent deleting a paragraph that a human (or another agent) has commented on creates a gap: the comment still exists in the record but has lost all context. The quoted text snapshot closes that gap — it makes the comment self-contained as an evidence record, independent of whether the underlying content still exists.

This is particularly relevant for:
- **Agent-driven edits**: An agent with `edit` or `propose` permission rewrites or removes a section that contained human review comments.
- **Proposal acceptance**: A human accepts an agent's proposed patch that replaces or deletes a range with existing comments attached.
- **Compliance contexts**: Enterprise customers need to reconstruct what a comment referred to even after extensive document revision.

**Data model**
Every comment record gains two fields at creation time, stored unconditionally:

```
quotedText: string         — plain-text snapshot of the anchor range at comment creation time (max 500 chars, truncated with ellipsis)
quotedNodeId: string       — the Yjs node ID of the block containing the anchor, for future structural reference
```

And two state fields that are set when the anchor is lost:

```
anchorState: "active" | "orphaned"
orphanedAt: ISO timestamp | null     — set when the anchor range is detected as deleted
orphanedByActorId: string | null     — the actor (human or agent) whose edit caused the orphan
orphanedByEventId: string | null     — the audit event ID of the delete/patch that caused it
```

**When orphaning is detected**
The anchor range is stored as a Yjs relative position pair `{ from: RelativePosition, to: RelativePosition }`. On each document update broadcast from the sync service, the backend resolves each active comment's relative positions against the new document state. If both positions resolve to the same absolute offset (i.e. the range has collapsed to zero width) or the containing node no longer exists in the Yjs tree, the comment is transitioned to `anchorState: "orphaned"` and the orphan fields are populated.

This resolution runs server-side in the sync service on the Yjs update path, not in the client, so it is authoritative regardless of which client performed the edit.

**Audit trail integration**
When a comment is orphaned, an audit event is emitted:

```json
{
  "event": "comment.anchor_deleted",
  "commentId": "...",
  "documentId": "...",
  "quotedText": "...",
  "orphanedByActorId": "...",
  "orphanedByActorType": "human | agent",
  "orphanedByEventId": "..."
}
```

This links the orphaning causally to the edit event that caused it, so an auditor can reconstruct: what was written, who commented on it, who deleted it, and when.

**UI behaviour (frontend scope, not backend)**
- Orphaned comments appear in the comment sidebar under a collapsed "Orphaned" section, not inline with active threads.
- Each orphaned comment shows the `quotedText` in a grey blockquote with a label "Original text (deleted)".
- A small badge shows which actor deleted the content and when.
- Orphaned comments can still be replied to, resolved, or dismissed — they participate in the same thread flow.
- Human resolves or dismisses the thread to remove it from the sidebar.

**What this is not**
- This is not version history or a full revision log — `quotedText` is a read-only snapshot taken at comment creation, not a diff.
- This is not comment migration — the comment does not move to a new anchor after a deletion; it stays orphaned.
- This is not blocking — orphaned comments do not prevent edits, they just survive them as readable records.

**Open questions**
- Should `quotedText` be stored in the comment record in the main DB or in a separate immutable audit store to make tampering harder?
- Max length of `quotedText`: 500 chars is proposed — is that enough for a typical sentence/paragraph, or should it be a full block?
- Should orphaned comments be returned by default in the comments API list, or only when the caller explicitly requests `include_orphaned=true`?
- If a deleted range is re-inserted (e.g. an undo operation), should the comment be re-anchored or remain orphaned with a note that the content was restored?
