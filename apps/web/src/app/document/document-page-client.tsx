"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { DocumentEditor } from "./document-editor.js";
import { AgentLeaseModal } from "./agent-lease-modal.js";
import { apiUrl, getMcpBaseUrl } from "./editor-endpoints.js";
import { getDocumentTemplate, getDocumentTemplateForTitle } from "./document-templates.js";
import type { DocumentMetadata } from "@insync/shared";
import { authFetch } from "../../lib/api.js";

export default function DocumentPage() {
  const searchParams = useSearchParams();
  const documentId = searchParams.get("id");
  const initialTemplate = getDocumentTemplate(searchParams.get("template"));

  const [document, setDocument] = useState<DocumentMetadata | null>(null);
  const [myRole, setMyRole] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);

  useEffect(() => {
    if (!documentId) return;

    authFetch(apiUrl(`/api/documents/${documentId}`))
      .then((res) => {
        if (res.status === 403 || res.status === 401) { setAccessDenied(true); return null; }
        return res.ok ? res.json() : null;
      })
      .then((data) => {
        if (!data) return;
        if (data.document) {
          const apiDocument = data.document as DocumentMetadata;
          const titleFallbackTemplate = getDocumentTemplateForTitle(apiDocument.title);
          const seedTemplate = initialTemplate ?? titleFallbackTemplate;
          setMyRole(data.document.myRole ?? "owner");
          setDocument({
            ...apiDocument,
            ...(seedTemplate ? {
              initialTemplate: seedTemplate.id,
              initialMarkdown: seedTemplate.markdown,
            } : {}),
          });
          authFetch(apiUrl(`/api/documents/${documentId}/view`), { method: "POST" }).catch(() => {});
        }
      })
      .catch(() => { /* network error — leave loading state */ });

    // Discovery uses account-level OAuth. Document quick links require a
    // server-issued token from Share; ?cap=edit is not a credential.
    window.document.title = `InSync - Loading…`;
    let link = window.document.querySelector<HTMLLinkElement>('link[rel="mcp"]');
    if (!link) {
      link = window.document.createElement("link");
      link.rel = "mcp";
      window.document.head.appendChild(link);
    }
    link.href = `${getMcpBaseUrl()}/mcp`;
  }, [documentId, initialTemplate]);

  if (accessDenied) {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", gap: 16, color: "var(--text-secondary)", textAlign: "center", padding: "0 24px" }}>
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.4 }}>
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </svg>
        <div>
          <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>You don't have access to this document</div>
          <div style={{ fontSize: 13 }}>Ask the document owner to add you as a collaborator, then refresh this page.</div>
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{ marginTop: 8, padding: "8px 20px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text-primary)", cursor: "pointer", fontSize: 13 }}
        >
          Refresh
        </button>
      </div>
    );
  }

  if (!document) {
    return (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100vh", color: "var(--text-secondary)" }}>
        Loading document…
      </div>
    );
  }

  return (
    <>
      <AgentLeaseModal documentId={document.documentId} />
      <DocumentEditor document={document} myRole={myRole ?? "owner"} />
    </>
  );
}
