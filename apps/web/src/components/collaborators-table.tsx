"use client";

/**
 * CollaboratorsTable — production-quality collaborators data table.
 *
 * Self-fetching: pass nodeType + nodeId and the component loads its own data
 * from /api/documents/{id}/collaborators (humans) and /api/connector/v1/grants
 * (agents). Accepts an optional `collaborators` override for pre-fetched data.
 *
 * Columns: Collaborator | Type | Access | Added/Granted | Expires | Actions
 *
 * Features: search, type filter, access filter, per-page selector, pagination,
 * actions menu (change role/capability, remove/revoke), loading skeletons,
 * empty & no-results states, expired-grant row tinting.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, ChevronDown, ChevronLeft, ChevronRight, Plus, Search, User, Users, X } from "lucide-react";

import { authFetch } from "../lib/api.js";
import { safeAgentLabel } from "../lib/agent-label.js";
import { apiUrl } from "../app/document/editor-endpoints.js";
import { humanShareEndpoint } from "../lib/share-endpoints.js";
import {
  listActiveGrants,
  revokeGrant,
} from "../app/dashboard/access/agent-access-api.js";
import type { Collaborator, HumanCollaborator, AgentCollaborator } from "../types/collaborators.js";

export type { Collaborator, HumanCollaborator, AgentCollaborator };

// ── Canonical permission catalog ────────────────────────────────────────────
// Single source of truth for every permission level shown anywhere on the
// access control page (legend, human role picker, agent capability picker).
// Mirrors the backend exactly — human roles come from apps/api main.py
// _ROLE_RANK (viewer/commenter/editor/owner) and agent capabilities from
// apps/api connector_auth.py CAPABILITY_ORDER (read/comment/propose_edit/edit).
// Do not add levels here that the backend doesn't also enforce.

export type PermissionLevelId = "owner" | "edit" | "propose_edit" | "comment" | "read";

export interface PermissionLevel {
  id: PermissionLevelId;
  label: string;
  color: string;
  bg: string;
  border: string;
  description: string;
  appliesTo: "human" | "agent" | "both";
}

export const PERMISSION_LEVELS: PermissionLevel[] = [
  { id: "owner",        label: "Owner",    color: "#fbbf24", bg: "rgba(251,191,36,0.12)",  border: "rgba(251,191,36,0.35)",  description: "Full control, including deletion and transferring ownership", appliesTo: "human" },
  { id: "edit",         label: "Edit",     color: "#34d399", bg: "rgba(52,211,153,0.12)",  border: "rgba(52,211,153,0.35)",  description: "Create, modify, and delete content", appliesTo: "both" },
  { id: "propose_edit", label: "Propose",  color: "#a78bfa", bg: "rgba(167,139,250,0.12)", border: "rgba(167,139,250,0.35)", description: "Suggest tracked changes — ideal for AI agents", appliesTo: "agent" },
  { id: "comment",      label: "Comment",  color: "#60a5fa", bg: "rgba(96,165,250,0.12)",  border: "rgba(96,165,250,0.35)",  description: "Read and leave inline comments", appliesTo: "both" },
  { id: "read",         label: "View only", color: "#94a3b8", bg: "rgba(148,163,184,0.10)", border: "rgba(148,163,184,0.3)", description: "View-only access", appliesTo: "both" },
];

function levelById(id: PermissionLevelId): PermissionLevel {
  return PERMISSION_LEVELS.find(l => l.id === id)!;
}

const HUMAN_ROLE_LEVEL: Record<HumanCollaborator["role"], PermissionLevelId> = {
  owner: "owner", editor: "edit", commenter: "comment", viewer: "read",
};
const AGENT_CAP_LEVEL: Record<AgentCollaborator["capability"], PermissionLevelId> = {
  edit: "edit", propose_edit: "propose_edit", comment: "comment", read: "read",
};

const ROLE_STYLE = Object.fromEntries(
  (Object.keys(HUMAN_ROLE_LEVEL) as HumanCollaborator["role"][]).map(r => [r, levelById(HUMAN_ROLE_LEVEL[r])])
) as Record<HumanCollaborator["role"], PermissionLevel>;

const CAP_STYLE = Object.fromEntries(
  (Object.keys(AGENT_CAP_LEVEL) as AgentCollaborator["capability"][]).map(c => [c, levelById(AGENT_CAP_LEVEL[c])])
) as Record<AgentCollaborator["capability"], PermissionLevel>;

function capLabel(cap: AgentCollaborator["capability"]) {
  return CAP_STYLE[cap].label;
}

/** Assignable human roles for invite/reassign pickers — owner excluded (granted via transfer, not invite). */
export const HUMAN_ROLE_OPTIONS = (["viewer", "commenter", "editor"] as const).map(role => {
  const level = ROLE_STYLE[role];
  return { value: role, label: level.label, description: level.description, color: level.color };
});

