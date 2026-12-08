"use client";

import React, { useState, useEffect, useCallback, Suspense } from "react";
import type { LucideIcon } from "lucide-react";
import { Layers, ChevronsUpDown, ChevronsDownUp, File, FolderClosed, LockKeyhole, X, CircleHelp, ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { apiUrl } from "../../document/editor-endpoints.js";
import { authFetch } from "../../../lib/api.js";
import { PERMISSION_LEVELS } from "../../../components/collaborators-table.js";
import { AgentSetupPanel } from "./agent-access-panel.js";
import { WorkspaceRosterTable } from "./workspace-roster-table.js";
import { useInsyncAuth } from "../../../lib/auth-client.js";
import { AccessControlWorkflow } from "../../../components/workflows/index.js";
import { getStoredTheme, toggleTheme } from "../../../lib/theme.js";
import { DashboardTopBar } from "../top-bar.js";

// ── Types ──────────────────────────────────────────────────────────────────

interface TreeNode {
  id: string;
  label: string;
  kind: "workspace" | "folder" | "document";
  children?: TreeNode[] | undefined;
}

// ── Actors ─────────────────────────────────────────────────────────────────

const KIND_ICON: Record<TreeNode["kind"], LucideIcon> = {
  workspace: Layers,
  folder: FolderClosed,
  document: File,
};

// ── Sub-components ─────────────────────────────────────────────────────────

function TreeNodeRow({ node, depth, selectedId, onSelect, expandedIds, onToggle }: {
  node: TreeNode; depth: number; selectedId: string;
  onSelect: (id: string) => void; expandedIds: Set<string>; onToggle: (id: string) => void;
}) {
  const isSelected = selectedId === node.id;
  const isExpanded = expandedIds.has(node.id);
  const hasChildren = (node.children?.length ?? 0) > 0;
  const Icon = KIND_ICON[node.kind];
  return (
    <>
      <div
        className={`aclTreeRow ${isSelected ? "selected" : ""} depth-${depth}`}
        style={{ paddingLeft: 16 + depth * 20 }}
      >
        {hasChildren ? (
          <button type="button" className="aclExpandBtn" aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.label}`} aria-expanded={isExpanded} onClick={() => onToggle(node.id)}>
            <span style={{ transform: isExpanded ? "rotate(90deg)" : "none", display: "inline-block", transition: "transform 0.2s" }}>&#9658;</span>
          </button>
        ) : <span className="aclExpandBtn inert" />}
        <button type="button" className="accessResourceButton" aria-current={isSelected ? "true" : undefined} onClick={() => onSelect(node.id)} title={node.label}>
          <span className={`aclKindIcon aclKindIcon--${node.kind}`} aria-hidden="true"><Icon size={15} strokeWidth={1.9} /></span>
          <span className="aclNodeLabel">{node.label}</span>
          <span className="aclKindTag">{node.kind}</span>
        </button>
      </div>
      {isExpanded && node.children?.map(child => (
        <TreeNodeRow key={child.id} node={child} depth={depth + 1}
          selectedId={selectedId} onSelect={onSelect} expandedIds={expandedIds} onToggle={onToggle} />
      ))}
    </>
  );
}

function findNode(tree: TreeNode, id: string): TreeNode | null {
  if (tree.id === id) return tree;
  for (const child of tree.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function findNodePath(tree: TreeNode, id: string): string[] | null {
  if (tree.id === id) return [tree.id];
  for (const child of tree.children ?? []) {
    const p = findNodePath(child, id);
    if (p) return [tree.id, ...p];
  }
  return null;
}

function collectAllIds(node: TreeNode): string[] {
  return [node.id, ...(node.children ?? []).flatMap(collectAllIds)];
}

function filterTree(node: TreeNode, q: string): TreeNode | null {
  const lq = q.toLowerCase();
  const matchesSelf = node.label.toLowerCase().includes(lq);
  const filteredChildren = (node.children ?? [])
    .map(c => filterTree(c, q))
    .filter((c): c is TreeNode => c !== null);
  if (matchesSelf || filteredChildren.length > 0) {
    return { ...node, children: filteredChildren };
  }
  return null;
}

// ── Permission legend ──────────────────────────────────────────────────────

const LEGEND_LEVELS = [...PERMISSION_LEVELS].reverse();

function PermissionLegend() {
  return (
    <div className="aclLegendBar">
      <div className="aclLegendHeader">
        <span className="aclLegendTitle">Permission levels</span>
        <span className="aclLegendArrow">least access &#8594; most access</span>
      </div>
      <div className="aclLegendTrack">
        {LEGEND_LEVELS.map(p => (
          <div key={p.id} className="aclLegendSegment" style={{ background: p.color }} title={p.label} />
        ))}
      </div>
      <div className="aclLegendLabels">
        {LEGEND_LEVELS.map(p => (
          <div key={p.id} className="aclLegendLabel">
            <div className="aclLegendDot" style={{ background: p.color }} />
            <span className="aclLegendName" style={{ color: p.color }}>{p.label}</span>
            <span className="aclLegendDesc">{p.description}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Main page ──────────────────────────────────────────────────────────────

function AccessControlPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const auth = useInsyncAuth();
  const preselectedDocId = searchParams?.get("documentId") ?? null;
  const preselectedNodeId = searchParams?.get("node") ?? null;
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [selectedId, setSelectedId] = useState(preselectedDocId ?? preselectedNodeId ?? searchParams?.get("workspaceId") ?? "ws");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set(["ws", ...(preselectedDocId ? [preselectedDocId] : []), ...(preselectedNodeId ? [preselectedNodeId] : []), ...(searchParams?.get("workspaceId") ? [searchParams.get("workspaceId")!] : [])]));
  const [workspaces, setWorkspaces] = useState<{ workspaceId: string; name?: string }[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(searchParams?.get("workspaceId") ?? null);
  const [treePage, setTreePage] = useState(0);
  const [treeSearch, setTreeSearch] = useState("");
  const [collaboratorsVersion, setCollaboratorsVersion] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadVersion, setLoadVersion] = useState(0);
  const PAGE_SIZE = 10;

  const buildTree = useCallback((
    workspaceId: string,
    workspaceName: string,
    docs: { documentId: string; title: string; folderId: string | null }[],
    folders: { folderId: string; parentFolderId: string | null; name: string }[]
  ) => {
    function buildFolderNode(folder: { folderId: string; parentFolderId: string | null; name: string }): TreeNode {
      const subfolders = folders
        .filter(f => f.parentFolderId === folder.folderId)
        .map(buildFolderNode);
      const folderDocs: TreeNode[] = docs
        .filter(d => d.folderId === folder.folderId)
        .map(d => ({
          id: d.documentId,
          label: d.title || "Untitled",
          kind: "document" as const,
          children: [],
        }));
      const children = [...subfolders, ...folderDocs];
      return {
        id: folder.folderId,
        label: folder.name,
        kind: "folder" as const,
        children: children.length > 0 ? children : undefined,
      };
    }

    const topLevelFolders = folders
      .filter(f => !f.parentFolderId)
      .map(buildFolderNode);

    const rootDocs: TreeNode[] = docs
      .filter(d => !d.folderId)
      .map(d => ({
        id: d.documentId,
        label: d.title || "Untitled",
        kind: "document" as const,
        children: [],
      }));

    return {
      id: workspaceId,
      label: workspaceName || "Workspace",
      kind: "workspace" as const,
      children: [...topLevelFolders, ...rootDocs],
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setTree(null);
    setTreePage(0);
    setTreeSearch("");
    async function load() {
      const wsRes = await authFetch(apiUrl("/api/workspaces"));
      if (!wsRes.ok) throw new Error("Unable to load workspaces. Please try again.");
      const wsData = ((await wsRes.json()) as { workspaces: { workspaceId: string; name?: string }[] }).workspaces ?? [];

      try {
        const localWsStr = localStorage.getItem("insync_workspaces");
        if (localWsStr) {
          const localWs = JSON.parse(localWsStr) as { workspaceId: string; name?: string }[];
          const seen = new Set(wsData.map(w => w.workspaceId));
          for (const lw of localWs) {
            if (!seen.has(lw.workspaceId)) wsData.push(lw);
          }
        }
      } catch { /* ignore */ }

      if (cancelled) return;
      setWorkspaces(wsData);

      let targetWorkspaceId = activeWorkspaceId;
      if (!targetWorkspaceId && preselectedDocId) {
        try {
          const docRes = await authFetch(apiUrl(`/api/documents/${preselectedDocId}`));
          if (docRes.ok) {
            const docData = await docRes.json();
            targetWorkspaceId = docData.document?.workspaceId;
          }
        } catch {}
      }
      targetWorkspaceId = targetWorkspaceId || wsData[0]?.workspaceId || null;
      if (cancelled || !targetWorkspaceId) return;

      if (!activeWorkspaceId) {
        setActiveWorkspaceId(targetWorkspaceId);
        return;
      }

      const [docsRes, foldersRes] = await Promise.allSettled([
        authFetch(apiUrl(`/api/documents?workspaceId=${targetWorkspaceId}`)),
        authFetch(apiUrl(`/api/workspaces/${targetWorkspaceId}/folders`)),
      ]);

      if (cancelled) return;
      if (docsRes.status !== "fulfilled" || !docsRes.value.ok ||
          foldersRes.status !== "fulfilled" || !foldersRes.value.ok) {
        throw new Error("Unable to load workspace resources. Please try again.");
      }

      const docs: { documentId: string; title: string; folderId: string | null }[] =
        docsRes.status === "fulfilled" && docsRes.value.ok
          ? ((await docsRes.value.json()) as { documents: { documentId: string; title: string; folderId: string | null }[] }).documents ?? []
          : [];

      let folders: { folderId: string; parentFolderId: string | null; name: string }[] = [];
      if (foldersRes.status === "fulfilled" && foldersRes.value?.ok) {
        folders = (await foldersRes.value.json()).folders ?? [];
      }

      if (cancelled) return;
      const wsName = wsData.find(w => w.workspaceId === targetWorkspaceId)?.name || "Workspace";
      const builtTree = buildTree(targetWorkspaceId, wsName, docs, folders);
      setTree(builtTree);

      const requestedId = preselectedDocId ?? searchParams?.get("node");
      const nextSelectedId = requestedId && findNode(builtTree, requestedId) ? requestedId : targetWorkspaceId;
      setSelectedId(nextSelectedId);
      const path = findNodePath(builtTree, nextSelectedId);
      setExpandedIds(new Set(path || [targetWorkspaceId]));
      const rootIndex = builtTree.children?.findIndex(child => child.id === path?.[1]) ?? -1;
      setTreePage(rootIndex < 0 ? 0 : Math.floor(rootIndex / PAGE_SIZE));
    }
    void load().catch(() => {
      if (!cancelled) setLoadError("Access control could not be loaded. Check your connection and try again.");
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [buildTree, activeWorkspaceId, preselectedDocId, loadVersion, searchParams]);

  const [isDark, setIsDark] = useState(() => getStoredTheme() === "dark");

  function handleThemeToggle() {
    setIsDark(toggleTheme() === "dark");
  }

  if (!tree) {
    return (
      <main className="homeShell accessShell">
        <section className="accessLoadState" aria-busy={loading}>
          <LockKeyhole size={28} aria-hidden="true" />
          <h1>Access Control</h1>
          {loading ? <p role="status">Loading your workspace resources…</p> : loadError ? (
            <>
              <p role="alert">{loadError}</p>
              <button type="button" className="accessPrimaryButton" onClick={() => setLoadVersion(v => v + 1)}>Try again</button>
            </>
          ) : <p>No workspaces yet. Create a workspace to start managing access.</p>}
          {!loading && <a href="/dashboard">Back to documents</a>}
        </section>
      </main>
    );
  }

  const selectedNode = findNode(tree, selectedId) ?? tree;
  const SelectedIcon = KIND_ICON[selectedNode.kind];
  const selectedPath = (findNodePath(tree, selectedNode.id) ?? [tree.id])
    .map(id => findNode(tree, id)!).filter(Boolean);

  return (
    <main className="homeShell accessShell">
      {/* Header */}
      <DashboardTopBar
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        currentDisplayName={auth.user?.displayName || auth.user?.email || "User"}
        isDark={isDark}
        onThemeToggle={handleThemeToggle}
        onLogout={() => void auth.logout()}
        onWorkspaceSelect={(workspaceId) => {
          setActiveWorkspaceId(workspaceId);
          window.history.pushState({}, "", `/dashboard/access?workspaceId=${workspaceId}`);
        }}
      />

      <section className="heroBand accessHero">
        <h1>Access Control</h1>
        <p>Manage access for people and AI agents, in one place.</p>
      </section>

      <div className="accessContent">
        <details className="accessPermissionHelp">
          <summary><CircleHelp size={15} aria-hidden="true" /> Permission guide <ChevronDown size={14} aria-hidden="true" /></summary>
          <PermissionLegend />
          <AccessControlWorkflow
            className="accessPermissionWorkflow"
            resourceType={selectedNode.kind}
            resourceLabel={selectedNode.label}
          />
        </details>
        <div className="accessSubPanelsSlot accessSubPanelsSlot--primary accessSubPanelsSlot--top">
          <AgentSetupPanel />
        </div>
        <div className="aclDemo accessLayout">
          {/* Left: hierarchy tree */}
          <div className="aclTree">
            {/* Header: title + expand/collapse all */}
            <div className="aclTreeHeader">
              <span className="aclTreeTitle">Resources</span>
              {(() => {
                const allIds = collectAllIds(tree);
                const isAllExpanded = allIds.every(id => expandedIds.has(id));
                return (
                  <button
                    type="button"
                    title={isAllExpanded ? "Collapse all" : "Expand all"}
                    className="aclPageBtn"
                    onClick={() => setExpandedIds(
                      isAllExpanded ? new Set([tree.id]) : new Set(allIds)
                    )}
                  >
                    {isAllExpanded ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />}
                  </button>
                );
              })()}
            </div>

            {/* Search bar */}
            <div className="accessResourceSearch">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                aria-label="Find a resource"
                placeholder="Find a resource…"
                value={treeSearch}
                onChange={e => { setTreeSearch(e.target.value); setTreePage(0); }}
              />
              {treeSearch && (
                <button type="button" aria-label="Clear resource search" onClick={() => { setTreeSearch(""); setTreePage(0); }}>
                  <X size={13} />
                </button>
              )}
            </div>

            <div className="aclTreeBody">
              {(() => {
                const displayTree = treeSearch.trim() ? filterTree(tree, treeSearch.trim()) : tree;
                if (!displayTree) return <p className="accessNoResults" role="status">No resources match “{treeSearch}”.</p>;
                const allChildren = displayTree.children ?? [];
                const pagedChildren = allChildren.slice(treePage * PAGE_SIZE, (treePage + 1) * PAGE_SIZE);
                const pagedTree = { ...displayTree, children: pagedChildren };

                // When searching, auto-expand all matched nodes
                const searchExpandedIds = treeSearch
                  ? new Set(collectAllIds(displayTree))
                  : expandedIds;

                return (
                  <>
                    <TreeNodeRow
                      node={pagedTree}
                      depth={0}
                      selectedId={selectedId}
                      onSelect={id => { setSelectedId(id); }}
                      expandedIds={treeSearch ? searchExpandedIds : expandedIds}
                      onToggle={id => setExpandedIds(prev => {
                        const next = new Set(prev);
                        next.has(id) ? next.delete(id) : next.add(id);
                        return next;
                      })}
                    />
                    {allChildren.length > PAGE_SIZE && (
                      <div className="aclPagination" style={{ marginTop: 8 }}>
                        <button className="aclPageBtn" disabled={treePage === 0} onClick={() => setTreePage(p => p - 1)}>
                          <ChevronLeft size={14} />
                        </button>
                        <span className="aclPageInfo">
                          {treePage * PAGE_SIZE + 1}–{Math.min((treePage + 1) * PAGE_SIZE, allChildren.length)} of {allChildren.length}
                        </span>
                        <button className="aclPageBtn" disabled={(treePage + 1) * PAGE_SIZE >= allChildren.length} onClick={() => setTreePage(p => p + 1)}>
                          <ChevronRight size={14} />
                        </button>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>

          <section className="aclDetail" aria-labelledby="access-resource-title">
            <nav className="accessBreadcrumb" aria-label="Resource breadcrumb">
              {selectedPath.map((node, index) => (
                <React.Fragment key={node.id}>
                  {index > 0 && <ChevronRight size={12} aria-hidden="true" />}
                  {node.id === selectedNode.id ? <span aria-current="page">{node.label}</span> : (
                    <button type="button" onClick={() => { setSelectedId(node.id); }}>{node.label}</button>
                  )}
                </React.Fragment>
              ))}
            </nav>
            <div className="aclDetailHeader">
              <div className="accessResourceHeading">
                <span className={`aclDetailKindIcon aclDetailKindIcon--${selectedNode.kind}`} aria-hidden="true"><SelectedIcon size={22} strokeWidth={1.9} /></span>
                <div>
                  <span className="aclKindTag">{selectedNode.kind}</span>
                  <h2 id="access-resource-title">{selectedNode.label}</h2>
                </div>
              </div>
            </div>

            <div className="accessCollaborators">
              <WorkspaceRosterTable
                workspaceId={tree.id}
                selectedNode={{ kind: selectedNode.kind, id: selectedNode.id, label: selectedNode.label }}
                version={collaboratorsVersion}
                onMutated={() => setCollaboratorsVersion(v => v + 1)}
              />
            </div>

          </section>
        </div>
      </div>
    </main>
  );
}

export default function AccessControlPage() {
  return (
    <Suspense fallback={<div style={{ padding: "20px" }}>Loading access control...</div>}>
      <AccessControlPageInner />
    </Suspense>
  );
}
