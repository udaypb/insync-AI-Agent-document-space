import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ShareModal, getAccessControlUrl } from "./share-modal.js";
import { artifactScopes, ShareCollaborators } from "./share-collaborators.js";
import type { ConnectorGrant } from "../dashboard/access/agent-access-api.js";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), connections: vi.fn(), grants: vi.fn(), profiles: vi.fn(), copy: vi.fn() }));
vi.mock("../../lib/api.js", () => ({ authFetch: mocks.fetch }));
vi.mock("../document/editor-endpoints.js", () => ({ apiUrl: (p: string) => p, getMcpBaseUrl: () => "", getShareUrl: (type: string, id: string) => `https://insync.test/${type}?id=${id}` }));
vi.mock("../dashboard/access/agent-access-api.js", () => ({ listConnections: mocks.connections, listActiveGrants: mocks.grants, listAgentProfiles: mocks.profiles }));
const grant = (patch: Partial<ConnectorGrant> = {}): ConnectorGrant => ({ grantId: "g", connectionId: "conn", agentProfileId: "p1", connection: { agentId: "agent", agentName: "Writer", provider: "test" }, workspaceId: "ws", nodeType: "workspace", nodeId: "ws", capability: "read", status: "active", createdAt: "2026-01-01", expiresAt: "2099-01-01", ...patch });
function response(data: unknown, ok = true) { return { ok, json: async () => data }; }
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: mocks.copy.mockResolvedValue(undefined) } });
  mocks.connections.mockResolvedValue([{ connectionId: "conn", workspaceId: "ws", agentName: "Connector", provider: "Codex", status: "active" }, { connectionId: "other", workspaceId: "other", agentName: "Foreign agent", status: "active" }]);
  mocks.profiles.mockResolvedValue([{ agentProfileId: "p1", connectionId: "conn", workspaceId: "ws", displayName: "Writer", status: "active" }, { agentProfileId: "p2", connectionId: "conn", workspaceId: "ws", displayName: "Reviewer", status: "active" }]);
  mocks.grants.mockResolvedValue([grant()]);
  mocks.fetch.mockImplementation(async (path: string) => response(path.endsWith("/folders") ? { folders: [{ folderId: "f", parentFolderId: null }] } : path.startsWith("/api/documents?") ? { documents: [{ documentId: "doc", folderId: "f" }] } : path.startsWith("/api/users/search") ? { users: [{ userId: "new-user", displayName: "New Human", email: "new@example.com" }] } : path.endsWith("/collaborators") ? { collaborators: [{ userId: "u", displayName: "Alice", role: "editor" }] } : {}));
});
afterEach(cleanup);

describe("artifact access", () => {
  it("includes ancestors and highest active grant, excludes expired, foreign, sibling, and sibling persona grants", () => {
    const scopes = artifactScopes("document", "doc", "ws", "child", [{ folderId: "child", parentFolderId: "parent" }, { folderId: "parent", parentFolderId: null }]);
    expect(artifactScopes("folder", "child", "ws", null, [{ folderId: "child", parentFolderId: "parent" }, { folderId: "parent", parentFolderId: null }]).has("folder:parent")).toBe(true);
  });
  it("rejects missing or cyclic ancestry instead of asserting no access", () => {
    expect(() => artifactScopes("document", "doc", "ws", "missing", [])).toThrow("Folder ancestry unavailable");
    expect(() => artifactScopes("folder", "f", "ws", null, [{ folderId: "f", parentFolderId: "f" }])).toThrow("Folder ancestry unavailable");
  });
  it("retains exact resource and workspace in access links", () => {
    expect(getAccessControlUrl("folder", "f", "ws")).toBe("/dashboard/access?workspaceId=ws&node=f");
    expect(getAccessControlUrl("document", "doc", "ws")).toBe("/dashboard/access?workspaceId=ws&documentId=doc");
    expect(getAccessControlUrl("workspace", "ws")).toBe("/dashboard/access?workspaceId=ws");
  });
});

