"use client";

import { useState } from "react";
import useSWR from "swr";
import { Bot, Check, Clock3, X } from "lucide-react";
import { safeAgentLabel } from "../../lib/agent-label.js";
import {
  approveAccessRequest,
  denyAccessRequest,
  formatConnectorExpiry,
  listPendingAccessRequests,
  scopeLabel,
} from "../dashboard/access/agent-access-api.js";

export function AgentLeaseModal({ documentId }: { documentId: string }) {
  const { data = [], mutate } = useSWR("connector-v1-pending-access", listPendingAccessRequests, {
    refreshInterval: 5000,
  });
  const [inFlight, setInFlight] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = data.find((item) => item.documentId === documentId);

  if (!request) return null;

  async function decide(decision: "approve" | "deny") {
    setInFlight(decision);
    setError(null);
    try {
      if (decision === "approve") await approveAccessRequest(request!);
      else await denyAccessRequest(request!.requestId);
      await mutate((current = []) => current.filter((item) => item.requestId !== request!.requestId), {
        revalidate: false,
      });
    } catch (decisionError) {
      setError(decisionError instanceof Error ? decisionError.message : `Unable to ${decision} access.`);
    } finally {
      setInFlight(null);
    }
  }

  return (
    <div role="presentation" style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 50, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <section role="dialog" aria-modal="true" aria-labelledby="agent-access-request-title" style={{ background: "var(--surface-1)", borderRadius: 12, boxShadow: "var(--shadow-md)", padding: 24, maxWidth: 480, width: "100%", border: "1px solid var(--border-subtle)" }}>
        <h2 id="agent-access-request-title" style={{ fontSize: "1.1rem", fontWeight: 600, margin: "0 0 14px", color: "var(--text-primary)", display: "flex", alignItems: "center", gap: 8 }}>
          <Bot size={19} color="var(--color-agent)" /> Agent access request
        </h2>
        <p style={{ color: "var(--text-secondary)", margin: "0 0 16px", fontSize: "0.88rem" }}>
          <strong style={{ color: "var(--text-primary)" }}>{safeAgentLabel([request.agentProfile?.displayName, request.connection.agentName, request.connection.provider], "AI agent", request.connection.agentId)}</strong>
          {request.connection.modelName ? ` (${request.connection.modelName})` : ""} through {request.connection.provider} is requesting access to <strong style={{ color: "var(--text-primary)" }}>{request.documentTitle || request.documentId}</strong>.
        </p>
        <div aria-label="Requested capabilities" style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
          {request.requestedScopes.map((scope) => (
            <span key={scope} style={{ border: "1px solid var(--border-subtle)", borderRadius: 999, padding: "4px 9px", background: "var(--surface-2)", color: "var(--text-secondary)", fontSize: "0.75rem", textTransform: "capitalize" }}>
              {scopeLabel(scope)}
            </span>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text-secondary)", fontSize: "0.76rem", marginBottom: 18 }}>
          <Clock3 size={13} /> Requested expiry: {request.requestedExpiresAt ? formatConnectorExpiry(request.requestedExpiresAt) : "Default 8 hours after approval"}
        </div>
        {error && <p role="alert" style={{ color: "#ef4444", fontSize: "0.8rem" }}>{error}</p>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}>
          <button type="button" onClick={() => void decide("deny")} disabled={inFlight !== null} style={{ padding: "8px 16px", border: "1px solid var(--border-subtle)", borderRadius: 8, color: "var(--text-primary)", background: "transparent", cursor: "pointer", fontSize: "0.875rem" }}>
            <X size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} /> {inFlight === "deny" ? "Denying…" : "Deny"}
          </button>
          <button type="button" onClick={() => void decide("approve")} disabled={inFlight !== null} style={{ padding: "8px 16px", background: "var(--accent-color)", color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: "0.875rem" }}>
            <Check size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} /> {inFlight === "approve" ? "Approving…" : "Approve"}
          </button>
        </div>
      </section>
    </div>
  );
}
