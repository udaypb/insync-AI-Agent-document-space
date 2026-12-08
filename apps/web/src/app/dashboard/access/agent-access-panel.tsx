"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, Check, ChevronDown, Clock3, Code2, Copy, Globe, MessageSquare, Monitor, Pencil, Plus, RefreshCw, Search, Terminal, Trash2, UserPlus, X } from "lucide-react";
import {
  approveAccessRequest,
  approveSessionPairing,
  createAgentProfile,
  createGrant,
  denyAccessRequest,
  formatConnectorExpiry,
  listAgentProfiles,
  listActiveGrants,
  listConnections,
  listPendingAccessRequests,
  listPendingSessionPairings,
  revokeAgentProfile,
  revokeGrant,
  scopeLabel,
  updateAgentProfile,
  type AgentProfile,
  type ConnectorAccessRequest,
  type ConnectorConnection,
  type ConnectorGrant,
  type SessionPairing,
} from "./agent-access-api.js";
import { AGENT_CAPABILITY_OPTIONS } from "../../../components/collaborators-table.js";
import { SelectMenu } from "../../../components/select-menu.js";
import { safeAgentLabel } from "../../../lib/agent-label.js";

interface AgentAccessPanelProps {
  version?: number;
  onMutated?: () => void;
  embedded?: boolean;
  /** When provided, pre-fills the grant form and filters the lists to this document. */
  documentId?: string | undefined;
  /** Node type for the grant form — defaults to "document" when documentId is provided. */
  nodeType?: "workspace" | "folder" | "document";
  /** Node ID override — defaults to documentId when provided. */
  nodeId?: string;
  /** Human-readable label for the grant target shown in the form. */
  nodeLabel?: string;
}

export interface AgentRowManagementProps {
  connection: ConnectorConnection;
  profiles: AgentProfile[];
  pairings: SessionPairing[];
  resources: { nodeType: "workspace" | "folder" | "document"; nodeId: string; nodeLabel: string }[];
  onChanged: () => void;
}

// ── Add Grant Form ────────────────────────────────────────────────────────

const EXPIRY_OPTIONS: { value: "8h" | "24h"; label: string; seconds: number | undefined }[] = [
  { value: "8h",  label: "8 hours",  seconds: 8 * 3600 },
  { value: "24h", label: "24 hours", seconds: 24 * 3600 },
];

