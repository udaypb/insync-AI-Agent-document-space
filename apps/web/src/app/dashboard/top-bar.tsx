"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Bell, BellOff, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, LockKeyhole, LogOut, Menu, PanelLeftClose, Settings, Sun, Users, X,
} from "lucide-react";

/** Left-edge nav drawer: Access Control / Manage Personas / Workspace
 * Settings, reachable from the hamburger button or the always-visible
 * pull-out tab on the screen edge (mirrors the document editor's recent
 * panel pattern). */
function NavDrawer({ open, onOpenChange, workspaceQuery }: { open: boolean; onOpenChange: (open: boolean) => void; workspaceQuery: string }) {
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onOpenChange(false);
      if (event.key !== "Tab") return;
      const controls = panelRef.current?.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)");
      const first = controls?.[0];
      const last = controls?.[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      trigger?.focus();
    };
  }, [open, onOpenChange]);

  return (
    <>
      <button
        type="button"
        className={`navDrawerTab${open ? " open" : ""}`}
        onClick={() => onOpenChange(!open)}
        aria-label={open ? "Close navigation panel" : "Open navigation panel"}
        aria-expanded={open}
        aria-controls="dashboard-navigation-panel"
        title={open ? "Close navigation panel" : "Open navigation panel"}
      >
        {open ? <ChevronLeft size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      </button>
      {open && <button type="button" className="navDrawerBackdrop" tabIndex={-1} aria-label="Dismiss navigation" onClick={() => onOpenChange(false)} />}
      <div className={`navDrawerWrap${open ? " open" : ""}`}>
        <aside ref={panelRef} id="dashboard-navigation-panel" className="navDrawerPanel" role="dialog" aria-modal={open ? true : undefined} aria-label="Quick navigation" aria-hidden={!open} inert={!open}>
          <div className="navDrawerHeader">
            <span>Navigate</span>
            <button type="button" className="iconButton" aria-label="Close navigation panel" onClick={() => onOpenChange(false)}>
              <PanelLeftClose size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="navDrawerBody">
            <a className="navDrawerItem" href={`/dashboard${workspaceQuery}`}>
              <ChevronLeft size={16} /> Documents
            </a>
            <a className="navDrawerItem" href={`/dashboard/access${workspaceQuery}`}>
              <LockKeyhole size={16} /> Access Control
            </a>
            <a className="navDrawerItem" href={`/dashboard/access/personas${workspaceQuery}`}>
              <Users size={16} /> Manage Personas
            </a>
            <a className="navDrawerItem" href={`/dashboard/settings${workspaceQuery}`}>
              <Settings size={16} /> Workspace Settings
            </a>
          </div>
        </aside>
      </div>
    </>
  );
}

export interface TopBarWorkspace {
  workspaceId: string;
  name?: string;
}

/**
 * Shared top bar for the dashboard, access control, and settings pages.
 * The workspace name itself navigates to Documents; the chevron opens the
 * workspace switcher. Access Control and Manage Personas live inside the
 * Settings dropdown rather than as separate top-level nav links.
 */
