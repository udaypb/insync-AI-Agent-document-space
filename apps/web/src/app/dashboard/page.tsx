"use client";

import {
  Archive,
  ChevronDown,
  FileText,
  Folder,
  FolderPlus,
  LayoutGrid,
  List,
  Search,
  Share2,
  Star,
  Users,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect, useMemo, useRef, Suspense } from "react";
import { apiUrl } from "../document/editor-endpoints.js";
import { authFetch } from "../../lib/api.js";
import { Button, Input, Modal } from "../../components/ui/index.js";
import {
  ProfilePreferencesForm,
  profilePreferencesFromUser,
  type ProfilePreferencesFormValues,
} from "../../components/account/ProfilePreferencesForm.js";
import { ShareModal } from "../components/share-modal.js";
import { RequireAuth, useInsyncAuth } from "../../lib/auth-client.js";
import { getStoredTheme, toggleTheme } from "../../lib/theme.js";
import { SelectMenu, type SelectMenuOption } from "../../components/select-menu.js";
import {
  ResourceExplorer,
  type ExplorerDocument,
  type ExplorerFolder,
  type ExplorerWorkspace,
} from "./resource-explorer.js";
import { RecentDocumentsCard } from "./recents-strip.js";
import { DashboardTopBar } from "./top-bar.js";

// ── Types ──────────────────────────────────────────────────────────────────

type DocItem = ExplorerDocument & {
  workspaceName?: string;
  folderName?: string;
  folderPath?: string;
  sharedByName?: string;
};

type WorkspaceItem = ExplorerWorkspace & {
  workspaceId: string;
  name: string;
  isPersonal: boolean;
  ownerId?: string;
  createdByUserId?: string;
  createdAt?: string;
  updatedAt?: string;
  myRole?: string;
  isShared?: boolean;
  sharedByName?: string;
  sharedBy?: string;
};

type FolderItem = ExplorerFolder & {
  updatedAt?: string;
  createdAt?: string;
  myRole?: string;
  isShared?: boolean;
  sharedByName?: string;
  workspaceName?: string;
};

type DocumentsResponse = {
  documents?: DocItem[];
  sharedDocuments?: DocItem[];
  sharedFolders?: FolderItem[];
};

type FoldersResponse = {
  folders?: FolderItem[];
  sharedFolders?: FolderItem[];
};

type WorkspacesResponse = {
  workspaces?: WorkspaceItem[];
  sharedWorkspaces?: WorkspaceItem[];
};

type SharedWithMeResponse = {
  workspaces?: WorkspaceItem[];
  folders?: FolderItem[];
  documents?: DocItem[];
  loadError?: boolean;
};

type FavoritesResponse = {
  documents: DocItem[];
  workspaces: WorkspaceItem[];
};

// ── Helpers ────────────────────────────────────────────────────────────────

type SortOptionValue = "updated:desc" | "updated:asc" | "name:asc" | "name:desc";

const SORT_OPTIONS: SelectMenuOption<SortOptionValue>[] = [
  { value: "updated:desc", label: "Last updated" },
  { value: "updated:asc", label: "Oldest updated" },
  { value: "name:asc", label: "Name A–Z" },
  { value: "name:desc", label: "Name Z–A" },
];

function isSharedRole(role?: string) {
  return Boolean(role && role !== "owner");
}

function isSharedWorkspace(workspace: WorkspaceItem, currentUserId?: string) {
  if (workspace.isShared || isSharedRole(workspace.myRole)) return true;
  if (!currentUserId) return false;
  const ownerId = workspace.ownerId ?? workspace.createdByUserId;
  return Boolean(ownerId && ownerId !== currentUserId && !workspace.isPersonal);
}

