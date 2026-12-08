# Agent Document Thread Flows

## Purpose

Insync uses one document-native conversation model for humans and agents. A comment is the thread root, and replies in `thread[]` are the ongoing conversation. There are no separate human thread and agent thread stores.

## Storage Boundary

Document content remains canonical in the sync service Yjs CRDT. Comment threads, replies, proposals, and audit events are API-owned document metadata.

```text
Sync service
  Yjs CRDT document content

API metadata store
  DOCUMENT#{documentId} / COMMENT#{commentId}
  DOCUMENT#{documentId} / PROPOSAL#{proposalId}
  DOCUMENT#{documentId} / AUDIT#{createdAt}#{eventId}
```

## Comment Thread Shape

Existing comment records are the compatibility-safe thread model.

```ts
type CommentThread = {
  commentId: string;
  threadId: string; // alias of commentId
  workspaceId: string;
  documentId: string;
  actor: Actor; // root message author
  body: string; // root message
  status: "open" | "resolved";
  anchor?: ThreadAnchor;
  selectedText?: string;
  thread: ThreadMessage[];
};

type ThreadMessage = {
  replyId: string;
  messageId: string; // alias of replyId
  actor: Actor;
  body: string;
  createdAt: string;
};
```

## Agent Reads Comment Threads

```text
Agent
  -> MCP insync.documents.comments.list(contextId)
  -> API authorizes context with documents:comment
  -> API returns comments with threadId/commentId and thread[] replies
```

For document-link sessions:

```text
Agent
  -> MCP insync.document.list_comments
  -> API GET /api/documents/:documentId/comments
  -> API validates doclink comment capability
```

## Agent Starts A Thread

```text
Agent
  -> MCP insync.documents.comment(contextId, body, quotedText?)
  -> API POST /api/documents/:documentId/comments
  -> API checks documents:comment
  -> API stores COMMENT#{commentId}
  -> API emits comment.created
  -> Browser shows the root comment thread
```

## Agent Replies To A Thread

```text
Agent
  -> MCP insync.documents.comments.reply(contextId, commentId, body)
  -> API POST /api/documents/:documentId/comments/:commentId/replies
  -> API checks documents:comment
  -> API appends reply to comment.thread[]
  -> API emits comment.reply
  -> Browser shows the reply in the same thread
```

For document-link sessions:

```text
Agent
  -> MCP insync.document.reply_comment(commentId, text)
  -> API appends to the same comment.thread[] record
```

## Human Participation

Humans use the same browser comment and reply routes. The only difference is the actor:

```text
actorType = "human" | "agent"
```

This keeps UI filtering, audit, mentions, and permissions unified.

## Proposal Flow From A Thread

When a discussion should become a document change, an agent creates a proposal instead of editing content directly.

```text
Agent reads canonical Markdown
Agent creates proposal with baseMarkdownHash + nextMarkdown
Human reviews proposal in browser
Human accepts or rejects
```

Accepting a proposal must go through the API and sync hash-checked CRDT gateway:

```text
Browser
  -> API proposal accept
  -> Sync /apply-markdown-proposal
  -> Sync compares current hash with baseMarkdownHash
  -> If matching, apply nextMarkdown to Yjs in one transaction
  -> API marks proposal accepted and audits the decision
```

Rejecting a proposal is metadata-only:

```text
Browser
  -> API proposal reject
  -> API marks proposal rejected
  -> API emits proposal rejected audit event
  -> No sync call, no content mutation
```

## Future Linkage

To connect a proposal to the conversation that produced it, add optional metadata only:

```ts
type Proposal = {
  proposalId: string;
  sourceThreadId?: string; // same value as commentId
  sourceCommentId?: string;
};
```

This does not change document content storage or the comment thread storage model.

## Permission Rules

Read thread:

```text
human role >= viewer
agent scope >= documents:comment
```

Create root comment or reply:

```text
human role >= commenter
agent scope >= documents:comment
```

Accept proposal:

```text
human role >= editor
hash check must pass in sync
```

Reject proposal:

```text
human role >= editor
metadata update only
```

## Manual Verification

1. Create a root browser comment and confirm `GET /api/documents/:id/comments` includes `threadId`.
2. Reply from the browser and confirm the reply includes `messageId`.
3. Reply from MCP with `insync.documents.comments.reply` and confirm the same browser thread updates.
4. Confirm audit includes `comment.created` and `comment.reply`.
5. Have an agent propose an edit from the discussion, accept it, and confirm document content changes only through sync.
6. Reject another proposal and confirm document content is unchanged.
