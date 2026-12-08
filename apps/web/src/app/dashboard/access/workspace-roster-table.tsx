"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Bot, Check, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Filter, Pencil, Plus, Search, Trash2, User as UserIcon, X } from "lucide-react";
import { authFetch } from "../../../lib/api.js";
import { isOpaqueAgentLabel } from "../../../lib/agent-label.js";
import { apiUrl } from "../../document/editor-endpoints.js";
import { humanShareEndpoint, type ShareNodeType } from "../../../lib/share-endpoints.js";
import {
  approveSessionPairing,
  createAgentProfile,
  createGrant,
  listAgentProfiles,
  listConnections,
  listActiveGrants,
  listPendingSessionPairings,
  revokeAgentProfile,
  revokeGrant,
  updateAgentProfile,
  updateGrant,
  type AgentProfile,
  type ConnectorConnection,
  type SessionPairing,
} from "./agent-access-api.js";
import { artifactScopes } from "../../components/collaborator-access.js";
import { SelectMenu } from "../../../components/select-menu.js";
import { AGENT_CAPABILITY_OPTIONS, HUMAN_ROLE_OPTIONS } from "../../../components/collaborators-table.js";

type AgentCapability = "read" | "comment" | "propose_edit" | "edit";
type HumanRole = "viewer" | "commenter" | "editor";

type RosterEntry = {
  kind: "human" | "agent";
  userId?: string;
  displayName?: string;
  agentId?: string;
  agentProfileId?: string | undefined;
  agentName?: string;
  provider?: string;
  modelName?: string;
  clientId?: string;
  connectionId?: string;
  connectionStatus?: string;
  grantId?: string | null;
  resourceType: ShareNodeType | null;
  resourceId: string | null;
  resourceLabel: string | null;
  role: string | null;
  capability: string | null;
  connectedOnly: boolean;
  status?: string;
  addedAt?: string;
  updatedAt?: string;
  grantedByUserId?: string;
  expiresAt?: string | undefined;
};

type SelectedNode = { kind: ShareNodeType; id: string; label: string };

type AgentIdentity = { kind: "agent"; connectionId: string; agentProfileId?: string | undefined; entries: RosterEntry[] };
type HumanIdentity = { kind: "human"; userId: string; displayName: string; entries: RosterEntry[] };
type Identity = AgentIdentity | HumanIdentity;

const EXPIRY_OPTIONS = [
  { value: "8h", label: "8 hours", seconds: 8 * 3600 },
  { value: "24h", label: "24 hours", seconds: 24 * 3600 },
  { value: "7d", label: "7 days", seconds: 7 * 24 * 3600 },
];

const PAGE_SIZE = 10;
const TIME_ZONES = [
  { value: "local", label: "Local time" },
  { value: "UTC", label: "UTC" },
  { value: "America/Los_Angeles", label: "Los Angeles" },
  { value: "America/New_York", label: "New York" },
  { value: "Europe/London", label: "London" },
  { value: "Asia/Tokyo", label: "Tokyo" },
];

function exactTime(value: string | undefined, timeZone: string): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "Unavailable";
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
    ...(timeZone === "local" ? {} : { timeZone }),
  };
  return new Intl.DateTimeFormat("en-US", options).format(new Date(value));
}

// ── Table filters ─────────────────────────────────────────────────────────
type TypeFilter = "all" | "human" | "agent";
type StatusFilter = "all" | "active" | "paired" | "pending" | "no_persona";
type AccessLevelFilter = "all" | "none" | "read" | "comment" | "propose_edit" | "edit";

const TYPE_FILTER_OPTIONS = [
  { value: "all", label: "All types" },
  { value: "human", label: "Human" },
  { value: "agent", label: "AI agent" },
];

const STATUS_FILTER_OPTIONS = [
  { value: "all", label: "All statuses" },
  { value: "active", label: "Active (human)" },
  { value: "paired", label: "Authorized" },
  { value: "pending", label: "Persona selection pending" },
  { value: "no_persona", label: "No persona" },
];

// Humans (role) and agents (capability) use different vocabularies for the
// same four access tiers — unify them into one filterable scale.
const ACCESS_LEVEL_FILTER_OPTIONS = [
  { value: "all", label: "All access levels" },
  { value: "none", label: "No access" },
  { value: "read", label: "View only" },
  { value: "comment", label: "Comment" },
  { value: "propose_edit", label: "Propose (agent)" },
  { value: "edit", label: "Edit" },
];

function accessLevelForEntry(entry: RosterEntry | null): Exclude<AccessLevelFilter, "all"> {
  if (!entry) return "none";
  if (entry.capability) return entry.capability as Exclude<AccessLevelFilter, "all" | "none">;
  if (entry.role === "viewer") return "read";
  if (entry.role === "commenter") return "comment";
  if (entry.role === "owner" || entry.role === "editor") return "edit";
  return "none";
}

const ACCESS_RANK: Record<string, number> = { viewer: 0, read: 0, commenter: 1, comment: 1, propose_edit: 2, editor: 3, edit: 3, owner: 4 };
function currentConnection(connection: ConnectorConnection, workspaceId: string): boolean {
  return connection.status === "active" && (!connection.workspaceId || connection.workspaceId === workspaceId)
    && (!("expiresAt" in connection) || !connection.expiresAt || Date.parse(String(connection.expiresAt)) > Date.now());
}
function currentEntry(entry: RosterEntry): boolean {
  return (!entry.status || entry.status === "active" || entry.status === "unbound") && (!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now());
}
function effectiveEntry(identity: Identity, scopes: Set<string>, selectedNode?: SelectedNode): RosterEntry | null {
  // Folder authorization gives workspace membership precedence, whereas
  // document authorization and agent grants choose the highest capability.
  if (identity.kind === "human" && selectedNode?.kind === "folder") {
    const workspaceEntry = identity.entries.find(entry => currentEntry(entry) && entry.resourceType === "workspace" && scopes.has(`workspace:${entry.resourceId}`));
    if (workspaceEntry) return workspaceEntry;
  }
  return identity.entries.filter(entry => currentEntry(entry) && scopes.has(`${entry.resourceType}:${entry.resourceId}`))
    .reduce<RosterEntry | null>((best, entry) => !best || (ACCESS_RANK[entry.capability ?? entry.role ?? ""] ?? -1) > (ACCESS_RANK[best.capability ?? best.role ?? ""] ?? -1) ? entry : best, null);
}
function directEntry(identity: Identity, selectedNode: SelectedNode): RosterEntry | null {
  return effectiveEntry(identity, new Set([`${selectedNode.kind}:${selectedNode.id}`]));
}

// A connection's own identifiers (connectionId, oauthClientId, raw client id)
// must never render as a human-visible name — defensive guard regardless of
// what the backend happens to send.
export const isOpaqueLabel = isOpaqueAgentLabel;

// Friendly suggestion for a brand new persona.
function suggestPersonaName(): string {
  return `Default ${DEFAULT_PERSONA_ANIMALS[Math.floor(Math.random() * DEFAULT_PERSONA_ANIMALS.length)]}`;
}