function uniqueById<T>(items: T[], getId: (item: T) => string) {
  const seen = new Set<string>();
  return items.filter(item => {
    const id = getId(item);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const EMPTY_SHARED_WITH_ME: SharedWithMeResponse = {
  workspaces: [],
  folders: [],
  documents: [],
};

async function fetchSharedWithMe(signal: AbortSignal): Promise<SharedWithMeResponse> {
  try {
    const response = await authFetch(apiUrl("/api/shared-with-me"), { signal });
    if (!response.ok) return { ...EMPTY_SHARED_WITH_ME, loadError: true };

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) return { ...EMPTY_SHARED_WITH_ME, loadError: true };

    return await response.json() as SharedWithMeResponse;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return { ...EMPTY_SHARED_WITH_ME, loadError: true };
  }
}

function roleLabel(role?: string) {
  if (!role) return "Shared";
  return role.replaceAll("_", " ");
}

function formatSharedDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

// ── Main page ──────────────────────────────────────────────────────────────

export default function DashboardPage() {
  return (
    <Suspense fallback={<div style={{ padding: "40px", color: "white" }}>Loading dashboard...</div>}>
      <RequireAuth>
        <DashboardContent />
      </RequireAuth>
    </Suspense>
  );
}

function DashboardContent() {
  const auth = useInsyncAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlWorkspaceId = searchParams?.get("workspaceId");
  const urlFolderId = searchParams?.get("folderId");

  // Doc state
  const [documents, setDocuments] = useState<DocItem[]>([]);
  const [sharedDocs, setSharedDocs] = useState<DocItem[]>([]);
  const [sharedFolders, setSharedFolders] = useState<FolderItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSharedLoading, setIsSharedLoading] = useState(true);
  const [sharedLoadError, setSharedLoadError] = useState(false);
  const [favoriteDocs, setFavoriteDocs] = useState<DocItem[]>([]);
  const [favoriteWorkspaces, setFavoriteWorkspaces] = useState<WorkspaceItem[]>([]);
  const [favoritesOpen, setFavoritesOpen] = useState(true);
  const [favoritesLoading, setFavoritesLoading] = useState(true);
  const [favoritesError, setFavoritesError] = useState("");
  const [favoriteMutation, setFavoriteMutation] = useState("");
  const starredDocs = useMemo(() => new Set(favoriteDocs.map(document => document.documentId)), [favoriteDocs]);
  const [searchQuery, setSearchQuery] = useState("");
  const [sharedSearchQuery, setSharedSearchQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [sortOrder, setSortOrder] = useState<"desc" | "asc">("desc");
  const [sortBy, setSortBy] = useState<"updated" | "name">("updated");
  const [resourceScope, setResourceScope] = useState<"everything" | "documents" | "folders" | "starred">("everything");
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");

  // Context state
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[]>([]);
  const [sharedWorkspaces, setSharedWorkspaces] = useState<WorkspaceItem[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [previousWorkspaceId, setPreviousWorkspaceId] = useState<string | null>(null);
  const [showNewWorkspaceModal, setShowNewWorkspaceModal] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");

  // Folder state
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [folderError, setFolderError] = useState("");

  // UI state
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const templateDropdownRef = useRef<HTMLDivElement>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [isDark, setIsDark] = useState(() => getStoredTheme() === "dark");
  const [workspaceShareOpen, setWorkspaceShareOpen] = useState(false);
  const currentDisplayName = auth.user?.displayName || auth.user?.email || "User";
  const activeWorkspace = workspaces.find(workspace => workspace.workspaceId === activeWorkspaceId);
  const currentWorkspaceName = activeWorkspace?.name || "Personal Workspace";
  const canShareWorkspace = Boolean(activeWorkspace && !isSharedWorkspace(activeWorkspace, auth.user?.userId));
  const isRealUser = Boolean(auth.user && auth.user.provider !== "dev" && auth.user.provider !== "demo");
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingProfile, setOnboardingProfile] = useState<ProfilePreferencesFormValues | null>(null);
  const [onboardingError, setOnboardingError] = useState("");
  const [isSavingOnboarding, setIsSavingOnboarding] = useState(false);

  useEffect(() => {
    if (!auth.user || !isRealUser) return;
    setOnboardingProfile(profilePreferencesFromUser(auth.user));
    setShowOnboarding(!auth.user.onboardingCompleted);
  }, [auth.user, isRealUser]);

  async function saveOnboarding(useCurrentValues = true) {
    if (!auth.user || !onboardingProfile) return;
    setIsSavingOnboarding(true);
    setOnboardingError("");
    try {
      const values = useCurrentValues ? onboardingProfile : profilePreferencesFromUser(auth.user);
      await auth.updateProfile(values);
      setShowOnboarding(false);
    } catch (error) {
      setOnboardingError(error instanceof Error ? error.message : "Could not save your profile.");
    } finally {
      setIsSavingOnboarding(false);
    }
  }

  // Load Workspaces — backend auto-provisions "Personal Workspace" on first call
  useEffect(() => {
    if (auth.isLoading || !auth.isAuthenticated || !auth.user) return;
    setIsLoading(true);
    setWorkspaceError("");
    const controller = new AbortController();
    Promise.all([
      authFetch(apiUrl("/api/workspaces"), { signal: controller.signal }).then(r => {
        if (!r.ok) throw new Error(`${r.status}`);
        return r.json() as Promise<WorkspacesResponse>;
      }),
      fetchSharedWithMe(controller.signal),
    ])
      .then(([d, sharedData]) => {
         const apiWorkspaces = d.workspaces ?? [];
         const apiSharedWorkspaces = d.sharedWorkspaces ?? [];
         const explicitShared = apiWorkspaces.filter(workspace => isSharedWorkspace(workspace, auth.user?.userId));
         const ownedWorkspaces = apiWorkspaces.filter(workspace => !isSharedWorkspace(workspace, auth.user?.userId));
         const shared = uniqueById(
           [...apiSharedWorkspaces, ...explicitShared, ...(sharedData.workspaces ?? [])],
           workspace => workspace.workspaceId,
         );
         const partialWorkspaces: WorkspaceItem[] = [...(sharedData.folders ?? []), ...(sharedData.documents ?? [])]
           .filter(resource => resource.workspaceId && ![...ownedWorkspaces, ...shared].some(workspace => workspace.workspaceId === resource.workspaceId))
           .map(resource => ({
             workspaceId: resource.workspaceId,
             name: resource.workspaceName || "Shared workspace",
             isPersonal: false,
             isShared: true,
             myRole: "viewer",
           }));
         const ws = uniqueById([...ownedWorkspaces, ...shared, ...partialWorkspaces], workspace => workspace.workspaceId);
         setSharedWorkspaces(shared);
         setSharedLoadError(Boolean(sharedData.loadError));
         setSharedDocs(uniqueById(sharedData.documents ?? [], document => document.documentId));
         setSharedFolders(uniqueById(sharedData.folders ?? [], folder => folder.folderId));
         setIsSharedLoading(false);
         setWorkspaces(ws);
         const targetWorkspace = urlWorkspaceId || localStorage.getItem("insync_active_workspace");
         if (targetWorkspace && ws.some(w => w.workspaceId === targetWorkspace)) {
           setActiveWorkspaceId(targetWorkspace);
         } else if (ws.length > 0) {
           const firstWorkspace = ws[0];
           if (firstWorkspace) {
             setActiveWorkspaceId(firstWorkspace.workspaceId);
             router.replace(`/dashboard?workspaceId=${firstWorkspace.workspaceId}`);
           }
         } else {
           setWorkspaceError("No workspace was returned for your account. Please refresh or contact support.");
           setIsLoading(false); // no workspaces returned — stop spinner
         }
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setWorkspaceError(`Could not load or create your Personal Workspace (${error instanceof Error ? error.message : "request failed"}).`);
        setIsLoading(false);
        setIsSharedLoading(false);
        setSharedLoadError(true);
      });
    return () => controller.abort();
  }, [auth.isAuthenticated, auth.isLoading, auth.user, urlWorkspaceId, router]);

  // Fetch Folders and Docs — clear immediately on workspace change to prevent stale cross-workspace data
  useEffect(() => {
    if (activeWorkspaceId) {
      localStorage.setItem("insync_active_workspace", activeWorkspaceId);
    }
    if (!activeWorkspaceId) return;
    setIsLoading(true);
    setWorkspaceError("");
    setFolders([]);
    setDocuments([]);
    setSearchQuery("");
    const controller = new AbortController();
    Promise.all([
      authFetch(apiUrl(`/api/workspaces/${activeWorkspaceId}/folders`), { signal: controller.signal }).then(async r => {
        if (!r.ok) throw new Error(`folders_${r.status}`);
        return r.json() as Promise<FoldersResponse>;
      }),
      authFetch(apiUrl(`/api/documents?workspaceId=${activeWorkspaceId}`), { signal: controller.signal }).then(async r => {
        if (!r.ok) throw new Error(`documents_${r.status}`);
        return r.json() as Promise<DocumentsResponse>;
      }),
    ]).then(([fData, dData]) => {
       const allFolders = fData.folders ?? [];
       setFolders(allFolders.filter(folder => folder.workspaceId === activeWorkspaceId));
       const allDocs: DocItem[] = dData.documents ?? [];
       setDocuments(allDocs.filter(document => document.workspaceId === activeWorkspaceId));
       setIsLoading(false);
    }).catch(err => {
      if (err?.name !== "AbortError") {
        setWorkspaceError("Could not load this workspace. Please retry or choose another workspace.");
        setIsLoading(false);
      }
    });
    return () => controller.abort();
  }, [activeWorkspaceId]);

  // Favorites are stored per user by the API, not in browser-local state.
  useEffect(() => {
    if (auth.isLoading || !auth.isAuthenticated) return;
    const controller = new AbortController();
    setFavoritesLoading(true);
    void refreshFavorites(controller.signal);
    return () => controller.abort();
  }, [auth.isAuthenticated, auth.isLoading, auth.user?.userId]);

  async function refreshFavorites(signal?: AbortSignal) {
    try {
      const response = await authFetch(apiUrl("/api/favorites"), signal ? { signal } : {});
      if (!response.ok) throw new Error(`favorites_${response.status}`);
      const data = await response.json() as FavoritesResponse;
      setFavoriteDocs(data.documents ?? []);
      setFavoriteWorkspaces(data.workspaces ?? []);
      setFavoritesError("");
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setFavoritesError("Favorites could not be loaded. Please try again.");
    } finally {
      if (!signal?.aborted) setFavoritesLoading(false);
    }
  }

  async function toggleFavorite(resourceType: "document" | "workspace", resourceId: string) {
    const key = `${resourceType}:${resourceId}`;
    if (favoriteMutation) return;
    const isFavorite = resourceType === "document"
      ? starredDocs.has(resourceId)
      : favoriteWorkspaces.some(workspace => workspace.workspaceId === resourceId);
    setFavoriteMutation(key);
    setFavoritesError("");
    try {
      const response = await authFetch(
        apiUrl(isFavorite ? `/api/favorites/${resourceType}/${encodeURIComponent(resourceId)}` : "/api/favorites"),
        isFavorite ? { method: "DELETE" } : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resourceType, resourceId }),
        },
      );
      if (!response.ok) throw new Error(`favorites_${response.status}`);
      await refreshFavorites();
    } catch {
      setFavoritesError("Could not update this favorite. Please try again.");
    } finally {
      setFavoriteMutation("");
    }
  }

  // Template dropdown outside click
  useEffect(() => {
    if (!isDropdownOpen) return;
    function handleOutside(e: MouseEvent) {
      if (templateDropdownRef.current && !templateDropdownRef.current.contains(e.target as Node)) {
        setIsDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [isDropdownOpen]);

  // Theme
  function handleThemeToggle() {
    setIsDark(toggleTheme() === "dark");
  }

  function handleWorkspaceSelect(workspaceId: string) {
    if (workspaceId === activeWorkspaceId) return;
    setPreviousWorkspaceId(activeWorkspaceId);
    setActiveWorkspaceId(workspaceId);
    router.push(`/dashboard?workspaceId=${workspaceId}`);
  }

  // Folder CRUD
  async function createFolder() {
    if (!activeWorkspaceId) return;
    const name = newFolderName.trim();
    if (!name) return;
    setFolderError("");
    try {
      const res = await authFetch(apiUrl(`/api/workspaces/${activeWorkspaceId}/folders`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, parentFolderId: null }),
      });
      if (res.ok) {
        const folder = await res.json();
        setFolders(prev => [...prev, folder]);
        setNewFolderName("");
        setShowNewFolderModal(false);
      } else {
        setFolderError("Failed to create folder. Please try again.");
      }
    } catch {
      setFolderError("Failed to create folder. Please try again.");
    }
  }

  async function createWorkspace() {
    const name = newWorkspaceName.trim();
    if (!name) return;
    setWorkspaceError("");
    const res = await authFetch(apiUrl("/api/workspaces"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    }).catch(() => null);
    if (res?.ok) {
      const ws = await res.json() as WorkspaceItem;
      setWorkspaces(prev => {
        return prev.some(item => item.workspaceId === ws.workspaceId) ? prev : [...prev, ws];
      });
      setPreviousWorkspaceId(activeWorkspaceId);
      setActiveWorkspaceId(ws.workspaceId);
      router.push(`/dashboard?workspaceId=${encodeURIComponent(ws.workspaceId)}`);
      setNewWorkspaceName("");
      setShowNewWorkspaceModal(false);
    } else {
      setWorkspaceError("Failed to create workspace. Please try again.");
    }
  }

  async function readActionError(response: Response, fallback: string): Promise<Error> {
    const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
    return new Error(payload?.message || payload?.error?.replaceAll("_", " ") || fallback);
  }

  async function moveResource(
    target: { kind: "document" | "folder"; id: string; workspaceId: string },
    destinationWorkspaceId: string,
    destinationFolderId: string | null,
  ) {
    const endpoint = target.kind === "document"
      ? `/api/documents/${target.id}/move`
      : `/api/folders/${target.id}/move`;
    const body = target.kind === "document"
      ? { workspaceId: destinationWorkspaceId, folderId: destinationFolderId }
      : { workspaceId: destinationWorkspaceId, parentFolderId: destinationFolderId };
    const response = await authFetch(apiUrl(endpoint), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await readActionError(response, "Move failed");

    if (target.kind === "document") {
      setDocuments(current => destinationWorkspaceId === activeWorkspaceId
        ? current.map(document => document.documentId === target.id
          ? { ...document, workspaceId: destinationWorkspaceId, folderId: destinationFolderId }
          : document)
        : current.filter(document => document.documentId !== target.id));
      return;
    }

    const movedIds = new Set<string>([target.id]);
    let changed = true;
    while (changed) {
      changed = false;
      folders.forEach(folder => {
        if (folder.parentFolderId && movedIds.has(folder.parentFolderId) && !movedIds.has(folder.folderId)) {
          movedIds.add(folder.folderId);
          changed = true;
        }
      });
    }
    if (destinationWorkspaceId === activeWorkspaceId) {
      setFolders(current => current.map(folder => folder.folderId === target.id
        ? { ...folder, workspaceId: destinationWorkspaceId, parentFolderId: destinationFolderId }
        : folder));
    } else {
      setFolders(current => current.filter(folder => !movedIds.has(folder.folderId)));
      setDocuments(current => current.filter(document => !document.folderId || !movedIds.has(document.folderId)));
    }
  }

  async function renameResource(target: { kind: "document" | "folder"; id: string }, name: string) {
    const endpoint = target.kind === "document" ? `/api/documents/${target.id}` : `/api/folders/${target.id}`;
    const response = await authFetch(apiUrl(endpoint), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(target.kind === "document" ? { title: name } : { name }),
    });
    if (!response.ok) throw await readActionError(response, "Rename failed");
    if (target.kind === "document") {
      setDocuments(current => current.map(document => document.documentId === target.id ? { ...document, title: name } : document));
    } else {
      setFolders(current => current.map(folder => folder.folderId === target.id ? { ...folder, name } : folder));
    }
  }

  async function deleteResource(target: { kind: "document" | "folder"; id: string }) {
    const endpoint = target.kind === "document"
      ? `/api/documents/${target.id}`
      : `/api/workspaces/${activeWorkspaceId}/folders/${target.id}`;
    const response = await authFetch(apiUrl(endpoint), { method: "DELETE" });
    if (!response.ok) throw await readActionError(response, "Delete failed");
    if (target.kind === "document") {
      setDocuments(current => current.filter(document => document.documentId !== target.id));
    } else {
      setFolders(current => current.filter(folder => folder.folderId !== target.id));
      setFolders(current => current.map(folder => folder.parentFolderId === target.id ? { ...folder, parentFolderId: null } : folder));
      setDocuments(current => current.map(document => document.folderId === target.id ? { ...document, folderId: null } : document));
    }
  }

  // Doc actions
  async function handleNewDocument(template?: string) {
    if (isCreating || !activeWorkspaceId) return;
    setIsCreating(true);
    try {
      const res = await authFetch(apiUrl("/api/documents"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Untitled Document", template, workspaceId: activeWorkspaceId }),
      });
      if (res.ok) {
        const data = await res.json() as { documentId: string };
        if (data.documentId) {
          const templateQuery = template ? `&template=${encodeURIComponent(template)}` : "";
          router.push(`/document?id=${data.documentId}${templateQuery}`);
          return;
        }
      }
    } catch { /* noop */ }
    finally { setIsCreating(false); }
    // Don't navigate on failure — stay on dashboard so the user can retry
  }

  async function handleArchive(id: string, archived: boolean) {
    try {
      const res = await authFetch(apiUrl(`/api/documents/${id}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isArchived: archived }),
      });
      if (res.ok) setDocuments(prev => prev.map(d => d.documentId === id ? { ...d, isArchived: archived } : d));
    } catch { /* noop */ }
  }

  const workspaceNameById = (workspaceId: string) =>
    workspaces.find(workspace => workspace.workspaceId === workspaceId)?.name ||
    sharedWorkspaces.find(workspace => workspace.workspaceId === workspaceId)?.name ||
    "Shared workspace";

  const sharedNeedle = sharedSearchQuery.trim().toLocaleLowerCase();
  const matchesSharedSearch = (...values: Array<string | undefined>) =>
    !sharedNeedle || values.some(value => value?.toLocaleLowerCase().includes(sharedNeedle));
  const visibleSharedWorkspaces = sharedWorkspaces.filter(workspace =>
    matchesSharedSearch(workspace.name, workspace.sharedByName, workspace.myRole),
  );
  const visibleSharedFolders = sharedFolders.filter(folder =>
    matchesSharedSearch(folder.name, folder.workspaceName || workspaceNameById(folder.workspaceId), folder.sharedByName),
  );
  const visibleSharedDocs = sharedDocs.filter(doc =>
    matchesSharedSearch(doc.title, doc.folderPath, doc.folderName, workspaceNameById(doc.workspaceId), doc.sharedByName),
  );
  const sharedResourceCount = visibleSharedDocs.length + visibleSharedFolders.length;

  const openSharedWorkspace = (workspaceId: string) => {
    router.push(`/dashboard?workspaceId=${encodeURIComponent(workspaceId)}`);
  };

  const openSharedFolder = (folder: FolderItem) => {
    setResourceScope("everything");
    setViewMode("list");
    const folderQuery = new URLSearchParams({ workspaceId: folder.workspaceId });
    folderQuery.set("folderId", folder.folderId);
    router.push(`/dashboard?${folderQuery.toString()}`);
  };

  return (
    <main className="homeShell">
      {/* Header */}
      <DashboardTopBar
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        currentDisplayName={currentDisplayName}
        isDark={isDark}
        onThemeToggle={handleThemeToggle}
        onLogout={() => void auth.logout()}
        onWorkspaceSelect={handleWorkspaceSelect}
        onCreateWorkspace={() => setShowNewWorkspaceModal(true)}
      />

      {/* Hero */}
      <section className="heroBand">
        <h1>{`Welcome back, ${currentDisplayName}`}</h1>
        <div className="searchCreateContainer">
          <div className="searchCreateRow">
            <label className="searchBox" aria-label="Search documents">
              <Search size={15} className="searchIcon" />
              <Input
                placeholder="Search documents..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
            </label>
            <div className="createDropdownContainer" ref={templateDropdownRef}>
              <button
                className="newButton"
                type="button"
                onClick={() => setIsDropdownOpen(v => !v)}
                aria-expanded={isDropdownOpen}
              >
                + New
                <ChevronDown size={15} style={{ transform: isDropdownOpen ? "rotate(180deg)" : "none", transition: "transform 0.2s" }} />
              </button>
              {isDropdownOpen && (
                <div className="templateDropdown">
                  <button type="button" onClick={() => { setIsDropdownOpen(false); void handleNewDocument(""); }}>
                    <FileText size={14} /> Blank Document
                  </button>
                  <button type="button" onClick={() => { setIsDropdownOpen(false); void handleNewDocument("prd"); }}>
                    <FileText size={14} /> PRD Template
                  </button>
                  <button type="button" onClick={() => { setIsDropdownOpen(false); void handleNewDocument("design"); }}>
                    <FileText size={14} /> Design Doc
                  </button>
                  <div className="templateDropdownDivider" />
                  <button type="button" onClick={() => { setIsDropdownOpen(false); setShowNewFolderModal(true); }}>
                    <FolderPlus size={14} /> New Folder
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Content */}
      <div className="dashboardHeaderBar">
        <div className="sectionHeader">
          <div>
            <p className="resourceEyebrow">{currentWorkspaceName}</p>
            <p className="resourceSectionDescription">Browse documents and folders in this workspace.</p>
          </div>
          <div className="sectionHeaderActions">
            {activeWorkspaceId && (
              <button type="button" className="favoriteWorkspaceBtn"
                aria-label={favoriteWorkspaces.some(workspace => workspace.workspaceId === activeWorkspaceId) ? "Remove workspace from favorites" : "Add workspace to favorites"}
                aria-pressed={favoriteWorkspaces.some(workspace => workspace.workspaceId === activeWorkspaceId)}
                disabled={Boolean(favoriteMutation)}
                onClick={() => void toggleFavorite("workspace", activeWorkspaceId)}>
                <Star size={15} fill={favoriteWorkspaces.some(workspace => workspace.workspaceId === activeWorkspaceId) ? "currentColor" : "none"} />
              </button>
            )}
            {activeWorkspaceId && canShareWorkspace && (
              <button type="button" className="shareWorkspaceBtn" onClick={() => setWorkspaceShareOpen(true)}>
                <Share2 size={14} /> Share workspace
              </button>
            )}
          </div>
        </div>
      </div>

      <section className="contentGrid dashboardContentGrid" aria-label="Documents and folders">
        {/* Shared with you rail — intentionally separate from the full workspace inventory */}
        <aside className="dashSidebar">
          <section className="dashSideCard sharedAccessCard" aria-labelledby="shared-with-you-heading">
            <div className="dashSideCardHeader sharedCardHeader">
              <Users size={14} />
              <span id="shared-with-you-heading">Shared with you</span>
            </div>
            <p className="sharedRailIntro">Items other people have shared with you.</p>
            <label className="sharedSearchBox">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                aria-label="Search shared with you"
                placeholder="Search shared items"
                value={sharedSearchQuery}
                onChange={event => setSharedSearchQuery(event.target.value)}
              />
            </label>
            {(isSharedLoading || visibleSharedWorkspaces.length > 0) && <div className="sharedGroupLabel">Workspaces</div>}
            <div className="sharedAccessList">
              {isSharedLoading ? (
                Array.from({ length: 2 }).map((_, index) => (
                  <div className="sharedAccessSkeleton" key={`shared-workspace-skeleton-${index}`} />
                ))
              ) : visibleSharedWorkspaces.length > 0 ? (
                visibleSharedWorkspaces.map(workspace => (
                  <button
                    key={workspace.workspaceId}
                    type="button"
                    className="sharedAccessItem"
                    onClick={() => openSharedWorkspace(workspace.workspaceId)}
                  >
                    <span className="sharedAccessIcon sharedAccessIconWorkspace">
                      <Users size={15} />
                    </span>
                    <span className="sharedAccessText">
                      <span className="sharedAccessTitle">{workspace.name || "Untitled workspace"}</span>
                      <span className="sharedAccessMeta">
                        {workspace.sharedByName ? `Shared by ${workspace.sharedByName}` : roleLabel(workspace.myRole)}
                      </span>
                    </span>
                    <span className="sharedAccessRole">{roleLabel(workspace.myRole)}</span>
                  </button>
                ))
              ) : null}
            </div>
            {(isSharedLoading || sharedResourceCount > 0) && <div className="sharedGroupLabel">Files &amp; folders <span>{sharedResourceCount || ""}</span></div>}
            <div className="sharedAccessList">
              {isSharedLoading ? (
                Array.from({ length: 3 }).map((_, index) => (
                  <div className="sharedAccessSkeleton" key={`shared-resource-skeleton-${index}`} />
                ))
              ) : sharedResourceCount > 0 ? (
                <>
                  {visibleSharedFolders.map(folder => (
                    <button
                      key={`folder-${folder.folderId}`}
                      type="button"
                      className="sharedAccessItem"
                      onClick={() => openSharedFolder(folder)}
                    >
                      <span className="sharedAccessIcon sharedAccessIconFolder">
                        <Folder size={15} />
                      </span>
                      <span className="sharedAccessText">
                        <span className="sharedAccessTitle">{folder.name || "Untitled folder"}</span>
                        <span className="sharedAccessMeta">
                          {folder.workspaceName || workspaceNameById(folder.workspaceId)}
                        </span>
                      </span>
                      <span className="sharedAccessRole">{roleLabel(folder.myRole)}</span>
                    </button>
                  ))}
                  {visibleSharedDocs.map(doc => (
                    <button
                      key={`document-${doc.documentId}`}
                      type="button"
                      className="sharedAccessItem"
                      onClick={() => router.push(`/document?id=${encodeURIComponent(doc.documentId)}`)}
                    >
                      <span className="sharedAccessIcon sharedAccessIconDocument">
                        <FileText size={15} />
                      </span>
                      <span className="sharedAccessText">
                        <span className="sharedAccessTitle">{doc.title || "Untitled document"}</span>
                        <span className="sharedAccessMeta">
                          {[doc.folderPath || doc.folderName || workspaceNameById(doc.workspaceId), formatSharedDate(doc.updatedAt ?? doc.createdAt)]
                            .filter(Boolean)
                            .join(" - ")}
                        </span>
                      </span>
                      <span className="sharedAccessRole">{roleLabel(doc.myRole)}</span>
                    </button>
                  ))}
                </>
              ) : null}
              {!isSharedLoading && visibleSharedWorkspaces.length === 0 && sharedResourceCount === 0 && (
                <div className="sharedAccessEmpty" role={sharedLoadError ? "alert" : undefined}>{sharedLoadError ? "Shared items could not be loaded. Refresh to try again." : sharedNeedle ? "No shared items match your search." : "Nothing shared yet. Shared workspaces, folders, and documents will appear here."}</div>
              )}
            </div>
          </section>

          <RecentDocumentsCard />
        </aside>
        <div className="filesColumn">
          <div className="resourceToolbar" aria-label="Browse workspace content">
            <div className="resourceScopeTabs" role="group" aria-label="Show resources">
              {(["everything", "documents", "folders", "starred"] as const).map(scope => (
                <button key={scope} type="button" className={resourceScope === scope ? "active" : ""}
                  aria-pressed={resourceScope === scope} onClick={() => setResourceScope(scope)}>
                  {scope === "everything" ? "All" : scope === "starred" ? "Favorites" : scope.charAt(0).toUpperCase() + scope.slice(1)}
                </button>
              ))}
            </div>
            <div className="resourceToolbarActions">
              <div className="resourceSortControl">
                <span>Sort</span>
                <SelectMenu
                  value={`${sortBy}:${sortOrder}`}
                  ariaLabel="Sort documents and folders"
                  options={SORT_OPTIONS}
                  onChange={value => {
                    const [nextBy, nextOrder] = value.split(":") as ["updated" | "name", "asc" | "desc"];
                    setSortBy(nextBy);
                    setSortOrder(nextOrder);
                  }}
                />
              </div>
              <div className="resourceViewSwitch" role="group" aria-label="View mode">
                <button type="button" aria-label="List view" aria-pressed={viewMode === "list"} className={viewMode === "list" ? "active" : ""} onClick={() => setViewMode("list")}><List size={16} /></button>
                <button type="button" aria-label="Grid view" aria-pressed={viewMode === "grid"} className={viewMode === "grid" ? "active" : ""} onClick={() => setViewMode("grid")}><LayoutGrid size={16} /></button>
              </div>
              <button type="button" className={`resourceArchiveToggle${showArchived ? " active" : ""}`} aria-pressed={showArchived} onClick={() => setShowArchived(value => !value)}>
                <Archive size={15} /> Archived
              </button>
            </div>
          </div>
          {workspaceError && <div className="resourceLoadError" role="alert">{workspaceError}</div>}
          {activeWorkspaceId && (
            <ResourceExplorer
              activeWorkspaceId={activeWorkspaceId}
              documents={documents}
              folders={folders}
              workspaces={workspaces}
              isLoading={isLoading}
              searchQuery={searchQuery}
              showArchived={showArchived}
              scope={resourceScope}
              sortBy={sortBy}
              sortOrder={sortOrder}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              initialExpandedFolderId={urlFolderId}
              starredDocumentIds={starredDocs}
              onMove={moveResource}
              onRename={renameResource}
              onDelete={deleteResource}
              onArchive={handleArchive}
              onToggleStar={documentId => { void toggleFavorite("document", documentId); }}
              onCreateDocument={() => void handleNewDocument()}
            />
          )}
        </div>
      </section>

      <section className="dashQuickAccess" aria-label="Favorites">
        <button
          type="button"
          className="favoritesSectionToggle"
          aria-expanded={favoritesOpen}
          aria-controls="dashboard-favorites-content"
          onClick={() => setFavoritesOpen(open => !open)}
        >
          <Star size={16} aria-hidden="true" />
          <span>Favorites</span>
          <span className="favoritesCount">{favoriteDocs.length + favoriteWorkspaces.length}</span>
          <ChevronDown size={16} className={favoritesOpen ? "" : "collapsed"} aria-hidden="true" />
        </button>
        {favoritesOpen && (
          <div id="dashboard-favorites-content" className="favoritesContent">
            {favoritesLoading ? (
              <p className="favoritesEmpty">Loading favorites…</p>
            ) : favoriteDocs.length + favoriteWorkspaces.length === 0 ? (
              <p className="favoritesEmpty">Star a document or workspace to keep it here.</p>
            ) : (
              <div className="dashQuickCards">
                {favoriteWorkspaces.map(workspace => (
                  <div className="favoriteCard" key={`workspace-${workspace.workspaceId}`}>
                    <button type="button" className="favoriteCardMain" onClick={() => openSharedWorkspace(workspace.workspaceId)}>
                      <span className="favoriteCardIcon"><Users size={16} /></span>
                      <span className="favoriteCardText"><strong>{workspace.name}</strong><small>Workspace</small></span>
                    </button>
                    <button type="button" className="favoriteCardRemove" aria-label={`Remove ${workspace.name} from favorites`}
                      disabled={Boolean(favoriteMutation)} onClick={() => void toggleFavorite("workspace", workspace.workspaceId)}>
                      <Star size={15} fill="currentColor" />
                    </button>
                  </div>
                ))}
                {favoriteDocs.map(doc => (
                  <div className="favoriteCard" key={`document-${doc.documentId}`}>
                    <button type="button" className="favoriteCardMain" onClick={() => router.push(`/document?id=${encodeURIComponent(doc.documentId)}`)}>
                      <span className="favoriteCardIcon"><FileText size={16} /></span>
                      <span className="favoriteCardText"><strong>{doc.title || "Untitled document"}</strong><small>{workspaceNameById(doc.workspaceId)}</small></span>
                    </button>
                    <button type="button" className="favoriteCardRemove" aria-label={`Remove ${doc.title || "document"} from favorites`}
                      disabled={Boolean(favoriteMutation)} onClick={() => void toggleFavorite("document", doc.documentId)}>
                      <Star size={15} fill="currentColor" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {favoritesError && <p className="favoritesError" role="alert">{favoritesError}</p>}
      </section>

      {/* First-run profile onboarding */}
      <Modal isOpen={showOnboarding} onClose={() => {}} title="Set up your Insync account" isDismissible={false} showCloseButton size="lg">
        {auth.user && onboardingProfile && (
          <ProfilePreferencesForm
            user={auth.user}
            values={onboardingProfile}
            onChange={setOnboardingProfile}
            onSubmit={() => void saveOnboarding(true)}
            submitLabel="Save and continue"
            isSaving={isSavingOnboarding}
            error={onboardingError}
            variant="onboarding"
            secondaryAction={{
              label: "Set up later in Settings",
              onClick: () => void saveOnboarding(false),
            }}
          />
        )}
      </Modal>

      {/* New folder modal */}
      <Modal isOpen={showNewFolderModal} onClose={() => { setShowNewFolderModal(false); setFolderError(""); }} title="New Folder">
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <Input
            placeholder="Folder name"
            value={newFolderName}
            onChange={e => setNewFolderName(e.target.value)}
            autoFocus
            onKeyDown={e => { if (e.key === "Enter") createFolder(); }}
          />
          {folderError && <p style={{ color: "var(--error-color, #f87171)", fontSize: "0.8rem", marginTop: -8 }}>{folderError}</p>}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}>
            <Button variant="ghost" onClick={() => { setShowNewFolderModal(false); setFolderError(""); }}>Cancel</Button>
            <Button variant="primary" disabled={!newFolderName.trim()} onClick={createFolder}>Create Folder</Button>
          </div>
        </div>
      </Modal>
      {/* New workspace modal */}
      <Modal isOpen={showNewWorkspaceModal} onClose={() => { setShowNewWorkspaceModal(false); setWorkspaceError(""); }} title="New Workspace">
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <Input
            placeholder="Workspace name"
            value={newWorkspaceName}
            onChange={e => setNewWorkspaceName(e.target.value)}
            autoFocus
            onKeyDown={e => { if (e.key === "Enter") createWorkspace(); }}
          />
          {workspaceError && <p style={{ color: "var(--error-color, #f87171)", fontSize: "0.8rem", marginTop: -8 }}>{workspaceError}</p>}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}>
            <Button variant="ghost" onClick={() => { setShowNewWorkspaceModal(false); setWorkspaceError(""); }}>Cancel</Button>
            <Button variant="primary" disabled={!newWorkspaceName.trim()} onClick={createWorkspace}>Create Workspace</Button>
          </div>
        </div>
      </Modal>

      {workspaceShareOpen && activeWorkspaceId && (
        <ShareModal
          nodeType="workspace"
          nodeId={activeWorkspaceId}
          nodeLabel={workspaces.find(w => w.workspaceId === activeWorkspaceId)?.name || "Workspace"}
          shareUrl={`${window.location.origin}/dashboard?workspaceId=${activeWorkspaceId}`}
          myRole={workspaces.find(w => w.workspaceId === activeWorkspaceId)?.myRole ?? "viewer"}
          onClose={() => setWorkspaceShareOpen(false)}
        />
      )}

    </main>
  );
}
