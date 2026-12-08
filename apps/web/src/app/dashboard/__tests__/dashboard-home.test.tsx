import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import DashboardPage from "../page.js";

const state = vi.hoisted(() => {
  const replace = vi.fn();
  const push = vi.fn();
  return {
    fetch: vi.fn(), replace, push, router: { replace, push },
    params: new URLSearchParams("workspaceId=ws-owned"),
    auth: {
      isAuthenticated: true,
      isLoading: false,
      user: { userId: "owner", displayName: "Alex", provider: "demo" },
      logout: vi.fn(),
    },
    favorite: false,
    documentFavorite: false,
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => state.router,
  useSearchParams: () => state.params,
}));
vi.mock("../../../lib/auth-client.js", () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useInsyncAuth: () => state.auth,
}));
vi.mock("../../../lib/api.js", () => ({ authFetch: state.fetch }));
vi.mock("../../document/editor-endpoints.js", () => ({ apiUrl: (path: string) => path }));
vi.mock("../../components/share-modal.js", () => ({ ShareModal: () => null }));

function response(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  localStorage.clear();
  state.favorite = false;
  state.documentFavorite = false;
  state.fetch.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/workspaces") return response({ workspaces: [{ workspaceId: "ws-owned", name: "Product", isPersonal: false, myRole: "owner" }] });
    if (path === "/api/shared-with-me") return response({
      workspaces: [{ workspaceId: "ws-shared", name: "Design Team", isPersonal: false, myRole: "viewer" }],
      folders: [{ folderId: "folder-shared", workspaceId: "ws-shared", name: "Handbook", workspaceName: "Design Team", myRole: "viewer" }],
      documents: [{ documentId: "doc-shared", workspaceId: "ws-shared", title: "Review notes", workspaceName: "Design Team", myRole: "viewer" }],
    });
    if (path === "/api/favorites" && init?.method === "POST") {
      const payload = JSON.parse(String(init.body)) as { resourceType: "workspace" | "document"; resourceId: string };
      if (payload.resourceType === "workspace") state.favorite = true;
      if (payload.resourceType === "document") state.documentFavorite = true;
      return response({ favorite: payload });
    }
    if (path === "/api/favorites") return response({
      documents: state.documentFavorite ? [{ documentId: "doc-owned", workspaceId: "ws-owned", title: "Launch plan", myRole: "owner" }] : [],
      workspaces: state.favorite ? [{ workspaceId: "ws-owned", name: "Product", isPersonal: false, myRole: "owner" }] : [],
    });
    if (path === "/api/workspaces/ws-owned/folders") return response({ folders: [] });
    if (path.startsWith("/api/documents?")) return response({ documents: [{ documentId: "doc-owned", workspaceId: "ws-owned", title: "Launch plan", myRole: "owner" }] });
    throw new Error(`Unexpected request: ${path}`);
  });
  state.replace.mockReset();
  state.push.mockReset();
});
afterEach(cleanup);

describe("dashboard home", () => {
  it("dismisses navigation with Escape or the backdrop and returns focus", async () => {
    render(<DashboardPage />);
    await screen.findByText("Review notes");
    const trigger = screen.getAllByRole("button", { name: "Open navigation panel" })[0]!;
    trigger.focus();
    fireEvent.click(trigger);
    const drawer = screen.getByRole("dialog", { name: "Quick navigation" });
    const close = within(drawer).getByRole("button", { name: "Close navigation panel" });
    expect(document.activeElement).toBe(close);
    expect(within(drawer).getByRole("link", { name: "Documents" }).getAttribute("href")).toBe("/dashboard?workspaceId=ws-owned");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Quick navigation" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss navigation" }));
    expect(screen.queryByRole("dialog", { name: "Quick navigation" })).toBeNull();
    expect(document.body.style.overflow).toBe("");
    await screen.findByText("Review notes");
  });

  it("shows a retry action when recent documents fail to load", async () => {
    const fixture = state.fetch.getMockImplementation()!;
    let failRecent = true;
    state.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/documents/recent") return failRecent
        ? { ok: false, status: 503 }
        : response({ recentlyOpened: [{ documentId: "recent-doc", title: "Recent launch plan" }] });
      return fixture(path, init);
    });
    render(<DashboardPage />);
    const recents = screen.getByRole("region", { name: "Recents" });
    expect(await within(recents).findByRole("alert")).toBeTruthy();
    failRecent = false;
    fireEvent.click(within(recents).getByRole("button", { name: "Try again" }));
    fireEvent.click(await within(recents).findByRole("button", { name: /Recent launch plan/ }));
    expect(state.push).toHaveBeenCalledWith("/document?id=recent-doc");
  });

  it("filters shared items independently of the centered document search", async () => {
    render(<DashboardPage />);
    expect(screen.getByRole("heading", { name: "Welcome back, Alex" })).toBeTruthy();
    const shared = await screen.findByRole("region", { name: "Shared with you" });
    await within(shared).findByText("Review notes");
    const sharedSearch = within(shared).getByRole("searchbox", { name: "Search shared with you" });
    const documentSearch = screen.getByRole("textbox", { name: "Search documents" }) as HTMLInputElement;

    fireEvent.change(sharedSearch, { target: { value: "review" } });
    expect(within(shared).getByText("Review notes")).toBeTruthy();
    expect(within(shared).queryByText("Handbook")).toBeNull();
    expect(within(shared).queryByText("Design Team", { selector: ".sharedAccessTitle" })).toBeNull();
    expect(documentSearch.value).toBe("");

    fireEvent.change(sharedSearch, { target: { value: "missing" } });
    expect(within(shared).getByText("No shared items match your search.")).toBeTruthy();
  });

  it("collapses Favorites and persists workspace bookmarks through the API", async () => {
    render(<DashboardPage />);
    const add = await screen.findByRole("button", { name: "Add workspace to favorites" });
    await screen.findByText("Star a document or workspace to keep it here.");
    fireEvent.click(add);
    await waitFor(() => expect(screen.getByRole("button", { name: /Favorites\s*1/ })).toBeTruthy());
    expect(state.fetch).toHaveBeenCalledWith("/api/favorites", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ resourceType: "workspace", resourceId: "ws-owned" }),
    }));
    const toggle = screen.getByRole("button", { name: /Favorites\s*1/ });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Product Workspace" })).toBeNull();
  });

  it("saves document favorites from the workspace row", async () => {
    render(<DashboardPage />);
    const star = await screen.findByRole("button", { name: "Add to favorites" });
    await screen.findByText("Star a document or workspace to keep it here.");
    fireEvent.click(star);
    await waitFor(() => expect(screen.getByRole("button", { name: /Favorites\s*1/ })).toBeTruthy());
    expect(state.fetch).toHaveBeenCalledWith("/api/favorites", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ resourceType: "document", resourceId: "doc-owned" }),
    }));
    expect(screen.getByRole("button", { name: "Remove from favorites" })).toBeTruthy();
  });
});