// The default persona a connection gets automatically is always shown as
// "Default <Animal>" — deterministic per connection/profile so it's stable
// across reloads, and computed purely on the frontend so it never depends
// on whatever the backend happened to persist (raw client ids included).
// Edits to a default persona fork a new, user-named persona rather than
// renaming the default in place, so this is always safe to override.
const DEFAULT_PERSONA_ANIMALS = [
  "Bear", "Kangaroo", "Dog", "Cat", "Fox", "Owl", "Wolf", "Rabbit", "Tiger", "Panda",
  "Otter", "Falcon", "Koala", "Dolphin", "Hedgehog",
];
function defaultPersonaAnimalName(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return `Default ${DEFAULT_PERSONA_ANIMALS[hash % DEFAULT_PERSONA_ANIMALS.length]}`;
}
function personaDisplayName(profile: AgentProfile): string {
  return isOpaqueAgentLabel(profile.displayName, profile.agentProfileId, profile.connectionId)
    ? defaultPersonaAnimalName(profile.agentProfileId)
    : profile.displayName;
}

// ── Inline pairing form ──────────────────────────────────────────────────
function InlinePairingRow({
  pairing, profiles, colSpan, onDone,
}: {
  pairing: SessionPairing;
  profiles: AgentProfile[];
  colSpan: number;
  onDone: () => void;
}) {
  const [code, setCode] = useState("");
  // A connection has exactly one active persona at a time — no picker needed.
  const activeProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0] ?? null;
  const agentProfileId = activeProfile?.agentProfileId ?? "";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expired = !(Date.parse(pairing.expiresAt) > Date.now());

  async function approve(event: React.FormEvent) {
    event.preventDefault();
    if (!code.trim() || !agentProfileId || expired) return;
    setSaving(true);
    setError(null);
    try {
      await approveSessionPairing(pairing.pairingId, code.trim(), agentProfileId);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to approve pairing.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <tr className="rosterInlineRow">
      <td colSpan={colSpan}>
        <form onSubmit={(event) => void approve(event)} className="rosterInlineForm">
          <span className="rosterInlineLabel">Pair this agent session</span>
          <input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            autoComplete="off"
            maxLength={16}
            placeholder="Code from agent session"
            aria-label="Pairing code"
            className="rosterInlineInput"
            autoFocus
          />
          {activeProfile ? (
            <span className="rosterInlineHint">Persona: <strong>{personaDisplayName(activeProfile)}</strong></span>
          ) : (
            <span className="rosterInlineHint">Create a persona for this agent first.</span>
          )}
          <button type="submit" className="accessBtn accessBtn--primary accessBtn--sm" disabled={saving || expired || !code.trim() || !agentProfileId}>
            <Check size={13} /> {saving ? "Pairing…" : "Pair"}
          </button>
          <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={onDone}>Cancel</button>
          {expired && <span className="rosterInlineError">This code has expired — ask the agent to generate a new one.</span>}
          {error && <span className="rosterInlineError">{error}</span>}
        </form>
      </td>
    </tr>
  );
}

// ── Persona create/edit — editing the default persona forks a new persona
// instead of mutating the default in place. ─────────────────────────────
export function InlinePersonaForm({
  connectionId, editingProfile, onDone, onCancel,
}: {
  connectionId: string;
  editingProfile: AgentProfile | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [displayName, setDisplayName] = useState(
    editingProfile ? personaDisplayName(editingProfile) : suggestPersonaName()
  );
  const [description, setDescription] = useState(editingProfile?.description ?? "Reviews documents, comments, and proposes edits when granted access.");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const forksFromDefault = Boolean(editingProfile?.isDefault);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!displayName.trim()) return;
    setSaving(true);
    setError(null);
    try {
      if (editingProfile && !editingProfile.isDefault) {
        await updateAgentProfile(editingProfile.agentProfileId, { displayName: displayName.trim(), description: description.trim() });
      } else {
        await createAgentProfile({ connectionId, displayName: displayName.trim(), description: description.trim() });
      }
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to save persona.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void save(event)} className="rosterInlineForm rosterInlineForm--persona">
      <span className="rosterInlineLabel">{editingProfile ? "Edit persona" : "Add persona"}</span>
      <input
        value={displayName}
        onChange={(event) => setDisplayName(event.target.value)}
        maxLength={80}
        placeholder="Persona name"
        aria-label="Persona name"
        className="rosterInlineInput"
        autoFocus
      />
      <input
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        maxLength={240}
        placeholder="What this persona is used for"
        aria-label="Persona description"
        className="rosterInlineInput rosterInlineInput--wide"
      />
      <button type="submit" className="accessBtn accessBtn--primary accessBtn--sm" disabled={saving || !displayName.trim()}>
        {saving ? "Saving…" : "Save"}
      </button>
      <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={onCancel}>Cancel</button>
      {forksFromDefault && <span className="rosterInlineHint">Editing the default persona creates a new persona — the default stays as-is.</span>}
      {error && <span className="rosterInlineError">{error}</span>}
    </form>
  );
}

// ── Manage personas — quick list (default + custom) with inline edit/remove,
// "Add persona", and a link out to the full dedicated persona manager page
// for deeper work (renaming many, reviewing descriptions, etc). ─────────
function PersonaManagerRow({
  connectionId, profiles, colSpan, initialEditId, onDone,
}: {
  connectionId: string;
  profiles: AgentProfile[];
  colSpan: number;
  initialEditId?: string;
  onDone: () => void;
}) {
  const [formMode, setFormMode] = useState<"none" | "add" | string>(initialEditId ?? "none");
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);

  async function remove(profileId: string) {
    setRemovingId(profileId);
    try {
      await revokeAgentProfile(profileId);
      onDone();
    } finally {
      setRemovingId(null);
    }
  }

  async function activate(profileId: string) {
    setActivatingId(profileId);
    try {
      await updateAgentProfile(profileId, { isDefault: true });
      onDone();
    } finally {
      setActivatingId(null);
    }
  }

  const editingProfile = formMode !== "none" && formMode !== "add" ? profiles.find((p) => p.agentProfileId === formMode) ?? null : null;

  return (
    <tr className="rosterInlineRow">
      <td colSpan={colSpan}>
        <div className="rosterPersonaManager">
          <div className="rosterPersonaManagerHead">
            <span className="rosterInlineLabel">Manage personas</span>
            <a className="rosterPersonaManagerLink" href="/dashboard/access/personas">
              Open full persona manager <ExternalLink size={11} />
            </a>
          </div>
          <ul className="rosterPersonaManagerList">
            {profiles.map((profile) => (
              <li key={profile.agentProfileId}>
                <span className="rosterPersonaManagerName">
                  {personaDisplayName(profile)}
                  {profile.isDefault && <span className="accessPill accessPill--default">Active</span>}
                </span>
                <span className="rosterPersonaManagerActions">
                  {!profile.isDefault && (
                    <button type="button" className="accessBtn accessBtn--sm" disabled={activatingId === profile.agentProfileId} onClick={() => void activate(profile.agentProfileId)}>
                      <Check size={11} /> Activate
                    </button>
                  )}
                  <button type="button" className="rosterIconBtn" aria-label={`Edit ${personaDisplayName(profile)}`} onClick={() => setFormMode(profile.agentProfileId)}>
                    <Pencil size={11} />
                  </button>
                  {!profile.isDefault && (
                    <button type="button" className="rosterIconBtn rosterIconBtn--danger" aria-label={`Remove ${personaDisplayName(profile)}`} disabled={removingId === profile.agentProfileId} onClick={() => void remove(profile.agentProfileId)}>
                      <Trash2 size={11} />
                    </button>
                  )}
                </span>
              </li>
            ))}
            {profiles.length === 0 && <li className="rosterMuted">No personas yet.</li>}
          </ul>
          {formMode === "none" ? (
            <div className="rosterPersonaManagerFooter">
              <button type="button" className="accessBtn accessBtn--dashed accessBtn--sm" onClick={() => setFormMode("add")}>
                <Plus size={12} /> Add persona
              </button>
              <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={onDone}>Close</button>
            </div>
          ) : (
            <InlinePersonaForm
              connectionId={connectionId}
              editingProfile={editingProfile}
              onDone={onDone}
              onCancel={() => setFormMode("none")}
            />
          )}
        </div>
      </td>
    </tr>
  );
}

