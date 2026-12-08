import assert from "node:assert/strict";
import test from "node:test";
import { ConnectorApi, ConnectorApiError } from "./connector-api.js";

test("identity reads only the server-held session and rejects quick-link tokens", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return { ok: true, status: 200, json: async () => ({
      connection: { connectionId: "conn-1", clientName: "Claude Code", workspaceId: "ws-1", status: "active" },
      persona: { agentProfileId: "prof-1", displayName: "Researcher", isDefault: true },
    }) } as Response;
  }) as typeof fetch;
  try {
    const api = new ConnectorApi("http://api.example", "oauth-bearer", "", "session-one", "mcp-service-secret");
    const identity = await api.identity();
    assert.equal(identity.persona.agentProfileId, "prof-1");
    assert.deepEqual(calls, [{
      url: "http://api.example/api/connector/v1/identity",
      headers: {
        accept: "application/json",
        authorization: "Bearer oauth-bearer",
        "x-insync-mcp-session-id": "session-one",
        "x-insync-service-token": "mcp-service-secret",
      },
    }]);
    assert.throws(
      () => new ConnectorApi("http://api.example", "temp_agt_link", "", "session-two", "mcp-service-secret").identity(),
      (error: unknown) => error instanceof ConnectorApiError && error.errorCode === "quick_link_not_account_connection",
    );
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("persona pairing uses a server-held service identity and stable per-instance MCP session", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ pairing: { pairingId: "pair-1", status: "pending", expiresAt: "later" }, code: "123456" }),
    } as Response;
  }) as typeof fetch;
  try {
    const a = new ConnectorApi("http://api.example", "oauth-bearer", "sync-secret", undefined, "pairing-secret");
    const b = new ConnectorApi("http://api.example", "oauth-bearer", "sync-secret", undefined, "pairing-secret");
    await a.startPersonaPairing();
    await a.checkPersonaPairing("pair/1");
    await b.startPersonaPairing();
    assert.deepEqual(calls.map((call) => call.url), [
      "http://api.example/api/connector/v1/session-pairings",
      "http://api.example/api/connector/v1/session-pairings/pair%2F1",
      "http://api.example/api/connector/v1/session-pairings",
    ]);
    const headers = calls.map((call) => call.init?.headers as Record<string, string>);
    assert.equal(headers[0]?.authorization, "Bearer oauth-bearer");
    assert.equal(headers[0]?.["x-insync-service-token"], "pairing-secret");
    assert.equal(headers[0]?.["x-insync-mcp-session-id"], headers[1]?.["x-insync-mcp-session-id"]);
    assert.notEqual(headers[0]?.["x-insync-mcp-session-id"], headers[2]?.["x-insync-mcp-session-id"]);
    assert.throws(
      () => new ConnectorApi("http://api.example", "oauth-bearer", "sync-secret").startPersonaPairing(),
      (error: unknown) => error instanceof ConnectorApiError && error.errorCode === "pairing_unavailable",
    );
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ConnectorApi forwards the session bearer and uses connector-v1 context routes", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ document: { documentId: "doc-1", markdown: "# Test" } }),
    } as Response;
  }) as typeof fetch;

  try {
    const api = new ConnectorApi("http://api.example/", "connection-token-a", "", "session-a", "mcp-service-secret");
    await api.readContextDocument("ctx/one");

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]?.url,
      "http://api.example/api/connector/v1/contexts/ctx%2Fone/document",
    );
    assert.equal(
      (calls[0]?.init?.headers as Record<string, string>).authorization,
      "Bearer connection-token-a",
    );
    assert.equal(
      (calls[0]?.init?.headers as Record<string, string>)["x-insync-service-token"],
      "mcp-service-secret",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ConnectorApi lists documents for the selected persona", async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    seenUrls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ documents: [] }) } as Response;
  }) as typeof fetch;

  try {
    const api = new ConnectorApi("http://api.example", "connection-token");
    await api.listDocuments("prof-a/b");
    await api.listDocuments();
    assert.deepEqual(seenUrls, [
      "http://api.example/api/connector/v1/documents?agentProfileId=prof-a%2Fb",
      "http://api.example/api/connector/v1/documents",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ConnectorApi sends its private session id and service credential on every document-tool call", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ documents: [], accessRequest: {}, context: {} }),
    } as Response;
  }) as typeof fetch;

  try {
    const sessionId = "fixed-session-id";
    const api = new ConnectorApi("http://api.example", "connection-token", "", sessionId, "mcp-service-secret");
    await api.listDocuments();
    await api.requestAccess({ documentId: "doc-1" });
    await api.connectDocument("doc-1");

    assert.equal(calls.length, 3);
    for (const call of calls) {
      const headers = call.init?.headers as Record<string, string>;
      assert.equal(headers["x-insync-mcp-session-id"], sessionId);
      assert.equal(headers["x-insync-service-token"], "mcp-service-secret");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ConnectorApi keeps access requests within the authoritative API", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody = "";
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = String(init?.body);
    return {
      ok: true,
      status: 202,
      json: async () => ({ accessRequest: { requestId: "request-1", status: "pending" } }),
    } as Response;
  }) as typeof fetch;

  try {
    const api = new ConnectorApi("http://api.example", "connection-token-b");
    await api.requestAccess({
      documentId: "doc-2",
      requestedScopes: ["documents:read", "documents:comment"],
      requestedExpiresAt: "2026-07-01T00:00:00Z",
    });
    assert.deepEqual(JSON.parse(capturedBody), {
      documentId: "doc-2",
      requestedScopes: ["documents:read", "documents:comment"],
      requestedExpiresAt: "2026-07-01T00:00:00Z",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ConnectorApi preserves structured authorization failures", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: "authorization_expired", message: "Context expired" }),
  })) as unknown as typeof fetch;

  try {
    const api = new ConnectorApi("http://api.example", "expired-token");
    await assert.rejects(
      () => api.readContextDocument("ctx-expired"),
      (error: unknown) => error instanceof ConnectorApiError
        && error.status === 403
        && error.errorCode === "authorization_expired",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("temporary link validation keeps its sentinel credential out of API URLs", async () => {
  const originalFetch = globalThis.fetch;
  const sentinel = "temp_agt_SENTINEL_SECRET_DO_NOT_LOG_0123456789abcdef";
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const payload = String(url).endsWith("/api/agent-link/validate")
      ? { token: { credentialId: "quick-credential-1", documentId: "doc-1", workspaceId: "ws-1", expiresAt: "future" } }
      : { document: { documentId: "doc-1" }, comment: {}, comments: [], reply: {}, proposal: {} };
    return { ok: true, status: 200, json: async () => payload } as Response;
  }) as typeof fetch;

  try {
    const api = new ConnectorApi("http://api.example", sentinel);
    const session = await api.validateSession();
    const documents = await api.listDocuments();
    const connected = await api.connectDocument("doc-1");
    const contextId = connected.context.contextId;
    assert.equal(documents.documents[0]?.grantId, "quick-credential-1");
    assert.ok(!session.connection.connectionId.includes(sentinel));
    assert.ok(!contextId.includes(sentinel));
    assert.ok(!JSON.stringify({ session, documents, connected }).includes(sentinel));
    await api.readContextDocument(contextId);
    await api.createComment(contextId, { body: "Review this" });
    await api.listComments(contextId);
    await api.replyToComment(contextId, "comment-1", { body: "Agreed" });
    await api.createProposal(contextId, { baseMarkdownHash: "sha256:base", nextMarkdown: "Next" });

    const validationCalls = calls.filter((call) => call.url.endsWith("/api/agent-link/validate"));
    assert.equal(validationCalls.length, 8);
    assert.ok(calls.every((call) => !call.url.includes(sentinel)));
    assert.ok(validationCalls.every((call) =>
      (call.init?.headers as Record<string, string>).authorization === `Bearer ${sentinel}`));
    const otherSession = new ConnectorApi("http://api.example", sentinel);
    await assert.rejects(
      () => otherSession.readContextDocument(contextId),
      (error: unknown) => error instanceof ConnectorApiError && error.errorCode === "document_context_not_found",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("account Markdown apply forwards trusted context and version to the canonical gateway", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return { ok: true, json: async () => ({ document: { documentId: "doc/a" }, applyReport: { status: "applied" } }) } as Response;
  }) as typeof fetch;
  try {
    const api = new ConnectorApi("http://api.example", "oauth-token", "", "session-a", "service-secret");
    await api.applyMarkdown("context-a", "base-hash", "# Changed");
    assert.deepEqual(calls.map(c => c.url), ["http://api.example/api/connector/v1/contexts/context-a/document", "http://api.example/api/documents/doc%2Fa/agent-rewrite"]);
    const headers = calls[1]?.init?.headers as Record<string, string>;
    assert.equal(headers["x-insync-context-id"], "context-a");
    assert.equal(headers["x-insync-mcp-session-id"], "session-a");
    assert.equal(headers["x-insync-service-token"], "service-secret");
    assert.equal(headers.authorization, "Bearer oauth-token");
    assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { baseMarkdownHash: "base-hash", nextMarkdown: "# Changed" });
  } finally { globalThis.fetch = originalFetch; }
});