/** Assignable agent capabilities for the grant form — matches connector_auth.CAPABILITY_ORDER exactly. */
export const AGENT_CAPABILITY_OPTIONS = (["read", "comment", "propose_edit", "edit"] as const).map(cap => {
  const level = CAP_STYLE[cap];
  return { value: cap, label: level.label, description: level.description, color: level.color };
});

function pillVars(style: { bg: string; color: string; border: string }): React.CSSProperties {
  return { "--pill-bg": style.bg, "--pill-color": style.color, "--pill-border": style.border } as React.CSSProperties;
}

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function exactDate(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function isExpired(expiresAt?: string): boolean {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() < Date.now();
}

// ── Props ─────────────────────────────────────────────────────────────────

export type CollaboratorsTableProps = {
  nodeType: "workspace" | "folder" | "document";
  nodeId: string;
  /** Pre-fetched data. If omitted the component fetches internally. */
  collaborators?: Collaborator[];
  /** Called after a successful revoke/remove so the parent can update state. */
  onMutated?: () => void;
  /** When provided, renders an "Add" button in the toolbar and a CTA in the empty state. */
  onAdd?: () => void;
  /** Label and icon for the add button / empty-state CTA. */
  addLabel?: string;
  addIcon?: React.ReactNode;
};

// ── Skeleton ──────────────────────────────────────────────────────────────

function SkeletonRow() {
  const c = (w: string) => <div className="collabSkeletonBar" style={{ width: w }} />;
  return (
    <tr>
      <td>
        <div className="collabRowMain">
          <div className="collabSkeletonAvatar" />
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {c("90px")} {c("60px")}
          </div>
        </div>
      </td>
      <td>{c("44px")}</td>
      <td>{c("64px")}</td>
      <td>{c("55px")}</td>
      <td>{c("40px")}</td>
      <td />
    </tr>
  );
}

// ── Inline access badge + picker ──────────────────────────────────────────

function roleLabel(r: HumanCollaborator["role"]) {
  return ROLE_STYLE[r].label;
}

function AccessBadge({
  collaborator,
  onChangeRole,
  onChangeCapability,
}: {
  collaborator: Collaborator;
  onChangeRole?: (id: string, role: HumanCollaborator["role"]) => void;
  onChangeCapability?: (grantId: string, cap: AgentCollaborator["capability"]) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const isAgent = collaborator.type === "agent";
  const agent = isAgent ? (collaborator as AgentCollaborator) : null;
  const human = !isAgent ? (collaborator as HumanCollaborator) : null;
  const isQuickLink = agent?.accessType === "quick_link";
  const isOwner = human?.role === "owner";
  const canEdit = !isQuickLink && !isOwner && (isAgent ? !!onChangeCapability : !!onChangeRole);

  useEffect(() => {
    if (!open) return;
    function h(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  const badgeStyle = isAgent ? CAP_STYLE[agent!.capability] : ROLE_STYLE[human!.role];
  const label = isAgent ? capLabel(agent!.capability) : roleLabel(human!.role);

  return (
    <div ref={ref} className="accessMenuAnchor">
      <button
        type="button"
        disabled={!canEdit}
        onClick={() => canEdit && setOpen(o => !o)}
        className="accessPill accessPill--button"
        style={pillVars(badgeStyle)}
        title={canEdit ? "Change access level" : undefined}
      >
        {label}
        {canEdit && <ChevronDown size={11} style={{ opacity: 0.6, flexShrink: 0 }} />}
      </button>

      {open && (
        <div className="accessMenu" role="menu">
          {isAgent
            ? AGENT_CAPABILITY_OPTIONS.map(opt => {
                const active = opt.value === agent!.capability;
                return (
                  <button key={opt.value} type="button" role="menuitem" className={`accessMenuItem${active ? " active" : ""}`}
                    onClick={() => { onChangeCapability!(agent!.grantId, opt.value); setOpen(false); }}
                  >
                    <span className="accessMenuDot" style={{ color: opt.color }} />
                    <span style={{ flex: 1, minWidth: 0 }}>
                      {opt.label}
                      <span className="accessMenuItemDesc">{opt.description}</span>
                    </span>
                    {active && <span aria-hidden="true">✓</span>}
                  </button>
                );
              })
            : HUMAN_ROLE_OPTIONS.map(opt => {
                const active = opt.value === human!.role;
                return (
                  <button key={opt.value} type="button" role="menuitem" className={`accessMenuItem${active ? " active" : ""}`}
                    onClick={() => { onChangeRole!(human!.id, opt.value); setOpen(false); }}
                  >
                    <span className="accessMenuDot" style={{ color: opt.color }} />
                    <span style={{ flex: 1, minWidth: 0 }}>
                      {opt.label}
                      <span className="accessMenuItemDesc">{opt.description}</span>
                    </span>
                    {active && <span aria-hidden="true">✓</span>}
                  </button>
                );
              })
          }
        </div>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];
const ACCESS_ALL = "__all__";

export function CollaboratorsTable({
  nodeType,
  nodeId,
  collaborators: externalCollaborators,
  onMutated,
  onAdd,
  addLabel = "Add",
  addIcon,
}: CollaboratorsTableProps) {
  const [internalCollaborators, setInternalCollaborators] = useState<Collaborator[]>([]);
  const [loading, setLoading] = useState(!externalCollaborators);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // ── Fetch ───────────────────────────────────────────────────────────────
  const fetchAll = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const since15m = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const [humanRes, grantsData, sessionsRes] = await Promise.allSettled([
        nodeType === "document"
          ? authFetch(apiUrl(`/api/documents/${nodeId}/collaborators`))
          : authFetch(apiUrl(humanShareEndpoint(nodeType, nodeId))),
        listActiveGrants(),
        nodeType === "document"
          ? authFetch(apiUrl(`/api/documents/${nodeId}/agent-sessions?since=${encodeURIComponent(since15m)}`))
          : Promise.resolve(null),
      ]);

      const humans: HumanCollaborator[] = [];
      if (humanRes.status === "fulfilled" && humanRes.value && humanRes.value.ok) {
        const d = await humanRes.value.json() as {
          collaborators?: { userId: string; displayName: string; role: string; addedAt: string; avatarColor?: string }[];
          shares?: { userId: string; displayName: string; role: string; grantedAt: string; avatarColor?: string }[];
        };
        const humanRows = d.collaborators ?? (d.shares ?? []).map(share => ({
          userId: share.userId,
          displayName: share.displayName,
          role: share.role,
          addedAt: share.grantedAt,
          avatarColor: share.avatarColor,
        }));
        for (const c of humanRows) {
          const human: HumanCollaborator = {
            type: "human",
            id: c.userId,
            displayName: c.displayName,
            role: (c.role as HumanCollaborator["role"]) || "viewer",
            addedAt: c.addedAt,
            nodeType,
            nodeId,
          };
          if (c.avatarColor !== undefined) human.avatarColor = c.avatarColor;
          humans.push(human);
        }
      }

      const agents: AgentCollaborator[] = [];
      if (grantsData.status === "fulfilled") {
        for (const g of grantsData.value) {
          const matchesNode = !nodeId || g.documentId === nodeId ||
            (g.nodeType === nodeType && g.nodeId === nodeId);
          if (!matchesNode) continue;
          const legacyScopes = g.scopes ?? [];
          const cap = (g.capability ?? (
            legacyScopes.includes("documents:propose_edit") ? "propose_edit" :
            legacyScopes.includes("documents:comment") ? "comment" : "read"
          )) as AgentCollaborator["capability"];
          const agent: AgentCollaborator = {
            type: "agent",
            id: g.connectionId,
            agentName: safeAgentLabel([g.agentProfile?.displayName, g.connection?.agentName, g.connection?.provider], "AI agent", g.connection?.agentId, g.connectionId),
            provider: g.connection?.provider || "unknown",
            capability: cap,
            grantId: g.grantId,
            nodeType,
            nodeId,
            approvedByUserId: (g as unknown as Record<string, string>)["approvedByUserId"] || "human",
            addedAt: g.createdAt,
            accessType: ((g as unknown as Record<string, string>)["accessType"] as AgentCollaborator["accessType"]) ?? "oauth",
          };
          if (g.expiresAt !== undefined) agent.expiresAt = g.expiresAt;
          agents.push(agent);
        }
      }

      // Merge in quick-link sessions — identified by backend-supplied accessType
      if (sessionsRes.status === "fulfilled" && sessionsRes.value && sessionsRes.value.ok) {
        const d = await sessionsRes.value.json() as { sessions?: { sessionId: string; displayName: string; agentType: string; cap: string; connectedAt: string; accessType?: string }[] };
        const grantIds = new Set(agents.map(a => a.id));
        for (const s of d.sessions ?? []) {
          if (grantIds.has(s.sessionId)) continue; // already present
          agents.push({
            type: "agent",
            id: s.sessionId,
            agentName: s.displayName,
            provider: s.agentType !== "unknown" ? s.agentType : "mcp",
            capability: (s.cap as AgentCollaborator["capability"]) ?? "read",
            grantId: s.sessionId,
            nodeType,
            nodeId,
            approvedByUserId: "quick_link",
            addedAt: s.connectedAt,
            accessType: (s.accessType as AgentCollaborator["accessType"]) ?? "quick_link",
          });
        }
      }

      const merged = [...humans, ...agents].sort(
        (a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime()
      );
      setInternalCollaborators(merged);
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Failed to load collaborators.");
    } finally {
      setLoading(false);
    }
  }, [nodeType, nodeId]);

  useEffect(() => {
    if (!externalCollaborators) void fetchAll();
  }, [externalCollaborators, fetchAll]);

  // Optimistic removal set — IDs hidden immediately while onMutated/refresh is in flight.
  // Cleared when external list updates so stale IDs don't linger after a refresh.
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set());
  const prevExternalRef = useRef(externalCollaborators);
  if (prevExternalRef.current !== externalCollaborators) {
    prevExternalRef.current = externalCollaborators;
    if (removedIds.size > 0) setRemovedIds(new Set());
  }

  // Never show the current user's own row — they are the owner/admin managing access
  const currentUserId = typeof window !== "undefined" ? localStorage.getItem("insync_user_id") ?? "" : "";

  const collaborators = (externalCollaborators ?? internalCollaborators)
    .filter(c => !removedIds.has(c.id))
    .filter(c => !(c.type === "human" && c.id === currentUserId));

  // ── Toolbar state ───────────────────────────────────────────────────────
  const [query, setQuery]         = useState("");
  const [typeFilter, setTypeFilter] = useState<"all" | "human" | "agent">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">("all");
  const [accessFilter, setAccessFilter] = useState(ACCESS_ALL);
  const [pageSize, setPageSize]   = useState(10);
  const [page, setPage]           = useState(0);

  // ── Filtering ───────────────────────────────────────────────────────────
  const filtered = useMemo(() => {
    let out = collaborators;
    if (typeFilter !== "all") out = out.filter(c => c.type === typeFilter);
    if (statusFilter !== "all") {
      out = out.filter(c => {
        if (c.type === "human") return statusFilter === "active"; // humans are always active
        const agent = c as AgentCollaborator;
        const expired = isExpired(agent.expiresAt);
        const recentlyActive = agent.accessType === "quick_link"
          ? (Date.now() - new Date(agent.addedAt).getTime()) < 2 * 60 * 60 * 1000
          : true;
        const active = !expired && recentlyActive;
        return statusFilter === "active" ? active : !active;
      });
    }
    if (accessFilter !== ACCESS_ALL) {
      out = out.filter(c =>
        c.type === "human" ? c.role === accessFilter : c.capability === accessFilter
      );
    }
    if (query.trim()) {
      const q = query.toLowerCase().trim();
      out = out.filter(c => {
        if (c.type === "human") return c.displayName.toLowerCase().includes(q) || (c.email ?? "").toLowerCase().includes(q);
        return c.agentName.toLowerCase().includes(q) || c.provider.toLowerCase().includes(q);
      });
    }
    return out;
  }, [collaborators, typeFilter, statusFilter, accessFilter, query]);

  const totalPages = Math.ceil(filtered.length / pageSize);
  const paged = filtered.slice(page * pageSize, (page + 1) * pageSize);

  // Reset page when filters change
  const filterKey = `${query}|${typeFilter}|${statusFilter}|${accessFilter}|${pageSize}`;
  const prevFilterKey = useRef(filterKey);
  if (filterKey !== prevFilterKey.current) {
    prevFilterKey.current = filterKey;
    setPage(0);
  }

  // ── Mutations ───────────────────────────────────────────────────────────
  async function handleRevoke(grantId: string, accessType?: string) {
    // Optimistically hide the row immediately
    const all = externalCollaborators ?? internalCollaborators;
    const target = all.find(c => c.type === "agent" && (c as AgentCollaborator).grantId === grantId);
    if (target) setRemovedIds(prev => new Set(prev).add(target.id));
    try {
      if (accessType === "quick_link") {
        const agent = target as AgentCollaborator | undefined;
        if (agent) {
          await authFetch(apiUrl(`/api/documents/${agent.nodeId}/agent-sessions/${grantId}`), { method: "DELETE" });
        }
      } else {
        await revokeGrant(grantId);
      }
      setInternalCollaborators(prev => prev.filter(c => c.type !== "agent" || (c as AgentCollaborator).grantId !== grantId));
      onMutated?.();
    } catch {
      // Restore the row on failure
      if (target) setRemovedIds(prev => { const s = new Set(prev); s.delete(target.id); return s; });
    }
  }

  function handleRemoveHuman(id: string) {
    // Optimistically hide the row immediately
    setRemovedIds(prev => new Set(prev).add(id));
    setInternalCollaborators(prev => prev.filter(c => !(c.type === "human" && c.id === id)));
    authFetch(apiUrl(humanShareEndpoint(nodeType, nodeId, id)), { method: "DELETE" })
      .catch(() => {
        // Restore on failure
        setRemovedIds(prev => { const s = new Set(prev); s.delete(id); return s; });
      });
    onMutated?.();
  }

  async function handleChangeRole(id: string, role: HumanCollaborator["role"]) {
    setInternalCollaborators(prev => prev.map(c =>
      c.type === "human" && c.id === id ? { ...c, role } : c
    ));
    try {
      await authFetch(apiUrl(humanShareEndpoint(nodeType, nodeId, id)), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      onMutated?.();
    } catch { void fetchAll(); }
  }

  async function handleChangeCapability(grantId: string, capability: AgentCollaborator["capability"]) {
    const target = internalCollaborators.find((item) => item.type === "agent" && item.grantId === grantId);
    if (capability === "edit" && !window.confirm(`Allow ${target?.type === "agent" ? target.agentName : grantId} to edit ${nodeType} ${nodeId} directly? Edits apply immediately and appear in the audit log.`)) return;
    setInternalCollaborators(prev => prev.map(c =>
      c.type === "agent" && (c as AgentCollaborator).grantId === grantId ? { ...c, capability } : c
    ));
    try {
      await authFetch(apiUrl(`/api/connector/v1/grants/${grantId}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capability, ...(capability === "edit" ? { confirmDirectEdit: true } : {}) }),
      });
      onMutated?.();
    } catch { void fetchAll(); }
  }

  // ── Access filter options ─────────────────────────────────────────────
  const accessOptions = useMemo(() => {
    const roles = new Set<string>();
    for (const c of collaborators) {
      if (c.type === "human") roles.add(c.role);
      else roles.add(c.capability);
    }
    return Array.from(roles).sort();
  }, [collaborators]);

  const isEmpty = !loading && filtered.length === 0 && !query && typeFilter === "all" && statusFilter === "all" && accessFilter === ACCESS_ALL;
  const hasActiveFilters = query || typeFilter !== "all" || statusFilter !== "all" || accessFilter !== ACCESS_ALL;

  // ── Render ─────────────────────────────────────────────────────────────
  return (
    <div>
      {/* Toolbar — hidden when list is truly empty */}
      {!isEmpty && (
        <div className="collabToolbar">
          <div className="collabToolbarRow">
            <label className="collabSearchField">
              <Search size={13} style={{ flexShrink: 0 }} />
              <input
                type="text"
                placeholder="Search…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
              {query && (
                <button type="button" aria-label="Clear search" onClick={() => setQuery("")}>
                  <X size={12} />
                </button>
              )}
            </label>

            <div className="accessSegmented">
              {([
                { value: "all",   label: "All" },
                { value: "human", label: "People" },
                { value: "agent", label: "Agents" },
              ] as const).map(opt => (
                <button key={opt.value} type="button" onClick={() => setTypeFilter(opt.value)}
                  className={typeFilter === opt.value ? "active" : ""}
                >
                  {opt.value === "human" && <User size={10} />}
                  {opt.value === "agent" && <Bot size={10} />}
                  {opt.label}
                  {opt.value !== "all" && (
                    <span className="accessSegmentedCount">
                      {collaborators.filter(c => c.type === opt.value).length}
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="accessSegmented">
              {([
                { value: "all",      label: "All status" },
                { value: "active",   label: "Active" },
                { value: "inactive", label: "Inactive" },
              ] as const).map(opt => (
                <button key={opt.value} type="button" onClick={() => setStatusFilter(opt.value)}
                  className={`${statusFilter === opt.value ? "active" : ""}${statusFilter === opt.value && opt.value === "active" ? " tone-active" : ""}`}
                >
                  {opt.value !== "all" && (
                    <span className="accessMenuDot" style={{ color: opt.value === "active" ? "#4ade80" : "#475569" }} />
                  )}
                  {opt.label}
                </button>
              ))}
            </div>

            {accessOptions.length > 1 && (
              <AccessDropdown value={accessFilter} options={accessOptions} onChange={v => setAccessFilter(v)} />
            )}

            <div style={{ flex: 1 }} />

            {filtered.length > PAGE_SIZE_OPTIONS[0]! && <PageSizePicker value={pageSize} onChange={setPageSize} />}

            {totalPages > 1 && (
              <div className="collabPagination">
                <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" disabled={page === 0} onClick={() => setPage(p => p - 1)}><ChevronLeft size={13} /></button>
                <span className="collabPaginationInfo">{page + 1} / {totalPages}</span>
                <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" disabled={page >= totalPages - 1} onClick={() => setPage(p => p + 1)}><ChevronRight size={13} /></button>
              </div>
            )}

            {hasActiveFilters && (
              <button type="button" className="accessBtn accessBtn--danger accessBtn--sm" onClick={() => { setQuery(""); setTypeFilter("all"); setStatusFilter("all"); setAccessFilter(ACCESS_ALL); }}>
                <X size={10} /> Clear
              </button>
            )}

            {onAdd && (
              <button type="button" className="accessBtn accessBtn--primary" onClick={onAdd}>
                <Plus size={13} />{addLabel}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Error */}
      {fetchError && (
        <div role="alert" className="agentAccessError" style={{ margin: "0 0 8px" }}>
          {fetchError}
        </div>
      )}

      {/* Table */}
      <div className="collabTableWrap">
        <table className="collabTable">
          <thead>
            <tr>
              {["Collaborator", "Type", "Access", "Added", "Expires", ""].map((label, i) => (
                <th key={i}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading
              ? Array.from({ length: 4 }).map((_, i) => <SkeletonRow key={i} />)
              : paged.length === 0
              ? (
                <tr>
                  <td colSpan={6} style={{ padding: "48px 20px", textAlign: "center" }}>
                    {query || typeFilter !== "all" || statusFilter !== "all" || accessFilter !== ACCESS_ALL ? (
                      <div className="collabMuted">
                        <p style={{ margin: "0 0 8px" }}>No collaborators match your filters.</p>
                        <button type="button" className="accessBtnLink" onClick={() => { setQuery(""); setTypeFilter("all"); setStatusFilter("all"); setAccessFilter(ACCESS_ALL); }}>
                          Clear filters
                        </button>
                      </div>
                    ) : (
                      <div style={{ padding: "16px 0" }}>
                        <div className="collabEmptyIcon">
                          {addIcon ?? <Users size={20} style={{ opacity: 0.5 }} />}
                        </div>
                        <p style={{ margin: "0 0 4px", fontWeight: 600, color: "var(--text-primary)", fontSize: "0.9rem" }}>
                          No collaborators yet
                        </p>
                        <p style={{ margin: "0 0 16px", fontSize: "0.78rem", color: "var(--text-secondary)" }}>
                          Share this {nodeType} to start collaborating.
                        </p>
                        {onAdd && (
                          <button type="button" className="accessBtn accessBtn--primary" onClick={onAdd}>
                            <Plus size={15} />{addLabel}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              )
              : paged.map(c => <CollaboratorRow key={c.type === "agent" ? (c as AgentCollaborator).grantId : c.id} collaborator={c} onRevoke={handleRevoke} onRemove={handleRemoveHuman} onChangeRole={handleChangeRole} onChangeCapability={handleChangeCapability} />)
            }
          </tbody>
        </table>
      </div>

      {/* Bottom pagination — shown only when there are many pages */}
      {!loading && totalPages > 3 && (
        <div className="collabPagination" style={{ justifyContent: "center", marginTop: 10 }}>
          <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" disabled={page === 0} onClick={() => setPage(p => p - 1)}>
            <ChevronLeft size={13} />
          </button>
          <span className="collabPaginationInfo">{page + 1} / {totalPages}</span>
          <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" disabled={page >= totalPages - 1} onClick={() => setPage(p => p + 1)}>
            <ChevronRight size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

// ── Row ───────────────────────────────────────────────────────────────────

function CollaboratorRow({
  collaborator,
  onRevoke,
  onRemove,
  onChangeRole,
  onChangeCapability,
}: {
  collaborator: Collaborator;
  onRevoke: (grantId: string, accessType?: string) => void;
  onRemove: (id: string) => void;
  onChangeRole: (id: string, role: HumanCollaborator["role"]) => void;
  onChangeCapability: (grantId: string, cap: AgentCollaborator["capability"]) => void;
}) {
  const isAgent = collaborator.type === "agent";
  const agent = isAgent ? (collaborator as AgentCollaborator) : null;
  const human = !isAgent ? (collaborator as HumanCollaborator) : null;
  const expired = agent ? isExpired(agent.expiresAt) : false;
  const isQuickLink = agent?.accessType === "quick_link";
  const isOwner = human?.role === "owner";
  const isRecentlyActive = isQuickLink && agent?.addedAt
    ? (Date.now() - new Date(agent.addedAt).getTime()) < 2 * 60 * 60 * 1000
    : false;

  return (
    <tr className={expired ? "expired" : ""}>
      {/* ── Collaborator ─────────────────────────────────────────────────── */}
      <td style={{ minWidth: 200 }}>
        <div className="collabRowMain">
          <div className={`collabAvatar${isAgent ? " collabAvatar--agent" : ""}`} style={!isAgent ? ({ "--avatar-bg": human?.avatarColor ?? "#6366f1" } as React.CSSProperties) : undefined}>
            {isAgent
              ? <Bot size={14} color="#a855f7" />
              : <span className="collabAvatarInitial">{human!.displayName.charAt(0).toUpperCase()}</span>
            }
            {isQuickLink && (
              <span
                title={isRecentlyActive ? "Active in last 2h" : "Inactive"}
                className={`collabPresenceDot${isRecentlyActive ? " active" : ""}`}
              />
            )}
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="collabName">{isAgent ? agent!.agentName : human!.displayName}</div>
            <div className="collabSubtitle">
              {isAgent ? (isQuickLink ? "MCP quick link" : agent!.provider) : (human!.email ?? "")}
            </div>
          </div>
        </div>
      </td>

      {/* ── Type ─────────────────────────────────────────────────────────── */}
      <td style={{ minWidth: 80 }}>
        <span
          className="accessPill"
          style={pillVars(isAgent
            ? { bg: "rgba(168,85,247,0.09)", color: "#c084fc", border: "rgba(168,85,247,0.2)" }
            : { bg: "rgba(148,163,184,0.08)", color: "var(--text-secondary)", border: "rgba(148,163,184,0.15)" })}
        >
          {isAgent ? <Bot size={9} /> : <User size={9} />}
          {isAgent ? "AI Agent" : "Member"}
        </span>
      </td>

      {/* ── Access ───────────────────────────────────────────────────────── */}
      <td style={{ minWidth: 110 }}>
        <AccessBadge collaborator={collaborator} onChangeRole={onChangeRole} onChangeCapability={onChangeCapability} />
      </td>

      {/* ── Added ────────────────────────────────────────────────────────── */}
      <td style={{ minWidth: 90 }} title={exactDate(collaborator.addedAt)}>
        <span className="collabMuted">{relativeTime(collaborator.addedAt)}</span>
      </td>

      {/* ── Expires ──────────────────────────────────────────────────────── */}
      <td style={{ minWidth: 90 }}>
        {isAgent && agent!.expiresAt ? (
          expired ? (
            <span title={exactDate(agent!.expiresAt)} className="collabExpired">
              <span className="collabExpiredDot" /> Expired
            </span>
          ) : (
            <span title={exactDate(agent!.expiresAt)} className="collabMuted">{relativeTime(agent!.expiresAt)}</span>
          )
        ) : (
          <span className="collabDim">—</span>
        )}
      </td>

      {/* ── Action ───────────────────────────────────────────────────────── */}
      <td style={{ width: 44, textAlign: "right" }}>
        {!isOwner && (
          <button
            type="button"
            className="collabRemoveBtn"
            title={isAgent ? (isQuickLink ? "Disconnect session" : "Revoke access") : "Remove member"}
            onClick={() => isAgent
              ? onRevoke((collaborator as AgentCollaborator).grantId, agent?.accessType)
              : onRemove(collaborator.id)
            }
          >
            <X size={12} />
          </button>
        )}
      </td>
    </tr>
  );
}

// ── Access level dropdown ─────────────────────────────────────────────────

function accessLabel(a: string) {
  return a === "propose_edit" ? "Propose edit" : a.charAt(0).toUpperCase() + a.slice(1);
}

function AccessDropdown({ value, options, onChange }: {
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  const active = value !== ACCESS_ALL;
  return (
    <div ref={ref} className="accessMenuAnchor">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="accessBtn accessBtn--sm"
        style={active ? { borderColor: "var(--accent-color)", background: "color-mix(in srgb, var(--accent-color) 8%, transparent)", color: "var(--accent-color)" } : undefined}
      >
        {active ? accessLabel(value) : "Access level"}
        <ChevronDown size={11} style={{ opacity: 0.7, transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s" }} />
      </button>
      {open && (
        <div className="accessMenu">
          {[{ v: ACCESS_ALL, label: "All access" }, ...options.map(o => ({ v: o, label: accessLabel(o) }))].map(({ v, label }) => (
            <button key={v} type="button" className={`accessMenuItem${value === v ? " active" : ""}`} onClick={() => { onChange(v); setOpen(false); }}>
              {label}
              {value === v && <span className="accessMenuDot" style={{ background: "var(--accent-color)" }} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Page size picker ──────────────────────────────────────────────────────

function PageSizePicker({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  return (
    <div ref={ref} className="accessMenuAnchor">
      <button type="button" onClick={() => setOpen(o => !o)} className="accessBtn accessBtn--sm">
        {value} / page <ChevronDown size={10} style={{ opacity: 0.6, transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s" }} />
      </button>
      {open && (
        <div className="accessMenu accessMenu--right">
          {PAGE_SIZE_OPTIONS.map(n => (
            <button key={n} type="button" className={`accessMenuItem${value === n ? " active" : ""}`} onClick={() => { onChange(n); setOpen(false); }}>
              {n} rows
              {value === n && <span className="accessMenuDot" style={{ background: "var(--accent-color)" }} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// CollaboratorsTableProps is already exported on the type definition above.
