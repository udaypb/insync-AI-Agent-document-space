import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  approveAccessRequest,
  createGrant,
  updateGrant,
  denyAccessRequest,
  listActiveGrants,
  listPendingAccessRequests,
  revokeGrant,
  scopeLabel,
  type ConnectorAccessRequest,
} from "../access/agent-access-api.js";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const request: ConnectorAccessRequest = {
  requestId: "req-1",
  connectionId: "conn-1",
  connection: { provider: "chatgpt", agentId: "agent-1", agentName: "Review Agent", modelName: "GPT-5" },
  documentId: "doc-1",
  documentTitle: "Launch Plan",
  requestedScopes: ["documents:read", "documents:propose_edit"],
  requestedExpiresAt: "2099-01-02T00:00:00.000Z",
  status: "pending",
  createdAt: "2099-01-01T00:00:00.000Z",
};

describe("connector v1 agent access client", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("loads only pending requests", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(response({
      accessRequests: [request, { ...request, requestId: "req-2", status: "denied" }],
    }));

    await expect(listPendingAccessRequests()).resolves.toEqual([request]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:4000/api/connector/v1/access-requests?status=pending",
      expect.objectContaining({ headers: expect.any(Headers) })
    );
  });

  it("treats missing connector-v1 list routes as disabled and empty", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({ error: "not_found" }, 404));

    await expect(listPendingAccessRequests()).resolves.toEqual([]);
    await expect(listActiveGrants()).resolves.toEqual([]);
  });

  it("approves, denies, and revokes through the connector admin API", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({}));

    await approveAccessRequest(request);
    await denyAccessRequest(request.requestId);
    await revokeGrant("grant-1");

    const approveInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/connector/v1/access-requests/req-1/approve");
    expect(JSON.parse(String(approveInit.body))).toEqual({
      scopes: request.requestedScopes,
      expiresAt: request.requestedExpiresAt,
    });
    expect(fetchMock.mock.calls[1]?.[0]).toContain("/api/connector/v1/access-requests/req-1/deny");
    expect(fetchMock.mock.calls[2]?.[0]).toContain("/api/connector/v1/grants/grant-1/revoke");
  });

  it("excludes revoked and time-expired grants", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response({ grants: [
      { grantId: "active", status: "active", expiresAt: "2099-01-01T00:00:00.000Z" },
      { grantId: "expired-time", status: "active", expiresAt: "2000-01-01T00:00:00.000Z" },
      { grantId: "revoked", status: "revoked", expiresAt: "2099-01-01T00:00:00.000Z" },
    ] }));

    await expect(listActiveGrants()).resolves.toEqual([
      expect.objectContaining({ grantId: "active" }),
    ]);
  });

  it("formats namespaced capability labels", () => {
    expect(scopeLabel("documents:propose_edit")).toBe("propose edit");
  });
});


describe("direct edit grant confirmation", () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  it("cancel leaves grants unchanged; explicit confirmation sends a boolean for create/update/approval", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({}));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const grant = { connectionId: "conn", agentProfileId: "persona", nodeType: "document" as const, nodeId: "launch", capability: "edit" as const, confirmationLabel: "Review Agent on Launch Plan (launch)" };
    await expect(createGrant(grant)).rejects.toThrow("cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Review Agent on Launch Plan"));
    confirm.mockReturnValue(true);
    await createGrant(grant);
    await updateGrant("grant", { capability: "edit", confirmationLabel: grant.confirmationLabel });
    await approveAccessRequest({ ...request, requestedScopes: ["documents:read", "documents:write"] });
    for (const call of fetchMock.mock.calls) expect(JSON.parse(String((call[1] as RequestInit).body)).confirmDirectEdit).toBe(true);
  });
});
