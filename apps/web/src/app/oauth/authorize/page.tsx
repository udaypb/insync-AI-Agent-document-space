"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { apiUrl } from "../../document/editor-endpoints.js";
import { authFetch } from "../../../lib/api.js";
import { Logo } from "../../../components/ui/Logo.js";
import { safeAgentLabel } from "../../../lib/agent-label.js";

type OAuthRequest = {
  requestId: string;
  clientId: string;
  clientName?: string;
  scope: string;
  resource: string;
  expiresAt: string;
};

type Workspace = { workspaceId: string; name?: string };

function OAuthAuthorizeContent() {
  const requestId = useSearchParams().get("requestId") ?? "";
  const [request, setRequest] = useState<OAuthRequest | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmedDirectEdit, setConfirmedDirectEdit] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setConfirmedDirectEdit(false);
    if (!requestId) {
      setError("Missing OAuth request ID.");
      return;
    }

    // Load the authorization request details and the user's workspaces in parallel
    Promise.all([
      authFetch(apiUrl(`/oauth/requests/${encodeURIComponent(requestId)}`)).then(async (res) => {
        if (!res.ok) {
          const payload = await res.json().catch(() => null) as { error?: string } | null;
          throw new Error(payload?.error ?? "Authorization request not found.");
        }
        return res.json() as Promise<OAuthRequest>;
      }),
      authFetch(apiUrl("/api/workspaces")).then(async (res) => {
        if (!res.ok) return { workspaces: [] as Workspace[] };
        return res.json() as Promise<{ workspaces: Workspace[] }>;
      }),
    ])
      .then(([oauthRequest, wsData]) => {
        setRequest(oauthRequest);
        const wsList = wsData.workspaces ?? [];
        setWorkspaces(wsList);
        setWorkspaceId(wsList[0]?.workspaceId ?? "");
      })
      .catch((loadError: unknown) =>
        setError(loadError instanceof Error ? loadError.message : "Unable to load authorization request.")
      );
  }, [requestId]);

  async function decide(decision: "approve" | "deny") {
    setSaving(true);
    setError(null);
    try {
      const response = await authFetch(apiUrl("/oauth/approve"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, workspaceId, decision, confirmedDirectEdit }),
      });
      const payload = await response.json().catch(() => null) as { redirectUrl?: string; error?: string; error_description?: string } | null;
      if (!response.ok || !payload?.redirectUrl) {
        throw new Error(payload?.error_description ?? payload?.error ?? "Unable to complete authorization.");
      }
      window.location.assign(payload.redirectUrl);
    } catch (decisionError: unknown) {
      setError(decisionError instanceof Error ? decisionError.message : "Unable to complete authorization.");
      setSaving(false);
    }
  }

  return (
    <main className="oauthAuthorizePage">
      <div className="oauthAuthorizeGlow oauthAuthorizeGlowPrimary" />
      <div className="oauthAuthorizeGlow oauthAuthorizeGlowSecondary" />
      <section className="oauthAuthorizeShell" aria-labelledby="oauth-authorize-title">
        <header className="oauthAuthorizeBrand">
          <a href="/" className="oauthAuthorizeBrandLink" aria-label="Insync home">
            <Logo width={38} height={38} />
            <span>Insync</span>
          </a>
          <span className="oauthAuthorizeBadge">Secure connection</span>
        </header>

        <div className="oauthAuthorizeCard">
          <div className="oauthAuthorizeIntro">
            <span className="oauthAuthorizeEyebrow">Insync authorization</span>
            <h1 id="oauth-authorize-title">Log in to Insync to continue</h1>
            <p>Connect your AI agent to your Insync workspace with your permission.</p>
          </div>

          {error && (
            <p role="alert" className="oauthAuthorizeAlert">
              {error}
            </p>
          )}

          {!request && !error && <p className="oauthAuthorizeLoading">Loading authorization request…</p>}

          {request && (
            <div className="oauthAuthorizeDetails">
              <div className="oauthAuthorizeRequest">
                <p className="oauthAuthorizeRequestTitle">
                  <strong>{safeAgentLabel([request.clientName], "AI agent", request.clientId)}</strong> is requesting access to your Insync workspace.
                </p>
                <p className="oauthAuthorizeResource">
                  Resource: <code>{request.resource}</code>
                </p>
              </div>

              <div className="oauthAuthorizeScopeSection">
                <p className="oauthAuthorizeLabel">Requested scopes</p>
                <ul className="oauthAuthorizeScopes">
                  {request.scope.split(" ").map((scope) => (
                    <li key={scope}>{scope}</li>
                  ))}
                </ul>
              </div>

              {workspaces.length > 0 && (
                <label className="oauthAuthorizeWorkspace">
                  <span className="oauthAuthorizeLabel">Workspace to connect</span>
                  <select
                    value={workspaceId}
                    onChange={(event) => setWorkspaceId(event.target.value)}
                  >
                    {workspaces.map((ws) => (
                      <option key={ws.workspaceId} value={ws.workspaceId}>
                        {ws.name ?? ws.workspaceId}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {request.scope.split(" ").includes("documents:write") && (
                <label>
                  <input type="checkbox" checked={confirmedDirectEdit} onChange={(event) => setConfirmedDirectEdit(event.target.checked)} />
                  Allow this connection to make direct edits after I separately grant a named persona edit access to a document.
                </label>
              )}
              <p className="oauthAuthorizeFinePrint">
                This creates a workspace-scoped connection. The agent cannot access individual documents until you grant it explicit document permissions.
              </p>

              <div className="oauthAuthorizeActions">
                <button
                  type="button"
                  className="oauthAuthorizeButton oauthAuthorizeButtonSecondary"
                  disabled={saving}
                  onClick={() => void decide("deny")}
                >
                  Deny
                </button>
                <button
                  type="button"
                  className="oauthAuthorizeButton oauthAuthorizeButtonPrimary"
                  disabled={saving || !workspaceId || (request.scope.split(" ").includes("documents:write") && !confirmedDirectEdit)}
                  onClick={() => void decide("approve")}
                >
                  {saving ? "Connecting…" : "Approve connection"}
                </button>
              </div>
            </div>
          )}
        </div>

        <p className="oauthAuthorizeFooter">You stay in control of what your agents can access.</p>
      </section>
    </main>
  );
}

export default function OAuthAuthorizePage() {
  return (
    <Suspense fallback={<main className="oauthAuthorizePage"><p className="oauthAuthorizeLoading">Loading…</p></main>}>
      <OAuthAuthorizeContent />
    </Suspense>
  );
}