function AddGrantForm({
  connections,
  profiles,
  nodeType,
  nodeId,
  nodeLabel,
  onGranted,
}: {
  connections: ConnectorConnection[];
  profiles: AgentProfile[];
  nodeType: "workspace" | "folder" | "document";
  nodeId: string;
  nodeLabel: string;
  onGranted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [agentProfileId, setAgentProfileId] = useState("");
  const [capability, setCapability] = useState<"read" | "comment" | "propose_edit" | "edit">("propose_edit");
  const [expiry, setExpiry] = useState<"8h" | "24h">("8h");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const profile = profiles.find((item) => item.agentProfileId === agentProfileId);
    if (!profile) { setError("Select a registered agent persona."); return; }
    setSaving(true);
    setError(null);
    try {
      const expiresInSeconds = EXPIRY_OPTIONS.find((o) => o.value === expiry)?.seconds;
      await createGrant({
        connectionId: profile.connectionId,
        agentProfileId: profile.agentProfileId,
        nodeType,
        nodeId,
        capability,
        confirmationLabel: `${profile.displayName} on ${nodeLabel} (${nodeId})`,
        ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
      });
      setSuccess(true);
      setOpen(false);
      onGranted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create grant.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button type="button" className="accessBtn accessBtn--dashed" onClick={() => setOpen(true)}>
        <Plus size={13} /> Add {nodeType} agent grant
      </button>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="agentGrantForm">
      <div className="agentGrantFormHeader">
        <strong>Grant {nodeType} access to {nodeLabel}</strong>
        <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" aria-label="Close" onClick={() => setOpen(false)}>
          <X size={14} />
        </button>
      </div>

      {connections.length === 0 ? (
        <div className="agentGrantEmpty">
          <p>
            No connected agents yet. Once an agent completes the Insync MCP authorization flow, it appears here and can be granted access to this {nodeType}.
          </p>
          <button type="button" className="accessBtn" onClick={() => setOpen(false)}>
            Back to Access Control
          </button>
        </div>
      ) : profiles.length === 0 ? (
        <div className="agentGrantEmpty">
          <p>Create an agent persona below before granting permanent access.</p>
          <button type="button" className="accessBtn" onClick={() => setOpen(false)}>
            Back to personas
          </button>
        </div>
      ) : (
        <>
          <div className="agentFormField">
            <label id="agent-persona-label">Agent persona</label>
            <SelectMenu
              ariaLabel="Agent persona"
              value={agentProfileId}
              placeholder="Select persona…"
              onChange={setAgentProfileId}
              options={profiles.filter((profile) => profile.status === "active").map(profile => {
                const connection = connections.find((item) => item.connectionId === profile.connectionId);
                return { value: profile.agentProfileId, label: `${safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId, connection?.clientId)} — ${safeAgentLabel([connection?.provider], "MCP", connection?.clientId)}` };
              })}
            />
          </div>

          <div className="agentFormField">
            <label id="agent-capability-label">Capability</label>
            <SelectMenu
              ariaLabel="Capability"
              value={capability}
              onChange={setCapability}
              options={AGENT_CAPABILITY_OPTIONS}
            />
          </div>

          <div className="agentFormField">
            <label id="agent-expiry-label">Expires</label>
            <SelectMenu
              ariaLabel="Expires"
              value={expiry}
              onChange={setExpiry}
              options={EXPIRY_OPTIONS.map(o => ({ value: o.value, label: o.label }))}
            />
          </div>

          {error && <div role="alert" className="accessBanner">{error}</div>}

          <div className="agentFormActions">
            <button type="button" className="accessBtn accessBtn--ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="accessBtn accessBtn--primary" disabled={saving || success}>
              {success ? <><Check size={13} /> Granted</> : saving ? "Saving…" : "Grant access"}
            </button>
          </div>
        </>
      )}
    </form>
  );
}

function CreateProfileForm({
  connection,
  onCreated,
}: {
  connection: ConnectorConnection;
  onCreated: () => void;
}) {
  const defaultName = safeAgentLabel([connection.agentName], "Document review agent", connection.clientId, connection.connectionId);
  const [open, setOpen] = useState(false);
  const [displayName, setDisplayName] = useState(defaultName);
  const [description, setDescription] = useState("Reviews documents, comments, and proposes edits when granted access.");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await createAgentProfile({
        connectionId: connection.connectionId,
        displayName: displayName.trim(),
        description: description.trim(),
      });
      setOpen(false);
      onCreated();
    } catch (profileError) {
      setError(profileError instanceof Error ? profileError.message : "Unable to create agent persona.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button type="button" className="accessBtn accessBtn--sm" onClick={() => setOpen(true)}>
        <UserPlus size={13} /> Create persona
      </button>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="accessInlineForm">
      <input
        value={displayName}
        onChange={(e) => setDisplayName(e.target.value)}
        maxLength={80}
        placeholder="Agent persona name"
        aria-label="Agent persona name"
      />
      <textarea
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        maxLength={240}
        rows={2}
        placeholder="What this persona should be used for"
        aria-label="Persona description"
      />
      {error && <div role="alert" className="accessBanner">{error}</div>}
      <div className="agentFormActions">
        <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button type="submit" className="accessBtn accessBtn--primary accessBtn--sm" disabled={saving || !displayName.trim()}>
          {saving ? "Saving..." : "Save persona"}
        </button>
      </div>
    </form>
  );
}

function PersonaRow({
  profile,
  onChanged,
}: {
  profile: AgentProfile;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [displayName, setDisplayName] = useState(safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId));
  const [description, setDescription] = useState(profile.description || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function startEdit() {
    setDisplayName(safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId));
    setDescription(profile.description || "");
    setError(null);
    setEditing(true);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await updateAgentProfile(profile.agentProfileId, { displayName: displayName.trim(), description: description.trim() });
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update persona.");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setSaving(true);
    setError(null);
    try {
      await revokeAgentProfile(profile.agentProfileId);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to remove persona.");
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <form onSubmit={(e) => void save(e)} className="accessInlineForm">
        <input
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          maxLength={80}
          placeholder="Agent persona name"
          aria-label="Agent persona name"
        />
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={240}
          rows={2}
          placeholder="What this persona should be used for"
          aria-label="Persona description"
        />
        {error && <div role="alert" className="accessBanner">{error}</div>}
        <div className="agentFormActions">
          <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={() => setEditing(false)}>
            Cancel
          </button>
          <button type="submit" className="accessBtn accessBtn--primary accessBtn--sm" disabled={saving || !displayName.trim()}>
            {saving ? "Saving…" : "Save persona"}
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="agentPersonaRow">
      <Bot size={16} color="var(--color-agent)" />
      <div className="agentIdentity">
        <strong>{safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId)}</strong>
        <div className="agentPersonaDesc">{profile.description || "No persona description set."}</div>
        {error && <div role="alert" className="accessBanner">{error}</div>}
      </div>
      <div className="agentPersonaActions">
        <span className="accessPill">{profile.isDefault ? "Default" : "Custom"}</span>
        <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" aria-label={`Edit ${safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId)}`} onClick={startEdit}>
          <Pencil size={13} />
        </button>
        <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" aria-label={`Remove ${safeAgentLabel([profile.displayName], "AI agent", profile.agentProfileId)}`} onClick={() => void remove()} disabled={saving}>
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function ConnectedPersonas({
  connections,
  profiles,
  onChanged,
}: {
  connections: ConnectorConnection[];
  profiles: AgentProfile[];
  onChanged: () => void;
}) {
  const noConnections = connections.length === 0;

  return (
    <div className="agentSection">
      <div className="agentSectionHeadRow">
        <h3 className="agentSectionLabel">{noConnections ? "Connected AI agents (MCP clients)" : `Connected AI agents (MCP clients) (${connections.length})`}</h3>
      </div>
      {noConnections ? (
        <div className="agentEmptyState">
          <span className="agentEmptyStateIcon" aria-hidden="true"><Bot size={18} /></span>
          <div className="agentEmptyStateText">
            <strong>No agents connected yet</strong>
            <span>Follow the setup steps above to get started.</span>
          </div>
        </div>
      ) : (
        <div className="agentConnectionList">
          {connections.map((connection) => {
            const connectionProfiles = profiles.filter((profile) => profile.connectionId === connection.connectionId);
            return (
              <article key={connection.connectionId} className="agentCard">
                <div className="agentCardTop">
                  <div>
                    <strong>{safeAgentLabel([connectionProfiles[0]?.displayName, connection.agentName, connection.provider], "MCP client", connection.clientId, connection.connectionId)}</strong>
                    <div className="agentConnectionMeta">Connected AI agent</div>
                  </div>
                  <CreateProfileForm connection={connection} onCreated={onChanged} />
                </div>
                <div className="agentPersonaList">
                  {connectionProfiles.length === 0 ? (
                    <p className="agentEmptyNote">No registered personas for this connection.</p>
                  ) : connectionProfiles.map((profile) => (
                    <PersonaRow key={profile.agentProfileId} profile={profile} onChanged={onChanged} />
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PendingSessionPairing({
  pairing, profiles, connections, onApproved,
}: {
  pairing: SessionPairing;
  profiles: AgentProfile[];
  connections: ConnectorConnection[];
  onApproved: () => void;
}) {
  const [code, setCode] = useState("");
  const [agentProfileId, setAgentProfileId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connection = connections.find((item) => item.connectionId === pairing.connectionId);
  const availableProfiles = profiles.filter((profile) => profile.connectionId === pairing.connectionId && profile.status === "active");
  const [expired, setExpired] = useState(() => !(Date.parse(pairing.expiresAt) > Date.now()));

  useEffect(() => {
    const remaining = Date.parse(pairing.expiresAt) - Date.now();
    if (!(remaining > 0)) { setExpired(true); return; }
    const timer = window.setTimeout(() => setExpired(true), Math.min(remaining, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [pairing.expiresAt]);

  async function approve(event: React.FormEvent) {
    event.preventDefault();
    if (!code.trim() || !availableProfiles.some((profile) => profile.agentProfileId === agentProfileId) || !(Date.parse(pairing.expiresAt) > Date.now())) return;
    setSaving(true);
    setError(null);
    try {
      await approveSessionPairing(pairing.pairingId, code.trim(), agentProfileId);
      setCode("");
      onApproved();
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : "Unable to approve pairing.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void approve(event)} className="agentCard">
      <div className="agentCardTop">
        <Bot size={18} color="var(--color-agent)" />
        <div className="agentIdentity">
          <strong>{safeAgentLabel([connection?.agentName, connection?.provider], "MCP client", connection?.clientId, connection?.connectionId)}</strong>
          <div className="agentIdentityMeta">Pairing request {pairing.pairingId}</div>
        </div>
      </div>
      <p className="agentEmptyNote">Enter the code shown in this agent session, then choose its persona. Pairing does not grant document access.</p>
      <div className="agentFormField">
        <label htmlFor={`pairing-code-${pairing.pairingId}`}>Code from agent session</label>
        <input
          id={`pairing-code-${pairing.pairingId}`}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          autoComplete="off"
          maxLength={16}
          placeholder="Enter pairing code"
        />
      </div>
      <div className="agentFormField">
        <label>Agent persona</label>
        <SelectMenu
          ariaLabel={`Persona for pairing ${pairing.pairingId}`}
          value={agentProfileId}
          placeholder="Select persona…"
          onChange={setAgentProfileId}
          options={availableProfiles.map((profile) => ({ value: profile.agentProfileId, label: profile.displayName }))}
        />
      </div>
      <div className="agentMeta"><Clock3 size={12} /> Expires {formatConnectorExpiry(pairing.expiresAt)}</div>
      {expired && <p role="status">This pairing has expired. Request a new code from the agent.</p>}
      {error && <div role="alert" className="accessBanner">{error}</div>}
      <button type="submit" className="accessBtn accessBtn--primary" disabled={saving || expired || !code.trim() || !availableProfiles.some((profile) => profile.agentProfileId === agentProfileId)}>
        <Check size={13} /> {saving ? "Pairing…" : "Approve session pairing"}
      </button>
    </form>
  );
}

export function AgentRowManagement({
  connection,
  profiles,
  pairings,
  resources,
  onChanged,
}: AgentRowManagementProps) {
  const [resourceKey, setResourceKey] = useState("");
  const connectionProfiles = profiles.filter((profile) =>
    profile.connectionId === connection.connectionId && profile.status === "active"
  );
  const connectionPairings = pairings.filter((pairing) => pairing.connectionId === connection.connectionId);
  const selectedResource = resources.find((resource) => `${resource.nodeType}:${resource.nodeId}` === resourceKey);
  const nonOpaqueAgentName = connection.agentName !== connection.connectionId && connection.agentName !== connection.clientId
    ? connection.agentName
    : undefined;
  const friendlyName = connectionProfiles[0]?.displayName || connection.provider || nonOpaqueAgentName || "MCP client";

  return (
    <details className="agentRosterManager">
      <summary aria-label={`Manage ${friendlyName}`}>Manage</summary>
      <div className="agentRosterManagerBody">
        <div className="agentRosterManagerHeading">
          <strong>{friendlyName}</strong>
          <CreateProfileForm connection={connection} onCreated={onChanged} />
        </div>
        {connectionProfiles.length > 0 && (
          <div className="agentPersonaList">
            {connectionProfiles.map((profile) => (
              <PersonaRow key={profile.agentProfileId} profile={profile} onChanged={onChanged} />
            ))}
          </div>
        )}
        {connectionPairings.map((pairing) => (
          <PendingSessionPairing
            key={pairing.pairingId}
            pairing={pairing}
            profiles={connectionProfiles}
            connections={[connection]}
            onApproved={onChanged}
          />
        ))}
        <div className="agentFormField agentRosterTargetPicker">
          <label>Grant target</label>
          <SelectMenu
            ariaLabel="Grant target"
            value={resourceKey}
            placeholder="Choose workspace, folder, or document…"
            onChange={setResourceKey}
            options={resources.map((resource) => ({
              value: `${resource.nodeType}:${resource.nodeId}`,
              label: `${resource.nodeLabel} — ${resource.nodeType}`,
            }))}
          />
        </div>
        {selectedResource && <AddGrantForm
          connections={[connection]}
          profiles={connectionProfiles}
          nodeType={selectedResource.nodeType}
          nodeId={selectedResource.nodeId}
          nodeLabel={selectedResource.nodeLabel}
          onGranted={onChanged}
        />}
      </div>
    </details>
  );
}

function McpConnectionSteps() {
  const endpoint = "https://insyncdocs.com/mcp/";
  const claudeCommand = `claude mcp add --transport http insync ${endpoint}`;
  const codexCommand = `codex mcp add insync --url ${endpoint}`;
  const catalog = [
    {
      id: "claude-code",
      name: "Claude Code",
      icon: Terminal,
      searchTerms: "terminal cli",
      instruction: "Run this command in your terminal.",
      value: claudeCommand,
      buttonLabel: "Copy command",
      copyLabel: "Copy Claude Code command",
      copiedStatus: "Claude Code command copied.",
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      icon: Monitor,
      searchTerms: "app connector",
      instruction: "Add a custom connector named InSync.",
      value: endpoint,
      buttonLabel: "Copy URL",
      copyLabel: "Copy Claude Desktop connector URL",
      copiedStatus: "Claude Desktop connector URL copied.",
      tutorialUrl: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
      tutorialLabel: "Claude Desktop setup guide ↗",
    },
    {
      id: "chatgpt",
      name: "ChatGPT",
      icon: MessageSquare,
      searchTerms: "openai chatgpt plugin",
      instruction: "In Plugins, add a custom MCP server with this URL.",
      value: endpoint,
      buttonLabel: "Copy URL",
      copyLabel: "Copy ChatGPT MCP URL",
      copiedStatus: "ChatGPT MCP URL copied.",
      tutorialUrl: "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt",
      tutorialLabel: "ChatGPT setup guide ↗",
    },
    {
      id: "codex",
      name: "Codex",
      icon: Code2,
      searchTerms: "openai codex cli terminal",
      instruction: "Run this command in your terminal.",
      value: codexCommand,
      buttonLabel: "Copy command",
      copyLabel: "Copy Codex command",
      copiedStatus: "Codex command copied.",
      tutorialUrl: "https://developers.openai.com/learn/docs-mcp",
      tutorialLabel: "Codex MCP guide ↗",
    },
    {
      id: "other-agent",
      name: "Other AI agent",
      icon: Globe,
      searchTerms: "other self hosted custom ai agent mcp url",
      instruction: "Paste this MCP URL into your agent's connection settings.",
      value: endpoint,
      buttonLabel: "Copy URL",
      copyLabel: "Copy MCP URL for another AI agent",
      copiedStatus: "MCP URL copied.",
    },
  ];
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [catalogSearch, setCatalogSearch] = useState("");
  const catalogRef = useRef<HTMLDivElement>(null);
  const [hasMoreAgents, setHasMoreAgents] = useState(true);
  const query = catalogSearch.trim().toLowerCase();
  const matchingAgents = catalog.filter((agent) => `${agent.name} ${agent.searchTerms}`.toLowerCase().includes(query));

  useEffect(() => {
    const list = catalogRef.current;
    if (!list) return;
    list.scrollTop = 0;
    const update = () => setHasMoreAgents(list.scrollHeight - list.scrollTop > list.clientHeight + 2);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(list);
    return () => observer.disconnect();
  }, [catalogSearch]);

  async function copy(value: string, label: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied(null), 1400);
    } catch {
      setCopied(null);
      setCopyError("Copy failed. Select and copy the value manually.");
    }
  }

  return (
    <section className="mcpSetupGuide" aria-labelledby="mcp-setup-title">
      <div className="mcpSetupIntro">
        <h3 id="mcp-setup-title">Connect InSync to your AI agents</h3>
      </div>

      <ol className="mcpSetupSteps">
        <li className="mcpSetupStep">
          <span className="mcpStepIllustration" aria-hidden="true"><span>1</span></span>
          <div className="mcpStepContent">
            <h4>Add it to your agent</h4>
            <div className="mcpCatalogBlock">
            <div className="mcpCatalogSearch">
              <Search size={17} aria-hidden="true" />
              <input type="search" value={catalogSearch} onChange={(event) => setCatalogSearch(event.target.value)} placeholder="Search agents" aria-label="Find your agent" />
              {catalogSearch && <button type="button" aria-label="Clear agent search" onClick={() => setCatalogSearch("")}><X size={15} aria-hidden="true" /></button>}
            </div>
            <div className="mcpCatalog" ref={catalogRef} role="region" tabIndex={0} aria-label="Agent setup options" onScroll={(event) => { const list = event.currentTarget; setHasMoreAgents(list.scrollHeight - list.scrollTop > list.clientHeight + 2); }}>
              {matchingAgents.map((agent) => {
                const Icon = agent.icon;
                return (
                  <article key={agent.id} className="mcpCatalogCard">
                    <div className="mcpCatalogCardHeader">
                      <span className="mcpCatalogCardIcon" aria-hidden="true"><Icon size={17} /></span>
                      <div className="mcpCatalogCardHeading">
                        <strong>{agent.name}</strong>
                        <p className="mcpCatalogCardInstruction">{agent.instruction}</p>
                        {agent.tutorialUrl && <a className="mcpCatalogHelpLink" href={agent.tutorialUrl} target="_blank" rel="noopener noreferrer">{agent.tutorialLabel}</a>}
                      </div>
                    </div>
                    <div className="mcpCatalogValueRow">
                      <code className="mcpCatalogValue" title={agent.value}>{agent.value}</code>
                      <button
                        type="button"
                        className="accessBtn accessBtn--sm mcpCatalogCopyButton"
                        onClick={() => void copy(agent.value, agent.id)}
                        aria-label={agent.copyLabel}
                      >
                        {copied === agent.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                        <span>{copied === agent.id ? "Copied" : agent.buttonLabel}</span>
                      </button>
                    </div>
                    {copied === agent.id && <span className="srOnly" role="status">{agent.copiedStatus}</span>}
                  </article>
                );
              })}
              {matchingAgents.length === 0 && <p className="mcpCatalogEmpty">No agent found.</p>}
            </div>
            {hasMoreAgents && <div className="mcpCatalogFooter">
              <button type="button" onClick={() => catalogRef.current?.scrollBy({ top: catalogRef.current.clientHeight, behavior: "smooth" })}>Scroll for more <ChevronDown size={14} aria-hidden="true" /></button>
            </div>}
            </div>
          </div>
        </li>
        <li className="mcpSetupStep">
          <span className="mcpStepIllustration" aria-hidden="true"><span>2</span></span>
          <div className="mcpStepContent">
            <h4>Sign in and approve</h4>
            <p>Follow your agent’s sign-in prompts, then approve the InSync connection in your browser.</p>
          </div>
        </li>
        <li className="mcpSetupStep">
          <span className="mcpStepIllustration" aria-hidden="true"><span>3</span></span>
          <div className="mcpStepContent">
            <h4><a className="accessTextLink" href="#all-collaborators">See your connected agents</a></h4>
            <p>Find connected AI agents in All collaborators below, then grant access to the resources they need.</p>
          </div>
        </li>
      </ol>
      {copyError && <p className="mcpCopyError" role="alert">{copyError}</p>}
    </section>
  );
}

export function AgentSetupPanel() {
  return (
    <section aria-labelledby="agent-setup-heading" className="accessSubPanel agentSetupPanel">
      <div className="accessSubPanelHeader">
        <h2 id="agent-setup-heading">Agent access</h2>
      </div>
      <McpConnectionSteps />
    </section>
  );
}

function targetTypeLabel(nodeType?: "workspace" | "folder" | "document"): string {
  switch (nodeType) {
    case "workspace": return "Workspace";
    case "folder": return "Folder";
    case "document": return "Document";
    default: return "Document";
  }
}

function grantTargetLabel(grant: ConnectorGrant): string {
  const nodeType = grant.nodeType ?? (grant.documentId ? "document" : "workspace");
  const rawLabel = grant.documentTitle || grant.nodeId || grant.documentId || grant.workspaceId || "Selected resource";
  return `${targetTypeLabel(nodeType)}: ${rawLabel}`;
}

function ScopeChips({ scopes }: { scopes: string[] }) {
  return (
    <div className="agentScopeRow" aria-label="Capabilities">
      {scopes.map((scope) => (
        <span key={scope} className="accessPill">{scopeLabel(scope)}</span>
      ))}
    </div>
  );
}

function Identity({ item }: { item: ConnectorAccessRequest | ConnectorGrant }) {
  const identity = item.connection;
  const profile = item.agentProfile;
  return (
    <div className="agentIdentity">
      <strong>{safeAgentLabel([profile?.displayName, identity.agentName, identity.provider], "MCP client", profile?.agentProfileId, identity.agentId)}</strong>
      <div className="agentIdentityMeta">
        {[identity.provider, profile?.modelName || identity.modelName].filter(Boolean).join(" · ")}
      </div>
    </div>
  );
}

export function AgentAccessPanel({ documentId, nodeType, nodeId, nodeLabel, embedded = false, version = 0, onMutated }: AgentAccessPanelProps) {
  const [requests, setRequests] = useState<ConnectorAccessRequest[]>([]);
  const [grants, setGrants] = useState<ConnectorGrant[]>([]);
  const [connections, setConnections] = useState<ConnectorConnection[]>([]);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [pairings, setPairings] = useState<SessionPairing[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [inFlight, setInFlight] = useState<string | null>(null);
  const [approvedScopes, setApprovedScopes] = useState<Record<string, string[]>>({});

  // Resolve grant target — caller can override, otherwise default to document scope
  const grantNodeType = nodeType ?? (documentId ? "document" : "workspace");
  const grantNodeId = nodeId ?? documentId ?? "";
  const grantNodeLabel = nodeLabel ?? (documentId ? `document ${documentId.slice(0, 8)}` : "this node");
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextRequests, nextGrants, nextConnections, nextProfiles, nextPairings] = await Promise.all([
        listPendingAccessRequests(),
        listActiveGrants(),
        listConnections(),
        listAgentProfiles(),
        listPendingSessionPairings(),
      ]);
      setRequests(nextRequests);
      setGrants(nextGrants);
      setConnections(nextConnections);
      setProfiles(nextProfiles.filter((profile) => profile.status === "active"));
      setPairings(nextPairings);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Unable to load agent access.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, version]);

  function changed() { void load(); onMutated?.(); }

  const visibleRequests = useMemo(
    () => requests.filter((request) => !documentId || request.documentId === documentId),
    [documentId, requests]
  );
  const visibleGrants = useMemo(
    () => grants.filter((grant) => !grantNodeId || (
      grant.documentId === grantNodeId ||
      (grant.nodeId === grantNodeId && grant.nodeType === grantNodeType)
    )),
    [grantNodeId, grantNodeType, grants]
  );
  const hasConnections = connections.length > 0;
  const hasVisibleRequests = visibleRequests.length > 0;
  const hasVisibleGrants = visibleGrants.length > 0;

  async function decide(request: ConnectorAccessRequest, decision: "approve" | "deny") {
    setInFlight(request.requestId);
    setError(null);
    try {
      if (decision === "approve") {
        await approveAccessRequest(
          request,
          approvedScopes[request.requestId] ?? request.requestedScopes,
        );
      }
      else await denyAccessRequest(request.requestId);
      setRequests((current) => current.filter((item) => item.requestId !== request.requestId));
      await load();
    } catch (decisionError) {
      setError(decisionError instanceof Error ? decisionError.message : `Unable to ${decision} request.`);
    } finally {
      setInFlight(null);
    }
  }

  function toggleScope(request: ConnectorAccessRequest, scope: string) {
    setApprovedScopes((current) => {
      const selected = current[request.requestId] ?? request.requestedScopes;
      return {
        ...current,
        [request.requestId]: selected.includes(scope)
          ? selected.filter((item) => item !== scope)
          : [...selected, scope],
      };
    });
  }

  async function revoke(grant: ConnectorGrant) {
    setInFlight(grant.grantId);
    setError(null);
    try {
      await revokeGrant(grant.grantId);
      setGrants((current) => current.filter((item) => item.grantId !== grant.grantId));
    } catch (revokeError) {
      setError(revokeError instanceof Error ? revokeError.message : "Unable to revoke grant.");
    } finally {
      setInFlight(null);
    }
  }

  return (
    <section aria-label={embedded ? "Agent permissions" : undefined} aria-labelledby={embedded ? undefined : "agent-access-heading"} className={embedded ? "agentManagementEmbedded" : "accessSubPanel agentManagementPanel"}>
      {!embedded && <div className="accessSubPanelHeader">
        <div>
          <h2 id="agent-access-heading">Manage agent access</h2>
        </div>
        <button type="button" className="accessBtn accessBtn--ghost accessBtn--icon" aria-label="Refresh agent access" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} />
        </button>
      </div>}

      {error && <div role="alert" className="accessBanner">{error}</div>}

      {!loading && (
        <>
          <ConnectedPersonas
            connections={connections}
            profiles={profiles}
            onChanged={changed}
          />

          {hasConnections && pairings.length > 0 && (
            <div className="agentSection">
              <h3 className="agentSectionLabel">Pending agent session pairings ({pairings.length})</h3>
              <div className="agentConnectionList">
                {pairings.map((pairing) => (
                  <PendingSessionPairing
                    key={pairing.pairingId}
                    pairing={pairing}
                    profiles={profiles}
                    connections={connections}
                    onApproved={changed}
                  />
                ))}
              </div>
            </div>
          )}

          {hasConnections && grantNodeId && (
            <div className="agentSection">
              <AddGrantForm
                connections={connections}
                profiles={profiles}
                nodeType={grantNodeType}
                nodeId={grantNodeId}
                nodeLabel={grantNodeLabel}
                onGranted={changed}
              />
            </div>
          )}

          {hasConnections && (hasVisibleRequests || hasVisibleGrants) && (
            <div className="agentResultsGrid">
              {hasVisibleRequests && (
                <div>
                  <h3 className="agentSectionLabel">Pending requests ({visibleRequests.length})</h3>
                  {visibleRequests.map((request) => (
                    <article key={request.requestId} className="agentCard">
                      <div className="agentCardTop">
                        <Bot size={20} color="var(--color-agent)" />
                        <Identity item={request} />
                      </div>
                      <div className="agentCardTarget">
                        <strong>Document: {request.documentTitle || request.documentId}</strong>
                      </div>
                      <div className="agentScopeRow" aria-label="Approved capabilities">
                        {request.requestedScopes.map((scope) => {
                          const selected = (approvedScopes[request.requestId] ?? request.requestedScopes).includes(scope);
                          return (
                            <label key={scope} className="agentScopeCheck">
                              <input type="checkbox" checked={selected} onChange={() => toggleScope(request, scope)} />
                              {scopeLabel(scope)}
                            </label>
                          );
                        })}
                      </div>
                      <div className="agentMeta">
                        <Clock3 size={12} /> Requested expiry: {request.requestedExpiresAt ? formatConnectorExpiry(request.requestedExpiresAt) : "Default 8 hours after approval"}
                      </div>
                      <div className="agentCardActions">
                        <button type="button" className="accessBtn accessBtn--ghost" onClick={() => void decide(request, "deny")} disabled={inFlight === request.requestId}>
                          <X size={13} /> Deny
                        </button>
                        <button type="button" className="accessBtn accessBtn--primary" onClick={() => void decide(request, "approve")} disabled={inFlight === request.requestId || (approvedScopes[request.requestId] ?? request.requestedScopes).length === 0}>
                          <Check size={13} /> {inFlight === request.requestId ? "Saving…" : "Approve"}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )}

              {hasVisibleGrants && (
                <div>
                  <h3 className="agentSectionLabel">Active grants ({visibleGrants.length})</h3>
                  {visibleGrants.map((grant) => (
                    <article key={grant.grantId} className="agentCard">
                      <div className="agentCardTop">
                        <Bot size={20} color="var(--color-agent)" />
                        <Identity item={grant} />
                      </div>
                      <div className="agentCardTarget">
                        <strong>{grantTargetLabel(grant)}</strong>
                      </div>
                      <ScopeChips scopes={grant.scopes ?? (grant.capability ? [grant.capability] : [])} />
                      <div className="agentMeta">
                        <Clock3 size={12} /> Expires {formatConnectorExpiry(grant.expiresAt)}
                      </div>
                      <div className="agentCardActions">
                        <button type="button" className="accessBtn accessBtn--danger" onClick={() => void revoke(grant)} disabled={inFlight === grant.grantId}>
                          {inFlight === grant.grantId ? "Revoking…" : "Revoke"}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
