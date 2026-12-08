import { apiUrl } from "../../document/editor-endpoints.js";
import { authFetch } from "../../../lib/api.js";

export interface ConnectorConnection {
  connectionId: string;
  clientId: string;
  workspaceId: string;
  agentName: string;
  provider?: string;
  modelName?: string;
  status: "active" | "revoked";
  createdAt: string;
  revokedAt?: string;
  agentProfiles?: AgentProfile[];
}

export interface AgentProfile {
  agentProfileId: string;
  connectionId: string;
  workspaceId: string;
  humanOwnerUserId: string;
  displayName: string;
  description?: string;
  provider?: string;
  modelName?: string;
  status: "active" | "revoked";
  isDefault?: boolean;
  createdAt: string;
  updatedAt?: string;
  revokedAt?: string;
}

export interface SessionPairing {
  pairingId: string;
  connectionId: string;
  status: "pending" | "approved" | "expired" | "denied";
  createdAt: string;
  expiresAt: string;
  agentProfileId?: string;
}

export async function listPendingSessionPairings(): Promise<SessionPairing[]> {
  const response = await connectorRequest<{ pairings?: SessionPairing[] }>(
    "/api/connector/v1/session-pairings?status=pending",
    undefined,
    { pairings: [] },
  );
  return (response.pairings ?? []).filter((pairing) => pairing.status === "pending");
}

