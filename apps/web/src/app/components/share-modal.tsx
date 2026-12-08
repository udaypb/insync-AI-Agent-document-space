"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Bot,
  Check,
  Copy,
  Link,
  Mail,
  User,
  Users,
  X,
} from "lucide-react";

import { authFetch } from "../../lib/api.js";
import { apiUrl, getMcpBaseUrl, getShareUrl } from "../document/editor-endpoints.js";
import { ShareCollaborators } from "./share-collaborators.js";

// ── Types ─────────────────────────────────────────────────────────────────

export type ShareNodeType = "document" | "folder" | "workspace";

export interface ShareModalProps {
  nodeType: ShareNodeType;
  nodeId: string;
  nodeLabel: string;
  workspaceId?: string;
  /** @deprecated URL is now derived from nodeType+nodeId via getShareUrl */
  shareUrl?: string;
  onClose: () => void;
  /** Caller's role on this artifact — controls which roles they can grant. Defaults to "viewer". */
  myRole?: string;
  /**
   * Pre-fetched collaborator list from the shared useCollaborators hook.
   * When provided, CollaboratorsTable skips its own fetch and uses this data directly.
   */
  collaborators?: import("../../types/collaborators.js").Collaborator[];
  /**
   * Refresh callback from useCollaborators. Called after any mutation so all consumers
   * (presence bubbles, mention suggestions, this table) update in sync.
   */
  onCollaboratorRemoved?: () => void;
}

type PoolUser = { userId: string; displayName: string; email?: string };

const AVATAR_COLORS = ["#6366f1", "#f97316", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#eab308"];

const NODE_LABELS: Record<ShareNodeType, string> = {
  document: "Document",
  folder: "Folder",
  workspace: "Workspace",
};

const NODE_COPY: Record<ShareNodeType, { title: string }> = {
  document: { title: "Share document" },
  folder: { title: "Share folder" },
  workspace: { title: "Share workspace" },
};

// ── Helpers ───────────────────────────────────────────────────────────────

async function clip(text: string) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
  } catch { /* Fall back for browsers that deny clipboard permission. */ }
  const el = Object.assign(document.createElement("textarea"), { value: text });
  document.body.appendChild(el);
  el.select();
  try { if (!document.execCommand("copy")) throw new Error("Copy failed"); }
  finally { el.remove(); }
}

export function getAccessControlUrl(nodeType: ShareNodeType, nodeId: string, workspaceId?: string): string {
  const params = new URLSearchParams();
  if (workspaceId) params.set("workspaceId", workspaceId);
  if (nodeType === "document") {
    params.set("documentId", nodeId);
  } else if (nodeType === "workspace") {
    params.set("workspaceId", nodeId);
  } else {
    params.set("node", nodeId);
  }
  return `/dashboard/access?${params.toString()}`;
}

// ── Copy link button ──────────────────────────────────────────────────────

function CopyLinkBtn({ url, label = "Copy link", disabled = false }: { url: string; label?: string; disabled?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        if (disabled) return;
        setFailed(false);
        void clip(url).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        }).catch(() => setFailed(true));
      }}
      className="smCopyLinkBtn"
      disabled={disabled}
      data-copied={copied ? "true" : undefined}
    >
      {copied ? <><Check size={12} /> Copied!</> : <><Copy size={12} /> {failed ? "Retry copy" : label}</>}
    </button>
  );
}

// ── URL display row ───────────────────────────────────────────────────────

function ShareUrlBox({ url, agent, canCopy = true }: { url: string; agent?: boolean; canCopy?: boolean }) {
  return (
    <div className={`smUrlBox${agent ? " smUrlBox--agent" : ""}`}>
      <Link size={13} className="smUrlBoxIcon" />
      <span className="smUrlBoxText">{url}</span>
      <CopyLinkBtn url={url} disabled={!canCopy} />
    </div>
  );
}

// ── Invite card (document-only) ───────────────────────────────────────────

const GRANTABLE_ROLES: Record<string, string[]> = {
  owner:     ["editor", "commenter", "viewer"],
  editor:    ["commenter", "viewer"],
  commenter: ["commenter", "viewer"],
  viewer:    ["viewer"],
};

