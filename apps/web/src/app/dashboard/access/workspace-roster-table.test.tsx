import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { WorkspaceRosterTable } from "./workspace-roster-table.js";

const state = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("../../../lib/api.js", () => ({ authFetch: state.fetch }));
vi.mock("../../document/editor-endpoints.js", () => ({ apiUrl: (path: string) => path }));

function response(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

const selectedNode = { kind: "document" as const, id: "doc1", label: "Launch Plan" };

function baseFixture(path: string, init?: RequestInit): Response | null {
  if (path === "/api/workspaces/ws/folders") return response({ folders: [] });
  if (path === "/api/documents?workspaceId=ws") return response({ documents: [{ documentId: "doc1", folderId: null }] });
  if (path === "/api/workspaces/ws/access-roster") return response({
    entries: [
      { kind: "human", userId: "u-alice", displayName: "Alice", resourceType: "document", resourceId: "doc1", resourceLabel: "Launch Plan", role: "editor", capability: null, grantId: null, connectedOnly: false, addedAt: "2026-10-01T00:00:00Z" },
      { kind: "human", userId: "u-bob", displayName: "Bob", resourceType: "workspace", resourceId: "ws", resourceLabel: "Personal Workspace", role: "viewer", capability: null, grantId: null, connectedOnly: false, addedAt: "2026-10-02T00:00:00Z" },
      { kind: "agent", agentId: "a1", agentProfileId: "prof-default", agentName: "Claude", provider: "Claude", connectionId: "conn-1", clientId: "insync_client_abc", connectionStatus: "active", resourceType: "document", resourceId: "doc1", resourceLabel: "Launch Plan", role: null, capability: "propose_edit", grantId: "grant-1", connectedOnly: false, addedAt: "2026-10-15T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" },
      { kind: "agent", agentId: "a2", agentProfileId: null, agentName: null, provider: null, connectionId: "conn-2", clientId: "insync_client_def", connectionStatus: "active", resourceType: null, resourceId: null, resourceLabel: null, role: null, capability: null, grantId: null, connectedOnly: true, addedAt: "2026-10-30T00:00:00Z" },
    ],
  });
  if (path === "/api/connector/v1/connections") return response({ connections: [
    { connectionId: "conn-1", clientId: "insync_client_abc", agentName: "Claude", provider: "Claude", status: "active", createdAt: "2026-10-15T00:00:00Z" },
    { connectionId: "conn-2", clientId: "insync_client_def", agentName: "insync_client_def", status: "active", createdAt: "2026-10-30T00:00:00Z" },
  ] });
  if (path === "/api/connector/v1/profiles") return response({ agentProfiles: [
    { agentProfileId: "prof-default", connectionId: "conn-1", workspaceId: "ws", humanOwnerUserId: "owner", displayName: "Swift Falcon", description: "Default persona for this MCP connection.", status: "active", isDefault: true, createdAt: "2026-10-15T00:00:00Z" },
    { agentProfileId: "prof-default-2", connectionId: "conn-2", workspaceId: "ws", humanOwnerUserId: "owner", displayName: "Calm River", description: "Default persona for this MCP connection.", status: "active", isDefault: true, createdAt: "2026-10-30T00:00:00Z" },
  ] });
  if (path === "/api/connector/v1/session-pairings?status=pending") return response({ pairings: [
    { pairingId: "pair-1", connectionId: "conn-2", status: "pending", createdAt: "2026-10-30T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" },
  ] });
  if (path === "/api/connector/v1/grants" && init?.method === "POST") return response({ grant: {} });
  if (path.startsWith("/api/connector/v1/grants/") && init?.method === "DELETE") return response({});
  if (path === "/api/connector/v1/profiles" && init?.method === "POST") return response({ agentProfile: { agentProfileId: "prof-new" } });
  if (path.startsWith("/api/connector/v1/profiles/") && init?.method === "PATCH") return response({ agentProfile: {} });
  if (path === "/api/documents/doc1/collaborators" && init?.method === "POST") return response({});
  return null;
}

beforeEach(() => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  state.fetch.mockReset().mockImplementation(async (path: string, init?: RequestInit) => baseFixture(path, init) ?? response({}));
});
afterEach(cleanup);

function renderTable() {
  return render(
    <WorkspaceRosterTable workspaceId="ws" selectedNode={selectedNode} version={0} onMutated={() => {}} />
  );
}

