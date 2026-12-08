"use client";

import React, { useState, useEffect, Suspense } from "react";
import {
  Settings, X,
  Pencil, Check, Copy, Trash2, AlertTriangle, Bot, Search,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { apiUrl } from "../../document/editor-endpoints.js";
import { authFetch } from "../../../lib/api.js";
import { useInsyncAuth } from "../../../lib/auth-client.js";
import { getStoredTheme, toggleTheme } from "../../../lib/theme.js";
import { DashboardTopBar } from "../top-bar.js";
import {
  ProfilePreferencesForm,
  profilePreferencesFromUser,
  type ProfilePreferencesFormValues,
} from "../../../components/account/ProfilePreferencesForm.js";

// ── Types ──────────────────────────────────────────────────────────────────

interface Workspace { 
  workspaceId: string; 
  name?: string; 
  settings?: {
    allowLinkSharing: boolean;
    agentAutoApprove: boolean;
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────

function copyToClipboard(text: string) {
  navigator.clipboard?.writeText(text).catch(() => {
    const el = document.createElement("textarea");
    el.value = text;
    document.body.appendChild(el);
    el.select();
    document.execCommand("copy");
    document.body.removeChild(el);
  });
}

// ── Section shell ─────────────────────────────────────────────────────────

function Section({ title, description, children, match = true }: {
  title: string;
  description?: string;
  children: React.ReactNode;
  match?: boolean;
}) {
  if (!match) return null;
  return (
    <div className="settingsSection">
      <div className="settingsSectionHead">
        <h2 className="settingsSectionTitle">{title}</h2>
        {description && <p className="settingsSectionDesc">{description}</p>}
      </div>
      <div className="settingsSectionBody">{children}</div>
    </div>
  );
}

// Keyword index per section so the search box can match on field names, not
// just the section title/description visible in the heading.
const SECTION_KEYWORDS: Record<string, string> = {
  general: "general workspace identity metadata workspace name workspace id rename",
  profile: "account profile human identity display name document preferences",
  preferences: "preferences workspace settings allow link sharing agent auto-approve",
  danger: "danger zone delete workspace destroy remove",
};

function sectionMatches(key: keyof typeof SECTION_KEYWORDS, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (SECTION_KEYWORDS[key] ?? "").includes(q);
}

// ── Page ──────────────────────────────────────────────────────────────────

function WorkspaceSettingsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const auth = useInsyncAuth();

  const [workspaces, setWorkspaces]           = useState<Workspace[]>([]);
  const [firstWsId, setFirstWsId]             = useState<string | null>(null);

  // Derive active workspace from URL; fall back to first workspace once loaded
  const activeWorkspaceId = searchParams?.get("workspaceId") ?? firstWsId;
  const [isDark, setIsDark]                   = useState(() => getStoredTheme() === "dark");

  // General section
  const [wsName, setWsName]         = useState("");
  const [editingName, setEditingName] = useState(false);
  const [nameSaving, setNameSaving] = useState(false);
  const [nameSaved, setNameSaved]   = useState(false);
  const [idCopied, setIdCopied]     = useState(false);
  const [profileValues, setProfileValues] = useState<ProfilePreferencesFormValues | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileSaved, setProfileSaved] = useState(false);
  const [profileError, setProfileError] = useState("");

  // Danger zone
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleting, setDeleting]           = useState(false);

  // Settings search
  const [settingsQuery, setSettingsQuery] = useState("");
  const matchGeneral = sectionMatches("general", settingsQuery);
  const matchProfile = sectionMatches("profile", settingsQuery);
  const matchPreferences = sectionMatches("preferences", settingsQuery);
  const matchDanger = sectionMatches("danger", settingsQuery);
  const hasAnyMatch = matchGeneral || matchProfile || matchPreferences || matchDanger;

  const activeWs = workspaces.find(w => w.workspaceId === activeWorkspaceId);

  useEffect(() => {
    if (!auth.user) return;
    setProfileValues(profilePreferencesFromUser(auth.user));
  }, [auth.user]);

  // Load workspace list once
  useEffect(() => {
    authFetch(apiUrl("/api/workspaces")).then(async res => {
      if (!res.ok) return;
      const data = await res.json();
      const wsList: Workspace[] = data.workspaces ?? [];

      try {
        const localWsStr = localStorage.getItem("insync_workspaces");
        if (localWsStr) {
          const localWs = JSON.parse(localWsStr) as Workspace[];
          const seen = new Set(wsList.map(w => w.workspaceId));
          for (const lw of localWs) {
            if (!seen.has(lw.workspaceId)) wsList.push(lw);
          }
        }
      } catch { /* ignore */ }

      setWorkspaces(wsList);
      if (!searchParams?.get("workspaceId") && wsList[0]?.workspaceId) {
        setFirstWsId(wsList[0].workspaceId);
      }
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep workspace-specific settings in sync with the selected workspace.
  useEffect(() => {
    if (!activeWorkspaceId) return;
    const ws = workspaces.find(w => w.workspaceId === activeWorkspaceId);
    setWsName(ws?.name ?? "");
  }, [activeWorkspaceId, workspaces]);


  // ── Actions ────────────────────────────────────────────────────────────

  function handleThemeToggle() {
    setIsDark(toggleTheme() === "dark");
  }

  async function handleRename() {
    if (!activeWorkspaceId || !wsName.trim()) return;
    setNameSaving(true);
    const res = await authFetch(apiUrl(`/api/workspaces/${activeWorkspaceId}`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: wsName.trim() }),
    });
    setNameSaving(false);
    if (res.ok) {
      setWorkspaces(prev => prev.map(w => w.workspaceId === activeWorkspaceId ? { ...w, name: wsName.trim() } : w));
      setEditingName(false);
      setNameSaved(true);
      setTimeout(() => setNameSaved(false), 2000);
    }
  }

  async function handleUpdateSetting(key: keyof NonNullable<Workspace["settings"]>, value: boolean) {
    if (!activeWorkspaceId || !activeWs) return;

    // Optimistic UI update
    const currentSettings = activeWs.settings ?? { allowLinkSharing: true, agentAutoApprove: false };
    const updatedSettings = { ...currentSettings, [key]: value };
    setWorkspaces(prev => prev.map(w => w.workspaceId === activeWorkspaceId ? { ...w, settings: updatedSettings } : w));

    // Save to backend
    await authFetch(apiUrl(`/api/workspaces/${activeWorkspaceId}`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: updatedSettings }),
    });
  }

  async function handleSaveProfile() {
    if (!profileValues) return;
    setProfileSaving(true);
    setProfileSaved(false);
    setProfileError("");
    try {
      await auth.updateProfile(profileValues);
      setProfileSaved(true);
      setTimeout(() => setProfileSaved(false), 2400);
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : "Could not save your account preferences.");
    } finally {
      setProfileSaving(false);
    }
  }

  // ── Render ─────────────────────────────────────────────────────────────

  return (
    <main className="homeShell">

      {/* ── Header ── */}
      <DashboardTopBar
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        currentDisplayName={auth.user?.displayName || auth.user?.email || "User"}
        isDark={isDark}
        onThemeToggle={handleThemeToggle}
        onLogout={() => void auth.logout()}
        onWorkspaceSelect={(workspaceId) => router.push(`/dashboard/settings?workspaceId=${workspaceId}`)}
      />

      {/* ── Settings body ── */}
      <div className="settingsShell">
        <label className="settingsSearchBox" aria-label="Search settings">
          <Search size={15} className="settingsSearchIcon" />
          <input
            type="text"
            placeholder="Search settings..."
            value={settingsQuery}
            onChange={e => setSettingsQuery(e.target.value)}
          />
          {settingsQuery && (
            <button type="button" className="settingsSearchClear" aria-label="Clear search" onClick={() => setSettingsQuery("")}>
              <X size={13} />
            </button>
          )}
        </label>

        <div className="settingsPane">

          {!hasAnyMatch && (
            <div className="settingsSearchEmpty">No settings match &quot;{settingsQuery}&quot;.</div>
          )}

          {/* General */}
          <Section title="General" description="Basic workspace identity and metadata." match={matchGeneral}>
            <div className="settingsField">
              <label className="settingsFieldLabel">Workspace name</label>
              <div className="settingsInlineEdit">
                {editingName ? (
                  <>
                    <input
                      className="settingsNameInput"
                      value={wsName}
                      autoFocus
                      onChange={e => setWsName(e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") void handleRename(); if (e.key === "Escape") setEditingName(false); }}
                    />
                    <button type="button" className="settingsSaveBtn" disabled={nameSaving} onClick={handleRename}>
                      {nameSaving ? "…" : <><Check size={13} /> Save</>}
                    </button>
                    <button type="button" className="settingsCancelBtn" onClick={() => { setEditingName(false); setWsName(activeWs?.name ?? ""); }}>
                      <X size={13} />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="settingsNameValue">{wsName || "—"}</span>
                    {nameSaved && <span className="settingsSavedBadge"><Check size={11} /> Saved</span>}
                    <button type="button" className="settingsEditBtn" onClick={() => setEditingName(true)}>
                      <Pencil size={13} /> Rename
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="settingsField">
              <label className="settingsFieldLabel">Workspace ID</label>
              <div className="settingsIdRow">
                <code className="settingsIdValue">{activeWorkspaceId || "—"}</code>
                <button type="button" className="settingsIconBtn" title="Copy ID" onClick={() => {
                  if (activeWorkspaceId) { copyToClipboard(activeWorkspaceId); setIdCopied(true); setTimeout(() => setIdCopied(false), 1800); }
                }}>
                  {idCopied ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </div>
            </div>
          </Section>

          {/* Account profile */}
          <Section title="Account profile" description="Control how your human identity appears and set account-level document preferences." match={matchProfile}>
            {auth.user && profileValues ? (
              <ProfilePreferencesForm
                user={auth.user}
                values={profileValues}
                onChange={setProfileValues}
                onSubmit={() => void handleSaveProfile()}
                submitLabel="Save profile"
                isSaving={profileSaving}
                error={profileError}
                savedMessage={profileSaved ? "Profile saved" : ""}
                variant="settings"
              />
            ) : (
              <p className="settingsSectionDesc">Loading account preferences...</p>
            )}
          </Section>

          {/* Preferences */}
          <Section title="Preferences" description="Manage workspace-level settings." match={matchPreferences}>
            <div className="settingsToggleRow">
              <div className="settingsItemInfo">
                <span className="settingsToggleLabel">Allow link sharing</span>
                <span className="settingsItemDesc">Anyone with the link can view</span>
              </div>
              <label className="toggleSwitch">
                <input
                  type="checkbox"
                  checked={activeWs?.settings?.allowLinkSharing ?? true}
                  onChange={e => void handleUpdateSetting("allowLinkSharing", e.target.checked)}
                />
                <span className="toggleSlider" />
              </label>
            </div>
            <div className="settingsToggleRow">
              <div className="settingsItemInfo">
                <span className="settingsToggleLabel">Agent auto-approve</span>
                <span className="settingsItemDesc">Small AI edits apply instantly without approval</span>
              </div>
              <label className="toggleSwitch">
                <input
                  type="checkbox"
                  checked={activeWs?.settings?.agentAutoApprove ?? false}
                  onChange={e => void handleUpdateSetting("agentAutoApprove", e.target.checked)}
                />
                <span className="toggleSlider" />
              </label>
            </div>
          </Section>

          {/* Danger zone */}
          <Section title="Danger zone" match={matchDanger}>
            <div className="settingsDanger">
              <div className="settingsDangerInfo">
                <AlertTriangle size={16} className="settingsDangerIcon" />
                <div>
                  <p className="settingsDangerTitle">Delete this workspace</p>
                  <p className="settingsDangerDesc">This will permanently delete the workspace and all its documents. Type the workspace name to confirm.</p>
                </div>
              </div>
              <div className="settingsDangerInput">
                <input
                  className="settingsNameInput"
                  placeholder={`Type "${activeWs?.name || "workspace name"}" to confirm`}
                  value={deleteConfirm}
                  onChange={e => setDeleteConfirm(e.target.value)}
                />
                <button
                  type="button"
                  className="settingsDeleteBtn"
                  disabled={deleteConfirm !== (activeWs?.name || "") || deleting || !activeWs?.name}
                  onClick={async () => {
                    setDeleting(true);
                    // No delete endpoint yet — show intent
                    await new Promise(r => setTimeout(r, 800));
                    setDeleting(false);
                    alert("Workspace deletion is not yet enforced on the backend.");
                    setDeleteConfirm("");
                  }}
                >
                  <Trash2 size={14} />
                  {deleting ? "Deleting…" : "Delete workspace"}
                </button>
              </div>
            </div>
          </Section>

        </div>
      </div>
    </main>
  );
}

export default function WorkspaceSettingsPage() {
  return (
    <Suspense fallback={<div style={{ padding: "20px" }}>Loading settings...</div>}>
      <WorkspaceSettingsPageInner />
    </Suspense>
  );
}
