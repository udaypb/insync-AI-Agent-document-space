"use client";

import React, { useState, useEffect, Suspense } from "react";
import {
  Bell, BellOff, Bot, Check, ChevronDown, CircleHelp,
  Copy, LockKeyhole, LogOut, Settings, Sun, X,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { apiUrl, getMcpBaseUrl } from "../../document/editor-endpoints.js";
import { authFetch } from "../../../lib/api.js";
import { CollaboratorsTable } from "../../../components/collaborators-table.js";
import { useInsyncAuth } from "../../../lib/auth-client.js";

// ── Helpers ───────────────────────────────────────────────────────────────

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

function useCopyButton(timeout = 1800) {
  const [copied, setCopied] = useState(false);
  const copy = (text: string) => {
    copyToClipboard(text);
    setCopied(true);
    setTimeout(() => setCopied(false), timeout);
  };
  return { copied, copy };
}

// ── Sub-components ────────────────────────────────────────────────────────

function CodeBlock({ code, label }: { code: string; label?: string }) {
  const { copied, copy } = useCopyButton();
  return (
    <div style={{ marginTop: label ? 10 : 8, maxWidth: "100%", minWidth: 0 }}>
      <div style={{
        display: "flex", alignItems: "center", justifyContent: label ? "space-between" : "flex-end",
        gap: 10, marginBottom: 6, minWidth: 0,
      }}>
        {label && (
          <span style={{ fontSize: "0.68rem", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.07em", fontWeight: 800, minWidth: 0 }}>
            {label}
          </span>
        )}
        <button
          type="button"
          title="Copy"
          onClick={() => copy(code)}
          style={{
            padding: "5px 8px", borderRadius: 6,
            border: "1px solid var(--border-subtle)", background: "var(--surface-1)", cursor: "pointer",
            color: copied ? "var(--accent-color)" : "var(--text-secondary)", fontSize: "0.72rem",
            display: "inline-flex", alignItems: "center", gap: 5, transition: "color 0.15s",
            flexShrink: 0,
          }}
        >
          {copied ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
        </button>
      </div>
      <pre style={{
        background: "var(--surface-2, #161b22)", borderRadius: 8, padding: "12px 14px",
        fontSize: "0.8rem", overflowX: "auto", margin: 0, color: "var(--text-primary)",
        border: "1px solid var(--border-subtle)", fontFamily: "var(--font-mono, ui-monospace, monospace)",
        lineHeight: 1.55, whiteSpace: "pre", maxWidth: "100%",
      }}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "36px minmax(0, 1fr)", columnGap: 14, alignItems: "start", minWidth: 0 }}>
      <div style={{
        width: 30, height: 30, borderRadius: "50%", background: "rgba(var(--accent-rgb, 88,166,255), 0.12)",
        border: "1px solid rgba(var(--accent-rgb, 88,166,255), 0.3)",
        color: "var(--accent-color)", fontSize: "0.78rem", fontWeight: 800, fontVariantNumeric: "tabular-nums",
        display: "flex", alignItems: "center", justifyContent: "center", marginTop: 0,
      }}>
        {n}
      </div>
      <div style={{ fontSize: "0.88rem", color: "var(--text-primary)", lineHeight: 1.58, paddingTop: 3, minWidth: 0 }}>
        {children}
      </div>
    </div>
  );
}

function StepList({ children }: { children: React.ReactNode }) {
  return <div style={{ display: "grid", gap: 14, minWidth: 0 }}>{children}</div>;
}

function SectionCard({
  icon,
  eyebrow,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  eyebrow: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section style={{
      minWidth: 0,
      padding: "24px",
      border: "1px solid var(--border-subtle)",
      borderRadius: 10,
      background: "var(--surface-1)",
      boxShadow: "0 8px 24px rgba(0,0,0,0.06)",
    }}>
      <div style={{ display: "grid", gridTemplateColumns: "40px minmax(0, 1fr)", gap: 14, alignItems: "start", marginBottom: 20 }}>
        <div style={{
          width: 38,
          height: 38,
          borderRadius: 8,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "rgba(var(--accent-rgb, 88,166,255), 0.1)",
          border: "1px solid rgba(var(--accent-rgb, 88,166,255), 0.22)",
        }}>
          {icon}
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{
            marginBottom: 4, fontSize: "0.7rem", color: "var(--text-secondary)",
            textTransform: "uppercase", letterSpacing: "0.08em", fontWeight: 800,
          }}>
            {eyebrow}
          </div>
          <h2 style={{ margin: 0, fontSize: "1.08rem", lineHeight: 1.25, color: "var(--text-primary)", fontWeight: 700 }}>{title}</h2>
          <p style={{ margin: "7px 0 0", fontSize: "0.88rem", color: "var(--text-secondary)", lineHeight: 1.58, maxWidth: 760 }}>
            {description}
          </p>
        </div>
      </div>
      <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
        {children}
      </div>
    </section>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      marginTop: 2, padding: "11px 13px", borderRadius: 8, fontSize: "0.82rem",
      color: "var(--text-secondary)", background: "rgba(255,255,255,0.03)",
      border: "1px solid var(--border-subtle)", lineHeight: 1.55,
    }}>
      {children}
    </div>
  );
}

