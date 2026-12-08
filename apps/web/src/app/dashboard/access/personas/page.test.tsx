import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import ManagePersonasPage from "./page.js";

const state = vi.hoisted(() => ({
  params: new URLSearchParams("workspaceId=ws-b"),
  fetch: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => state.params,
}));
vi.mock("../../../../lib/api.js", () => ({ authFetch: state.fetch }));
vi.mock("../../../document/editor-endpoints.js", () => ({ apiUrl: (path: string) => path }));

function response(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

beforeEach(() => {
  state.params = new URLSearchParams("workspaceId=ws-b");
  state.fetch.mockReset().mockImplementation(async (path: string) => {
    if (path === "/api/connector/v1/connections") {
      return response({ connections: [
        { connectionId: "conn-a", clientId: "client-a", workspaceId: "ws-a", agentName: "Claude", provider: "Claude", status: "active", createdAt: "2026-10-15T00:00:00Z" },
      ] });
    }
    if (path === "/api/connector/v1/profiles") {
      return response({ agentProfiles: [
        { agentProfileId: "prof-a", connectionId: "conn-a", workspaceId: "ws-a", humanOwnerUserId: "owner", displayName: "Swift Falcon", status: "active", isDefault: true, createdAt: "2026-10-15T00:00:00Z" },
      ] });
    }
    return response({});
  });
});
afterEach(cleanup);

describe("ManagePersonasPage", () => {
  it("does not leak a single connection from another workspace", async () => {
    // Regression test: a user with exactly one connection total (belonging
    // to workspace A) must not see it on workspace B's persona manager.
    render(<ManagePersonasPage />);
    await screen.findByRole("heading", { name: "Manage personas" });
    expect(await screen.findByText("No connected agents yet.")).toBeTruthy();
    expect(screen.queryByText("Swift Falcon")).toBeNull();
  });
});