// ── Grant / change access to the selected resource — one simple row: pick
// (persona +) capability + expiry, submit. ───────────────────────────────
function InlineAccessForm({
  identity, selectedNode, connectionProfiles, existingEntry, colSpan, onDone, onCancel,
}: {
  identity: Identity;
  selectedNode: SelectedNode;
  connectionProfiles: AgentProfile[];
  existingEntry: RosterEntry | null;
  colSpan: number;
  onDone: () => void;
  onCancel: () => void;
}) {
  // A connection has exactly one active persona at a time — grants always
  // use it, no per-grant picker.
  const activeProfile = connectionProfiles.find((p) => p.agentProfileId === (identity.kind === "agent" ? identity.agentProfileId : undefined)) ?? connectionProfiles.find((p) => p.isDefault) ?? connectionProfiles[0] ?? null;
  const agentProfileId = activeProfile?.agentProfileId ?? "";
  const [capability, setCapability] = useState<AgentCapability>((existingEntry?.capability as AgentCapability) ?? "propose_edit");
  const [role, setRole] = useState<HumanRole>((existingEntry?.role as HumanRole) ?? "viewer");
  const [expiry, setExpiry] = useState<string>(existingEntry ? "keep" : "8h");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      if (identity.kind === "agent") {
        if (!agentProfileId) { setError("Select a persona first."); setSaving(false); return; }
        const expiresInSeconds = EXPIRY_OPTIONS.find((o) => o.value === expiry)?.seconds;
        if (existingEntry?.grantId) {
          await updateGrant(existingEntry.grantId, { capability, confirmationLabel: `${activeProfile?.displayName ?? agentProfileId} on ${selectedNode.label} (${selectedNode.id})`, ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}) });
        } else {
          await createGrant({
            connectionId: identity.connectionId,
            agentProfileId,
            nodeType: selectedNode.kind,
            nodeId: selectedNode.id,
            capability,
            confirmationLabel: `${activeProfile?.displayName ?? agentProfileId} on ${selectedNode.label} (${selectedNode.id})`,
            ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
          });
        }
      } else {
        const response = await authFetch(apiUrl(humanShareEndpoint(selectedNode.kind, selectedNode.id, existingEntry ? identity.userId : undefined)), {
          method: existingEntry ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(existingEntry ? { role } : { userId: identity.userId, displayName: identity.displayName, role }),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
          throw new Error(body?.message || body?.error || "Unable to save access.");
        }
      }
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to save access.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <tr className="rosterInlineRow">
      <td colSpan={colSpan}>
        <form onSubmit={(event) => void submit(event)} className="rosterInlineForm">
          <span className="rosterInlineLabel">{existingEntry ? "Change access" : "Grant access"} to {selectedNode.label}</span>
          {identity.kind === "agent" ? (
            <>
              {activeProfile && (
                <span className="rosterInlineHint">Persona: <strong>{personaDisplayName(activeProfile)}</strong></span>
              )}
              <div className="rosterInlineSelect">
                <SelectMenu ariaLabel="Capability" value={capability} onChange={(value) => setCapability(value as AgentCapability)} options={AGENT_CAPABILITY_OPTIONS} />
              </div>
              <div className="rosterInlineSelect">
                <SelectMenu ariaLabel="Expires" value={expiry} onChange={setExpiry} options={[...(existingEntry ? [{ value: "keep", label: "Keep current expiry" }] : []), ...EXPIRY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))]} />
              </div>
            </>
          ) : (
            <div className="rosterInlineSelect">
              <SelectMenu ariaLabel="Access level" value={role} onChange={(value) => setRole(value as HumanRole)} options={HUMAN_ROLE_OPTIONS} />
            </div>
          )}
          <button type="submit" className="accessBtn accessBtn--primary accessBtn--sm" disabled={saving || (identity.kind === "agent" && !agentProfileId)}>
            {saving ? "Saving…" : existingEntry ? "Update" : "Grant"}
          </button>
          <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={onCancel}>Cancel</button>
          {error && <span className="rosterInlineError">{error}</span>}
        </form>
      </td>
    </tr>
  );
}

// ── Add a brand new person who has no access anywhere yet ───────────────
function AddPersonForm({ selectedNode, onDone, onCancel }: { selectedNode: SelectedNode; onDone: () => void; onCancel: () => void }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<HumanRole>("viewer");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const userId = email.trim();
    if (!userId) return;
    setSaving(true);
    setError(null);
    try {
      const res = await authFetch(apiUrl(humanShareEndpoint(selectedNode.kind, selectedNode.id)), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, displayName: userId, role }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string; message?: string } | null;
        throw new Error(body?.message || body?.error || "Could not add this human.");
      }
      setEmail("");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this human.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="rosterInlineForm rosterAddPersonForm">
      <input
        type="email"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        placeholder="Email or username"
        aria-label="Human email or username"
        className="rosterInlineInput rosterInlineInput--wide"
        autoFocus
      />
      <div className="rosterInlineSelect">
        <SelectMenu ariaLabel="Access level" value={role} onChange={(value) => setRole(value as HumanRole)} options={HUMAN_ROLE_OPTIONS} />
      </div>
      <button type="submit" className="accessBtn accessBtn--primary accessBtn--sm" disabled={saving || !email.trim()}>
        {saving ? "Adding…" : "Add"}
      </button>
      <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm" onClick={onCancel}>Cancel</button>
      {error && <span className="rosterInlineError">{error}</span>}
    </form>
  );
}

type RowContext = {
  selectedNode: SelectedNode;
  connections: ConnectorConnection[];
  profiles: AgentProfile[];
  pairings: SessionPairing[];
  expandedRowKey: string | null;
  setExpandedRowKey: (key: string | null) => void;
  onMutated: () => void;
  refresh: () => void;
  colSpan: number;
  compact: boolean;
  canManage: boolean;
  scopes: Set<string>;
  accessKnown: boolean;
  agentAccessKnown: boolean;
  timeZone: string;
};

