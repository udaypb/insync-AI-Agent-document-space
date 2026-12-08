"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { ArrowLeft, Bot, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  listAgentProfiles,
  listConnections,
  revokeAgentProfile,
  type AgentProfile,
  type ConnectorConnection,
} from "../agent-access-api.js";
import { InlinePersonaForm } from "../workspace-roster-table.js";
import { safeAgentLabel } from "../../../../lib/agent-label.js";

function ConnectionPersonaCard({
  connection,
  profiles,
  onChanged,
}: {
  connection: ConnectorConnection;
  profiles: AgentProfile[];
  onChanged: () => void;
}) {
  const [formMode, setFormMode] = useState<"none" | "add" | string>("none");
  const [removingId, setRemovingId] = useState<string | null>(null);
  const label = safeAgentLabel([connection.agentName, connection.provider], "MCP client", connection.connectionId, connection.clientId);
  const editingProfile = formMode !== "none" && formMode !== "add" ? profiles.find((p) => p.agentProfileId === formMode) ?? null : null;

  async function remove(profileId: string) {
    setRemovingId(profileId);
    try {
      await revokeAgentProfile(profileId);
      onChanged();
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <article className="personaManagerCard">
      <div className="personaManagerCardHead">
        <span className="personaManagerCardIcon"><Bot size={16} color="var(--color-agent)" /></span>
        <div>
          <strong>{label}</strong>
          <div className="rosterMuted">{safeAgentLabel([connection.provider], "MCP client", connection.clientId)}</div>
        </div>
      </div>
      <ul className="rosterPersonaManagerList">
        {profiles.map((profile) => (
          <li key={profile.agentProfileId}>
            <span className="rosterPersonaManagerName">
              {safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId)}
              {profile.isDefault && <span className="accessPill accessPill--default">Default</span>}
              {profile.description && <span className="personaManagerDesc">{profile.description}</span>}
            </span>
            <span className="rosterPersonaManagerActions">
              <button type="button" className="rosterIconBtn" aria-label={`Edit ${safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId)}`} onClick={() => setFormMode(profile.agentProfileId)}>
                <Pencil size={12} />
              </button>
              {!profile.isDefault && (
                <button type="button" className="rosterIconBtn rosterIconBtn--danger" aria-label={`Remove ${safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId)}`} disabled={removingId === profile.agentProfileId} onClick={() => void remove(profile.agentProfileId)}>
                  <Trash2 size={12} />
                </button>
              )}
            </span>
          </li>
        ))}
        {profiles.length === 0 && <li className="rosterMuted">No personas yet.</li>}
      </ul>
      {formMode === "none" ? (
        <button type="button" className="accessBtn accessBtn--dashed accessBtn--sm" onClick={() => setFormMode("add")}>
          <Plus size={12} /> Add persona
        </button>
      ) : (
        <InlinePersonaForm
          connectionId={connection.connectionId}
          editingProfile={editingProfile}
          onDone={() => { setFormMode("none"); onChanged(); }}
          onCancel={() => setFormMode("none")}
        />
      )}
    </article>
  );
}

function ManagePersonasPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const workspaceId = searchParams?.get("workspaceId") ?? null;
  const [connections, setConnections] = useState<ConnectorConnection[]>([]);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextConnections, nextProfiles] = await Promise.all([listConnections(), listAgentProfiles()]);
      setConnections(nextConnections);
      setProfiles(workspaceId ? nextProfiles.filter((p) => p.workspaceId === workspaceId && p.status === "active") : nextProfiles.filter((p) => p.status === "active"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load personas.");
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => { void load(); }, [load, version]);

  const connectionsForWorkspace = workspaceId
    ? connections.filter((c) => c.workspaceId === workspaceId)
    : connections;

  return (
    <main className="homeShell accessShell">
      <header className="topBar">
        <a className="brand" href="/" aria-label="Insync home">
          <img src="/logo.svg" alt="" width={36} height={36} />
          <span>Insync</span>
        </a>
      </header>
      <section className="accessHero" style={{ padding: "24px 32px 0", maxWidth: 900, margin: "0 auto", width: "100%" }}>
        <button type="button" className="accessBtnLink" onClick={() => router.push(`/dashboard/access${workspaceId ? `?workspaceId=${workspaceId}` : ""}`)} style={{ display: "inline-flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
          <ArrowLeft size={14} /> Back to Access Control
        </button>
        <h1>Manage personas</h1>
        <p>Every agent persona across your connected AI clients, in one place.</p>
      </section>
      <div className="accessContent" style={{ maxWidth: 900 }}>
        {error && <p className="accessBanner" role="alert">{error}</p>}
        {loading ? (
          <p className="accessRosterMessage">Loading personas…</p>
        ) : connectionsForWorkspace.length === 0 ? (
          <p className="accessRosterMessage">No connected agents yet.</p>
        ) : (
          <div className="personaManagerGrid">
            {connectionsForWorkspace.map((connection) => (
              <ConnectionPersonaCard
                key={connection.connectionId}
                connection={connection}
                profiles={profiles.filter((p) => p.connectionId === connection.connectionId)}
                onChanged={() => setVersion((v) => v + 1)}
              />
            ))}
          </div>
        )}
      </div>
    </main>
  );
}

export default function ManagePersonasPage() {
  return (
    <Suspense fallback={<div style={{ padding: "20px" }}>Loading personas...</div>}>
      <ManagePersonasPageInner />
    </Suspense>
  );
}