export async function approveSessionPairing(pairingId: string, code: string, agentProfileId: string): Promise<void> {
  await connectorRequest(`/api/connector/v1/session-pairings/${encodeURIComponent(pairingId)}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, agentProfileId }),
  });
}

export interface CreateGrantPayload {
  connectionId: string;
  agentProfileId: string;
  nodeType: "workspace" | "folder" | "document";
  nodeId: string;
  capability: "read" | "comment" | "propose_edit" | "edit";
  expiresInSeconds?: number;
  confirmationLabel?: string;
}

export async function listConnections(): Promise<ConnectorConnection[]> {
  const response = await connectorRequest<{ connections?: ConnectorConnection[] }>(
    "/api/connector/v1/connections",
    undefined,
    { connections: [] }
  );
  return (response.connections ?? []).filter((c) => c.status === "active");
}

export async function revokeConnection(connectionId: string): Promise<void> {
  await connectorRequest(`/api/connector/v1/connections/${encodeURIComponent(connectionId)}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export async function listAgentProfiles(connectionId?: string): Promise<AgentProfile[]> {
  const query = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : "";
  const response = await connectorRequest<{ agentProfiles?: AgentProfile[] }>(
    `/api/connector/v1/profiles${query}`,
    undefined,
    { agentProfiles: [] }
  );
  return response.agentProfiles ?? [];
}

export async function createAgentProfile(input: {
  connectionId: string;
  displayName: string;
  description?: string;
}): Promise<AgentProfile> {
  const response = await connectorRequest<{ agentProfile: AgentProfile }>("/api/connector/v1/profiles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return response.agentProfile;
}

export async function updateAgentProfile(agentProfileId: string, input: {
  displayName?: string;
  description?: string;
  isDefault?: boolean;
}): Promise<AgentProfile> {
  const response = await connectorRequest<{ agentProfile: AgentProfile }>(
    `/api/connector/v1/profiles/${encodeURIComponent(agentProfileId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  return response.agentProfile;
}

export async function revokeAgentProfile(agentProfileId: string): Promise<void> {
  await connectorRequest(`/api/connector/v1/profiles/${encodeURIComponent(agentProfileId)}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

function confirmDirectEdit(required: boolean, label: string): { confirmDirectEdit?: true } {
  if (!required) return {};
  if (!window.confirm(`Allow ${label} to make direct edits? Edits apply immediately and appear in the audit log.`)) throw new Error("Direct edit access cancelled.");
  return { confirmDirectEdit: true };
}

export async function createGrant(payload: CreateGrantPayload): Promise<void> {
  const { confirmationLabel, ...requestPayload } = payload;
  await connectorRequest("/api/connector/v1/grants", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...requestPayload, ...confirmDirectEdit(payload.capability === "edit", confirmationLabel ?? `persona ${payload.agentProfileId} on ${payload.nodeType} ${payload.nodeId}`) }),
  });
}

export async function updateGrant(grantId: string, payload: { capability: CreateGrantPayload["capability"]; expiresInSeconds?: number; confirmationLabel?: string }): Promise<void> {
  const { confirmationLabel, ...requestPayload } = payload;
  await connectorRequest(`/api/connector/v1/grants/${encodeURIComponent(grantId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...requestPayload, ...confirmDirectEdit(payload.capability === "edit", confirmationLabel ?? `the persona and resource in grant ${grantId}`) }),
  });
}

export interface ConnectorIdentity {
  provider: string;
  agentId: string;
  agentName: string;
  modelName?: string;
}

export interface ConnectorAccessRequest {
  requestId: string;
  connectionId: string;
  connection: ConnectorIdentity;
  agentProfile?: AgentProfile;
  agentProfileId?: string;
  documentId: string;
  documentTitle: string;
  requestedScopes: string[];
  status: "pending" | "approved" | "denied";
  createdAt: string;
  requestedExpiresAt?: string;
  decidedAt?: string;
}

export interface ConnectorGrant {
  grantId: string;
  connectionId: string;
  connection: ConnectorIdentity;
  agentProfile?: AgentProfile;
  agentProfileId?: string;
  workspaceId?: string;
  nodeType?: "workspace" | "folder" | "document";
  nodeId?: string;
  capability?: "read" | "comment" | "propose_edit" | "edit";
  documentId?: string;
  documentTitle?: string;
  scopes?: string[];
  status: "active" | "revoked" | "expired";
  createdAt: string;
  updatedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}

async function connectorRequest<T>(path: string, init?: RequestInit, notFoundValue?: T): Promise<T> {
  const response = await authFetch(apiUrl(path), init);
  if (response.status === 404 && notFoundValue !== undefined) return notFoundValue;
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(payload?.message || payload?.error || `Request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}

export async function listPendingAccessRequests(): Promise<ConnectorAccessRequest[]> {
  const response = await connectorRequest<{ accessRequests?: ConnectorAccessRequest[] }>(
    "/api/connector/v1/access-requests?status=pending",
    undefined,
    { accessRequests: [] }
  );
  return (response.accessRequests ?? []).filter((request) => request.status === "pending");
}

export async function approveAccessRequest(
  request: ConnectorAccessRequest,
  scopes: string[] = request.requestedScopes,
): Promise<void> {
  await connectorRequest(`/api/connector/v1/access-requests/${encodeURIComponent(request.requestId)}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      scopes,
      ...confirmDirectEdit(scopes.includes("documents:write"), `${request.agentProfile?.displayName ?? request.connection.agentName} on “${request.documentTitle}” (${request.documentId})`),
      ...(request.requestedExpiresAt ? { expiresAt: request.requestedExpiresAt } : {}),
    }),
  });
}

export async function denyAccessRequest(requestId: string): Promise<void> {
  await connectorRequest(`/api/connector/v1/access-requests/${encodeURIComponent(requestId)}/deny`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export async function listActiveGrants(): Promise<ConnectorGrant[]> {
  const response = await connectorRequest<{ grants?: ConnectorGrant[] }>(
    "/api/connector/v1/grants",
    undefined,
    { grants: [] }
  );
  const now = Date.now();
  return (response.grants ?? []).filter((grant) =>
    grant.status === "active" && new Date(grant.expiresAt ?? 0).getTime() > now
  );
}

export async function revokeGrant(grantId: string): Promise<void> {
  await connectorRequest(`/api/connector/v1/grants/${encodeURIComponent(grantId)}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export function formatConnectorExpiry(expiresAt?: string): string {
  if (!expiresAt) return "Expiry unavailable";
  const value = new Date(expiresAt);
  if (Number.isNaN(value.getTime())) return expiresAt;
  return value.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

export function scopeLabel(scope: string): string {
  const leaf = scope.includes(":") ? scope.slice(scope.lastIndexOf(":") + 1) : scope;
  return leaf.replaceAll("_", " ");
}
