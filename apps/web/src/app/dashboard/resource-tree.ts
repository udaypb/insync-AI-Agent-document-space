export type FolderTreeNode = {
  folderId: string;
  parentFolderId?: string | null;
  name: string;
};

export function descendantFolderIds(folderId: string, folders: FolderTreeNode[]): Set<string> {
  const ids = new Set([folderId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of folders) {
      if (folder.parentFolderId && ids.has(folder.parentFolderId) && !ids.has(folder.folderId)) {
        ids.add(folder.folderId);
        changed = true;
      }
    }
  }
  return ids;
}

export function orderedFolders<T extends FolderTreeNode>(folders: T[]): Array<{ folder: T; depth: number }> {
  const result: Array<{ folder: T; depth: number }> = [];
  const append = (parentId: string | null, depth: number) => {
    folders
      .filter(folder => (folder.parentFolderId ?? null) === parentId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .forEach(folder => {
        result.push({ folder, depth });
        append(folder.folderId, depth + 1);
      });
  };
  append(null, 0);
  return result;
}
