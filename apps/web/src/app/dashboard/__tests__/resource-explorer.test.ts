import { describe, expect, it } from "vitest";

import {
  descendantFolderIds,
  orderedFolders,
  type FolderTreeNode,
} from "../resource-tree.js";

const folders: Array<FolderTreeNode & { workspaceId: string }> = [
  { folderId: "root-b", workspaceId: "ws-1", name: "Beta", parentFolderId: null },
  { folderId: "child", workspaceId: "ws-1", name: "Child", parentFolderId: "root-a" },
  { folderId: "grandchild", workspaceId: "ws-1", name: "Grandchild", parentFolderId: "child" },
  { folderId: "root-a", workspaceId: "ws-1", name: "Alpha", parentFolderId: null },
];

describe("resource explorer folder hierarchy", () => {
  it("orders folders by hierarchy and name", () => {
    expect(orderedFolders(folders).map(({ folder, depth }) => [folder.folderId, depth])).toEqual([
      ["root-a", 0],
      ["child", 1],
      ["grandchild", 2],
      ["root-b", 0],
    ]);
  });

  it("finds every descendant so invalid move destinations can be excluded", () => {
    expect([...descendantFolderIds("root-a", folders)].sort()).toEqual([
      "child",
      "grandchild",
      "root-a",
    ]);
  });
});
