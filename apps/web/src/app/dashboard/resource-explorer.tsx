"use client";

import {
  Archive,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  Pencil,
  RotateCcw,
  Share2,
  Star,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ShareModal } from "./resource-share-modal.js";

import { Button, Input, Modal } from "../../components/ui/index.js";
import { authFetch } from "../../lib/api.js";
import { apiUrl } from "../document/editor-endpoints.js";
import { descendantFolderIds, orderedFolders } from "./resource-tree.js";

export type ExplorerDocument = {
  documentId: string;
  workspaceId: string;
  title: string;
  updatedAt?: string;
  createdAt?: string;
  isArchived?: boolean;
  folderId?: string | null;
  myRole?: string;
};

export type ExplorerFolder = {
  folderId: string;
  workspaceId: string;
  parentFolderId?: string | null;
  name: string;
  myRole?: string;
};

export type ExplorerWorkspace = {
  workspaceId: string;
  name: string;
  myRole?: string;
  isShared?: boolean;
};

type ResourceTarget =
  | { kind: "document"; id: string; name: string; workspaceId: string; folderId: string | null }
  | { kind: "folder"; id: string; name: string; workspaceId: string; folderId: string | null };

type ResourceExplorerProps = {
  activeWorkspaceId: string;
  documents: ExplorerDocument[];
  folders: ExplorerFolder[];
  workspaces: ExplorerWorkspace[];
  isLoading: boolean;
  searchQuery: string;
  showArchived: boolean;
  scope?: "everything" | "documents" | "folders" | "starred";
  sortBy?: "updated" | "name";
  sortOrder: "asc" | "desc";
  viewMode?: "list" | "grid";
  onViewModeChange?: (view: "list" | "grid") => void;
  initialExpandedFolderId?: string | null;
  starredDocumentIds: Set<string>;
  onMove: (target: ResourceTarget, workspaceId: string, folderId: string | null) => Promise<void>;
  onRename: (target: ResourceTarget, name: string) => Promise<void>;
  onDelete: (target: ResourceTarget) => Promise<void>;
  onArchive: (documentId: string, archived: boolean) => Promise<void>;
  onToggleStar: (documentId: string) => void;
  onCreateDocument: () => void;
};

