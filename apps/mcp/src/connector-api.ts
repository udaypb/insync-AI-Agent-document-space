export type ConnectorDocument = {
  documentId: string;
  workspaceId: string;
  title: string;
  updatedAt: string;
  grantId: string;
  scopes: string[];
};

export type DocumentContext = {
  contextId: string;
  agentProfileId?: string;
  agentName?: string;
  documentId: string;
  workspaceId: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
};

export type ContextDocument = {
  documentId: string;
  workspaceId: string;
  title: string;
  markdown: string;
  markdownHash: string;
  updatedAt: string;
};

export type AccessRequest = {
  requestId: string;
  connectionId: string;
  documentId: string;
  requestedScopes: string[];
  status: "pending" | "approved" | "denied" | "expired";
  createdAt: string;
  expiresAt?: string;
  grantId?: string;
};

export type ConnectorIdentity = {
  connection: { connectionId: string; clientName: string; workspaceId: string; status: string };
  persona: { agentProfileId: string; displayName: string; isDefault: boolean };
};

type ApiErrorPayload = {
  error?: string;
  message?: string;
};

export class ConnectorApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string,
    readonly payload: unknown,
  ) {
    super(message);
    this.name = "ConnectorApiError";
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export type BlockPatch = {
  blockId: string;
  blockIndex: number;
  beforeMarkdown: string;
  afterMarkdown: string;
  fingerprint?: string;
};

type TempAgentToken = {
  credentialId?: string;
  documentId: string;
  workspaceId: string;
  expiresAt: string;
};

export class ConnectorApi {
  readonly #apiUrl: string;
  readonly #bearerToken: string;
  readonly #syncServiceToken: string;
  readonly #pairingServiceToken: string;
  readonly #mcpSessionId: string;
  readonly #tempContextId = `temp_ctx_${randomUUID()}`;
  readonly #tempConnectionId = `temp_conn_${randomUUID()}`;

  constructor(apiUrl: string, bearerToken: string, syncServiceToken = "", mcpSessionId: string = randomUUID(), pairingServiceToken = "") {
    this.#apiUrl = trimTrailingSlash(apiUrl);
    this.#bearerToken = bearerToken;
    this.#syncServiceToken = syncServiceToken;
    this.#pairingServiceToken = pairingServiceToken;
    this.#mcpSessionId = mcpSessionId;
  }

  async #request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.#apiUrl}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.#bearerToken}`,
        // Server-generated per-instance id, never a model-supplied tool
        // argument. The API derives persona from the session's approved
        // pairing bound to this id rather than trusting an agentProfileId
        // argument.
        "x-insync-mcp-session-id": this.#mcpSessionId,
        ...(this.#pairingServiceToken ? { "x-insync-service-token": this.#pairingServiceToken } : {}),
        ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
        ...init?.headers,
      },
    });

    const payload = (await response.json().catch(() => null)) as T | ApiErrorPayload | null;
    if (!response.ok) {
      const apiError = payload && typeof payload === "object" && "error" in payload
        ? payload.error
        : undefined;
      const apiMessage = payload && typeof payload === "object" && "message" in payload
        ? payload.message
        : undefined;
      const errorCode = typeof apiError === "string" ? apiError : "connector_api_error";
      const message = typeof apiMessage === "string"
        ? apiMessage
        : `Connector API request failed with HTTP ${response.status}`;
      throw new ConnectorApiError(response.status, errorCode, message, payload);
    }

    return payload as T;
  }

  async #validateTempToken(token: string): Promise<TempAgentToken> {
    const response = await fetch(`${this.#apiUrl}/api/agent-link/validate`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new ConnectorApiError(response.status, "invalid_temp_token", "Invalid token", null);
    }
    const payload = await response.json() as { token: TempAgentToken };
    return payload.token;
  }

  async #temporaryTokenForContext(contextId: string): Promise<TempAgentToken | null> {
    if (!contextId.startsWith("temp_ctx_")) return null;
    if (!this.#bearerToken.startsWith("temp_agt_") || contextId !== this.#tempContextId) {
      throw new ConnectorApiError(404, "document_context_not_found", "Document context not found", null);
    }
    return this.#validateTempToken(this.#bearerToken);
  }

  #pairingHeaders(): Record<string, string> {
    if (!this.#pairingServiceToken) {
      throw new ConnectorApiError(503, "pairing_unavailable", "MCP service identity is not configured", null);
    }
    return {
      "x-insync-service-token": this.#pairingServiceToken,
      "x-insync-mcp-session-id": this.#mcpSessionId,
    };
  }

  startPersonaPairing(): Promise<{
    pairing: { pairingId: string; status: string; expiresAt: string };
    code: string;
  }> {
    return this.#request("/api/connector/v1/session-pairings", {
      method: "POST",
      body: "{}",
      headers: this.#pairingHeaders(),
    });
  }

  checkPersonaPairing(pairingId: string): Promise<{
    pairing: { pairingId: string; status: string; agentProfileId?: string; expiresAt: string };
  }> {
    return this.#request(`/api/connector/v1/session-pairings/${encodeURIComponent(pairingId)}`, {
      headers: this.#pairingHeaders(),
    });
  }

  async listDocuments(agentProfileId?: string): Promise<{ documents: ConnectorDocument[] }> {
    if (this.#bearerToken.startsWith("temp_agt_")) {
      const token = await this.#validateTempToken(this.#bearerToken);
      return {
        documents: [{
          documentId: token.documentId,
          workspaceId: token.workspaceId,
          title: "Temporary Agent Shared Document",
          updatedAt: new Date().toISOString(),
          grantId: token.credentialId ?? this.#tempConnectionId,
          scopes: ["documents:read", "documents:comment", "documents:propose_edit"]
        }]
      };
    }
    const query = agentProfileId ? `?agentProfileId=${encodeURIComponent(agentProfileId)}` : "";
    return this.#request(`/api/connector/v1/documents${query}`);
  }

  async validateSession(): Promise<{ connection: { connectionId: string; status: string } }> {
    if (this.#bearerToken.startsWith("temp_agt_")) {
      await this.#validateTempToken(this.#bearerToken);
      return { connection: { connectionId: this.#tempConnectionId, status: "active" } };
    }
    return this.#request("/api/connector/v1/session");
  }

  async applyMarkdown(contextId: string, baseMarkdownHash: string, nextMarkdown: string): Promise<unknown> {
    const { document } = await this.readContextDocument(contextId);
    return this.#request(`/api/documents/${encodeURIComponent(document.documentId)}/agent-rewrite`, {
      method: "POST", headers: { "x-insync-context-id": contextId },
      body: JSON.stringify({ baseMarkdownHash, nextMarkdown }),
    });
  }

  identity(): Promise<ConnectorIdentity> {
    if (this.#bearerToken.startsWith("temp_agt_")) {
      throw new ConnectorApiError(403, "quick_link_not_account_connection", "Quick links do not have an account collaborator identity", null);
    }
    return this.#request("/api/connector/v1/identity");
  }

  requestAccess(input: {
    documentId: string;
    agentProfileId?: string;
    requestedScopes?: string[];
    requestedExpiresAt?: string;
  }): Promise<{ accessRequest: AccessRequest }> {
    return this.#request("/api/connector/v1/access-requests", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  checkAccess(requestId: string): Promise<{ accessRequest: AccessRequest }> {
    return this.#request(`/api/connector/v1/access-requests/${encodeURIComponent(requestId)}`);
  }

  async connectDocument(
    documentId: string,
    requestedScopes?: string[],
    agentProfileId?: string,
  ): Promise<{ context: DocumentContext }> {
    if (this.#bearerToken.startsWith("temp_agt_")) {
      const token = await this.#validateTempToken(this.#bearerToken);
      if (token.documentId !== documentId) throw new ConnectorApiError(403, "access_denied", "Token not for this document", null);
      
      return {
        context: {
          contextId: this.#tempContextId,
          documentId: token.documentId,
          workspaceId: token.workspaceId,
          scopes: ["documents:read", "documents:comment", "documents:propose_edit"],
          createdAt: new Date().toISOString(),
          expiresAt: token.expiresAt,
        }
      };
    }
    return this.#request(
      `/api/connector/v1/documents/${encodeURIComponent(documentId)}/connect`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(requestedScopes ? { requestedScopes } : {}),
          ...(agentProfileId ? { agentProfileId } : {}),
        }),
      },
    );
  }

  async readContextDocument(contextId: string): Promise<{ document: ContextDocument }> {
    const tokenData = await this.#temporaryTokenForContext(contextId);
    if (tokenData) {
      
      const docResp = await fetch(`${this.#apiUrl}/api/documents/${tokenData.documentId}/markdown`, {
        headers: { authorization: `Bearer ${this.#bearerToken}` }
      });
      if (!docResp.ok) throw new ConnectorApiError(docResp.status, "fetch_failed", "Failed to fetch markdown", null);
      const docData = await docResp.json();
      return { document: docData as ContextDocument };
    }
    return this.#request(
      `/api/connector/v1/contexts/${encodeURIComponent(contextId)}/document`,
    );
  }

  async createComment(
    contextId: string,
    input: { body: string; anchor?: unknown; selectedText?: string },
  ): Promise<{ comment: unknown }> {
    const tokenData = await this.#temporaryTokenForContext(contextId);
    if (tokenData) {

      return this.#request(
        `/api/documents/${encodeURIComponent(tokenData.documentId)}/comments`,
        {
          method: "POST",
          body: JSON.stringify({ ...input, actor: { actorType: "agent" } }),
          headers: { authorization: `Bearer doclink:comment:${tokenData.documentId}` },
        },
      );
    }
    return this.#request(
      `/api/connector/v1/contexts/${encodeURIComponent(contextId)}/comments`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  async listComments(contextId: string): Promise<{ comments: unknown[]; contextId?: string }> {
    const tokenData = await this.#temporaryTokenForContext(contextId);
    if (tokenData) {

      return this.#request(
        `/api/documents/${encodeURIComponent(tokenData.documentId)}/comments`,
        { headers: { authorization: `Bearer doclink:comment:${tokenData.documentId}` } },
      );
    }
    return this.#request(
      `/api/connector/v1/contexts/${encodeURIComponent(contextId)}/comments`,
    );
  }

  async replyToComment(
    contextId: string,
    commentId: string,
    input: { body: string },
  ): Promise<{ reply: unknown; commentId: string; threadId?: string }> {
    const tokenData = await this.#temporaryTokenForContext(contextId);
    if (tokenData) {

      return this.#request(
        `/api/documents/${encodeURIComponent(tokenData.documentId)}/comments/${encodeURIComponent(commentId)}/replies`,
        {
          method: "POST",
          body: JSON.stringify({ ...input, actor: { actorType: "agent" } }),
          headers: { authorization: `Bearer doclink:comment:${tokenData.documentId}` },
        },
      );
    }
    return this.#request(
      `/api/connector/v1/contexts/${encodeURIComponent(contextId)}/comments/${encodeURIComponent(commentId)}/replies`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  async createProposal(
    contextId: string,
    input: { baseMarkdownHash: string; nextMarkdown: string },
  ): Promise<{ proposal: unknown }> {
    const tokenData = await this.#temporaryTokenForContext(contextId);
    if (tokenData) {

      return this.#request(
        `/api/documents/${encodeURIComponent(tokenData.documentId)}/proposals`,
        {
          method: "POST",
          body: JSON.stringify(input),
          headers: { authorization: `Bearer doclink:propose_edit:${tokenData.documentId}` },
        },
      );
    }
    return this.#request(
      `/api/connector/v1/contexts/${encodeURIComponent(contextId)}/proposals`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  // ── Direct document methods (doc-link sessions, no context ID needed) ─────

  async readDocumentDirect(docId: string, syncUrl: string): Promise<unknown> {
    // Fetch metadata from API and markdown from sync service in parallel.
    const [meta, mdResp] = await Promise.all([
      this.#request(`/api/documents/${encodeURIComponent(docId)}`),
      fetch(`${syncUrl}/documents/${encodeURIComponent(docId)}/markdown`, {
        headers: this.#syncServiceToken ? { "x-insync-service-token": this.#syncServiceToken } : {},
      }),
    ]);
    const metaRaw = meta as { document?: Record<string, unknown> } | Record<string, unknown>;
    const metaDoc: Record<string, unknown> = (metaRaw as { document?: Record<string, unknown> }).document ?? (metaRaw as Record<string, unknown>);
    let markdown = "";
    let markdownHash = "";
    if (mdResp.ok) {
      const mdBody = await mdResp.json() as { markdown?: string; markdownHash?: string; projection?: { markdown?: string; markdownHash?: string } };
      markdown = mdBody.projection?.markdown ?? mdBody.markdown ?? "";
      markdownHash = mdBody.projection?.markdownHash ?? mdBody.markdownHash ?? "";
    }
    return { ...metaDoc, markdown, markdownHash };
  }

  async listCommentsDirect(docId: string): Promise<unknown> {
    return this.#request(`/api/documents/${encodeURIComponent(docId)}/comments`);
  }

  async createCommentDirect(
    docId: string,
    input: { body: string; anchor?: unknown; selectedText?: string },
    actor: { actorType: string; agentId?: string; displayName?: string; modelName?: string } = { actorType: "agent" },
  ): Promise<unknown> {
    return this.#request(
      `/api/documents/${encodeURIComponent(docId)}/comments`,
      { method: "POST", body: JSON.stringify({ ...input, actor }) },
    );
  }

  async replyToCommentDirect(
    docId: string,
    commentId: string,
    input: { body: string },
    actor: { actorType: string; agentId?: string; displayName?: string; modelName?: string } = { actorType: "agent" },
  ): Promise<unknown> {
    return this.#request(
      `/api/documents/${encodeURIComponent(docId)}/comments/${encodeURIComponent(commentId)}/replies`,
      { method: "POST", body: JSON.stringify({ ...input, actor }) },
    );
  }

  async createProposalDirect(
    docId: string,
    input: (
      | { patches: BlockPatch[]; rationale?: string }
      | { nextMarkdown: string; rationale?: string }
    ),
  ): Promise<unknown> {
    return this.#request(
      `/api/documents/${encodeURIComponent(docId)}/proposals`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }
}
import { randomUUID } from "node:crypto";