export function DashboardTopBar({
  workspaces,
  activeWorkspaceId,
  currentDisplayName,
  isDark,
  onThemeToggle,
  onLogout,
  onWorkspaceSelect,
  onCreateWorkspace,
}: {
  workspaces: TopBarWorkspace[];
  activeWorkspaceId: string | null;
  currentDisplayName: string;
  isDark: boolean;
  onThemeToggle: () => void;
  onLogout: () => void;
  onWorkspaceSelect: (workspaceId: string) => void;
  onCreateWorkspace?: () => void;
}) {
  const router = useRouter();
  const [isWorkspaceDropdownOpen, setIsWorkspaceDropdownOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  const workspaceDropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isWorkspaceDropdownOpen) return;
    function handleClickOutside(event: MouseEvent) {
      if (workspaceDropdownRef.current && !workspaceDropdownRef.current.contains(event.target as Node)) {
        setIsWorkspaceDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isWorkspaceDropdownOpen]);

  const workspaceQuery = activeWorkspaceId ? `?workspaceId=${activeWorkspaceId}` : "";
  const currentWorkspaceName = workspaces.find(w => w.workspaceId === activeWorkspaceId)?.name || "Select workspace";

  return (
    <>
    <header className="topBar">
      <div className="brandGroup">
        <button
          type="button"
          className="iconButton navDrawerMenuBtn"
          aria-label={navDrawerOpen ? "Close navigation panel" : "Open navigation panel"}
          aria-expanded={navDrawerOpen}
          aria-controls="dashboard-navigation-panel"
          onClick={() => setNavDrawerOpen(v => !v)}
        >
          <Menu size={18} />
        </button>
        <a className="brand" href="/" aria-label="Insync home">
          <img src="/logo.svg" alt="" width={36} height={36} />
          <span>Insync</span>
        </a>
      </div>
      <nav className="dashNav" aria-label="Dashboard navigation">
        <div className="workspaceSwitcher" ref={workspaceDropdownRef}>
          <div className="workspaceBox">
            <button
              type="button"
              className="workspaceMain"
              onClick={() => router.push(`/dashboard${workspaceQuery}`)}
              title="Go to Documents"
            >
              <span className="workspacePrefix">Workspace:</span>
              <span className="workspaceName">{currentWorkspaceName}</span>
            </button>
            <button
              type="button"
              className="workspaceSwitchTrigger"
              aria-haspopup="listbox"
              aria-expanded={isWorkspaceDropdownOpen}
              aria-label="Switch workspace"
              onClick={() => setIsWorkspaceDropdownOpen(v => !v)}
            >
              <ChevronDown size={12} className={`workspacePillChevron${isWorkspaceDropdownOpen ? " open" : ""}`} />
            </button>
          </div>
          {isWorkspaceDropdownOpen && (
            <div className="templateDropdown" style={{ left: 0, right: "auto", minWidth: "200px" }}>
              {workspaces.map(w => (
                <button
                  key={w.workspaceId}
                  type="button"
                  onClick={() => {
                    setIsWorkspaceDropdownOpen(false);
                    onWorkspaceSelect(w.workspaceId);
                  }}
                  style={w.workspaceId === activeWorkspaceId ? { color: "var(--accent-color)" } : {}}
                >
                  {w.name || w.workspaceId}
                </button>
              ))}
              {onCreateWorkspace && (
                <>
                  <div className="templateDropdownDivider" />
                  <button
                    type="button"
                    onClick={() => {
                      setIsWorkspaceDropdownOpen(false);
                      onCreateWorkspace();
                    }}
                  >
                    + New Workspace...
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </nav>
      <div className="topActions topActionsWrapper">
        <button type="button" className="iconButton" aria-label="Toggle theme" onClick={onThemeToggle}>
          <Sun size={18} />
        </button>
        <button type="button" className="iconButton helpAction" aria-label="Help" onClick={() => router.push("/about")}>
          <CircleHelp size={18} />
        </button>
        <div className="topActionsWrapper">
          <button
            type="button"
            className={`iconButton${showSettings ? " active" : ""}`}
            aria-label="Settings"
            onClick={() => { setShowSettings(v => !v); setShowNotifications(false); }}
          >
            <Settings size={18} />
          </button>
          {showSettings && (
            <div className="notificationsPanel" role="dialog">
              <div className="notificationsPanelHeader">
                <span>Settings</span>
                <button type="button" className="iconButton" onClick={() => setShowSettings(false)}><X size={14} /></button>
              </div>
              <div className="settingsList">
                <a className="settingsActionRow" href={`/dashboard/access${workspaceQuery}`}>
                  <LockKeyhole size={14} /> Access Control
                </a>
                <a className="settingsActionRow" href={`/dashboard/access/personas${workspaceQuery}`}>
                  <Users size={14} /> Manage Personas
                </a>
                <a className="settingsActionRow" href={`/dashboard/settings${workspaceQuery}`}>
                  <Settings size={14} /> Workspace Settings
                </a>
                <div className="settingsRow">
                  <span className="settingsLabel">Theme</span>
                  <button type="button" className="iconButton" style={{ width: "auto", padding: "4px 10px", borderRadius: "6px", fontSize: "0.8rem" }} onClick={onThemeToggle}>
                    <Sun size={13} /> {isDark ? "Light" : "Dark"}
                  </button>
                </div>
                <div className="settingsRow"><span className="settingsLabel">Workspace</span><span className="settingsValue">{currentWorkspaceName}</span></div>
                <div className="settingsRow"><span className="settingsLabel">User</span><span className="settingsValue">{currentDisplayName}</span></div>
                <button type="button" className="settingsActionRow danger" onClick={onLogout}>
                  <LogOut size={14} />
                  Log out
                </button>
              </div>
            </div>
          )}
        </div>
        <div className="topActionsWrapper">
          <button
            type="button"
            className={`iconButton${showNotifications ? " active" : ""}`}
            aria-label="Notifications"
            onClick={() => { setShowNotifications(v => !v); setShowSettings(false); }}
          >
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
    <NavDrawer open={navDrawerOpen} onOpenChange={setNavDrawerOpen} workspaceQuery={workspaceQuery} />
    </>
  );
}
