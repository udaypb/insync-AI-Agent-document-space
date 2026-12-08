export type ActorType = "human" | "agent";

export type DocumentRole = "owner" | "editor" | "commenter" | "viewer";

export type McpScope =
  | "documents:list"
  | "documents:request_access"
  | "documents:read"
  | "documents:comment"
  | "documents:propose_edit"
  | "documents:write";

export interface HumanActor {
  actorType: "human";
  userId: string;
  displayName: string;
  email?: string;
}

export interface CurrentUser {
  userId: string;
  email: string;
  displayName: string;
  provider: "auth0" | "workos" | "clerk" | "dev" | string;
  providerSubject: string;
  issuer: string;
  emailVerified: boolean;
  avatarUrl?: string;
}

export interface AgentActor {
  actorType: "agent";
  agentId: string;
  agentName: string;
  modelName?: string;
  humanOwnerUserId?: string;
  /** Immutable audit provenance; null when the integration has no such identity. */
  connectionId?: string | null;
  connectionCreatedAt?: string | null;
  agentProfileId?: string | null;
  personaName?: string | null;
  integrationType?: "connector" | "quick_link" | "legacy";
}

export type Actor = HumanActor | AgentActor;

export interface DocumentAclEntry {
  workspaceId: string;
  documentId: string;
  subjectId: string;
  subjectType: "user" | "group" | "agent";
  role: DocumentRole;
  createdAt: string;
}

export interface McpToken {
  tokenId: string;
  workspaceId: string;
  humanOwnerUserId: string;
  agentId: string;
  agentName: string;
  scopes: McpScope[];
  createdAt: string;
  revokedAt?: string;
}

export interface AgentConnection {
  connectionId: string;
  workspaceId: string;
  ownerUserId: string;
  provider: string;
  externalSubject: string;
  agentId: string;
  agentName: string;
  modelName?: string;
  scopes: McpScope[];
  status: "active" | "revoked";
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
}

export type AgentIdentityStatus = "offline" | "online";

export interface AgentIdentity {
  identityId: string;
  workspaceId: string;
  documentId: string;
  creatorUserId: string;
  agentName: string;
  status: AgentIdentityStatus;
  allowedScopes: McpScope[];
  boundTokenId?: string; // Set when an external agent claims this identity via Device Code
  createdAt: string;
  updatedAt: string;
}
