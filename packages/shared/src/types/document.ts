import type { Actor } from "./auth.js";

export interface Workspace {
  workspaceId: string;
  name: string;
  createdAt: string;
  createdByUserId: string;
  ownerId?: string;
  myRole?: ResourceRole;
}

export type ResourceRole = "owner" | "editor" | "commenter" | "viewer";

export type ShareResourceType = "workspace" | "folder" | "document";

export interface ResourceShareGrant {
  resourceType: ShareResourceType;
  resourceId: string;
  userId: string;
  displayName: string;
  role: Exclude<ResourceRole, "owner">;
  grantedAt: string;
  grantedByUserId: string;
  avatarColor?: string;
}

export interface SharedWorkspaceMetadata {
  workspaceId: string;
  name: string;
  ownerId?: string;
  isPersonal: boolean;
  createdAt?: string;
  updatedAt?: string;
  myRole: Exclude<ResourceRole, "owner">;
  sharedAt?: string;
  sharedByUserId?: string;
}

export interface SharedFolderMetadata {
  workspaceId: string;
  workspaceName?: string;
  workspaceOwnerId?: string;
  folderId: string;
  parentFolderId?: string | null;
  name: string;
  createdAt?: string;
  myRole: Exclude<ResourceRole, "owner">;
  sharedAt?: string;
  sharedByUserId?: string;
}

export interface SharedDocumentMetadata {
  workspaceId: string;
  workspaceName?: string;
  workspaceOwnerId?: string;
  documentId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  folderId?: string | null;
  isArchived?: boolean;
  myRole: Exclude<ResourceRole, "owner">;
  sharedAt?: string;
  sharedByUserId?: string;
}

export interface SharedWithMeResponse {
  workspaces: SharedWorkspaceMetadata[];
  folders: SharedFolderMetadata[];
  documents: SharedDocumentMetadata[];
}

export interface DocumentMetadata {
  workspaceId: string;
  documentId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  createdByUserId: string;
  snapshotVersion?: string;
  initialTemplate?: string;
  initialMarkdown?: string;
}

export type LinkSharingMode = "read_only" | "read_edit" | "read_edit_delete";

export interface DocumentLinkSharingPolicy {
  enabled: boolean;
  mode: LinkSharingMode;
  allowTransitiveSharing: boolean;
  updatedAt: string;
  updatedByUserId?: string;
}

/**
 * A comment anchored to a specific text selection inside a document.
 *
 * Anchor fields let both humans and AI agents understand exactly which part
 * of the document the comment refers to, even without rendering the editor.
 *
 * AI agent guidance:
 *   - `quotedText`  — the exact text the author highlighted when creating this comment.
 *                     Read this to understand what the comment is about.
 *   - `anchorText`  — a short surrounding excerpt for additional context (up to ~120 chars).
 *   - `anchorBlockId` — optional Tiptap/ProseMirror node id of the block containing the selection.
 *   - `body`        — the comment text written by the author (human or agent).
 *   - `actor`       — who wrote the comment. Check `actor.actorType` ("human" | "agent").
 *                     For agent comments, `actor.agentName` and `actor.modelName` identify the model.
 *   - `thread`      — ordered list of replies. Each reply has the same shape as a top-level comment
 *                     minus anchor fields (replies inherit the parent anchor).
 */
export interface CommentAnchor {
  /** The exact text the user selected/highlighted when adding this comment. */
  quotedText: string;
  /** Up to ~120 chars of surrounding paragraph text for context. */
  anchorText: string;
  /** ProseMirror/Tiptap node id of the containing block, if available. */
  anchorBlockId?: string;
}

export interface CommentReply {
  replyId: string;
  actor: Actor;
  body: string;
  createdAt: string;
}

export interface Comment {
  commentId: string;
  workspaceId: string;
  documentId: string;
  actor: Actor;
  body: string;
  status: "open" | "resolved";
  createdAt: string;
  resolvedAt?: string;
  resolvedByUserId?: string;
  detachedAt?: string;
  /** Anchor to the exact text selection this comment was created on. */
  anchor?: CommentAnchor;
  /** Threaded replies to this comment. */
  thread: CommentReply[];
}

export interface ProposedEdit {
  proposalId: string;
  workspaceId: string;
  documentId: string;
  actor: Actor;
  markdownPatch: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: string;
  decidedAt?: string;
  decidedByUserId?: string;
}

export interface DocumentSnapshot {
  workspaceId: string;
  documentId: string;
  snapshotVersion: string;
  yjsUpdateBase64: string;
  createdAt: string;
}

export interface ConnectionFragment {
  docId: string;
  blockId: string;
  /** Serialized Y.RelativePosition */
  from: any; 
  /** Serialized Y.RelativePosition */
  to: any;
}

export interface Connection {
  connectionId: string;
  fragments: ConnectionFragment[];
  label?: string;
  color?: string;
  createdBy: string;
  createdAt: string;
}
