import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import AccessControlPage from "./page.js";

const state = vi.hoisted(() => ({
  params: new URLSearchParams("workspaceId=ws&documentId=doc"),
  fetch: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => state.params,
}));
vi.mock("../../../lib/api.js", () => ({ authFetch: state.fetch }));
vi.mock("../../../lib/auth-client.js", () => ({ useInsyncAuth: () => ({ logout: vi.fn() }) }));
vi.mock("../../document/editor-endpoints.js", () => ({ apiUrl: (path: string) => path }));

function response(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function fixture(path: string): Response {
  if (path === "/api/workspaces") return response({ workspaces: [{ workspaceId: "ws", name: "Design" }, { workspaceId: "other", name: "Research" }] });
  if (path === "/api/acl") return response({ acl: {} });
  if (path === "/api/workspaces/ws/access-roster") return response({ entries: [
    { kind: "human", userId: "alice", displayName: "Alice", resourceType: "document", resourceId: "doc", resourceLabel: "Launch plan", role: "editor", capability: null, grantId: null, connectedOnly: false, addedAt: "2026-01-01T00:00:00Z" },
    { kind: "agent", connectionId: "unbound", agentName: "Draft agent", resourceType: null, resourceId: null, resourceLabel: null, role: null, capability: null, connectedOnly: true, status: "unbound" },
  ] });
  if (path.startsWith("/api/documents?")) return response({ documents: path.includes("other") ? [] : [{ documentId: "doc", title: "Launch plan", folderId: "folder" }] });
  if (path.endsWith("/folders")) return response({ folders: path.includes("other") ? [] : [{ folderId: "folder", parentFolderId: null, name: "Planning" }] });
  if (path.includes("agent-sessions")) return response({ sessions: [] });
  return response({ shares: [] });
}

beforeEach(() => {
  state.params = new URLSearchParams("workspaceId=ws&documentId=doc");
  state.fetch.mockReset().mockImplementation(async (path: string) => fixture(path));
  localStorage.clear();
});
afterEach(cleanup);

async function openPage() {
  render(<AccessControlPage />);
  await screen.findByRole("heading", { name: "Launch plan" });
  await screen.findAllByText("Alice");
}

describe("Access Control", () => {
  it("shows exact grant time and expandable details in a selected time zone", async () => {
    await openPage();
    const roster = screen.getByRole("region", { name: "All collaborators" });
    expect(within(roster).getByRole("columnheader", { name: "Added" })).toBeTruthy();
    const aliceRow = within(roster).getByText("Alice").closest("tr")!;
    expect(within(aliceRow).getByText(/2025|2026/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Time zone for collaborator timestamps" }));
    fireEvent.click(screen.getByRole("option", { name: "Los Angeles" }));
    expect(within(aliceRow).getByText(/Dec 31, 2025/)).toBeTruthy();
    fireEvent.click(within(aliceRow).getByRole("button", { name: "Show details for Alice" }));
    expect(within(roster).getByText(/Added Dec 31, 2025/)).toBeTruthy();
    expect(within(roster).getByText("Human collaborator")).toBeTruthy();
    expect(within(roster).queryByText(/Human collaborator ·/)).toBeNull();
  });
  it("shows one unified collaborators table plus the MCP setup guide, with optional permission help", async () => {
    await openPage();
    expect(screen.getByRole("button", { name: "Add human" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Draft agent")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Collaborators on/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Set up with your agents" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Agent access" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Connect InSync to your AI agents" })).toBeTruthy();
    const setup = screen.getByRole("heading", { name: "Connect InSync to your AI agents" }).closest("section")!;
    const steps = within(setup).getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(within(steps[0]!).getByRole("heading", { name: "Add it to your agent" })).toBeTruthy();
    expect(within(steps[0]!).getAllByRole("article")).toHaveLength(5);
    expect(within(steps[0]!).queryByText(/^5 agents$/)).toBeNull();
    expect(within(steps[1]!).getByRole("heading", { name: "Sign in and approve" })).toBeTruthy();
    const connectedAgentsLink = within(steps[2]!).getByRole("link", { name: "See your connected agents" });
    expect(connectedAgentsLink.getAttribute("href")).toBe("#all-collaborators");
    expect(document.querySelectorAll("#all-collaborators")).toHaveLength(1);
    const roster = screen.getByRole("region", { name: "All collaborators" });
    expect(roster.id).toBe("all-collaborators");
    expect(within(roster).getAllByRole("table")).toHaveLength(1);
    expect(within(steps[1]!).getByText("Follow your agent’s sign-in prompts, then approve the InSync connection in your browser.")).toBeTruthy();
    const help = screen.getByText("Permission guide").closest("details")!;
    expect(help.open).toBe(false);
    fireEvent.click(screen.getByText("Permission guide"));
    expect(help.open).toBe(true);
    expect(within(help).getByText("Permission levels")).toBeTruthy();
    const workflow = within(help).getByRole("region", { name: "How access works" });
    expect(within(workflow).getByText("Launch plan")).toBeTruthy();
    expect(within(workflow).getAllByRole("listitem")).toHaveLength(3);
  });




  it("copies the MCP URL for another AI agent", async () => {
    await openPage();
    const endpointCopy = screen.getByRole("button", { name: "Copy MCP URL for another AI agent" });

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    await act(async () => {
      fireEvent.click(endpointCopy);
    });

    await waitFor(() => expect(endpointCopy.textContent).toContain("Copied"));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("https://insyncdocs.com/mcp/");
    expect(screen.queryByText("Copied endpoint.")).toBeNull();
  });

  it("filters agent setup options and copies the corresponding setup value", async () => {
    await openPage();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const search = screen.getByRole("searchbox", { name: "Find your agent" });

    fireEvent.change(search, { target: { value: "desktop" } });
    expect(screen.getByText("Claude Desktop")).toBeTruthy();
    expect(screen.queryByText("Claude Code")).toBeNull();
    expect(screen.queryByText("1 agent")).toBeNull();
    expect(screen.getByRole("button", { name: "Clear agent search" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Claude Desktop setup guide ↗" }).getAttribute("href")).toBe("https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp");
    fireEvent.click(screen.getByRole("button", { name: "Copy Claude Desktop connector URL" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://insyncdocs.com/mcp/"));

    fireEvent.change(search, { target: { value: "code" } });
    expect(screen.getByText("Claude Code")).toBeTruthy();
    expect(screen.queryByText("Claude Desktop")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy Claude Code command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("claude mcp add --transport http insync https://insyncdocs.com/mcp/"));

    fireEvent.change(search, { target: { value: "chatgpt" } });
    expect(screen.getByText("ChatGPT")).toBeTruthy();
    expect(screen.queryByText("Codex")).toBeNull();
    fireEvent.change(search, { target: { value: "codex" } });
    expect(screen.getByText("Codex")).toBeTruthy();
    expect(screen.queryByText("ChatGPT")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy Codex command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("codex mcp add insync --url https://insyncdocs.com/mcp/"));
    fireEvent.change(search, { target: { value: "self hosted" } });
    expect(screen.getByText("Other AI agent")).toBeTruthy();

    fireEvent.change(search, { target: { value: "unknown" } });
    expect(screen.getByText("No agent found.")).toBeTruthy();
  });



  it("navigates ancestors and resets collaborator filters for the selected resource", async () => {
    await openPage();
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a resource" }), { target: { value: "missing" } });
    const breadcrumb = screen.getByRole("navigation", { name: "Resource breadcrumb" });
    fireEvent.click(within(breadcrumb).getByRole("button", { name: "Planning" }));
    await screen.findByRole("heading", { name: "Planning" });
    // The roster itself is global (same collaborators everywhere) — only the
    // "Access to <resource>" column changes. Alice's grant was on the
    // document, not this folder, so she now shows no access here.
    const aliceRow = (await screen.findByText("Alice")).closest("tr")!;
    expect(within(aliceRow).getByText("No access")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear resource search" }));
    fireEvent.click(screen.getByTitle("Launch plan"));
    await screen.findByRole("heading", { name: "Launch plan" });
    const aliceRowAgain = (await screen.findAllByText("Alice"))[0]!.closest("tr")!;
    expect(within(aliceRowAgain).getByText("Edit")).toBeTruthy();
  });


  it("distinguishes no search results from a matching root resource", async () => {
    await openPage();
    const search = screen.getByRole("searchbox", { name: "Find a resource" });
    fireEvent.change(search, { target: { value: "not-a-resource" } });
    expect(screen.getByRole("status").textContent).toContain("No resources match");
    fireEvent.change(search, { target: { value: "Design" } });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByTitle("Design")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear resource search" }));
    expect(screen.getByTitle("Launch plan")).toBeTruthy();
  });

  it("shows recoverable errors rather than an empty access list", async () => {
    state.fetch.mockResolvedValue(response({}, 503));
    render(<AccessControlPage />);
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
    state.fetch.mockImplementation(async (path: string) => fixture(path));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findAllByText("Alice");
  });

  it("shows an empty workspace state instead of loading forever", async () => {
    state.params = new URLSearchParams();
    state.fetch.mockResolvedValue(response({ workspaces: [] }));
    render(<AccessControlPage />);
    await screen.findByText("No workspaces yet. Create a workspace to start managing access.");
    expect(screen.getByRole("link", { name: "Back to documents" })).toBeTruthy();
  });

  it("does not replace the current workspace with a late response", async () => {
    let release: (value: Response) => void = () => {};
    state.fetch.mockImplementation((path: string) => path === "/api/documents?workspaceId=ws"
      ? new Promise<Response>(resolve => { release = resolve; })
      : Promise.resolve(fixture(path)));
    const view = render(<AccessControlPage />);
    await waitFor(() => expect(state.fetch).toHaveBeenCalledWith("/api/documents?workspaceId=ws"));
    state.params = new URLSearchParams("workspaceId=ws&node=folder");
    view.rerender(<AccessControlPage />);
    state.fetch.mockImplementation(async (path: string) => fixture(path));
    state.params = new URLSearchParams("workspaceId=ws&node=doc");
    view.rerender(<AccessControlPage />);
    await screen.findAllByText("Alice");
    await act(async () => release(response({ documents: [] })));
    expect(screen.getByRole("heading", { name: "Launch plan" })).toBeTruthy();
  });

  it("falls back to the selected workspace when a linked document is absent", async () => {
    state.params = new URLSearchParams("workspaceId=other&documentId=doc");
    render(<AccessControlPage />);
    await screen.findByRole("heading", { name: "Research" });
    expect(screen.getByRole("button", { name: "Add human" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
