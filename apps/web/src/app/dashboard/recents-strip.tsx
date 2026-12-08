"use client";

import { Clock, FileText, Star } from "lucide-react";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { authFetch } from "../../lib/api.js";
import { apiUrl } from "../document/editor-endpoints.js";

type RecentDocument = {
  documentId: string;
  title: string;
  lastViewedAt?: string;
  updatedAt?: string;
  createdAt?: string;
};

function formatRelativeDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const MAX_CARDS = 6;

// Reuses the same /api/documents/recent data that already backs the Recent drawer.
export function RecentDocumentsStrip() {
  const router = useRouter();
  const [documents, setDocuments] = useState<RecentDocument[] | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    authFetch(apiUrl("/api/documents/recent"), { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!payload) return;
        const opened = Array.isArray(payload.recentlyOpened) ? payload.recentlyOpened : [];
        setDocuments(opened.slice(0, MAX_CARDS));
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setDocuments((current) => current ?? []);
      });
    return () => controller.abort();
  }, []);

  if (documents === null) {
    return (
      <div className="dashQuickSection">
        <div className="dashQuickSectionLabel"><Clock size={13} /> Recent</div>
        <div className="dashQuickCards">
          {Array.from({ length: 3 }).map((_, index) => (
            <div className="dashQuickCardSkeleton" key={`recent-skeleton-${index}`} />
          ))}
        </div>
      </div>
    );
  }

  if (documents.length === 0) return null;

  return (
    <div className="dashQuickSection">
      <div className="dashQuickSectionLabel"><Clock size={13} /> Recent</div>
      <div className="dashQuickCards">
        {documents.map((doc) => (
          <button
            key={doc.documentId}
            type="button"
            className="dashQuickCard"
            onClick={() => router.push(`/document?id=${encodeURIComponent(doc.documentId)}`)}
          >
            <span className="dashQuickCardIcon"><FileText size={15} /></span>
            <span className="dashQuickCardTitle">{doc.title || "Untitled"}</span>
            <span className="dashQuickCardMeta">Opened {formatRelativeDate(doc.lastViewedAt) || "recently"}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// Sidebar card version of the same recent-documents data, rendered as a
// vertical list below "Shared with you" rather than a horizontal strip.
export function RecentDocumentsCard() {
  const router = useRouter();
  const [documents, setDocuments] = useState<RecentDocument[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
    setDocuments(null);
    authFetch(apiUrl("/api/documents/recent"), { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error("Unable to load recent documents");
        return res.json();
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        const opened = Array.isArray(payload.recentlyOpened) ? payload.recentlyOpened : [];
        setDocuments(opened.slice(0, MAX_CARDS));
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLoadError(true);
        setDocuments([]);
      });
    return () => controller.abort();
  }, [loadVersion]);

  return (
    <section className="dashSideCard recentsCard" aria-labelledby="recents-heading">
      <div className="dashSideCardHeader sharedCardHeader">
        <Clock size={14} />
        <span id="recents-heading">Recents</span>
      </div>
      <div className="recentsList">
        {documents === null ? (
          Array.from({ length: 3 }).map((_, index) => (
            <div className="sharedAccessSkeleton" key={`recents-skeleton-${index}`} />
          ))
        ) : documents.length > 0 ? (
          documents.map((doc) => (
            <button
              key={doc.documentId}
              type="button"
              className="sharedAccessItem"
              title={doc.title || "Untitled document"}
              onClick={() => router.push(`/document?id=${encodeURIComponent(doc.documentId)}`)}
            >
              <span className="sharedAccessIcon sharedAccessIconDocument">
                <FileText size={15} />
              </span>
              <span className="sharedAccessText">
                <span className="sharedAccessTitle">{doc.title || "Untitled document"}</span>
                <span className="sharedAccessMeta">Opened {formatRelativeDate(doc.lastViewedAt) || "recently"}</span>
              </span>
            </button>
          ))
        ) : (
          <div className="sharedAccessEmpty" role={loadError ? "alert" : undefined}>
            {loadError ? <>Recent documents could not be loaded. <button type="button" className="accessTextLink" onClick={() => setLoadVersion(value => value + 1)}>Try again</button></> : "No recently opened documents yet."}
          </div>
        )}
      </div>
    </section>
  );
}

type StarredDocument = {
  documentId: string;
  title: string;
  updatedAt?: string;
  createdAt?: string;
  isArchived?: boolean;
};

// Sourced from data the dashboard already has loaded, no extra request.
export function StarredDocumentsStrip({
  documents,
  starredDocumentIds,
}: {
  documents: StarredDocument[];
  starredDocumentIds: Set<string>;
}) {
  const router = useRouter();
  const starred = documents.filter((doc) => starredDocumentIds.has(doc.documentId) && !doc.isArchived);

  if (starred.length === 0) return null;

  return (
    <div className="dashQuickSection">
      <div className="dashQuickSectionLabel"><Star size={13} /> Starred</div>
      <div className="dashQuickCards">
        {starred.slice(0, MAX_CARDS).map((doc) => (
          <button
            key={doc.documentId}
            type="button"
            className="dashQuickCard"
            onClick={() => router.push(`/document?id=${encodeURIComponent(doc.documentId)}`)}
          >
            <span className="dashQuickCardIcon starred"><Star size={15} /></span>
            <span className="dashQuickCardTitle">{doc.title || "Untitled"}</span>
            <span className="dashQuickCardMeta">Updated {formatRelativeDate(doc.updatedAt ?? doc.createdAt) || "recently"}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