describe("WorkspaceRosterTable (unified collaborators view)", () => {
  it("keeps user and grantor IDs out of expanded collaborator details", async () => {
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/workspaces/ws/access-roster") return response({ entries: [
        { kind: "human", userId: "opaque-human-id", displayName: "Alice", grantedByUserId: "opaque-grantor-id", resourceType: "document", resourceId: "doc1", resourceLabel: "Launch Plan", role: "editor", addedAt: "2026-10-01T00:00:00Z" },
        { kind: "human", userId: "auth0|opaque-unnamed-id", displayName: "auth0|opaque-unnamed-id", resourceType: "document", resourceId: "doc1", resourceLabel: "Launch Plan", role: "viewer" },
        { kind: "human", userId: "reader@example.com", displayName: "reader@example.com", resourceType: "document", resourceId: "doc1", resourceLabel: "Launch Plan", role: "viewer" },
      ] });
      return baseFixture(path, init) ?? response({});
    });
    const { container } = renderTable();
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Alice" }));
    expect(screen.getByText("Human collaborator")).toBeTruthy();
    expect(screen.getByText("Unnamed collaborator")).toBeTruthy();
    expect(screen.getByText("reader@example.com")).toBeTruthy();
    expect(container.textContent).not.toContain("opaque-human-id");
    expect(container.textContent).not.toContain("opaque-grantor-id");
    expect(container.textContent).not.toContain("opaque-unnamed-id");
  });

  it("edits direct human access in compact share view and keeps failed updates open", async () => {
    const onMutated = vi.fn();
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) =>
      path === "/api/documents/doc1/collaborators/u-alice" && init?.method === "PATCH"
        ? response({ error: "forbidden" }, 403)
        : baseFixture(path, init) ?? response({}));
    render(<WorkspaceRosterTable workspaceId="ws" selectedNode={selectedNode} version={0} compact canManage onMutated={onMutated} />);
    const aliceRow = (await screen.findByText("Alice")).closest("tr")!;
    fireEvent.click(within(aliceRow).getByRole("button", { name: "Change access level" }));
    expect(within(screen.getByText("Bob").closest("tr")!).queryByRole("button", { name: "Change access level" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByText("forbidden")).toBeTruthy();
    expect(onMutated).not.toHaveBeenCalled();
  });

  it("offers a direct grant for inherited access in compact share view", async () => {
    render(<WorkspaceRosterTable workspaceId="ws" selectedNode={selectedNode} version={0} compact canManage onMutated={() => {}} />);
    const bobRow = (await screen.findByText("Bob")).closest("tr")!;
    fireEvent.click(within(bobRow).getByRole("button", { name: "Grant direct access" }));
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/documents/doc1/collaborators", expect.objectContaining({ method: "POST", body: expect.stringContaining('"userId":"u-bob"') })));
  });

  it("hides compact mutation controls from nonowners", async () => {
    render(<WorkspaceRosterTable workspaceId="ws" selectedNode={selectedNode} version={0} compact canManage={false} onMutated={() => {}} />);
    await screen.findByText("Alice");
    expect(screen.queryByRole("button", { name: "Change access level" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Grant direct access" })).toBeNull();
  });

  it("lists every collaborator once with effective access in one table", async () => {
    renderTable();
    expect(await screen.findAllByText("Alice")).not.toHaveLength(0);
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.getAllByText("Swift Falcon").length).toBeGreaterThan(0);

    expect(screen.queryByRole("heading", { name: /Collaborators on/ })).toBeNull();
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(screen.getAllByText("Alice")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: /All collaborators/ })).toBeTruthy();
    // The four filter pills collapsed into one "Filters" trigger + panel.
    const filtersButton = screen.getByRole("button", { name: /^Filters/ });
    fireEvent.click(filtersButton);
    expect(screen.getByRole("button", { name: "Filter by type" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Filter by status" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Filter by persona" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Filter by access level" })).toBeTruthy();
    fireEvent.click(filtersButton);

    // Each identity appears once, with access to the selected resource.
    const aliceRow = screen.getAllByText("Alice")[0]!.closest("tr")!;
    expect(within(aliceRow).getByText("Edit")).toBeTruthy();

    const claudeRow = screen.getAllByText("Propose")[0]!.closest("tr")!;
    expect(within(claudeRow).getAllByText("Swift Falcon").length).toBeGreaterThan(0);

    // Bob inherits workspace access without a direct document grant.
    const bobRow = screen.getByText("Bob").closest("tr")!;
    expect(within(bobRow).getByText("View only")).toBeTruthy();
    expect(within(bobRow).getByText(/Inherited from Personal Workspace/)).toBeTruthy();
    expect(within(bobRow).queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("filters the table by type, status, and access level", async () => {
    renderTable();
    await screen.findAllByText("Alice");
    fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));

    // Type: Person — only humans remain.
    fireEvent.click(screen.getByRole("button", { name: "Filter by type" }));
    fireEvent.click(screen.getByRole("option", { name: "Human" }));
    expect(screen.getAllByText("Alice").length).toBeGreaterThan(0);
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.queryByText("Propose")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await screen.findAllByText("Propose");

    // Access level: Edit — only Alice (editor role) matches. The filters
    // panel is still open from before.
    fireEvent.click(screen.getByRole("button", { name: "Filter by access level" }));
    fireEvent.click(screen.getByRole("option", { name: "Edit" }));
    expect(screen.getAllByText("Alice").length).toBeGreaterThan(0);
    expect(screen.queryByText("Bob")).toBeNull();
    expect(screen.queryByText(/Swift Falcon/)).toBeNull();
  });

  it("never shows a raw client id as a collaborator name", async () => {
    renderTable();
    const pairButton = await screen.findByRole("button", { name: "Pair" });
    expect(within(pairButton.closest("tr")!).getAllByText("Connected").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Calm River").length).toBeGreaterThan(0); // conn-2's default persona has a readable name
    expect(screen.queryByText("insync_client_abc")).toBeNull();
    expect(screen.queryByText("insync_client_def")).toBeNull();
    expect(screen.queryByText(/insync_client_/)).toBeNull();
  });

  it("pairs a pending session directly from the row, no popover", async () => {
    renderTable();
    const unpairedRow = (await screen.findByRole("button", { name: "Pair" })).closest("tr")!;
    fireEvent.click(within(unpairedRow).getByRole("button", { name: "Pair" }));
    fireEvent.change(screen.getByPlaceholderText("Code from agent session"), { target: { value: "CODE123" } });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith(
      "/api/connector/v1/session-pairings/pair-1/approve",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ code: "CODE123", agentProfileId: "prof-default-2" }) }),
    ));
  });

  it("grants a connected agent access to the selected resource with capability and expiry, inline", async () => {
    renderTable();
    const agentRow = (await screen.findByRole("button", { name: "Pair" })).closest("tr")!;
    expect(within(agentRow).getByText("No access")).toBeTruthy();
    fireEvent.click(within(agentRow).getByRole("button", { name: "Grant" }));
    const formRow = (await screen.findByText(/Grant access to Launch Plan/)).closest("tr")!;
    fireEvent.click(within(formRow).getByRole("button", { name: "Grant" }));
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith(
      "/api/connector/v1/grants",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"nodeId":"doc1"') }),
    ));
  });

  it("keeps the previous grant visible when updating capability fails", async () => {
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/connector/v1/grants/grant-1" && init?.method === "PATCH") {
        return response({ error: "Update failed" }, 503);
      }
      return baseFixture(path, init) ?? response({});
    });
    renderTable();
    const claudeRow = (await screen.findAllByText("Propose"))[0]!.closest("tr")!;
    fireEvent.click(within(claudeRow).getByRole("button", { name: "Change access level or expiry" }));
    const formRow = (await screen.findByText(/Change access to Launch Plan/)).closest("tr")!;
    fireEvent.click(within(formRow).getByRole("button", { name: "Capability" }));
    fireEvent.click(screen.getByRole("option", { name: /^Edit/ }));
    fireEvent.click(within(formRow).getByRole("button", { name: "Update" }));

    expect(await screen.findByText("Update failed")).toBeTruthy();
    expect(state.fetch).toHaveBeenCalledWith(
      "/api/connector/v1/grants/grant-1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ capability: "edit", confirmDirectEdit: true }) }),
    );
    expect(state.fetch).not.toHaveBeenCalledWith(
      "/api/connector/v1/grants/grant-1/revoke",
      expect.objectContaining({ method: "POST" }),
    );
    expect(within(claudeRow).getByText("Propose")).toBeTruthy();
  });

  it("forks a new persona when editing the default, leaving the default untouched", async () => {
    renderTable();
    const claudeRow = (await screen.findAllByText("Propose"))[0]!.closest("tr")!;
    fireEvent.click(within(claudeRow).getByRole("button", { name: "Manage personas" }));
    fireEvent.click(await screen.findByLabelText("Edit Swift Falcon"));
    expect(screen.getByText(/Editing the default persona creates a new persona/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("Persona name"), { target: { value: "Launch Reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith(
      "/api/connector/v1/profiles",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"displayName":"Launch Reviewer"') }),
    ));
  });

  it("adds a brand new person to the selected resource", async () => {
    renderTable();
    await screen.findAllByText("Alice");
    fireEvent.click(screen.getByRole("button", { name: "Add human" }));
    fireEvent.change(screen.getByPlaceholderText("Email or username"), { target: { value: "new@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith(
      "/api/documents/doc1/collaborators",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"userId":"new@example.com"') }),
    ));
  });
  it("keeps persona grants separate and selects highest live inherited access", async () => {
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
      const base = baseFixture(path, init) ?? response({});
      const data = await base.json();
      if (path.endsWith("/access-roster")) data.entries.push(
        { kind: "agent", connectionId: "conn-1", agentProfileId: "prof-default", resourceType: "workspace", resourceId: "ws", resourceLabel: "Workspace", capability: "edit", grantId: "inherited", status: "active" },
        { kind: "agent", connectionId: "conn-1", agentProfileId: "reviewer", resourceType: "document", resourceId: "sibling", capability: "edit", status: "active" },
        { kind: "agent", connectionId: "conn-1", agentProfileId: "reviewer", resourceType: "document", resourceId: "doc1", capability: "edit", status: "active", expiresAt: "2000-01-01" },
      );
      if (path === "/api/connector/v1/profiles") data.agentProfiles.push({ agentProfileId: "reviewer", connectionId: "conn-1", workspaceId: "ws", displayName: "Reviewer", status: "active" });
      return response(data);
    });
    renderTable();
    const reviewer = (await screen.findByText("Reviewer", { selector: ".rosterAgentName" })).closest("tr")!;
    expect(within(reviewer).getByText("No access")).toBeTruthy();
    const agent = screen.getByText("Inherited from Workspace", { exact: false }).closest("tr")!;
    expect(within(agent).getByText("Edit")).toBeTruthy();
    // Revoking from a document targets its direct grant, never its ancestor.
    fireEvent.click(within(agent).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/connector/v1/grants/grant-1/revoke", expect.anything()));
    expect(state.fetch.mock.calls.some(([path]) => String(path).includes("inherited/revoke"))).toBe(false);
  });

  it("combines compact search and filters, clears them, and performs no writes", async () => {
    render(<WorkspaceRosterTable workspaceId="ws" selectedNode={selectedNode} version={0} compact canManage={false} onMutated={() => {}} />);
    await screen.findByText("Alice");
    const search = screen.getByRole("searchbox", { name: "Find a collaborator" });
    fireEvent.change(search, { target: { value: "Swift" } });
    expect(screen.getByText("Swift Falcon")).toBeTruthy();
    expect(screen.queryByText("Alice")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    expect(screen.queryByRole("button", { name: "Filter by status" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter by type" }));
    const human = screen.getByRole("option", { name: "Human" });
    fireEvent.mouseDown(human);
    fireEvent.click(human);
    expect(screen.getByText("No collaborators match your filters.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.getByText("Bob")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filter by access level" }));
    fireEvent.click(screen.getByRole("option", { name: "View only" }));
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.queryByText("Alice")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter by persona" }));
    fireEvent.click(screen.getByRole("option", { name: "Swift Falcon" }));
    expect(screen.getByText("No collaborators match your filters.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Swift Falcon")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add human" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change access level" })).toBeNull();
    expect(state.fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it("uses the same table and effective access in compact mode", async () => {
    const view = renderTable();
    await screen.findByText("Alice");
    const visibleNames = () => screen.getAllByRole("row").slice(1).map(row => row.querySelector(".rosterAgentName")?.textContent?.replace(/Rename$/, ""));
    const fullNames = visibleNames();
    view.rerender(<WorkspaceRosterTable workspaceId="ws" selectedNode={selectedNode} version={0} compact onMutated={() => {}} />);
    await screen.findByText("Alice");
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(visibleNames()).toEqual(fullNames);
    expect(within(screen.getByText("Bob").closest("tr")!).getByText("View only")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  });

  it("shows unknown rather than no access when ancestry is unavailable", async () => {
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => path.endsWith("/folders") ? response({}, 403) : baseFixture(path, init) ?? response({}));
    renderTable();
    await screen.findByText("Alice");
    expect(screen.getAllByText("Access unavailable")).toHaveLength(4);
    expect(screen.queryByText("No access")).toBeNull();
  });

  it("includes implicit workspace owner without offering revoke", async () => {
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => path === "/api/workspaces/ws" ? response({ workspace: { ownerId: "owner", name: "Workspace" } }) : baseFixture(path, init) ?? response({}));
    renderTable();
    const owner = (await screen.findByText("Workspace owner")).closest("tr")!;
    expect(within(owner).getByText("Owner")).toBeTruthy();
    expect(within(owner).queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("mirrors workspace-role precedence for human folder access", async () => {
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
      const data = await (baseFixture(path, init) ?? response({})).json();
      if (path.endsWith("/folders")) data.folders = [{ folderId: "folder", parentFolderId: null }];
      if (path.endsWith("/access-roster")) data.entries.push({ kind: "human", userId: "u-bob", displayName: "Bob", resourceType: "folder", resourceId: "folder", role: "editor" });
      return response(data);
    });
    render(<WorkspaceRosterTable workspaceId="ws" selectedNode={{ kind: "folder", id: "folder", label: "Folder" }} version={0} onMutated={() => {}} />);
    const bob = (await screen.findByText("Bob")).closest("tr")!;
    expect(within(bob).getByText("View only")).toBeTruthy();
    expect(within(bob).queryByText("Edit")).toBeNull();
  });

});