function formatRelativeDate(value?: string): string {
  if (!value) return "Unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function ResourceExplorer({
  activeWorkspaceId,
  documents,
  folders,
  workspaces,
  isLoading,
  searchQuery,
  showArchived,
  scope = "everything",
  sortBy = "updated",
  sortOrder,
  viewMode = "list",
  onViewModeChange,
  initialExpandedFolderId,
  starredDocumentIds,
  onMove,
  onRename,
  onDelete,
  onArchive,
  onToggleStar,
  onCreateDocument,
}: ResourceExplorerProps) {
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const expandFolderPath = (folderId: string) => {
    const path = new Set<string>();
    let current = folders.find(folder => folder.folderId === folderId);
    while (current && !path.has(current.folderId)) {
      path.add(current.folderId);
      current = folders.find(folder => folder.folderId === current?.parentFolderId);
    }
    setExpandedFolders(previous => new Set([...previous, ...path]));
  };
  const [shareTarget, setShareTarget] = useState<{
    nodeType: "document" | "folder" | "workspace";
    nodeId: string;
    nodeLabel: string;
    shareUrl: string;
    workspaceId: string;
    myRole: string;
  } | null>(null);

  // Drag-and-drop state
  const [dragDocId, setDragDocId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | "root" | null>(null);
  const expandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [moveTarget, setMoveTarget] = useState<ResourceTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ResourceTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<ResourceTarget | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [destinationWorkspaceId, setDestinationWorkspaceId] = useState(activeWorkspaceId);
  const [destinationFolderId, setDestinationFolderId] = useState<string | null>(null);
  const [destinationFolders, setDestinationFolders] = useState<ExplorerFolder[]>(folders);
  const [isLoadingDestinations, setIsLoadingDestinations] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const activeWorkspace = workspaces.find(workspace => workspace.workspaceId === activeWorkspaceId);
  const ownsWorkspace = Boolean(activeWorkspace && (activeWorkspace.myRole === "owner" || (!activeWorkspace.myRole && !activeWorkspace.isShared)));

  const query = searchQuery.trim().toLowerCase();
  const visibleDocuments = useMemo(() => documents
    .filter(document => showArchived ? document.isArchived : !document.isArchived)
    .filter(document => !query || document.title.toLowerCase().includes(query))
    .filter(document => scope !== "folders")
    .filter(document => scope !== "starred" || starredDocumentIds.has(document.documentId))
    .sort((a, b) => {
      if (sortBy === "name") {
        const comparison = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        return sortOrder === "asc" ? comparison : -comparison;
      }
      const aTime = new Date(a.updatedAt ?? a.createdAt ?? 0).getTime();
      const bTime = new Date(b.updatedAt ?? b.createdAt ?? 0).getTime();
      return sortOrder === "desc" ? bTime - aTime : aTime - bTime;
    }), [documents, query, scope, showArchived, sortBy, sortOrder, starredDocumentIds]);

  const visibleFolders = useMemo(() => showArchived || scope === "documents" || scope === "starred"
    ? []
    : [...folders].sort((a, b) => {
      const comparison = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      return sortOrder === "asc" ? comparison : -comparison;
    }), [folders, scope, showArchived, sortOrder]);

  const matchingFolderIds = useMemo(() => {
    if (!query) return new Set(visibleFolders.map(folder => folder.folderId));
    const matches = new Set(
      visibleFolders.filter(folder => folder.name.toLowerCase().includes(query)).map(folder => folder.folderId)
    );
    visibleDocuments.forEach(document => {
      if (document.folderId) matches.add(document.folderId);
    });
    let changed = true;
    while (changed) {
      changed = false;
      visibleFolders.forEach(folder => {
        if (matches.has(folder.folderId) && folder.parentFolderId && !matches.has(folder.parentFolderId)) {
          matches.add(folder.parentFolderId);
          changed = true;
        }
      });
    }
    return matches;
  }, [query, visibleDocuments, visibleFolders]);

  useEffect(() => {
    if (!query) return;
    setExpandedFolders(new Set(matchingFolderIds));
  }, [matchingFolderIds, query]);

  useEffect(() => {
    if (!initialExpandedFolderId || !folders.some(folder => folder.folderId === initialExpandedFolderId)) return;
    expandFolderPath(initialExpandedFolderId);
  }, [folders, initialExpandedFolderId]);

  useEffect(() => {
    if (!moveTarget) return;
    setDestinationWorkspaceId(moveTarget.workspaceId);
    setDestinationFolderId(moveTarget.folderId);
    setActionError("");
  }, [moveTarget]);

  useEffect(() => {
    if (!moveTarget) return;
    if (destinationWorkspaceId === activeWorkspaceId) {
      setDestinationFolders(folders);
      return;
    }
    const controller = new AbortController();
    setIsLoadingDestinations(true);
    authFetch(apiUrl(`/api/workspaces/${destinationWorkspaceId}/folders`), { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error("Unable to load destination folders");
        const data = await response.json() as { folders?: ExplorerFolder[] };
        setDestinationFolders(data.folders ?? []);
      })
      .catch(error => {
        if (error?.name !== "AbortError") setActionError("Unable to load destination folders.");
      })
      .finally(() => setIsLoadingDestinations(false));
    return () => controller.abort();
  }, [activeWorkspaceId, destinationWorkspaceId, folders, moveTarget]);

  const excludedDestinationIds = moveTarget?.kind === "folder" && moveTarget.workspaceId === destinationWorkspaceId
    ? descendantFolderIds(moveTarget.id, folders)
    : new Set<string>();
  const destinationOptions = orderedFolders(
    destinationFolders.filter(folder => !excludedDestinationIds.has(folder.folderId))
  );
  const writableWorkspaces = workspaces.filter(workspace =>
    workspace.myRole ? workspace.myRole === "owner" || workspace.myRole === "editor" : !workspace.isShared
  );

  const folderName = (folderId: string | null) =>
    folderId ? folders.find(folder => folder.folderId === folderId)?.name ?? "Folder" : "Workspace root";

  const beginRename = (target: ResourceTarget) => {
    setRenameTarget(target);
    setRenameValue(target.name);
    setActionError("");
  };

  const saveRename = async () => {
    const name = renameValue.trim();
    if (!renameTarget || !name || name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setIsSaving(true);
    setActionError("");
    try {
      await onRename(renameTarget, name);
      setRenameTarget(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Rename failed.");
    } finally {
      setIsSaving(false);
    }
  };

  const saveMove = async () => {
    if (!moveTarget) return;
    setIsSaving(true);
    setActionError("");
    try {
      await onMove(moveTarget, destinationWorkspaceId, destinationFolderId);
      setMoveTarget(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Move failed.");
    } finally {
      setIsSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setIsSaving(true);
    setActionError("");
    try {
      await onDelete(deleteTarget);
      setDeleteTarget(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Delete failed.");
    } finally {
      setIsSaving(false);
    }
  };

  // ── Drag helpers ──────────────────────────────────────────────────────────

  const handleDragStart = (e: React.DragEvent, doc: ExplorerDocument) => {
    setDragDocId(doc.documentId);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", doc.documentId);
  };

  const handleDragEnd = () => {
    setDragDocId(null);
    setDragOverId(null);
    if (expandTimerRef.current) clearTimeout(expandTimerRef.current);
  };

  const handleFolderDragOver = (e: React.DragEvent, folderId: string) => {
    if (!dragDocId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverId !== folderId) {
      setDragOverId(folderId);
      if (expandTimerRef.current) clearTimeout(expandTimerRef.current);
      expandTimerRef.current = setTimeout(() => {
        setExpandedFolders(cur => new Set(cur).add(folderId));
      }, 600);
    }
  };

  const handleRootDragOver = (e: React.DragEvent) => {
    if (!dragDocId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverId !== "root") {
      setDragOverId("root");
      if (expandTimerRef.current) clearTimeout(expandTimerRef.current);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    // Only clear when leaving the drop target element itself, not a child
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setDragOverId(null);
    if (expandTimerRef.current) clearTimeout(expandTimerRef.current);
  };

  const handleDropOnFolder = (e: React.DragEvent, folderId: string) => {
    e.preventDefault();
    const docId = dragDocId ?? e.dataTransfer.getData("text/plain");
    if (!docId) { handleDragEnd(); return; }
    const doc = documents.find(d => d.documentId === docId);
    if (!doc || doc.folderId === folderId) { handleDragEnd(); return; }
    const target: ResourceTarget = { kind: "document", id: docId, name: doc.title, workspaceId: doc.workspaceId, folderId: doc.folderId ?? null };
    void onMove(target, activeWorkspaceId, folderId);
    handleDragEnd();
  };

  const handleDropOnRoot = (e: React.DragEvent) => {
    e.preventDefault();
    const docId = dragDocId ?? e.dataTransfer.getData("text/plain");
    if (!docId) { handleDragEnd(); return; }
    const doc = documents.find(d => d.documentId === docId);
    if (!doc || doc.folderId === null) { handleDragEnd(); return; }
    const target: ResourceTarget = { kind: "document", id: docId, name: doc.title, workspaceId: doc.workspaceId, folderId: doc.folderId ?? null };
    void onMove(target, activeWorkspaceId, null);
    handleDragEnd();
  };

  // ── Renderers ─────────────────────────────────────────────────────────────

  const renderDocument = (document: ExplorerDocument, depth: number) => {
    const canManage = document.myRole ? document.myRole === "owner" : ownsWorkspace;
    const target: ResourceTarget = {
      kind: "document",
      id: document.documentId,
      name: document.title,
      workspaceId: document.workspaceId,
      folderId: document.folderId ?? null,
    };
    return (
      <div
        className={`resourceRow${dragDocId === document.documentId ? " dragging" : ""}`}
        role="row"
        key={document.documentId}
        draggable={canManage}
        onDragStart={e => handleDragStart(e, document)}
        onDragEnd={handleDragEnd}
      >
        <div className="resourceNameCell" role="cell" style={{ paddingLeft: 12 + depth * 22 }}>
          <FileText size={17} className="fileIcon" />
          <a href={`/document?id=${document.documentId}`} className="resourceNameLink">{document.title}</a>
        </div>
        <div className="resourceTypeCell" role="cell">Document</div>
        <div className="resourceLocationCell" role="cell">{folderName(document.folderId ?? null)}</div>
        <div className="resourceUpdatedCell" role="cell">{formatRelativeDate(document.updatedAt ?? document.createdAt)}</div>
        <div className="resourceActions" role="cell">
          <button type="button" className={starredDocumentIds.has(document.documentId) ? "favoriteAction active" : "favoriteAction"} title={starredDocumentIds.has(document.documentId) ? "Remove from favorites" : "Add to favorites"} aria-label={starredDocumentIds.has(document.documentId) ? "Remove from favorites" : "Add to favorites"} onClick={() => onToggleStar(document.documentId)}>
            <Star size={16} fill={starredDocumentIds.has(document.documentId) ? "currentColor" : "none"} />
          </button>
          {canManage && <button type="button" title="Share" aria-label="Share document" onClick={() => setShareTarget({ workspaceId: document.workspaceId, nodeType: "document", nodeId: document.documentId, nodeLabel: document.title || "Untitled", shareUrl: `${window.location.origin}/document?id=${document.documentId}`, myRole: document.myRole ?? (ownsWorkspace ? "owner" : "viewer") })}>
            <Share2 size={16} />
          </button>}
          {canManage && <button type="button" title="Rename" aria-label="Rename document" onClick={() => beginRename(target)}><Pencil size={16} /></button>}
          {canManage && <button type="button" title="Move" aria-label="Move document" onClick={() => setMoveTarget(target)}><FolderInput size={16} /></button>}
          {canManage && <button type="button" title={document.isArchived ? "Restore" : "Archive"} aria-label={document.isArchived ? "Restore document" : "Archive document"} onClick={() => void onArchive(document.documentId, !document.isArchived)}>
            {document.isArchived ? <RotateCcw size={16} /> : <Archive size={16} />}
          </button>}
          {canManage && <button type="button" className="danger" title="Delete" aria-label="Delete document" onClick={() => setDeleteTarget(target)}><Trash2 size={16} /></button>}
        </div>
      </div>
    );
  };

  const renderFolder = (folder: ExplorerFolder, depth: number): React.ReactNode => {
    const canManage = folder.myRole ? folder.myRole === "owner" : ownsWorkspace;
    if (!matchingFolderIds.has(folder.folderId)) return null;
    const children = visibleFolders.filter(child => child.parentFolderId === folder.folderId);
    const childDocuments = visibleDocuments.filter(document => document.folderId === folder.folderId);
    const isExpanded = expandedFolders.has(folder.folderId);
    const target: ResourceTarget = {
      kind: "folder",
      id: folder.folderId,
      name: folder.name,
      workspaceId: folder.workspaceId,
      folderId: folder.parentFolderId ?? null,
    };
    return (
      <div className="resourceTreeGroup" key={folder.folderId} role="rowgroup">
        <div
          className={`resourceRow resourceFolderRow${dragOverId === folder.folderId ? " dropTarget" : ""}`}
          role="row"
          onDragOver={e => handleFolderDragOver(e, folder.folderId)}
          onDragLeave={handleDragLeave}
          onDrop={e => handleDropOnFolder(e, folder.folderId)}
        >
          <div className="resourceNameCell" role="cell" style={{ paddingLeft: 12 + depth * 22 }}>
            <button
              type="button"
              className="resourceExpandButton"
              aria-label={isExpanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
              aria-expanded={isExpanded}
              onClick={() => setExpandedFolders(current => {
                const next = new Set(current);
                next.has(folder.folderId) ? next.delete(folder.folderId) : next.add(folder.folderId);
                return next;
              })}
            >
              {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            {isExpanded ? <FolderOpen size={17} className="folderIcon" /> : <Folder size={17} className="folderIcon" />}
            <button type="button" className="resourceFolderName" onClick={() => setExpandedFolders(current => new Set(current).add(folder.folderId))}>{folder.name}</button>
            <span className="resourceItemCount">{children.length + childDocuments.length}</span>
          </div>
          <div className="resourceTypeCell" role="cell">Folder</div>
          <div className="resourceLocationCell" role="cell">{folderName(folder.parentFolderId ?? null)}</div>
          <div className="resourceUpdatedCell" role="cell">—</div>
          <div className="resourceActions" role="cell">
          {canManage && <button type="button" title="Share" aria-label="Share folder" onClick={() => setShareTarget({ workspaceId: folder.workspaceId, nodeType: "folder", nodeId: folder.folderId, nodeLabel: folder.name, shareUrl: `${window.location.origin}/dashboard?workspaceId=${folder.workspaceId}&folderId=${folder.folderId}`, myRole: folder.myRole ?? (ownsWorkspace ? "owner" : "viewer") })}>
              <Share2 size={16} />
            </button>}
            {canManage && <button type="button" title="Rename" aria-label="Rename folder" onClick={() => beginRename(target)}><Pencil size={16} /></button>}
            {canManage && <button type="button" title="Move" aria-label="Move folder" onClick={() => setMoveTarget(target)}><FolderInput size={16} /></button>}
            {canManage && <button type="button" className="danger" title="Delete" aria-label="Delete folder" onClick={() => setDeleteTarget(target)}><Trash2 size={16} /></button>}
          </div>
        </div>
        {isExpanded && (
          <div role="rowgroup">
            {children.map(child => renderFolder(child, depth + 1))}
            {childDocuments.map(document => renderDocument(document, depth + 1))}
            {children.length === 0 && childDocuments.length === 0 && <div className="resourceEmptyFolder" style={{ paddingLeft: 34 + depth * 22 }}>Empty folder</div>}
          </div>
        )}
      </div>
    );
  };

  const showFlatDocuments = showArchived || scope === "documents" || scope === "starred";
  const rootDocuments = showFlatDocuments ? visibleDocuments : visibleDocuments.filter(document => !document.folderId);
  const rootFolders = visibleFolders.filter(folder => !folder.parentFolderId);
  const isEmpty = rootDocuments.length === 0 && rootFolders.filter(folder => matchingFolderIds.has(folder.folderId)).length === 0;

  const gridFolders = visibleFolders.filter(folder => matchingFolderIds.has(folder.folderId));

  const renderGridDocument = (document: ExplorerDocument) => (
    <article className="resourceGridCard" key={document.documentId}>
      <a href={`/document?id=${document.documentId}`} className="resourceGridCardMain">
        <span className="resourceGridIcon document"><FileText size={20} /></span>
        <span className="resourceGridCardText">
          <strong>{document.title}</strong>
          <span>{folderName(document.folderId ?? null)} · {formatRelativeDate(document.updatedAt ?? document.createdAt)}</span>
        </span>
      </a>
      <button
        type="button"
        className={`resourceGridStar${starredDocumentIds.has(document.documentId) ? " active" : ""}`}
        title={starredDocumentIds.has(document.documentId) ? "Remove from favorites" : "Add to favorites"}
        aria-label={starredDocumentIds.has(document.documentId) ? "Remove from favorites" : "Add to favorites"}
        onClick={() => onToggleStar(document.documentId)}
      >
        <Star size={15} fill={starredDocumentIds.has(document.documentId) ? "currentColor" : "none"} />
      </button>
    </article>
  );

  const renderGridFolder = (folder: ExplorerFolder) => (
    <article className="resourceGridCard" key={folder.folderId}>
      <button
        type="button"
        className="resourceGridCardMain"
        onClick={() => {
          expandFolderPath(folder.folderId);
          onViewModeChange?.("list");
        }}
      >
        <span className="resourceGridIcon folder"><Folder size={20} /></span>
        <span className="resourceGridCardText">
          <strong>{folder.name}</strong>
          <span>{folderName(folder.parentFolderId ?? null)}</span>
        </span>
      </button>
    </article>
  );

  return (
    <>
      <div className={`resourceExplorer ${viewMode === "grid" ? "resourceExplorerGrid" : ""}`} role={viewMode === "list" ? "table" : "region"} aria-label="Workspace documents and folders">
        {viewMode === "list" && <div className="resourceHeaderRow" role="row">
          <div role="columnheader">Name</div>
          <div role="columnheader">Type</div>
          <div role="columnheader">Location</div>
          <div role="columnheader">Updated</div>
          <div role="columnheader" aria-label="Actions" />
        </div>}
        <div
          className={`resourceTableBody${viewMode === "grid" ? " resourceGridBody" : ""}${dragOverId === "root" ? " dropTarget" : ""}`}
          role={viewMode === "list" ? "rowgroup" : undefined}
          onDragOver={handleRootDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDropOnRoot}
        >
          {isLoading ? Array.from({ length: 6 }).map((_, index) => (
            <div className="resourceSkeletonRow" key={index}><span /><span /><span /></div>
          )) : isEmpty ? (
            <div className="resourceEmptyState">
              <FileText size={30} />
              <strong>{query ? `No results for “${searchQuery}”` : showArchived ? "No archived documents" : scope === "starred" ? "No favorite documents in this workspace" : scope === "folders" ? "No folders yet" : "No documents yet"}</strong>
              {!query && !showArchived && scope !== "starred" && scope !== "folders" && <Button variant="primary" onClick={onCreateDocument}>Create document</Button>}
            </div>
          ) : viewMode === "grid" ? (
            <>
              {gridFolders.map(renderGridFolder)}
              {visibleDocuments.map(renderGridDocument)}
            </>
          ) : (
            <>
              {rootFolders.map(folder => renderFolder(folder, 0))}
              {rootDocuments.map(document => renderDocument(document, 0))}
            </>
          )}
        </div>
      </div>

      <Modal isOpen={!!moveTarget} onClose={() => setMoveTarget(null)} title={moveTarget ? `Move ${moveTarget.name}` : "Move resource"}>
        <div className="resourceDialogFields">
          <label>
            <span>Workspace</span>
            <select value={destinationWorkspaceId} onChange={event => {
              setDestinationWorkspaceId(event.target.value);
              setDestinationFolderId(null);
              setActionError("");
            }}>
              {writableWorkspaces.map(workspace => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.name}</option>)}
            </select>
          </label>
          <label>
            <span>Folder</span>
            <select disabled={isLoadingDestinations} value={destinationFolderId ?? ""} onChange={event => setDestinationFolderId(event.target.value || null)}>
              <option value="">Workspace root</option>
              {destinationOptions.map(({ folder, depth }) => (
                <option key={folder.folderId} value={folder.folderId}>{`${"  ".repeat(depth)}${folder.name}`}</option>
              ))}
            </select>
          </label>
          {actionError && <p className="resourceActionError" role="alert">{actionError}</p>}
          <div className="resourceDialogActions">
            <Button variant="ghost" onClick={() => setMoveTarget(null)}>Cancel</Button>
            <Button variant="primary" disabled={isSaving || isLoadingDestinations} onClick={() => void saveMove()}>{isSaving ? "Moving…" : "Move"}</Button>
          </div>
        </div>
      </Modal>

      <Modal isOpen={!!renameTarget} onClose={() => setRenameTarget(null)} title={renameTarget ? `Rename ${renameTarget.kind}` : "Rename"}>
        <div className="resourceDialogFields">
          <Input value={renameValue} onChange={event => setRenameValue(event.target.value)} onKeyDown={event => { if (event.key === "Enter") void saveRename(); }} autoFocus />
          {actionError && <p className="resourceActionError" role="alert">{actionError}</p>}
          <div className="resourceDialogActions">
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>Cancel</Button>
            <Button variant="primary" disabled={isSaving || !renameValue.trim()} onClick={() => void saveRename()}>{isSaving ? "Saving…" : "Save"}</Button>
          </div>
        </div>
      </Modal>

      <Modal isOpen={!!deleteTarget} onClose={() => setDeleteTarget(null)} title={deleteTarget ? `Delete ${deleteTarget.kind}` : "Delete"}>
        <p className="resourceDeleteMessage">Delete <strong>{deleteTarget?.name}</strong>? {deleteTarget?.kind === "folder" ? "Items inside will be moved to the workspace root." : "This cannot be undone."}</p>
        {actionError && <p className="resourceActionError" role="alert">{actionError}</p>}
        <div className="resourceDialogActions">
          <Button variant="ghost" onClick={() => setDeleteTarget(null)}>Cancel</Button>
          <Button variant="danger" disabled={isSaving} onClick={() => void confirmDelete()}>{isSaving ? "Deleting…" : "Delete"}</Button>
        </div>
      </Modal>

      {shareTarget && (
        <ShareModal
          workspaceId={shareTarget.workspaceId}
          nodeType={shareTarget.nodeType}
          nodeId={shareTarget.nodeId}
          nodeLabel={shareTarget.nodeLabel}
          shareUrl={shareTarget.shareUrl}
          myRole={shareTarget.myRole}
          onClose={() => setShareTarget(null)}
        />
      )}
    </>
  );
}
