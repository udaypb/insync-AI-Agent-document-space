import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ResourceExplorer } from "../resource-explorer.js";

afterEach(cleanup);

function renderExplorer(overrides: Partial<Parameters<typeof ResourceExplorer>[0]> = {}) {
  return render(<ResourceExplorer
    activeWorkspaceId="workspace-1"
    documents={[]}
    folders={[]}
    workspaces={[{ workspaceId: "workspace-1", name: "Workspace" }]}
    isLoading={false}
    searchQuery=""
    showArchived={false}
    sortOrder="desc"
    starredDocumentIds={new Set()}
    onMove={vi.fn()}
    onRename={vi.fn()}
    onDelete={vi.fn()}
    onArchive={vi.fn()}
    onToggleStar={vi.fn()}
    onCreateDocument={vi.fn()}
    {...overrides}
  />);
}

describe("workspace resource explorer", () => {
  it("opens a linked nested folder and its ancestors", () => {
    renderExplorer({
      folders: [
        { folderId: "parent", workspaceId: "workspace-1", name: "Parent" },
        { folderId: "child", workspaceId: "workspace-1", parentFolderId: "parent", name: "Child" },
      ],
      documents: [{ documentId: "doc-1", workspaceId: "workspace-1", folderId: "child", title: "Launch plan" }],
      initialExpandedFolderId: "child",
    });

    expect(screen.getByRole("button", { name: "Collapse Parent" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Collapse Child" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("link", { name: "Launch plan" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Parent" }));
    expect(screen.queryByRole("link", { name: "Launch plan" })).toBeNull();
  });

  it("shows shared viewer documents without owner controls", () => {
    renderExplorer({ documents: [
      { documentId: "shared", workspaceId: "workspace-1", title: "Shared brief", myRole: "viewer" },
      { documentId: "owned", workspaceId: "workspace-1", title: "Owned brief", myRole: "owner" },
    ] });

    const sharedRow = screen.getByRole("link", { name: "Shared brief" }).closest('[role="row"]');
    const ownedRow = screen.getByRole("link", { name: "Owned brief" }).closest('[role="row"]');
    expect(sharedRow).toBeTruthy();
    expect(ownedRow).toBeTruthy();
    expect(within(sharedRow as HTMLElement).queryByRole("button", { name: "Delete document" })).toBeNull();
    expect(within(sharedRow as HTMLElement).queryByRole("button", { name: "Share document" })).toBeNull();
    expect(within(ownedRow as HTMLElement).getByRole("button", { name: "Delete document" })).toBeTruthy();
  });

  it("shows archived documents even when they live inside a folder", () => {
    renderExplorer({
      showArchived: true,
      folders: [{ folderId: "folder", workspaceId: "workspace-1", name: "Planning" }],
      documents: [{ documentId: "archived", workspaceId: "workspace-1", folderId: "folder", title: "Old plan", isArchived: true }],
    });

    expect(screen.getByRole("link", { name: "Old plan" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Expand Planning" })).toBeNull();
  });

  it("opens a grid folder in the expandable list", () => {
    const onViewModeChange = vi.fn();
    renderExplorer({
      viewMode: "grid",
      onViewModeChange,
      folders: [{ folderId: "folder", workspaceId: "workspace-1", name: "Planning" }],
    });

    fireEvent.click(screen.getByRole("button", { name: /Planning/ }));
    expect(onViewModeChange).toHaveBeenCalledWith("list");
  });
});
