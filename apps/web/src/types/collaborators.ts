/**
 * Shared collaborator types used by CollaboratorsTable, ShareModal,
 * and any page that deals with human + agent access.
 */

export type HumanCollaborator = {
  type: "human";
  id: string;
  displayName: string;
  email?: string | undefined;
  role: "owner" | "editor" | "commenter" | "viewer";
  addedAt: string;
  avatarColor?: string | undefined;
  nodeType: "workspace" | "folder" | "document";
  nodeId: string;
  nodeLabel?: string | undefined;
};

export type AgentCollaborator = {
  type: "agent";
  id: string;           // connectionId or sessionId
  agentName: string;
  provider: string;
  capability: "read" | "comment" | "propose_edit" | "edit";
  grantId: string;
  nodeType: "workspace" | "folder" | "document";
  nodeId: string;
  nodeLabel?: string | undefined;
  expiresAt?: string | undefined;
  approvedByUserId: string;
  addedAt: string;      // grant createdAt / session connectedAt — unified sort key
  /** Backend-supplied: "oauth" for connector grants, "quick_link" for MCP quick-link sessions */
  accessType?: "oauth" | "quick_link";
};

export type Collaborator = HumanCollaborator | AgentCollaborator;
