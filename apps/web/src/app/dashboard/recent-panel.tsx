"use client";

import { ChevronLeft, ChevronRight, Clock, FileText, Layers, PanelLeftClose, Share2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { authFetch } from "../../lib/api.js";
import { apiUrl } from "../document/editor-endpoints.js";

type RecentDocument = {
  documentId: string;
  workspaceId: string;
  title: string;
  lastViewedAt?: string;
  sharedAt?: string;
  grantedAt?: string;
  updatedAt?: string;
  createdAt?: string;
};

type RecentWorkspace = {
  workspaceId: string;
  name: string;
  isPersonal?: boolean;
};

type RecentDocumentsPayload = {
  recentlyOpened: RecentDocument[];
  recentlyShared: RecentDocument[];
  workspaces: RecentWorkspace[];
};

function formatRelativeDate(value?: string): string {
  if (!value) return "Unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

type RecentPanelProps = {
  open: boolean;
  onClose: () => void;
  onOpen?: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
};

export function RecentPanel({ open, onClose, onOpen, onSelectWorkspace }: RecentPanelProps) {
  const router = useRouter();
  const [data, setData] = useState<RecentDocumentsPayload | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setIsLoading(true);
    authFetch(apiUrl("/api/documents/recent"), { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!payload) return;
        setData({
          recentlyOpened: Array.isArray(payload.recentlyOpened) ? payload.recentlyOpened : [],
          recentlyShared: Array.isArray(payload.recentlyShared) ? payload.recentlyShared : [],
          workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
        });
      })
      .catch(() => { /* keep last-known data on transient errors */ })
      .finally(() => setIsLoading(false));
    return () => controller.abort();
  }, [open]);

  const openDocument = (documentId: string) => {
    router.push(`/document?id=${encodeURIComponent(documentId)}`);
    onClose();
  };

  return (
    <>
      {onOpen && <button
        type="button"
        className={`recentPanelTab${open ? " open" : ""}`}
        onClick={open ? onClose : onOpen}
        aria-label={open ? "Close recent panel" : "Open recent panel"}
        aria-expanded={open}
        title={open ? "Close recent panel" : "Open recent panel"}
      >
        {open ? <ChevronLeft size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      </button>}
      <div className={`recentPanelWrap${open ? " open" : ""}`}>
      <aside id="recent-documents-panel" className={`recentPanel${open ? " open" : ""}`} aria-label="Recent documents" aria-hidden={!open} inert={!open}>
      <div className="recentPanelHeader">
        <span>Recent</span>
        <button type="button" className="recentPanelClose" aria-label="Close recent panel" title="Close recent panel" onClick={onClose}>
          <PanelLeftClose size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="recentPanelBody">
        <section className="recentPanelSection">
          <div className="recentPanelSectionTitle">
            <Clock size={13} /> Recently opened
          </div>
          {isLoading && !data ? (
            <div className="recentPanelEmpty">Loading…</div>
          ) : (data?.recentlyOpened?.length ?? 0) > 0 ? (
            <ul className="recentPanelList">
              {(data?.recentlyOpened ?? []).map((doc) => (
                <li key={doc.documentId}>
                  <button type="button" className="recentPanelItem" onClick={() => openDocument(doc.documentId)}>
                    <FileText size={15} className="fileIcon" />
                    <span className="recentPanelItemTitle">{doc.title || "Untitled"}</span>
                    <span className="recentPanelItemMeta">{formatRelativeDate(doc.lastViewedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="recentPanelEmpty">Documents you open will show up here.</div>
          )}
        </section>

        <section className="recentPanelSection">
          <div className="recentPanelSectionTitle">
            <Share2 size={13} /> Recently shared
          </div>
          {isLoading && !data ? (
            <div className="recentPanelEmpty">Loading…</div>
          ) : (data?.recentlyShared?.length ?? 0) > 0 ? (
            <ul className="recentPanelList">
              {(data?.recentlyShared ?? []).map((doc) => (
                <li key={doc.documentId}>
                  <button type="button" className="recentPanelItem" onClick={() => openDocument(doc.documentId)}>
                    <FileText size={15} className="fileIcon" />
                    <span className="recentPanelItemTitle">{doc.title || "Untitled"}</span>
                    <span className="recentPanelItemMeta">{formatRelativeDate(doc.sharedAt ?? doc.grantedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="recentPanelEmpty">Documents shared with you will show up here.</div>
          )}
        </section>

        <section className="recentPanelSection">
          <div className="recentPanelSectionTitle">
            <Layers size={13} /> All workspaces
          </div>
          {(data?.workspaces?.length ?? 0) > 0 ? (
            <ul className="recentPanelList">
              {(data?.workspaces ?? []).map((workspace) => (
                <li key={workspace.workspaceId}>
                  <button
                    type="button"
                    className="recentPanelItem"
                    onClick={() => {
                      onSelectWorkspace(workspace.workspaceId);
                      onClose();
                    }}
                  >
                    <Layers size={15} className="fileIcon" />
                    <span className="recentPanelItemTitle">{workspace.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="recentPanelEmpty">No workspaces yet.</div>
          )}
        </section>
      </div>
      </aside>
      </div>
    </>
  );
}