// ── One collaborator's row (+ whichever inline form is expanded under it).
// Used by Access Control and compact Share mode. ──────────────────────────────
function RosterRow({ identity, sectionId, ctx }: { identity: Identity; sectionId: string; ctx: RowContext }) {
  const { selectedNode, connections, profiles, pairings, expandedRowKey, setExpandedRowKey, onMutated, refresh, colSpan, compact, scopes, accessKnown: humanAccessKnown, agentAccessKnown, timeZone } = ctx;
  const accessKnown = identity.kind === "human" ? humanAccessKnown : agentAccessKnown;

  if (identity.kind === "human") {
    const rowKey = `${sectionId}:human:${identity.userId}`;
    const resourceEntry = directEntry(identity, selectedNode);
    const effective = effectiveEntry(identity, scopes, selectedNode);
    const isAccessExpanded = expandedRowKey === `access:${rowKey}`;
    const isDetailsExpanded = expandedRowKey === `details:${rowKey}`;
    return (
      <Fragment key={rowKey}>
        <tr>
          <td><span className="rosterAgentName"><button type="button" className="rosterIconBtn" aria-label={`${isDetailsExpanded ? "Hide" : "Show"} details for ${identity.displayName}`} aria-expanded={isDetailsExpanded} onClick={() => setExpandedRowKey(isDetailsExpanded ? null : `details:${rowKey}`)}><ChevronDown size={13} style={{ transform: isDetailsExpanded ? "rotate(180deg)" : undefined }} /></button><UserIcon size={13} />{identity.displayName}</span></td>
          <td>Human</td>
          {!compact && <td><span className="rosterStatus rosterStatus--active"><span className="rosterStatusDot" />Active</span></td>}
          {!compact && <td className="rosterMuted">—</td>}
          <td className="rosterMuted"><time dateTime={effective?.addedAt ?? undefined}>{exactTime(effective?.addedAt, timeZone)}</time></td>
          <td>
            {!accessKnown ? <span className="rosterMuted">Access unavailable</span> : effective ? (
              <span className="rosterAccessCell">
                <span className="accessPill">{effective.role === "owner" ? "Owner" : HUMAN_ROLE_OPTIONS.find((o) => o.value === effective.role)?.label ?? effective.role}</span>
                {ctx.canManage && effective.role !== "owner" && <button type="button" className="rosterIconBtn" aria-label={resourceEntry ? "Change access level" : "Grant direct access"} onClick={() => setExpandedRowKey(isAccessExpanded ? null : `access:${rowKey}`)}>
                  {resourceEntry ? <Pencil size={11} /> : <Plus size={11} />}
                </button>}
              </span>
            ) : <span className="rosterAccessCell"><span className="rosterStatus rosterStatus--none">No access</span>{ctx.canManage && accessKnown && <button type="button" className="rosterIconBtn" aria-label="Grant direct access" onClick={() => setExpandedRowKey(isAccessExpanded ? null : `access:${rowKey}`)}><Plus size={11} /></button>}</span>}
            {accessKnown && effective && (effective.resourceType !== selectedNode.kind || effective.resourceId !== selectedNode.id) && <small className="rosterMuted"> Inherited from {effective.resourceLabel ?? effective.resourceType}</small>}
          </td>
          {!compact && <td>
            {ctx.canManage && !resourceEntry && (
              <button type="button" className="accessBtn accessBtn--primary accessBtn--sm" onClick={() => setExpandedRowKey(isAccessExpanded ? null : `access:${rowKey}`)}>
                {isAccessExpanded ? <X size={12} /> : <Plus size={12} />} {isAccessExpanded ? "Close" : "Grant"}
              </button>
            )}
            {ctx.canManage && resourceEntry && resourceEntry.role !== "owner" && (
              <button type="button" className="accessBtn accessBtn--danger accessBtn--sm" onClick={() => void authFetch(apiUrl(humanShareEndpoint(selectedNode.kind, selectedNode.id, identity.userId)), { method: "DELETE" }).then(onMutated)}>
                Revoke
              </button>
            )}
          </td>}
        </tr>
        {isDetailsExpanded && <tr className="rosterInlineRow"><td colSpan={colSpan}><div className="rosterDetails"><strong>{identity.displayName}</strong><div>Human collaborator</div>{identity.entries.map((entry, index) => <div key={`${entry.resourceType}:${entry.resourceId}:${index}`}>{entry.resourceType} {entry.resourceLabel ?? entry.resourceId}: {entry.role ?? "No access"} · Added {exactTime(entry.addedAt, timeZone)}</div>)}{identity.entries.length === 0 && <div>Added time unavailable</div>}</div></td></tr>}
        {isAccessExpanded && (
          <InlineAccessForm
            identity={identity}
            selectedNode={selectedNode}
            connectionProfiles={[]}
            existingEntry={resourceEntry}
            colSpan={colSpan}
            onDone={refresh}
            onCancel={() => setExpandedRowKey(null)}
          />
        )}
      </Fragment>
    );
  }

  const rowKey = `${sectionId}:agent:${identity.connectionId}:${identity.agentProfileId ?? "legacy"}`;
  const connection = connections.find((item) => item.connectionId === identity.connectionId);
  const connectionPairing = pairings.find((pairing) => pairing.connectionId === identity.connectionId);
  const connectionProfiles = profiles.filter((profile) => profile.connectionId === identity.connectionId);
  const resourceEntry = directEntry(identity, selectedNode);
  const effective = effectiveEntry(identity, scopes, selectedNode);
  const activeProfile = connectionProfiles.find((p) => p.agentProfileId === identity.agentProfileId) ?? null;
  const rawLabel = (activeProfile ? personaDisplayName(activeProfile) : undefined) || connection?.agentName || identity.entries[0]?.agentName;
  const agentLabel = isOpaqueLabel(rawLabel, identity.connectionId, connection?.clientId) ? "MCP client" : rawLabel!;

  const isPairingExpanded = expandedRowKey === `pair:${rowKey}`;
  const isPersonaExpanded = expandedRowKey === `personas:${rowKey}`;
  const isRenameExpanded = expandedRowKey === `rename:${rowKey}`;
  const isAccessExpanded = expandedRowKey === `access:${rowKey}`;
  const isDetailsExpanded = expandedRowKey === `details:${rowKey}`;

  let status: { tone: "pending" | "warn" | "neutral"; label: string };
  if (activeProfile) status = { tone: "neutral", label: "Authorized" };
  else if (connectionPairing) status = { tone: "pending", label: "Persona selection pending" };
  else status = { tone: "warn", label: "No persona" };

  return (
    <Fragment key={rowKey}>
      <tr>
        <td>
          <span className="rosterAgentName">
            <button type="button" className="rosterIconBtn" aria-label={`${isDetailsExpanded ? "Hide" : "Show"} details for ${agentLabel}`} aria-expanded={isDetailsExpanded} onClick={() => setExpandedRowKey(isDetailsExpanded ? null : `details:${rowKey}`)}><ChevronDown size={13} style={{ transform: isDetailsExpanded ? "rotate(180deg)" : undefined }} /></button><Bot size={13} color="var(--color-agent)" />{agentLabel}
            {!compact && activeProfile && (
              <button type="button" className="rosterTextAction" aria-label={`Rename ${agentLabel}`} onClick={() => setExpandedRowKey(isRenameExpanded ? null : `rename:${rowKey}`)}>
                Rename
              </button>
            )}
          </span>
        </td>
        <td>AI agent</td>
        {!compact && <td>
          <span className={`rosterStatus rosterStatus--${status.tone}`} title={activeProfile ? "Authorization completed; live agent activity is not tracked here." : undefined}><span className="rosterStatusDot" />{status.label}</span>
        </td>}
        {!compact && <td>
          <span className="rosterPersonaCell">
            {activeProfile ? (
              <>
                <span className="rosterPersonaName">{personaDisplayName(activeProfile)}</span>
                {activeProfile.isDefault && <span className="accessPill accessPill--default">Default</span>}
              </>
            ) : <span className="rosterMuted">No persona</span>}
            <button type="button" className="rosterTextAction" aria-label="Manage personas" onClick={() => setExpandedRowKey(isPersonaExpanded ? null : `personas:${rowKey}`)}>
              Manage
            </button>
          </span>
        </td>}
        <td className="rosterMuted"><time dateTime={effective?.addedAt ?? (!effective ? connection?.createdAt : undefined)}>{exactTime(effective?.addedAt ?? (!effective ? connection?.createdAt : undefined), timeZone)}</time>{!effective && connection?.createdAt && <small style={{ display: "block" }}>Connected</small>}</td>
        <td>
          {!accessKnown ? <span className="rosterMuted">Access unavailable</span> : effective ? (
            <span className="rosterAccessCell">
              <span className="accessPill">{AGENT_CAPABILITY_OPTIONS.find((o) => o.value === effective.capability)?.label ?? effective.capability}</span>
              {ctx.canManage && <button type="button" className="rosterIconBtn" aria-label={resourceEntry ? "Change access level or expiry" : "Grant direct access"} onClick={() => setExpandedRowKey(isAccessExpanded ? null : `access:${rowKey}`)}>
                {resourceEntry ? <Pencil size={11} /> : <Plus size={11} />}
              </button>}
            </span>
          ) : <span className="rosterAccessCell"><span className="rosterStatus rosterStatus--none">No access</span>{ctx.canManage && accessKnown && <button type="button" className="rosterIconBtn" aria-label="Grant direct access" onClick={() => setExpandedRowKey(isAccessExpanded ? null : `access:${rowKey}`)}><Plus size={11} /></button>}</span>}
          {accessKnown && effective && (effective.resourceType !== selectedNode.kind || effective.resourceId !== selectedNode.id) && <small className="rosterMuted"> Inherited from {effective.resourceLabel ?? effective.resourceType}</small>}
        </td>
        {!compact && <td><div className="rosterManageCell">
          {ctx.canManage && connectionPairing && (
            <button type="button" className="accessBtn accessBtn--primary accessBtn--sm" onClick={() => setExpandedRowKey(isPairingExpanded ? null : `pair:${rowKey}`)}>
              {isPairingExpanded ? <X size={12} /> : <Check size={12} />} {isPairingExpanded ? "Close" : "Pair"}
            </button>
          )}
          {ctx.canManage && (!resourceEntry ? (
            <button type="button" className="accessBtn accessBtn--primary accessBtn--sm" onClick={() => setExpandedRowKey(isAccessExpanded ? null : `access:${rowKey}`)}>
              {isAccessExpanded ? <X size={12} /> : <Plus size={12} />} {isAccessExpanded ? "Close" : "Grant"}
            </button>
          ) : (
            <button type="button" className="accessBtn accessBtn--danger accessBtn--sm" onClick={() => void revokeGrant(resourceEntry.grantId!).then(onMutated)}>
              Revoke
            </button>
          ))}
        </div></td>}
      </tr>
      {isDetailsExpanded && <tr className="rosterInlineRow"><td colSpan={colSpan}><div className="rosterDetails"><strong>{agentLabel}</strong><div>AI agent · {connection?.provider ?? identity.entries[0]?.provider ?? "Provider unavailable"}{connection?.modelName ? ` · ${connection.modelName}` : ""}</div><div>Connected {exactTime(connection?.createdAt, timeZone)}</div>{connectionPairing && <div>Optional persona selection pending</div>}{identity.entries.filter(entry => !entry.connectedOnly).map((entry, index) => <div key={`${entry.grantId ?? index}`}>{entry.resourceType} {entry.resourceLabel ?? entry.resourceId}: {entry.capability ?? "No access"} · Granted {exactTime(entry.addedAt, timeZone)}{entry.updatedAt ? ` · Last updated ${exactTime(entry.updatedAt, timeZone)}` : ""}{entry.expiresAt ? ` · Expires ${exactTime(entry.expiresAt, timeZone)}` : ""}</div>)}{identity.entries.every(entry => entry.connectedOnly) && <div>No resource grants</div>}</div></td></tr>}
      {isPairingExpanded && connectionPairing && (
        <InlinePairingRow pairing={connectionPairing} profiles={connectionProfiles} colSpan={colSpan} onDone={refresh} />
      )}
      {isPersonaExpanded && connection && (
        <PersonaManagerRow connectionId={connection.connectionId} profiles={connectionProfiles} colSpan={colSpan} onDone={refresh} />
      )}
      {isRenameExpanded && connection && activeProfile && (
        <PersonaManagerRow connectionId={connection.connectionId} profiles={connectionProfiles} colSpan={colSpan} initialEditId={activeProfile.agentProfileId} onDone={refresh} />
      )}
      {isAccessExpanded && (
        <InlineAccessForm
          identity={identity}
          selectedNode={selectedNode}
          connectionProfiles={connectionProfiles}
          existingEntry={resourceEntry}
          colSpan={colSpan}
          onDone={refresh}
          onCancel={() => setExpandedRowKey(null)}
        />
      )}
    </Fragment>
  );
}