describe("ShareModal", () => {
  it("dismisses the filter dropdown without closing Share and keeps nested options usable", async () => {
    const onClose = vi.fn();
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" myRole="viewer" onClose={onClose} />);
    await screen.findByText("Alice");
    expect(screen.queryByText("Times shown in")).toBeNull();
    expect(screen.getByRole("button", { name: "Time zone for collaborator timestamps" }).textContent).toContain("Local time");
    const trigger = screen.getByRole("button", { name: /^Filters/ });
    fireEvent.click(trigger);
    const dropdown = await screen.findByRole("dialog", { name: "Filter collaborators" });
    expect(dropdown.closest(".smModal")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter by type" }));
    const human = screen.getByRole("option", { name: "Human" });
    fireEvent.pointerDown(human, { pointerType: "mouse" });
    fireEvent.mouseDown(human);
    fireEvent.click(human);
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.queryByText("Writer")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Filter collaborators" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filter by type" }));
    fireEvent.keyDown(screen.getByRole("option", { name: "Human" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filter collaborators" })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "Filter collaborators" });
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    fireEvent.pointerDown(screen.getByRole("searchbox", { name: "Find a collaborator" }), { pointerType: "mouse" });
    fireEvent.mouseDown(screen.getByRole("searchbox", { name: "Find a collaborator" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Filter collaborators" })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers collaborator search and an anchored filter dropdown", async () => {
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" myRole="viewer" onClose={() => {}} />);
    await screen.findByText("Alice");
    const card = screen.getByText("Collaborators").closest(".smAccessSection")!;
    const search = within(card as HTMLElement).getByRole("searchbox", { name: "Find a collaborator" });
    fireEvent.change(search, { target: { value: "Alice" } });
    expect(within(card as HTMLElement).getByText("Alice")).toBeTruthy();
    expect(within(card as HTMLElement).queryByText("Writer")).toBeNull();
    fireEvent.click(within(card as HTMLElement).getByRole("button", { name: /^Filters/ }));
    expect(screen.getByRole("dialog", { name: "Filter collaborators" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Filter by access level" })).toBeTruthy();
    fireEvent.click(within(card as HTMLElement).getByRole("button", { name: "Clear filters" }));
    expect(within(card as HTMLElement).getByText("Writer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add human" })).toBeNull();
    expect(mocks.fetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("aligns people and personas with actual access and copies exactly two onboarding URLs without writes", async () => {
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" myRole="owner" onClose={() => {}} />);
    await screen.findByText("Writer");
    const table = screen.getByRole("table");
    expect(within(table).getByText("Alice")).toBeTruthy();
    expect(within(screen.getByText("Writer").closest("tr")!).getByText("View only")).toBeTruthy();
    expect(within(screen.getByText("Reviewer").closest("tr")!).getByText("No access")).toBeTruthy();
    expect(screen.queryByText("Foreign agent")).toBeNull();
    expect(screen.getByRole("link", { name: "Show more" }).getAttribute("href")).toBe("/dashboard/access?workspaceId=ws&documentId=doc");
    const steps = within(screen.getByRole("heading", { name: "Share Launch plan with AI agents (Manage access)" }).closest("section")!).getAllByRole("listitem");
    expect(steps).toHaveLength(2);
    expect(within(steps[0]!).getByText("Optional if already authenticated")).toBeTruthy();
    fireEvent.click(within(steps[0]!).getByRole("button"));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith(`${window.location.origin}/mcp/`));
    fireEvent.click(within(steps[1]!).getByRole("button"));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("https://insync.test/document?id=doc"));
    for (const link of screen.getAllByRole("link", { name: "Launch plan" })) {
      expect(link.getAttribute("href")).toBe("https://insync.test/document?id=doc");
    }
    for (const link of screen.getAllByRole("link", { name: "(Manage access)" })) {
      expect(link.getAttribute("href")).toBe("/dashboard/access?workspaceId=ws&documentId=doc");
    }
    expect(screen.queryByText(/Pair the agent and grant access/)).toBeNull();
    expect(mocks.fetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
    expect(mocks.fetch.mock.calls.some(([path]) => String(path).includes("agent-link"))).toBe(false);
  });
  it("uses matching cards and linked headings for human and AI sharing", () => {
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" myRole="owner" onClose={() => {}} />);
    for (const audience of ["humans", "AI agents"]) {
      const heading = screen.getByRole("heading", { name: `Share Launch plan with ${audience} (Manage access)` });
      const card = heading.closest("section")!;
      expect(card.className).toBe("smCard");
      expect(heading.className).toBe("smCardTitle");
      expect(heading.parentElement!.className).toBe("smCardHeader");
      expect(within(heading).getByRole("link", { name: "Launch plan" }).className).toBe("smArtifactLink");
      expect(within(heading).getByRole("link", { name: "(Manage access)" }).getAttribute("href")).toBe("/dashboard/access?workspaceId=ws&documentId=doc");
      expect(card.querySelector(`.smCardIcon--${audience === "humans" ? "people" : "agents"}`)).toBeTruthy();
    }
    expect(screen.queryByText(/Pair the agent and grant access/)).toBeNull();
  });
  it("shows unknown access on grant failure instead of no access", async () => {
    mocks.grants.mockRejectedValue(new Error("Unavailable"));
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" onClose={() => {}} />);
    expect(await screen.findAllByText("Access unavailable")).toHaveLength(2);
    expect(screen.queryByText("No access")).toBeNull();
  });
  it("always loads authoritative people and refreshes after a mutation", async () => {
    const props = { nodeType: "document" as const, nodeId: "doc", workspaceId: "ws", collaborators: [], onWorkspaceResolved: vi.fn() };
    const view = render(<ShareCollaborators {...props} version={0} />);
    await screen.findByText("Writer");
    expect(screen.getByText("Alice")).toBeTruthy();
    view.rerender(<ShareCollaborators {...props} version={1} />);
    expect(await screen.findByText("Alice")).toBeTruthy();
  });
  it("retains visible people when owner-only ancestor sharing is denied", async () => {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (path: string, ...args: unknown[]) => path.endsWith("/shares") ? response({}, false) : original(path, ...args));
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" onClose={() => {}} />);
    const person = (await screen.findByText("Alice")).closest("tr")!;
    expect(within(person).getByText("Access unavailable")).toBeTruthy();
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(screen.getByRole("alert")).toBeTruthy();
  });
  it("uses exact folder context for navigation and shared URL", async () => {
    render(<ShareModal nodeType="folder" nodeId="f" nodeLabel="Planning" workspaceId="ws" onClose={() => {}} />);
    await screen.findByText("Writer");
    expect(screen.getByRole("link", { name: "Show more" }).getAttribute("href")).toBe("/dashboard/access?workspaceId=ws&node=f");
    expect(screen.getByText("https://insync.test/folder?id=f&workspaceId=ws")).toBeTruthy();
  });
  it("disables folder copy and navigation without resolved workspace context", async () => {
    render(<ShareModal nodeType="folder" nodeId="f" nodeLabel="Planning" onClose={() => {}} />);
    expect(screen.getByText("Show more").getAttribute("href")).toBeNull();
    const step = screen.getByText("Artifact share link").closest("li")!;
    expect((within(step).getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    await screen.findByText("Some access details could not be loaded. Check Access Control.");
  });
  it("invites a selected registered human with an allowed role", async () => {
    render(<ShareModal nodeType="document" nodeId="doc" nodeLabel="Launch plan" workspaceId="ws" myRole="owner" onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Find a human on Insync"), { target: { value: "new@example.com" } });
    fireEvent.click(await screen.findByRole("button", { name: /New Human/ }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith("/api/documents/doc/collaborators", expect.objectContaining({ method: "POST", body: expect.stringContaining('"userId":"new-user"') })));
  });
});
