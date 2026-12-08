import type { ShareNodeType } from "../../lib/share-endpoints.js";

type Folder = { folderId: string; parentFolderId: string | null };

export function artifactScopes(nodeType: ShareNodeType, nodeId: string, workspaceId: string, folderId: string | null, folders: Folder[]): Set<string> {
  const scopes = new Set([`${nodeType}:${nodeId}`, `workspace:${workspaceId}`]);
  let current = nodeType === "folder" ? folders.find(f => f.folderId === nodeId)?.parentFolderId : folderId;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current)) throw new Error("Folder ancestry unavailable");
    seen.add(current);
    scopes.add(`folder:${current}`);
    const folder = folders.find(f => f.folderId === current);
    if (!folder) throw new Error("Folder ancestry unavailable");
    current = folder.parentFolderId;
  }
  if (nodeType === "folder" && !folders.some(f => f.folderId === nodeId)) throw new Error("Folder ancestry unavailable");
  return scopes;
}
