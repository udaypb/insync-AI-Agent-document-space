import type { Actor } from "./auth.js";

export type AuditEventType =
  | "document.created"
  | "comment.created"
  | "proposed_edit.created"
  | "proposed_edit.accepted"
  | "proposed_edit.rejected"
  | "mcp.direct_write"
  | "token.created"
  | "token.revoked"
  | "permission.changed";

export interface AuditEvent {
  eventId: string;
  workspaceId: string;
  documentId?: string;
  actor: Actor;
  eventType: AuditEventType;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