// ── Setup content ─────────────────────────────────────────────────────────

function SetupSections({ mcpUrl }: { mcpUrl: string }) {
  const claudeCodeCommand = `claude mcp add --transport http insync ${mcpUrl}`;
  const configJson = JSON.stringify({
    mcpServers: { insync: { type: "http", url: mcpUrl } },
  }, null, 2);

  return (
    <div style={{ display: "grid", gap: 20, alignItems: "start", minWidth: 0 }}>
      <SectionCard
        icon={<Bot size={18} color="#a855f7" />}
        eyebrow="Path 1"
        title="MCP client connection"
        description="Use this when the agent supports MCP. This connects the agent to Insync as an account-level tool server. Document access is still granted from each document's Share menu."
      >
        <StepList>
          <Step n={1}>
            Add the Insync MCP endpoint in your agent client.
            <CodeBlock code={mcpUrl} label="MCP endpoint" />
          </Step>
          <Step n={2}>
            If you use Claude Code, run this command.
            <CodeBlock code={claudeCodeCommand} label="Claude Code" />
          </Step>
          <Step n={3}>
            For config-file clients such as Claude Desktop or Cursor, use this shape.
            <CodeBlock code={configJson} label="mcp.json" />
          </Step>
          <Step n={4}>Open a document in Insync, click <strong>Share</strong>, then grant the connected agent read/comment/propose access.</Step>
        </StepList>
        <Note>
          This URL is not scoped to a specific document. It installs the Insync tool connection; it does not by itself expose every document.
        </Note>
      </SectionCard>

      <SectionCard
        icon={<LockKeyhole size={18} color="var(--accent-color)" />}
        eyebrow="Path 2"
        title="Direct document URL"
        description="Use this when MCP setup is not possible and the agent can only make HTTP requests. Direct URLs are document-scoped, so they are copied from a specific document."
      >
        <StepList>
          <Step n={1}>Open the target document.</Step>
          <Step n={2}>Click <strong>Share</strong> → <strong>Invite AI agents</strong>.</Step>
          <Step n={3}>
            Choose the access level, enable the quick link, and copy its generated URL. The token in that URL is the credential; keep it private.
          </Step>
          <Step n={4}>
            Use the copied URL in an MCP client. For plain HTTP, insert <code>/content</code> or <code>/comment</code> before its <code>?token=</code> query, keeping the token unchanged.
          </Step>
        </StepList>
        <Note>
          Direct URLs are document-specific secrets. This page cannot show one because no document is selected here.
        </Note>
      </SectionCard>
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────

function AgentsPageInner() {
  const router = useRouter();
  const auth = useInsyncAuth();
  const searchParams = useSearchParams();
  const [workspaces, setWorkspaces] = useState<{ workspaceId: string; name?: string }[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(searchParams?.get("workspaceId") ?? null);
  const [isWsDropdownOpen, setIsWsDropdownOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);

  const mcpBaseUrl = getMcpBaseUrl();
  const appOrigin = mcpBaseUrl || (typeof window !== "undefined" ? window.location.origin : "https://app.insyncdocs.com");
  const mcpUrl = `${appOrigin}/mcp/`;

  useEffect(() => {
    authFetch(apiUrl("/api/workspaces")).then(async res => {
      if (!res.ok) return;
      const data = await res.json();
      const wsList: { workspaceId: string; name?: string }[] = data.workspaces ?? [];
      try {
        const localWsStr = localStorage.getItem("insync_workspaces");
        if (localWsStr) {
          const localWs = JSON.parse(localWsStr) as { workspaceId: string; name?: string }[];
          const seen = new Set(wsList.map(w => w.workspaceId));
          for (const lw of localWs) {
            if (!seen.has(lw.workspaceId)) wsList.push(lw);
          }
        }
      } catch { /* ignore */ }
      setWorkspaces(wsList);
      if (!activeWorkspaceId && wsList[0]) setActiveWorkspaceId(wsList[0].workspaceId);
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function handleThemeToggle() {
    const html = document.documentElement;
    html.setAttribute("data-theme", html.getAttribute("data-theme") === "light" ? "dark" : "light");
  }

  const activeWs = workspaces.find(w => w.workspaceId === activeWorkspaceId);

  return (
    <main className="homeShell">
      {/* ── Header ── */}
      <header className="topBar">
        <a className="brand" href="/" aria-label="Insync home">
          <img src="/logo.svg" alt="" width={36} height={36} />
          <span>Insync</span>
        </a>
        <nav className="dashNav" aria-label="Dashboard navigation">
          <div className="workspaceSwitcher" style={{ position: "relative" }}>
            <div className="workspaceBox">
              <button type="button" className="workspaceMain" onClick={() => setIsWsDropdownOpen(v => !v)}>
                <span className="workspacePrefix">Workspace:</span>
                <span className="workspaceName">{activeWs?.name || "Select"}</span>
                <ChevronDown size={12} className={`workspacePillChevron${isWsDropdownOpen ? " open" : ""}`} />
              </button>
            </div>
            {isWsDropdownOpen && (
              <div className="templateDropdown" style={{ left: 0, right: "auto", minWidth: "200px" }}>
                {workspaces.map(w => (
                  <button key={w.workspaceId} type="button"
                    style={w.workspaceId === activeWorkspaceId ? { color: "var(--accent-color)" } : {}}
                    onClick={() => {
                      setActiveWorkspaceId(w.workspaceId);
                      setIsWsDropdownOpen(false);
                      window.history.pushState({}, "", `/dashboard/agents?workspaceId=${w.workspaceId}`);
                    }}>
                    {w.name || w.workspaceId}
                  </button>
                ))}
              </div>
            )}
          </div>
          <a href={`/dashboard${activeWorkspaceId ? `?workspaceId=${activeWorkspaceId}` : ""}`} className="dashNavLink">Documents</a>
          <a href={`/dashboard/access${activeWorkspaceId ? `?workspaceId=${activeWorkspaceId}` : ""}`} className="dashNavLink">
            <LockKeyhole size={14} /> Access Control
          </a>
          <a href={`/dashboard/agents${activeWorkspaceId ? `?workspaceId=${activeWorkspaceId}` : ""}`} className="dashNavLink active">
            <Bot size={14} /> AI Agents
          </a>
          <a href={`/dashboard/settings${activeWorkspaceId ? `?workspaceId=${activeWorkspaceId}` : ""}`} className="dashNavLink">
            <Settings size={14} /> Settings
          </a>
        </nav>
        <div className="topActions topActionsWrapper">
          <button type="button" className="iconButton" aria-label="Toggle theme" onClick={handleThemeToggle}><Sun size={18} /></button>
          <button type="button" className="iconButton" aria-label="Help" onClick={() => router.push("/about")}><CircleHelp size={18} /></button>
          <div className="topActionsWrapper">
            <button type="button" className={`iconButton${showSettings ? " active" : ""}`} aria-label="Settings"
              onClick={() => { setShowSettings(v => !v); setShowNotifications(false); }}>
              <Settings size={18} />
            </button>
            {showSettings && (
              <div className="notificationsPanel" role="dialog">
                <div className="notificationsPanelHeader">
                  <span>Settings</span>
                  <button type="button" className="iconButton" onClick={() => setShowSettings(false)}><X size={14} /></button>
                </div>
                <div className="settingsList">
                  <div className="settingsRow"><span className="settingsLabel">User</span><span className="settingsValue">{typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user"}</span></div>
                  <div className="settingsRow"><span className="settingsLabel">API</span><span className="settingsValue">localhost:4000</span></div>
                  <div className="settingsRow"><span className="settingsLabel">MCP endpoint</span><span className="settingsValue">{mcpUrl}</span></div>
                  <button type="button" className="settingsActionRow danger" onClick={() => void auth.logout()}>
                    <LogOut size={14} />
                    Log out
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="topActionsWrapper">
            <button type="button" className={`iconButton${showNotifications ? " active" : ""}`} aria-label="Notifications"
              onClick={() => { setShowNotifications(v => !v); setShowSettings(false); }}>
              <Bell size={18} />
            </button>
            {showNotifications && (
              <div className="notificationsPanel" role="dialog">
                <div className="notificationsPanelHeader">
                  <span>Notifications</span>
                  <button type="button" className="iconButton" onClick={() => setShowNotifications(false)}><X size={14} /></button>
                </div>
                <div className="notificationsEmptyState"><BellOff size={28} /><span>You&apos;re all caught up</span></div>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* ── Hero band ── */}
      <section className="heroBand" style={{ padding: "28px 32px 22px", textAlign: "left" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
          <div style={{
            width: 32, height: 32, borderRadius: 9, flexShrink: 0,
            background: "linear-gradient(135deg, rgba(168,85,247,0.18), rgba(168,85,247,0.08))",
            border: "1.5px solid rgba(168,85,247,0.35)",
            display: "flex", alignItems: "center", justifyContent: "center",
          }}>
            <Bot size={17} color="#a855f7" />
          </div>
          <h1 style={{ fontSize: "1.35rem", fontWeight: 700, margin: 0, lineHeight: 1.15 }}>AI Agents</h1>
        </div>
        <p style={{ color: "var(--text-secondary)", fontSize: "0.88rem", margin: 0, lineHeight: 1.55, maxWidth: 700 }}>
          Choose the integration path that matches the agent: MCP for tool-aware clients, or a direct document URL for simple HTTP/curl agents.
        </p>
      </section>

      <div style={{ padding: "0 32px 56px", maxWidth: 1040, margin: "0 auto", width: "100%", boxSizing: "border-box" }}>
        <section style={{ marginBottom: 40 }}>
          <div style={{ fontSize: "0.72rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", color: "var(--text-secondary)", marginBottom: 12 }}>
            Setup instructions
          </div>
          <SetupSections mcpUrl={mcpUrl} />
        </section>

        {/* ── Connected agents ── */}
        {activeWorkspaceId && (
          <section>
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontWeight: 600, fontSize: "0.95rem", marginBottom: 3 }}>Connected agents</div>
              <p style={{ margin: 0, fontSize: "0.78rem", color: "var(--text-secondary)" }}>
                Agents that have authenticated with this Insync account via MCP and have been granted access.
              </p>
            </div>
            <div style={{ maxWidth: "100%", overflowX: "auto", paddingBottom: 2 }}>
              <CollaboratorsTable
                nodeType="workspace"
                nodeId={activeWorkspaceId}
                onAdd={() => window.open("/dashboard/agents", "_blank", "noopener,noreferrer")}
                addLabel="Connect agent"
                addIcon={<Bot size={18} color="var(--color-agent, #a855f7)" />}
              />
            </div>
          </section>
        )}
      </div>

    </main>
  );
}

export default function AgentsPage() {
  return (
    <Suspense fallback={<div style={{ padding: "20px" }}>Loading agents…</div>}>
      <AgentsPageInner />
    </Suspense>
  );
}