// One rendering path for Access Control and compact Share.
function RosterSection({
  id, sectionId, title, identities, loading, emptyMessage, resetKey, ctx,
}: {
  id?: string;
  sectionId: string;
  title: string;
  identities: Identity[];
  loading: boolean;
  emptyMessage: string;
  // Changes whenever a filter, the search term, or the selected resource
  // changes, so the page resets even when the new result set happens to
  // need the same number of pages as the old one (identities.length alone
  // misses that case).
  resetKey: string;
  ctx: RowContext;
}) {
  const [page, setPage] = useState(0);
  useEffect(() => { setPage(0); }, [resetKey]);
  const pageCount = Math.max(1, Math.ceil(identities.length / PAGE_SIZE));
  const pageSafe = Math.min(page, pageCount - 1);
  const visible = identities.slice(pageSafe * PAGE_SIZE, pageSafe * PAGE_SIZE + PAGE_SIZE);

  return (
    <section id={id} className="rosterSection" aria-label={title} tabIndex={id ? -1 : undefined}>
      <div className="rosterSectionHead">
        <h4>{title} <span className="rosterSectionCount">({identities.length})</span></h4>
      </div>
      <div className={ctx.compact ? "smCompactTableWrap" : "collabTableWrap"}>
        <table className={ctx.compact ? "smCompactTable" : "collabTable rosterTable"} aria-label="Collaborators and resource access">
          <thead><tr><th>Collaborator</th><th>Type</th>{!ctx.compact && <><th>Status</th><th>Persona</th></>}<th>Added</th><th>Access to this {ctx.selectedNode.kind}</th>{!ctx.compact && <th>Manage</th>}</tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={ctx.colSpan} className="accessRosterMessage">Loading collaborators…</td></tr> :
              visible.length === 0 ? <tr><td colSpan={ctx.colSpan} className="accessRosterMessage">{emptyMessage}</td></tr> :
              visible.map((identity) => <RosterRow key={identity.kind === "human" ? identity.userId : `${identity.connectionId}:${identity.agentProfileId ?? "legacy"}`} identity={identity} sectionId={sectionId} ctx={ctx} />)}
          </tbody>
        </table>
      </div>
      {pageCount > 1 && (
        <div className="collabPagination rosterPagination">
          <button type="button" className="aclPageBtn" disabled={pageSafe === 0} onClick={() => setPage((p) => p - 1)}>
            <ChevronLeft size={14} />
          </button>
          <span className="collabPaginationInfo">Page {pageSafe + 1} of {pageCount}</span>
          <button type="button" className="aclPageBtn" disabled={pageSafe >= pageCount - 1} onClick={() => setPage((p) => p + 1)}>
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </section>
  );
}

// ── One "Filters" trigger that opens a single panel with all four filters,
// instead of four separate dropdown pills sitting in the toolbar. ──────────
function RosterFiltersPanel({
  typeFilter, setTypeFilter, statusFilter, setStatusFilter,
  personaFilter, setPersonaFilter, personaFilterOptions,
  accessFilter, setAccessFilter, activeCount, onClear, compact = false,
}: {
  typeFilter: TypeFilter; setTypeFilter: (v: TypeFilter) => void;
  statusFilter: StatusFilter; setStatusFilter: (v: StatusFilter) => void;
  personaFilter: string; setPersonaFilter: (v: string) => void;
  personaFilterOptions: { value: string; label: string }[];
  accessFilter: AccessLevelFilter; setAccessFilter: (v: AccessLevelFilter) => void;
  activeCount: number;
  onClear: () => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current?.contains(target) || triggerRef.current?.contains(target)) return;
      if (compact && target instanceof Element && target.closest(".accessMenu--portal")) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open, compact]);

  const fields = <>
          <div className="rosterFiltersPanelField">
            <span>Type</span>
            <SelectMenu ariaLabel="Filter by type" value={typeFilter} onChange={(v) => setTypeFilter(v as TypeFilter)} options={TYPE_FILTER_OPTIONS} />
          </div>
          {!compact && <div className="rosterFiltersPanelField">
            <span>Status</span>
            <SelectMenu ariaLabel="Filter by status" value={statusFilter} onChange={(v) => setStatusFilter(v as StatusFilter)} options={STATUS_FILTER_OPTIONS} />
          </div>}
          <div className="rosterFiltersPanelField">
            <span>Persona</span>
            <SelectMenu ariaLabel="Filter by persona" value={personaFilter} onChange={setPersonaFilter} options={personaFilterOptions} />
          </div>
          <div className="rosterFiltersPanelField">
            <span>Access level</span>
            <SelectMenu ariaLabel="Filter by access level" value={accessFilter} onChange={(v) => setAccessFilter(v as AccessLevelFilter)} options={ACCESS_LEVEL_FILTER_OPTIONS} />
          </div>
  </>;
  const trigger = <button
    ref={triggerRef}
    type="button"
    className={`accessBtn accessBtn--sm${activeCount > 0 ? " active" : ""}`}
    aria-haspopup="dialog"
    aria-expanded={open}
    onClick={compact ? undefined : () => setOpen(value => !value)}
  >
    <Filter size={13} /> Filters
    {activeCount > 0 && <span className="rosterFilterCount">{activeCount}</span>}
  </button>;

  if (compact) return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>{trigger}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Content
        ref={ref}
        className="rosterFiltersPopover"
        aria-label="Filter collaborators"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        onKeyDownCapture={event => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setOpen(false);
        }}
        onInteractOutside={event => {
          if (event.target instanceof Element && event.target.closest(".accessMenu--portal")) event.preventDefault();
        }}
      >
        {fields}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;

  return <div className="rosterFiltersAnchor" ref={ref}>
    {trigger}
    {open && <div className="rosterFiltersPanel" role="dialog" aria-label="Filter collaborators">
      {fields}
      {activeCount > 0 && <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm rosterFiltersPanelClear" onClick={onClear}>Clear filters</button>}
    </div>}
  </div>;
}

