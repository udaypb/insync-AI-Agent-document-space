"use client";

/**
 * useCollaborators — single source of truth for document collaborator data.
 *
 * All components that need the collaborator list (presence bubbles, CollaboratorsTable,
 * mention suggestions, audit log) consume this hook. The first consumer for a given
 * documentId triggers the fetch; subsequent consumers share the cached result.
 *
 * API:
 *   const { collaborators, loading, error, refresh } = useCollaborators(documentId);
 *
 * Mutations (remove / role-change) should call `refresh()` after they complete so
 * every consumer sees the updated list without a page reload.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { authFetch } from "./api.js";
import { safeAgentLabel } from "./agent-label.js";
import { apiUrl } from "../app/document/editor-endpoints.js";
import { listActiveGrants } from "../app/dashboard/access/agent-access-api.js";
import type { AgentCollaborator, Collaborator, HumanCollaborator } from "../types/collaborators.js";

// ── Module-level cache ────────────────────────────────────────────────────────
// Shared across all hook instances for the same documentId so we never issue
// duplicate requests when multiple components mount simultaneously.

type CacheEntry = {
  data: Collaborator[];
  fetchedAt: number;
  inflight: Promise<Collaborator[]> | null;
};

const cache = new Map<string, CacheEntry>();

// Listeners per documentId — called when the cache entry is updated
const listeners = new Map<string, Set<() => void>>();

function notify(documentId: string) {
  listeners.get(documentId)?.forEach(fn => fn());
}

// ── Core fetch ────────────────────────────────────────────────────────────────

async function fetchCollaborators(documentId: string): Promise<Collaborator[]> {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const [humanRes, grantsData, sessionsRes] = await Promise.allSettled([
    authFetch(apiUrl(`/api/documents/${documentId}/collaborators`)),
    listActiveGrants(),
    authFetch(apiUrl(`/api/documents/${documentId}/agent-sessions?since=${encodeURIComponent(since24h)}`)),
  ]);

  const humans: HumanCollaborator[] = [];
  if (humanRes.status === "fulfilled" && humanRes.value.ok) {
    const d = await humanRes.value.json() as {
      collaborators?: { userId: string; displayName: string; role: string; addedAt: string; avatarColor?: string }[];
    };
    for (const c of d.collaborators ?? []) {
      const human: HumanCollaborator = {
        type: "human",
        id: c.userId,
        displayName: c.displayName,
        role: (c.role as HumanCollaborator["role"]) || "viewer",
        addedAt: c.addedAt,
        nodeType: "document",
        nodeId: documentId,
      };
      if (c.avatarColor !== undefined) human.avatarColor = c.avatarColor;
      humans.push(human);
    }
  }

  const agents: AgentCollaborator[] = [];
  if (grantsData.status === "fulfilled") {
    for (const g of grantsData.value) {
      const matchesDoc = g.documentId === documentId || g.nodeId === documentId;
      if (!matchesDoc) continue;
      const legacyScopes: string[] = (g as unknown as Record<string, string[]>)["scopes"] ?? [];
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
        nodeType: "document",
        nodeId: documentId,
        approvedByUserId: (g as unknown as Record<string, string>)["approvedByUserId"] || "human",
        addedAt: g.createdAt,
        accessType: ((g as unknown as Record<string, string>)["accessType"] as AgentCollaborator["accessType"]) ?? "oauth",
      };
      if (g.expiresAt !== undefined) agent.expiresAt = g.expiresAt;
      agents.push(agent);
    }
  }

  // Merge quick-link sessions
  if (sessionsRes.status === "fulfilled" && sessionsRes.value.ok) {
    const d = await sessionsRes.value.json() as {
      sessions?: { sessionId: string; displayName: string; agentType: string; cap: string; connectedAt: string; accessType?: string }[];
    };
    const grantIds = new Set(agents.map(a => a.id));
    for (const s of d.sessions ?? []) {
      if (grantIds.has(s.sessionId)) continue;
      agents.push({
        type: "agent",
        id: s.sessionId,
        agentName: s.displayName,
        provider: s.agentType !== "unknown" ? s.agentType : "mcp",
        capability: (s.cap as AgentCollaborator["capability"]) ?? "read",
        grantId: s.sessionId,
        nodeType: "document",
        nodeId: documentId,
        approvedByUserId: "quick_link",
        addedAt: s.connectedAt,
        accessType: (s.accessType as AgentCollaborator["accessType"]) ?? "quick_link",
      });
    }
  }

  return [...humans, ...agents].sort(
    (a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime()
  );
}

// ── Shared refresh function ───────────────────────────────────────────────────

async function doRefresh(documentId: string): Promise<void> {
  const entry = cache.get(documentId) ?? { data: [], fetchedAt: 0, inflight: null };
  if (entry.inflight) {
    await entry.inflight;
    return;
  }
  const promise = fetchCollaborators(documentId).then(data => {
    cache.set(documentId, { data, fetchedAt: Date.now(), inflight: null });
    notify(documentId);
    return data;
  }).catch(() => {
    const current = cache.get(documentId);
    if (current) cache.set(documentId, { ...current, inflight: null });
    return [] as Collaborator[];
  });
  cache.set(documentId, { ...entry, inflight: promise });
  await promise;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export type UseCollaboratorsReturn = {
  collaborators: Collaborator[];
  loading: boolean;
  error: string | null;
  /** Imperatively re-fetch and notify all consumers. Call after any mutation. */
  refresh: () => Promise<void>;
};

const POLL_INTERVAL_MS = 30_000;

export function useCollaborators(documentId: string): UseCollaboratorsReturn {
  const [, forceRender] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!cache.get(documentId)?.data.length);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Register as a listener so we re-render when cache updates
  useEffect(() => {
    if (!listeners.has(documentId)) listeners.set(documentId, new Set());
    const set = listeners.get(documentId)!;
    const fn = () => { if (mountedRef.current) forceRender(n => n + 1); };
    set.add(fn);
    return () => { set.delete(fn); };
  }, [documentId]);

  // Initial fetch + poll
  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      const cached = cache.get(documentId);
      const stale = !cached || Date.now() - cached.fetchedAt > POLL_INTERVAL_MS;
      if (stale) {
        if (mountedRef.current) setLoading(true);
        try {
          await doRefresh(documentId);
        } catch (e) {
          if (!cancelled && mountedRef.current) setError(e instanceof Error ? e.message : "Failed to load collaborators");
        } finally {
          if (!cancelled && mountedRef.current) setLoading(false);
        }
      }
    };

    void run();
    const interval = setInterval(() => { if (!cancelled) void doRefresh(documentId); }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [documentId]);

  const refresh = useCallback(async () => {
    if (mountedRef.current) setLoading(true);
    try {
      await doRefresh(documentId);
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : "Failed to refresh");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [documentId]);

  const cached = cache.get(documentId);
  return {
    collaborators: cached?.data ?? [],
    loading,
    error,
    refresh,
  };
}
