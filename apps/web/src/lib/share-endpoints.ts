export type ShareNodeType = "workspace" | "folder" | "document";

/** Single source of truth for the human-collaborator REST paths — documents use a
 * dedicated collaborators resource, workspaces/folders use a generic shares resource. */
export function humanShareEndpoint(nodeType: ShareNodeType, nodeId: string, userId?: string): string {
  if (nodeType === "document") {
    return `/api/documents/${nodeId}/collaborators${userId ? `/${encodeURIComponent(userId)}` : ""}`;
  }
  return `/api/${nodeType}s/${nodeId}/shares${userId ? `/${encodeURIComponent(userId)}` : ""}`;
}