export function WorkspaceRosterTable({
  workspaceId,
  selectedNode,
  version,
  onMutated,
  compact = false,
  canManage = true,
}: {
  compact?: boolean;
  canManage?: boolean;
  workspaceId: string;
  selectedNode: SelectedNode;
  version: number;
  onMutated: () => void;
}) {
  const [scopes, setScopes] = useState<Set<string>>(new Set());
  const [accessKnown, setAccessKnown] = useState(false);
  const [agentAccessKnown, setAgentAccessKnown] = useState(false);
  const [entries, setEntries] = useState<RosterEntry[]>([]);
  const [connections, setConnections] = useState<ConnectorConnection[]>([]);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [pairings, setPairings] = useState<SessionPairing[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [personaFilter, setPersonaFilter] = useState<string>("all");
  const [accessFilter, setAccessFilter] = useState<AccessLevelFilter>("all");
  const [timeZone, setTimeZone] = useState("local");
  // At most one inline form expanded at a time.
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [addingPerson, setAddingPerson] = useState(false);
  const [localVersion, setLocalVersion] = useState(0);

  useEffect(() => {
    setExpandedRowKey(null);
    setAddingPerson(false);
    setQuery("");
    setTypeFilter("all"); setStatusFilter("all"); setPersonaFilter("all"); setAccessFilter("all");
  }, [workspaceId, selectedNode.kind, selectedNode.id]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setEntries([]);
    setConnections([]);
    setProfiles([]);
    setPairings([]);
    setAccessKnown(false);
    setAgentAccessKnown(false);
    async function read(path: string) {
      const response = await authFetch(apiUrl(path));
      if (!response.ok) throw new Error("Unable to load collaborators.");
      return response.json();
    }
    async function load() {
      const [rosterResult, connectionResult, profileResult, pairingResult, scopeResult, workspaceResult] = await Promise.allSettled([
        read(`/api/workspaces/${encodeURIComponent(workspaceId)}/access-roster`).then(data => {
          if (!Array.isArray(data.entries)) throw new Error("Roster unavailable");
          return data.entries as RosterEntry[];
        }),
        listConnections(), listAgentProfiles(), compact ? Promise.resolve([]) : listPendingSessionPairings(),
        selectedNode.kind === "workspace" ? Promise.resolve(new Set([`workspace:${workspaceId}`])) : Promise.all([
          read(`/api/workspaces/${encodeURIComponent(workspaceId)}/folders`),
          selectedNode.kind === "document" ? read(`/api/documents?workspaceId=${encodeURIComponent(workspaceId)}`) : Promise.resolve({ documents: [] }),
        ]).then(([folderData, docData]) => {
          const doc = docData.documents?.find((item: { documentId: string }) => item.documentId === selectedNode.id);
          if (selectedNode.kind === "document" && !doc) throw new Error("Document ancestry unavailable");
          return artifactScopes(selectedNode.kind, selectedNode.id, workspaceId, doc?.folderId ?? null, folderData.folders ?? []);
        }),
        read(`/api/workspaces/${encodeURIComponent(workspaceId)}`),
      ]);
      let nextEntries = rosterResult.status === "fulfilled" ? rosterResult.value : [];
      let known = rosterResult.status === "fulfilled" && scopeResult.status === "fulfilled";
      let humanKnown = known;
      let agentKnown = known;
      let partial = scopeResult.status === "rejected" || profileResult.status === "rejected" || connectionResult.status === "rejected";
      const nextScopes = scopeResult.status === "fulfilled" ? scopeResult.value : new Set([`${selectedNode.kind}:${selectedNode.id}`]);
      // Owners can see the workspace roster. Other callers use only authorized
      // resource endpoints and keep failed/hidden access explicitly unknown.
      if (rosterResult.status === "rejected") {
        const [humanResult, grantResult] = await Promise.allSettled([
          Promise.allSettled([...nextScopes].map(async scope => {
            const separator = scope.indexOf(":");
            const kind = scope.slice(0, separator) as ShareNodeType;
            const id = scope.slice(separator + 1);
            const data = await read(humanShareEndpoint(kind, id));
            return (data.collaborators ?? data.shares ?? []).map((person: { userId: string; displayName: string; role: string; addedAt?: string; grantedAt?: string }) => ({ ...person, addedAt: person.addedAt ?? person.grantedAt, kind: "human", resourceType: kind, resourceId: id, resourceLabel: kind, capability: null, connectedOnly: false } as RosterEntry));
          })), listActiveGrants(),
        ]);
        nextEntries = humanResult.status === "fulfilled" ? humanResult.value.flatMap(result => result.status === "fulfilled" ? result.value : []) : [];
        if (grantResult.status === "fulfilled") nextEntries.push(...grantResult.value.filter(grant => grant.workspaceId === workspaceId && (connectionResult.status !== "fulfilled" || connectionResult.value.some(connection => connection.connectionId === grant.connectionId && currentConnection(connection, workspaceId)))).map(grant => ({
          kind: "agent" as const, connectionId: grant.connectionId, agentProfileId: grant.agentProfileId,
          agentName: grant.connection.agentName, grantId: grant.grantId,
          resourceType: grant.nodeType ?? "document", resourceId: grant.nodeId ?? grant.documentId ?? null,
          resourceLabel: grant.nodeType ?? "document", role: null,
          capability: grant.capability ?? (grant.scopes?.includes("documents:write") ? "edit" : grant.scopes?.includes("documents:propose_edit") ? "propose_edit" : grant.scopes?.includes("documents:comment") ? "comment" : "read"),
          connectedOnly: false, status: grant.status, addedAt: grant.createdAt, ...(grant.updatedAt ? { updatedAt: grant.updatedAt } : {}), expiresAt: grant.expiresAt,
        })));
        humanKnown = scopeResult.status === "fulfilled" && humanResult.status === "fulfilled" && humanResult.value.every(result => result.status === "fulfilled");
        agentKnown = scopeResult.status === "fulfilled" && grantResult.status === "fulfilled" && connectionResult.status === "fulfilled";
        partial ||= !humanKnown || !agentKnown;
      }
      if (workspaceResult.status === "fulfilled" && workspaceResult.value.workspace?.ownerId) {
        const ownerId = workspaceResult.value.workspace.ownerId as string;
        nextEntries.push({ kind: "human", userId: ownerId, displayName: nextEntries.find(entry => entry.userId === ownerId)?.displayName ?? "Workspace owner", resourceType: "workspace", resourceId: workspaceId, resourceLabel: workspaceResult.value.workspace.name ?? "Workspace", role: "owner", capability: null, connectedOnly: false });
      }
      if (cancelled) return;
      setEntries(nextEntries);
      setConnections(connectionResult.status === "fulfilled" ? connectionResult.value.filter(connection => currentConnection(connection, workspaceId)) : []);
      setProfiles(profileResult.status === "fulfilled" ? profileResult.value.filter(profile => profile.workspaceId === workspaceId && profile.status === "active") : []);
      setPairings(pairingResult.status === "fulfilled" ? pairingResult.value : []);
      setScopes(nextScopes);
      setAccessKnown(humanKnown);
      setAgentAccessKnown(agentKnown && profileResult.status === "fulfilled");
      if (partial) setError("Some access details could not be loaded. Check Access Control.");
    }
    void load().catch(() => { if (!cancelled) setError("Unable to load collaborators."); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceId, selectedNode.kind, selectedNode.id, version, localVersion, compact]);

  const identities = useMemo<Identity[]>(() => {
    const humans = new Map<string, HumanIdentity>();
    const agents: AgentIdentity[] = [];
    for (const entry of entries) {
      if (entry.kind === "human" && entry.userId) {
        const existing = humans.get(entry.userId);
        if (existing) existing.entries.push(entry);
        else humans.set(entry.userId, { kind: "human", userId: entry.userId, displayName: entry.displayName && entry.displayName !== entry.userId ? entry.displayName : entry.userId.includes("@") ? entry.userId : "Unnamed collaborator", entries: [entry] });
      }
    }
    const connectionIds = new Set([...connections.map(item => item.connectionId), ...entries.filter(item => item.kind === "agent").map(item => item.connectionId).filter((id): id is string => Boolean(id))]);
    for (const connectionId of connectionIds) {
      const connectionEntries = entries.filter(entry => entry.kind === "agent" && entry.connectionId === connectionId);
      const connectionProfiles = profiles.filter(profile => profile.connectionId === connectionId);
      for (const profile of connectionProfiles) agents.push({ kind: "agent", connectionId, agentProfileId: profile.agentProfileId, entries: connectionEntries.filter(entry => entry.agentProfileId === profile.agentProfileId) });
      // Legacy connection-scoped grants remain a separate identity; they must
      // never be attributed to a different persona on the same connection.
      const legacyEntries = connectionEntries.filter(entry => !entry.agentProfileId && !entry.connectedOnly);
      if (!connectionProfiles.length || legacyEntries.length) agents.push({ kind: "agent", connectionId, entries: legacyEntries.length ? legacyEntries : connectionEntries.filter(entry => !entry.agentProfileId) });
    }
    return [...humans.values(), ...agents];
  }, [entries, connections, profiles]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return identities.filter((identity) => {
      if (typeFilter !== "all" && identity.kind !== typeFilter) return false;

      const resourceEntry = effectiveEntry(identity, scopes, selectedNode);
      if (accessFilter !== "all" && (!(identity.kind === "human" ? accessKnown : agentAccessKnown) || accessLevelForEntry(resourceEntry) !== accessFilter)) return false;

      if (identity.kind === "human") {
        if (term && !identity.displayName.toLowerCase().includes(term)) return false;
        if (statusFilter !== "all" && statusFilter !== "active") return false;
        if (personaFilter !== "all") return false; // humans never have a persona
        return true;
      }

      const connection = connections.find((c) => c.connectionId === identity.connectionId);
      if (term) {
        const haystack = [connection?.agentName, connection?.provider, ...profiles.filter(p => p.connectionId === identity.connectionId && p.agentProfileId === identity.agentProfileId).map(personaDisplayName), ...identity.entries.map((e) => e.agentName)].filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(term)) return false;
      }

      const connectionProfiles = profiles.filter((p) => p.connectionId === identity.connectionId);
      const connectionPairing = pairings.find((p) => p.connectionId === identity.connectionId);
      const activeProfile = connectionProfiles.find((p) => p.agentProfileId === identity.agentProfileId) ?? null;

      if (statusFilter !== "all") {
        const status: StatusFilter = activeProfile ? "paired" : connectionPairing ? "pending" : "no_persona";
        if (status !== statusFilter) return false;
      }
      if (personaFilter !== "all" && activeProfile?.agentProfileId !== personaFilter) return false;

      return true;
    });
  }, [identities, query, connections, profiles, pairings, selectedNode, typeFilter, statusFilter, personaFilter, accessFilter, scopes, accessKnown, agentAccessKnown]);

  const personaFilterOptions = useMemo(() => [
    { value: "all", label: "All personas" },
    ...profiles.map((profile) => ({ value: profile.agentProfileId, label: personaDisplayName(profile) })),
  ], [profiles]);

  const filtersKey = `${typeFilter}:${statusFilter}:${personaFilter}:${accessFilter}`;

  function refresh() {
    setExpandedRowKey(null);
    setLocalVersion(value => value + 1);
    onMutated();
  }

  const colSpan = compact ? 4 : 7;
  const ctx: RowContext = { selectedNode, connections, profiles, pairings, expandedRowKey, setExpandedRowKey, onMutated, refresh, colSpan, compact, canManage, scopes, accessKnown, agentAccessKnown, timeZone };
  const activeFilterCount = [typeFilter !== "all", statusFilter !== "all", personaFilter !== "all", accessFilter !== "all"].filter(Boolean).length;
  const hasActiveFilters = Boolean(query) || activeFilterCount > 0;
  const resetKey = `${selectedNode.kind}:${selectedNode.id}:${query}:${filtersKey}`;

  function clearFilters() {
    setQuery("");
    setTypeFilter("all");
    setStatusFilter("all");
    setPersonaFilter("all");
    setAccessFilter("all");
  }

  return <div className={compact ? "accessRoster accessRoster--compact" : "accessRoster"}>
    <div className="rosterTimeZone"><span>{compact ? "Times:" : "Times shown in"}</span><SelectMenu ariaLabel="Time zone for collaborator timestamps" value={timeZone} onChange={setTimeZone} options={TIME_ZONES} /></div>
    <div className="rosterToolbar">
      <label className="accessRosterSearch">
        <Search size={15} aria-hidden="true" />
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a collaborator" aria-label="Find a collaborator" />
      </label>
      {!compact && <button type="button" className="accessBtn accessBtn--primary accessBtn--sm" onClick={() => setAddingPerson((v) => !v)}>
        <Plus size={12} /> Add human
      </button>}
      <RosterFiltersPanel
        compact={compact}
        typeFilter={typeFilter} setTypeFilter={setTypeFilter}
        statusFilter={statusFilter} setStatusFilter={setStatusFilter}
        personaFilter={personaFilter} setPersonaFilter={setPersonaFilter} personaFilterOptions={personaFilterOptions}
        accessFilter={accessFilter} setAccessFilter={setAccessFilter}
        activeCount={activeFilterCount}
        onClear={clearFilters}
      />
      {compact && hasActiveFilters && <button type="button" className="accessBtn accessBtn--ghost accessBtn--sm rosterClearFilters" onClick={clearFilters}>Clear filters</button>}
    </div>

    {addingPerson && (
      <div className="rosterAddPersonWrap">
        <AddPersonForm selectedNode={selectedNode} onDone={() => { setAddingPerson(false); onMutated(); }} onCancel={() => setAddingPerson(false)} />
      </div>
    )}
    {error && <p className="accessBanner" role="alert">{error}</p>}

    <RosterSection
      id="all-collaborators"
      sectionId="all"
      title="All collaborators"
      identities={filtered}
      loading={loading}
      emptyMessage={hasActiveFilters ? "No collaborators match your filters." : "No collaborators or connected agents yet."}
      resetKey={resetKey}
      ctx={ctx}
    />
    <style>{`
      .rosterDetails { display: grid; gap: 6px; padding: 8px 4px; color: var(--text-secondary); font-size: .78rem; }
      .rosterDetails strong { color: var(--text-primary); }
    `}</style>
    {compact && <style>{`
        .accessRoster--compact .rosterToolbar { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px; margin: 12px 0; }
        .accessRoster--compact .accessRosterSearch { width: 100%; margin: 0; display: flex; align-items: center; gap: 7px; min-width: 0; min-height: 34px; padding: 7px 9px; border: 1px solid var(--border-color); border-radius: 7px; background: var(--bg-color); color: var(--text-secondary); }
        .accessRoster--compact .accessRosterSearch input { min-width: 0; width: 100%; border: 0; outline: 0; color: var(--text-primary); background: transparent; font: inherit; font-size: .75rem; }
        .accessRoster--compact .accessRosterSearch:focus-within { border-color: var(--accent-color); }
        .accessRoster--compact .rosterTimeZone { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-bottom: 6px; font-size: .68rem; color: var(--text-secondary); }
        .accessRoster--compact .rosterTimeZone .selectMenu { width: auto; max-width: 100%; }
        .accessRoster--compact .rosterTimeZone .selectMenuTrigger { min-height: 26px; padding: 3px 7px; font-size: .68rem; }
        .rosterFiltersPopover { box-sizing: border-box; z-index: 600; display: grid; gap: 10px; width: 240px; max-width: calc(100vw - 24px); max-height: var(--radix-popover-content-available-height); overflow-y: auto; padding: 12px; border: 1px solid var(--border-color); border-radius: 10px; background: var(--bg-secondary); color: var(--text-primary); box-shadow: 0 12px 30px rgba(0,0,0,.28); }
        .rosterFiltersPopover .rosterFiltersPanelField { display: flex; flex-direction: column; min-width: 0; gap: 5px; }
        .rosterFiltersPopover .rosterFiltersPanelField > span { color: var(--text-secondary); font-size: .7rem; font-weight: 600; }
        .rosterFiltersPopover .accessBtn { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 5px 8px; border: 1px solid var(--border-color); border-radius: 7px; background: var(--bg-color); color: var(--text-primary); font-size: .75rem; cursor: pointer; }
        .accessRoster--compact .rosterFilterCount { margin-left: 4px; color: var(--accent-color); font-weight: 700; }
        .accessRoster--compact .rosterClearFilters { grid-column: 1 / -1; justify-self: start; }
        .accessRoster--compact .smCompactTableWrap { overflow: auto; max-height: 240px; border: 1px solid var(--border-color); border-radius: 8px; }
        .accessRoster--compact .smCompactTable { width: 100%; border-collapse: collapse; font-size: .76rem; table-layout: fixed; }
        .accessRoster--compact .smCompactTable th { position: sticky; top: 0; background: var(--bg-secondary); text-align: left; color: var(--text-secondary); font-size: .68rem; font-weight: 500; padding: 8px 10px; border-bottom: 1px solid var(--border-color); }
        .accessRoster--compact .smCompactTable th:first-child { width: 30%; }
        .accessRoster--compact .smCompactTable th:nth-child(2) { width: 15%; }
        .accessRoster--compact .smCompactTable td { padding: 10px; border-bottom: 1px solid var(--border-color); vertical-align: middle; overflow-wrap: anywhere; }
        .accessRoster--compact .smCompactTable td:nth-child(2) { white-space: nowrap; }
        .accessRoster--compact .smCompactTable tr:last-child td { border-bottom: 0; }
      .accessRoster--compact .rosterSectionHead { display: none; }
      .accessRoster--compact .rosterAgentName, .accessRoster--compact .rosterAccessCell { display: inline-flex; align-items: center; gap: 6px; }
      .accessRoster--compact .rosterAgentName svg { flex-shrink: 0; }
      .accessRoster--compact .rosterMuted, .accessRoster--compact .rosterStatus--none { color: var(--text-secondary); }
      .accessRoster--compact small.rosterMuted { display: block; font-size: .66rem; margin-top: 3px; }
      .accessRoster--compact .accessPill { color: var(--color-success); }
      .accessRoster--compact .accessRosterMessage { color: var(--text-secondary); text-align: center; }
      .accessRoster--compact .rosterPagination { display: flex; align-items: center; justify-content: center; gap: 8px; padding-top: 8px; }
    `}</style>}
  </div>;
}