const ROLE_LABELS: Record<string, string> = {
  editor: "Edit", commenter: "Comment", viewer: "View only",
};

const HUMAN_ACCESS_OPTS = [
  { value: "viewer", role: "viewer", label: "View only", desc: "Can read the document" },
  { value: "comment", role: "commenter", label: "Comment", desc: "Can read and leave comments" },
  { value: "edit", role: "editor", label: "Edit", desc: "Can make direct edits" },
];

function AccessLevelDropdown({
  value,
  onChange,
  options = HUMAN_ACCESS_OPTS,
}: {
  value: string;
  onChange: (v: string) => void;
  options?: { value: string; label: string; desc: string }[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = options.find(o => o.value === value) ?? options[0]!;

  useEffect(() => {
    if (!open) return;
    function h(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  return (
    <div ref={ref} style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="smAccessDropBtn"
      >
        {current.label}
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M2 3.5l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      </button>
      {open && (
        <div className="smAccessDropMenu" role="menu">
          {options.map(opt => (
            <button
              key={opt.value}
              type="button"
              role="menuitem"
              className="smAccessDropItem"
              data-active={value === opt.value ? "true" : undefined}
              onClick={() => { onChange(opt.value); setOpen(false); }}
            >
              <div style={{ display: "flex", alignItems: "center", width: "100%", gap: 6 }}>
                <span className="smAccessDropItemLabel">{opt.label}</span>
                {value === opt.value && <Check size={11} style={{ flexShrink: 0, color: "var(--accent-color)", marginLeft: "auto" }} />}
              </div>
              <span className="smAccessDropItemDesc">{opt.desc}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ShareCardHeader({ id, audience, nodeLabel, shareUrl, accessControlUrl }: {
  id: string;
  audience: "humans" | "AI agents";
  nodeLabel: string;
  shareUrl: string;
  accessControlUrl: string;
}) {
  const agent = audience === "AI agents";
  return (
    <div className="smCardHeader">
      <div className={`smCardIcon smCardIcon--${agent ? "agents" : "people"}`} aria-hidden="true">
        {agent ? <Bot size={14} color="white" /> : <User size={14} color="white" />}
      </div>
      <h3 id={id} className="smCardTitle">Share <a className="smArtifactLink" href={shareUrl}>{nodeLabel}</a> with {audience} <a className="smManageAccessLink" href={accessControlUrl}>(Manage access)</a></h3>
    </div>
  );
}

function InviteCard({ nodeType, nodeId, nodeLabel, shareUrl, accessControlUrl, onInvited, grantableRoles }: {
  nodeType: ShareNodeType;
  nodeId: string;
  nodeLabel: string;
  shareUrl: string;
  accessControlUrl: string;
  onInvited: () => void;
  grantableRoles: string[];
}) {
  const [pool, setPool] = useState<PoolUser[]>([]);
  const [query, setQuery] = useState("");
  // accessLevel is a display value (viewer/comment/edit); map to backend role on submit
  const defaultOpt = HUMAN_ACCESS_OPTS.find(o => grantableRoles.includes(o.role)) ?? HUMAN_ACCESS_OPTS[0]!;
  const [accessLevel, setAccessLevel] = useState(defaultOpt.value);
  const selectedRole = HUMAN_ACCESS_OPTS.find(o => o.value === accessLevel)?.role ?? grantableRoles[0] ?? "viewer";
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (query.trim().length < 2) { setPool([]); return; }
    let active = true;
    const timer = setTimeout(() => {
      void authFetch(apiUrl(`/api/users/search?q=${encodeURIComponent(query.trim())}`))
        .then(r => r.ok ? r.json() : { users: [] })
        .then((d: { users?: PoolUser[] }) => { if (active) setPool(d.users ?? []); })
        .catch(() => { if (active) setPool([]); });
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);

  const trimmed = query.trim();
  const suggestions = trimmed
    ? pool.filter(u =>
        u.displayName.toLowerCase().includes(trimmed.toLowerCase()) ||
        (u.email ?? "").toLowerCase().includes(trimmed.toLowerCase())
      ).slice(0, 5)
    : [];

  async function invite(user: { userId: string; displayName: string }) {
    setSending(true);
    setInviteError(null);
    try {
      const avatarColor = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)]!;
      const shareEndpoint = nodeType === "document"
        ? `/api/documents/${nodeId}/collaborators`
        : `/api/${nodeType}s/${nodeId}/shares`;
      const res = await authFetch(apiUrl(shareEndpoint), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.userId, displayName: user.displayName, role: selectedRole, avatarColor }),
      });
      if (!res.ok) {
        if (res.status === 404) {
          setInviteError("User not found");
        } else {
          const body = await res.json().catch(() => null) as { error?: string; message?: string } | null;
          setInviteError(body?.message || body?.error || (res.status === 409 ? "User already has access" : "Failed to invite user"));
        }
        return;
      }
      setSent(user.displayName || user.userId);
      setQuery("");
      setTimeout(() => { setSent(null); onInvited(); }, 1800);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="smCard" aria-labelledby="sm-share-humans">
      <ShareCardHeader id="sm-share-humans" audience="humans" nodeLabel={nodeLabel} shareUrl={shareUrl} accessControlUrl={accessControlUrl} />

      <div className="smInviteAccess">
        <label className="smMethodLabel" htmlFor="sm-invite-person">Find a human on Insync</label>
        <AccessLevelDropdown value={accessLevel} onChange={setAccessLevel} options={HUMAN_ACCESS_OPTS.filter(o => grantableRoles.includes(o.role))} />
      </div>
      <div style={{ position: "relative" }}>
        <div className="smInputRow">
          <Mail size={13} className="smInputIcon" />
          <input
            ref={inputRef}
            id="sm-invite-person"
            type="search"
            placeholder="Search by name or email…"
            value={query}
            onChange={e => { setQuery(e.target.value); setInviteError(null); }}
            onKeyDown={e => {
              if (e.key === "Escape") setQuery("");
            }}
            className="smInput"
          />
          {query && (
            <button type="button" aria-label="Clear name or email" onClick={() => setQuery("")} className="smInputClear">
              <X size={12} />
            </button>
          )}
        </div>

        {suggestions.length > 0 && (
          <div className="smDropdown">
            {suggestions.map(u => (
              <button key={u.userId} type="button" disabled={sending}
                onClick={() => void invite(u)}
                className="smDropdownRow"
              >
                <div className="smDropdownAvatar"><User size={13} color="white" /></div>
                <div style={{ minWidth: 0 }}>
                  <div className="smDropdownName">{u.displayName}</div>
                  {u.email && <div className="smDropdownSub">{u.email}</div>}
                </div>
                <span className="smDropdownHint">Invite as {HUMAN_ACCESS_OPTS.find(o => o.value === accessLevel)?.label ?? selectedRole}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {sent && <div className="smSentBadge"><Check size={11} /> Invited {sent}</div>}
      {inviteError && (
        <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: "0.76rem", color: "#f87171", marginTop: 9, lineHeight: 1 }}>
          <X size={11} /> {inviteError}
        </div>
      )}
    </section>
  );
}

function AgentsCard({ nodeLabel, shareUrl, accessControlUrl, ready }: { nodeLabel: string; shareUrl: string; accessControlUrl: string; ready: boolean }) {
  const mcpBase = getMcpBaseUrl() || (typeof window !== "undefined" ? window.location.origin : "");
  return (
    <section className="smCard" aria-labelledby="sm-new-agents">
      <ShareCardHeader id="sm-new-agents" audience="AI agents" nodeLabel={nodeLabel} shareUrl={shareUrl} accessControlUrl={accessControlUrl} />
      <ol className="smAgentSteps">
        <li><div className="smStepLabel">MCP URL <span>Optional if already authenticated</span></div><ShareUrlBox url={`${mcpBase.replace(/\/$/, "")}/mcp/`} agent /></li>
        <li><div className="smStepLabel">Artifact share link</div><ShareUrlBox url={ready ? shareUrl : "Loading artifact link…"} agent canCopy={ready} /></li>
      </ol>
    </section>
  );
}

// ── Modal ─────────────────────────────────────────────────────────────────

export function ShareModal({ nodeType, nodeId, nodeLabel, workspaceId, onClose, myRole = "viewer", collaborators: preloadedCollaborators, onCollaboratorRemoved }: ShareModalProps) {
  const [collabKey, setCollabKey] = useState(0);
  const [resolvedWorkspaceId, setResolvedWorkspaceId] = useState(workspaceId);
  const shareUrl = getShareUrl(nodeType, nodeId) + (nodeType === "folder" && resolvedWorkspaceId ? `&workspaceId=${encodeURIComponent(resolvedWorkspaceId)}` : "");
  const copy = NODE_COPY[nodeType];
  const accessControlUrl = getAccessControlUrl(nodeType, nodeId, resolvedWorkspaceId);
  const grantableRoles = GRANTABLE_ROLES[myRole] ?? ["viewer"];

  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [onClose]);

  return (
    <>
      <button type="button" className="accessScrim" aria-label="Close" onClick={onClose} />

      <div className="accessPanel smModal" role="dialog" aria-modal="true" aria-labelledby="sm-title">

        {/* Header */}
        <div className="smHeader">
          <div>
            <div className="smResourceType">{NODE_LABELS[nodeType]}</div>
            <h2 id="sm-title" className="smTitle">{copy.title}: {nodeLabel}</h2>
          </div>
          <button type="button" className="accessCloseButton" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {/* Who has access */}
        <div className="smAccessSection">
          <div className="smAccessHeader">
            <div className="smCardIcon" style={{ background: "linear-gradient(135deg,#475569,#334155)" }}>
              <Users size={14} color="white" />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="smCardTitle">Collaborators</span>
                <a href={nodeType === "folder" && !resolvedWorkspaceId ? undefined : accessControlUrl} aria-disabled={nodeType === "folder" && !resolvedWorkspaceId} target="_blank" rel="noopener noreferrer" className="smManageAccessLink">
                  Show more <ArrowUpRight size={11} />
                </a>
              </div>
            </div>
          </div>
          <div className="smTableWrap">
          <ShareCollaborators
            nodeType={nodeType} nodeId={nodeId} nodeLabel={nodeLabel} workspaceId={workspaceId}
            collaborators={preloadedCollaborators} version={collabKey}
            onWorkspaceResolved={setResolvedWorkspaceId} myRole={myRole}
            onMutated={() => onCollaboratorRemoved?.()}
          />
          </div>
        </div>
        <div className="smSections">
          <AgentsCard nodeLabel={nodeLabel} shareUrl={shareUrl} accessControlUrl={accessControlUrl} ready={nodeType !== "folder" || Boolean(resolvedWorkspaceId)} />
          {myRole === "owner" && <InviteCard nodeType={nodeType} nodeId={nodeId} nodeLabel={nodeLabel} shareUrl={shareUrl} accessControlUrl={accessControlUrl} onInvited={() => { setCollabKey(k => k + 1); onCollaboratorRemoved?.(); }} grantableRoles={grantableRoles} />}
        </div>
      </div>

      <style>{`
        .smAgentSteps { margin: 0; padding-left: 20px; }
        .smAgentSteps li { padding-left: 3px; margin: 10px 0; font-size: .75rem; }
        .smStepLabel { display: flex; gap: 7px; flex-wrap: wrap; align-items: baseline; margin-bottom: 6px; font-weight: 600; }
        .smStepLabel span { font-size: .68rem; font-weight: 400; color: var(--text-secondary); }
        .smInviteAccess { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; gap: 12px; }
        .smArtifactLink { color: var(--accent-color); text-decoration: underline; text-underline-offset: 2px; }

        .smModal {
          max-width: min(640px, 100vw - 32px) !important;
          width: 100% !important;
          max-height: 90vh;
          overflow-y: auto;
          overflow-x: hidden;
          scrollbar-width: thin;
          scrollbar-color: var(--border-color) transparent;
          display: block;
        }

        /* ── Design tokens ── */
        .smModal { --sm-gutter: 26px; }
        @media (max-width: 520px) { .smModal { --sm-gutter: 16px; } }

        /* Header — sticky so title stays visible while scrolling */
        .smHeader {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          padding: 22px var(--sm-gutter) 20px;
          border-bottom: 1px solid var(--border-color);
          gap: 16px;
          position: sticky;
          top: 0;
          z-index: 10;
          background: var(--bg-secondary, #161b22);
        }
        .smResourceType {
          display: inline-flex; align-items: center;
          font-size: 0.64rem; font-weight: 700; letter-spacing: 0.09em;
          text-transform: uppercase;
          padding: 2px 8px; border-radius: 5px;
          background: rgba(88,166,255,0.1);
          color: var(--accent-color);
          border: 1px solid rgba(88,166,255,0.22);
          margin-bottom: 7px;
        }
        .smTitle {
          margin: 0;
          font-size: 1.15rem; font-weight: 700;
          color: var(--text-primary);
          line-height: 1.25;
        }
        .smSubtitle {
          margin: 5px 0 0;
          font-size: 0.78rem; color: var(--text-secondary);
          line-height: 1.3;
        }

        .smUrlBox {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 10px 14px;
          border-radius: 10px;
          border: 1px solid var(--border-color);
          background: var(--bg-secondary);
          transition: border-color 0.15s;
        }
        .smUrlBox:hover { border-color: rgba(88,166,255,0.3); }
        .smUrlBox--agent {
          border-color: rgba(168,85,247,0.2);
          background: rgba(168,85,247,0.04);
        }
        .smUrlBox--agent:hover { border-color: rgba(168,85,247,0.4); }
        .smUrlBoxIcon { flex-shrink: 0; color: var(--text-secondary); opacity: 0.5; }
        .smUrlBoxText {
          flex: 1; min-width: 0;
          font-size: 0.75rem;
          font-family: var(--font-mono, ui-monospace, monospace);
          color: var(--text-secondary);
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .smCopyLinkBtn {
          display: inline-flex; align-items: center; justify-content: center; gap: 7px; flex-shrink: 0;
          padding: 7px 12px; border-radius: 7px; cursor: pointer;
          border: 1px solid var(--border-color);
          background: var(--bg-color, #0d1117);
          color: var(--text-secondary);
          font-size: 0.73rem; font-weight: 500;
          transition: all 0.15s; line-height: 1; white-space: nowrap;
        }
        .smCopyLinkBtn svg { flex: 0 0 auto; }
        .smCopyLinkBtn:hover { border-color: var(--accent-color); color: var(--text-primary); }
        .smCopyLinkBtn[data-copied] { border-color: rgba(34,197,94,0.4); color: #22c55e; background: rgba(34,197,94,0.08); }

        /* Section cards */
        .smCard {
          padding: 18px var(--sm-gutter);
          margin: 12px var(--sm-gutter);
          border: 1px solid var(--border-color);
          border-radius: 12px;
          background: rgba(255,255,255,0.02);
        }
        .smSections {
          padding: 4px 0;
        }
        .smSectionDivider { display: none; }
        .smCardHeader {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 14px;
        }
        .smCardTitle {
          margin: 0; min-width: 0; overflow-wrap: anywhere;
          font-size: 0.83rem; font-weight: 600;
          color: var(--text-primary); line-height: 1.4;
        }
        .smCardIcon {
          width: 28px; height: 28px; border-radius: 50%; flex-shrink: 0;
          display: flex; align-items: center; justify-content: center;
        }
        .smManageAccessLink {
          display: inline-flex; align-items: center; gap: 3;
          font-size: 0.72rem; color: var(--accent-color);
          text-decoration: none; font-weight: 500; margin-top: 2px;
          opacity: 0.8; transition: opacity 0.12s;
        }
        .smManageAccessLink:hover { opacity: 1; text-decoration: underline; }
        .smCardIcon--people {
          background: linear-gradient(135deg, #6366f1, #3b82f6);
          box-shadow: 0 0 0 1px rgba(99,102,241,0.3), 0 2px 6px rgba(99,102,241,0.2);
        }
        .smCardIcon--agents {
          background: linear-gradient(135deg, #ec4899, #db2777);
          box-shadow: 0 0 0 1px rgba(236,72,153,0.3), 0 2px 6px rgba(236,72,153,0.2);
        }
        .smCardDivider {
          border-top: 1px solid rgba(255,255,255,0.06);
          margin: 14px 0;
        }
        .smMethodLabel {
          font-size: 0.72rem;
          font-weight: 600;
          color: var(--text-secondary);
          text-transform: uppercase;
          letter-spacing: 0.06em;
          margin-bottom: 8px;
        }
        .smMethodDesc {
          font-size: 0.74rem;
          color: var(--text-secondary);
          opacity: 0.7;
          margin: 0 0 8px 0;
          line-height: 1.4;
        }
        .smOrDivider {
          display: flex;
          align-items: center;
          gap: 10px;
          margin: 14px 0;
          color: var(--text-secondary);
          font-size: 0.7rem;
          font-weight: 600;
          letter-spacing: 0.08em;
        }
        .smOrDivider::before,
        .smOrDivider::after {
          content: "";
          flex: 1;
          height: 1px;
          background: var(--border-color);
        }
        .smOrDivider span {
          padding: 0 4px;
        }

        /* Action sections wrapper */
        .smSections {
          border-bottom: 1px solid var(--border-color);
        }
        .smSectionDivider { border-top: 1px solid var(--border-color); }

        /* Email invite input */
        .smInputRow {
          display: flex; align-items: center; gap: 8px;
          border: 1px solid var(--border-color);
          border-radius: 9px; padding: 9px 10px 9px 13px;
          background: var(--bg-color, #0d1117);
          transition: border-color 0.15s, box-shadow 0.15s;
        }
        .smInputRow:focus-within {
          border-color: var(--accent-color);
          box-shadow: 0 0 0 3px rgba(88,166,255,0.08);
        }
        .smInputIcon { color: var(--text-secondary); flex-shrink: 0; opacity: 0.6; }
        .smInput {
          flex: 1; background: none; border: none; outline: none;
          font-size: 0.85rem; color: var(--text-primary);
          min-width: 0; line-height: 1.4;
        }
        .smInput::placeholder { color: var(--text-secondary); opacity: 0.5; }
        .smInputClear {
          background: none; border: none; cursor: pointer;
          padding: 4px 5px; color: var(--text-secondary);
          display: flex; border-radius: 4px; opacity: 0.7;
        }
        .smInputDivider {
          width: 1px; height: 16px; background: var(--border-color);
          flex-shrink: 0; opacity: 0.6;
        }
        .smSendBtn {
          display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
          padding: 6px 13px; border-radius: 7px; border: none; cursor: pointer;
          background: var(--accent-color); color: white;
          font-size: 0.77rem; font-weight: 600; letter-spacing: 0.01em; line-height: 1;
        }
        .smSentBadge {
          display: flex; align-items: center; gap: 5px;
          font-size: 0.76rem; color: #22c55e; margin-top: 9px; line-height: 1;
        }

        /* Autocomplete dropdown */
        .smDropdown {
          position: absolute; top: calc(100% + 5px); left: 0; right: 0; z-index: 300;
          background: var(--bg-secondary); border: 1px solid var(--border-color);
          border-radius: 10px; overflow: hidden;
          box-shadow: 0 10px 28px rgba(0,0,0,0.45);
        }
        .smDropdownRow {
          width: 100%; display: flex; align-items: center; gap: 10px;
          padding: 9px 14px; background: none; border: none;
          cursor: pointer; text-align: left;
        }
        .smDropdownRow:hover { background: rgba(255,255,255,0.04); }
        .smDropdownAvatar {
          width: 28px; height: 28px; border-radius: 50%; background: #6366f1;
          display: flex; align-items: center; justify-content: center; flex-shrink: 0;
        }
        .smDropdownName { font-size: 0.83rem; font-weight: 500; color: var(--text-primary); line-height: 1.2; }
        .smDropdownSub  { font-size: 0.71rem; color: var(--text-secondary); margin-top: 1px; }
        .smDropdownHint { margin-left: auto; font-size: 0.71rem; color: var(--accent-color); flex-shrink: 0; padding-left: 8px; }

        /* Access level row */
        .smCapRow {
          display: flex; align-items: center; gap: 10px; margin-bottom: 8px;
        }
        .smCapLabel {
          font-size: 0.75rem; font-weight: 600; color: var(--text-primary); line-height: 1; flex-shrink: 0;
        }

        /* Unified access level dropdown */
        .smAccessDropBtn {
          display: inline-flex; align-items: center; gap: 5px;
          padding: 5px 10px; border-radius: 7px; cursor: pointer;
          border: 1px solid var(--border-color);
          background: var(--bg-secondary);
          color: var(--text-primary);
          font-size: 0.78rem; font-weight: 500; line-height: 1;
          transition: border-color 0.14s;
        }
        .smAccessDropBtn:hover { border-color: rgba(88,166,255,0.4); }
        .smAccessDropMenu {
          position: absolute; top: calc(100% + 4px); right: 0; z-index: 400;
          min-width: 210px;
          background: var(--bg-secondary);
          border: 1px solid var(--border-color);
          border-radius: 10px;
          overflow: hidden;
          box-shadow: 0 12px 32px rgba(0,0,0,0.5);
        }
        .smAccessDropItem {
          display: flex; flex-direction: column; gap: 2px; align-items: flex-start;
          width: 100%; padding: 9px 13px;
          background: none; border: none; cursor: pointer; text-align: left;
          position: relative;
          transition: background 0.1s;
        }
        .smAccessDropItem:hover { background: rgba(255,255,255,0.04); }
        .smAccessDropItem[data-active] { background: rgba(88,166,255,0.06); }
        .smAccessDropItem[data-active]::before {
          content: ''; position: absolute; left: 0; top: 0; bottom: 0;
          width: 2px; background: var(--accent-color); border-radius: 0 2px 2px 0;
        }
        .smAccessDropItemLabel {
          font-size: 0.8rem; font-weight: 600; color: var(--text-primary); line-height: 1;
        }
        .smAccessDropItemDesc {
          font-size: 0.7rem; color: var(--text-secondary); line-height: 1.3;
        }

        /* Delivery method label */
        .smAgentMethodLabel {
          display: flex; align-items: center; gap: 6px;
          font-size: 0.71rem; font-weight: 500; color: var(--text-secondary);
          margin-bottom: 8px; line-height: 1;
        }

        /* Add agent button in grant form */
        .smMcpBtn {
          display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
          padding: 5px 11px; border-radius: 7px; cursor: pointer;
          border: 1px solid rgba(168,85,247,0.3);
          background: rgba(168,85,247,0.08); color: #a855f7;
          font-size: 0.73rem; font-weight: 600; transition: all 0.15s; line-height: 1;
          white-space: nowrap;
        }
        .smMcpBtn:hover { background: rgba(168,85,247,0.15); border-color: rgba(168,85,247,0.5); }

        .smAgentGrantRow {
          display: flex; align-items: flex-start; gap: 12px;
        }
        .smAgentGrantMeta {
          flex: 1; display: flex; align-items: flex-start; gap: 9px; min-width: 0;
        }
        .smAgentGrantTitle {
          font-size: 0.82rem; font-weight: 600; color: var(--text-primary); line-height: 1.25;
        }
        .smAgentGrantSub {
          font-size: 0.71rem; color: var(--text-secondary); margin-top: 2px; line-height: 1.4;
        }

        .smEmptyAgentState {
          display: grid;
          place-items: center;
          gap: 12px;
          padding: 18px 12px;
          text-align: center;
        }
        .smConnectedAgentList {
          display: grid;
          gap: 8px;
        }
        .smConnectedAgentRow {
          display: grid;
          grid-template-columns: 20px 1fr;
          align-items: start;
          gap: 9px;
          padding: 9px 10px;
          border: 1px solid rgba(168,85,247,0.16);
          border-radius: 8px;
          background: rgba(168,85,247,0.04);
        }
        .smConnectedAgentMeta {
          display: grid;
          gap: 3px;
          min-width: 0;
        }
        .smConnectedAgentMeta strong {
          color: var(--text-primary);
          font-size: 0.8rem;
          overflow-wrap: anywhere;
        }
        .smConnectedAgentMeta span {
          color: var(--text-secondary);
          font-size: 0.72rem;
        }
        .smAgentPrimaryBtn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 100%;
          padding: 9px 13px;
          border-radius: 8px;
          cursor: pointer;
          border: 1px solid rgba(168,85,247,0.32);
          background: rgba(168,85,247,0.1);
          color: #c084fc;
          font-size: 0.78rem;
          font-weight: 600;
          line-height: 1;
        }
        .smAgentPrimaryBtn:hover {
          border-color: rgba(168,85,247,0.52);
          background: rgba(168,85,247,0.16);
          color: #d8b4fe;
        }

        /* Grant form */
        .smGrantForm {
          margin-top: 11px; padding-top: 11px;
          border-top: 1px solid rgba(168,85,247,0.12);
        }
        .smGrantNote { font-size: 0.78rem; color: var(--text-secondary); }
        .smGrantSelect {
          flex: 1; min-width: 0; padding: 5px 8px; border-radius: 6px; font-size: 0.78rem;
          background: var(--bg-secondary); border: 1px solid var(--border-color);
          color: var(--text-primary); cursor: pointer;
        }
        /* Who has access */
        .smAccessSection {
          margin: 16px var(--sm-gutter) 8px;
          padding: 16px;
          border: 1px solid var(--border-color);
          border-radius: 12px;
          background: var(--bg-color);
        }
        .smAccessHeader {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 14px;
        }
        .smTableWrap { min-width: 0; }
        .smModal .rosterAccessCell { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .smModal .rosterIconBtn {
          display: inline-flex; align-items: center; justify-content: center;
          width: 26px; height: 26px; border: 1px solid var(--border-color);
          border-radius: 6px; background: var(--bg-secondary);
          color: var(--text-secondary); cursor: pointer;
        }
        .smModal .rosterIconBtn:hover { color: var(--text-primary); border-color: var(--accent-color); }
        .smModal .rosterInlineRow td { padding: 12px; background: var(--bg-color); }
        .smModal .rosterInlineForm { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
        .smModal .rosterInlineLabel { font-size: .72rem; font-weight: 700; color: var(--text-secondary); text-transform: uppercase; }
        .smModal .rosterInlineHint { font-size: .75rem; color: var(--text-secondary); }
        .smModal .rosterInlineError { flex-basis: 100%; font-size: .75rem; color: var(--color-danger); }
        .smModal .accessBtn { min-height: 28px; padding: 5px 9px; border: 1px solid var(--border-color); border-radius: 7px; background: var(--bg-secondary); color: var(--text-primary); font-size: .75rem; cursor: pointer; }
        .smModal .accessBtn--primary { background: var(--accent-color); border-color: var(--accent-color); color: #fff; }
        .smModal .accessBtn--ghost { background: transparent; }

        /* Collab rows (agent grants) */
        .smCollabRow {
          display: flex; align-items: center; gap: 10px;
          padding: 9px var(--sm-gutter); transition: background 0.1s;
        }
        .smCollabRow:hover { background: rgba(255,255,255,0.02); }
        .smCollabAvatar {
          width: 28px; height: 28px; border-radius: 50%; flex-shrink: 0;
          display: flex; align-items: center; justify-content: center;
          background: #6366f1;
        }
        .smCollabAvatar--agent {
          background: linear-gradient(135deg,#a855f7cc,#a855f755);
          border: 1.5px dashed #a855f788;
        }
        .smCollabName  { font-size: 0.83rem; color: var(--text-primary); font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .smCollabSub   { font-size: 0.68rem; color: var(--text-secondary); margin-top: 1px; }
        .smCollabRole  { font-size: 0.72rem; color: var(--text-secondary); flex-shrink: 0; }
        .smCollabRole--agent {
          font-size: 0.69rem; font-weight: 600; padding: 2px 7px; border-radius: 5px;
          background: rgba(168,85,247,0.1); color: #a855f7;
        }
        .smRevokeBtn {
          background: none; border: none; cursor: pointer; padding: 4px;
          color: var(--text-secondary); display: flex; border-radius: 5px;
          opacity: 0; transition: opacity 0.15s, color 0.15s; flex-shrink: 0;
        }
        .smCollabRow:hover .smRevokeBtn { opacity: 1; }
        .smRevokeBtn:hover { color: #ef4444; }
      `}</style>
    </>
  );
}
