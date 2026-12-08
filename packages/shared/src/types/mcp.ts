import type { McpScope } from "./auth.js";
import type { AuditEvent } from "./audit.js";
import type { AgentActor } from "./auth.js";
import type { Comment, ProposedEdit } from "./document.js";

export interface McpToolContext {
  tokenId: string;
  workspaceId: string;
  agentId: string;
  agentName: string;
  modelName?: string;
  humanOwnerUserId?: string;
  scopes: McpScope[];
}

export interface ReadMarkdownResult {
  workspaceId: string;
  documentId: string;
  actor: AgentActor;
  markdown: string;
  snapshotVersion?: string;
}

export interface McpCommentResult {
  workspaceId: string;
  documentId: string;
  status: "created";
  comment: Comment;
  auditEvent: AuditEvent;
}

export interface McpProposeMarkdownPatchResult {
  workspaceId: string;
  documentId: string;
  status: "pending_human_review";
  proposal: ProposedEdit;
  auditEvent: AuditEvent;
}

export interface McpApplyMarkdownResult {
  workspaceId: string;
  documentId: string;
  status: "not_applied";
  reason: "crdt_write_gateway_required";
  requiredPath: "canonical_crdt_update";
  auditEvent: AuditEvent;
}
