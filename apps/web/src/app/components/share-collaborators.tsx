"use client";

import { useEffect, useState } from "react";
import { authFetch } from "../../lib/api.js";
import { apiUrl } from "../document/editor-endpoints.js";
import { WorkspaceRosterTable } from "../dashboard/access/workspace-roster-table.js";
import type { Collaborator } from "../../types/collaborators.js";
import type { ShareNodeType } from "../../lib/share-endpoints.js";
export { artifactScopes } from "./collaborator-access.js";

/** Resolve resource context; rendering and access decisions belong to the shared roster. */
export function ShareCollaborators({ nodeType, nodeId, nodeLabel, workspaceId: suppliedWorkspaceId, version, onWorkspaceResolved, myRole = "viewer", onMutated }: {
  nodeType: ShareNodeType; nodeId: string; nodeLabel?: string; workspaceId?: string | undefined;
  collaborators?: Collaborator[] | undefined; version: number;
  onWorkspaceResolved: (workspaceId: string) => void;
  myRole?: string;
  onMutated?: () => void;
}) {
  const [resolved, setResolved] = useState<{ nodeId: string; workspaceId: string } | null>(null);
  const workspaceId = nodeType === "workspace" ? nodeId : suppliedWorkspaceId || (resolved?.nodeId === nodeId ? resolved.workspaceId : undefined);
  useEffect(() => {
    if (workspaceId) { onWorkspaceResolved(workspaceId); return; }
    if (nodeType !== "document") return;
    let cancelled = false;
    void authFetch(apiUrl(`/api/documents/${encodeURIComponent(nodeId)}`)).then(async response => {
      if (!response.ok) return;
      const data = await response.json();
      if (!cancelled && data.document?.workspaceId) setResolved({ nodeId, workspaceId: data.document.workspaceId });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [workspaceId, nodeType, nodeId, onWorkspaceResolved]);
  if (!workspaceId) return <p className="smCardNote" role="status">Some access details could not be loaded. Check Access Control.</p>;
  return <WorkspaceRosterTable workspaceId={workspaceId} selectedNode={{ kind: nodeType, id: nodeId, label: nodeLabel ?? nodeId }} version={version} compact canManage={myRole === "owner"} onMutated={onMutated ?? (() => {})} />;
}
