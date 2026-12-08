export type CommentStatus = "pending" | "saved" | "failed";

export type ReplyItem = {
  id: string;
  parentCommentId: string;
  name: string;
  time: string;
  body: string;
  type: "human" | "agent";
  status?: "pending" | "saved" | "failed";
};

export type CommentTarget = 
  | { type: "document" }
  | { type: "database-cell"; dbId: string; rowId: string; colId: string };

export type DraftComment = {
  id: string;
  from: number;
  to: number;
  selectedText: string;
  anchorOccurrenceIndex?: number;
  target?: CommentTarget;
};

export type CommentPayload = {
  commentId: string;
  workspaceId: string;
  documentId: string;
  body: string;
  actor: { actorType: "human"; userId: string; displayName?: string };
  status: "open";
  createdAt: string;
  thread: unknown[];
  reactions?: Record<string, string[]>;
  selectedText?: string;
  anchor?: Record<string, unknown>;
  target?: CommentTarget;
};

export type CommentItem = {
  id: string;
  from: number;
  to: number;
  type: "human" | "agent";
  name: string;
  time: string;
  action: string;
  canDelete: boolean;
  status?: CommentStatus;
  error?: string;
  createdAt: string;
  payload?: CommentPayload;
  replies?: ReplyItem[];
  reactions?: Record<string, string[]>;
  selectedText?: string;
  target?: CommentTarget;
};
