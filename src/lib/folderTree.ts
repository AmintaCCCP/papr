import type { Feed, Folder } from "../types";

/** Maximum visual indentation depth in the sidebar so deeply nested folders
 *  never crush their labels or unread badges against the right edge. */
export const MAX_VISUAL_FOLDER_DEPTH = 5;

/** Maximum allowed folder nesting depth (1-based: root = 1, ..., 16),
 *  matching `papr_core::db::MAX_FOLDER_DEPTH`. */
export const MAX_FOLDER_DEPTH = 16;

export interface FolderTree {
  roots: Folder[];
  childrenByParent: Map<number, Folder[]>;
  folderById: Map<number, Folder>;
}

export interface FlatFolderOption {
  folder: Folder;
  depth: number;
  /** Full path from root to this folder, e.g. `"Engineering / Backend / Rust"`. */
  pathLabel: string;
}

/** Build a cycle-safe tree view from a flat list of folders.
 *  Folders whose `parentId` is missing, self-referential, or dangling are
 *  treated as top-level roots so no folder is ever silently dropped. */
export function buildFolderTree(folders: readonly Folder[]): FolderTree {
  const folderById = new Map<number, Folder>();
  for (const folder of folders) {
    folderById.set(folder.id, folder);
  }

  const roots: Folder[] = [];
  const childrenByParent = new Map<number, Folder[]>();

  for (const folder of folders) {
    const pid = folder.parentId ?? null;
    if (pid == null || pid === folder.id || !folderById.has(pid)) {
      roots.push(folder);
    } else {
      let list = childrenByParent.get(pid);
      if (!list) {
        list = [];
        childrenByParent.set(pid, list);
      }
      list.push(folder);
    }
  }

  // If a corrupted dataset has a disconnected cycle (no node with parentId = null),
  // promote one representative from each unvisited cycle to roots so every folder renders.
  const reachable = new Set<number>();
  const markReachable = (id: number) => {
    const stack = [id];
    while (stack.length > 0) {
      const curr = stack.pop();
      if (curr == null || reachable.has(curr)) continue;
      reachable.add(curr);
      const kids = childrenByParent.get(curr);
      if (kids) {
        for (const kid of kids) {
          if (!reachable.has(kid.id)) stack.push(kid.id);
        }
      }
    }
  };
  for (const root of roots) markReachable(root.id);
  for (const folder of folders) {
    if (!reachable.has(folder.id)) {
      roots.push(folder);
      markReachable(folder.id);
    }
  }

  return { roots, childrenByParent, folderById };
}

/** Return `[folderId, parentId, grandparentId, ...]` walking up to the root,
 *  guarded against cycles. */
export function getAncestorFolderIds(
  folderById: ReadonlyMap<number, Folder>,
  folderId: number,
): number[] {
  const result: number[] = [];
  const visited = new Set<number>();
  let curr: number | null | undefined = folderId;
  while (curr != null && !visited.has(curr)) {
    visited.add(curr);
    result.push(curr);
    curr = folderById.get(curr)?.parentId ?? null;
  }
  return result;
}

/** Returns `true` if `candidateId` is equal to `ancestorId` or is a descendant
 *  of `ancestorId` (cycle-safe). */
export function isFolderDescendant(
  folderById: ReadonlyMap<number, Folder>,
  candidateId: number,
  ancestorId: number,
): boolean {
  const visited = new Set<number>();
  let curr: number | null | undefined = candidateId;
  while (curr != null && !visited.has(curr)) {
    if (curr === ancestorId) return true;
    visited.add(curr);
    curr = folderById.get(curr)?.parentId ?? null;
  }
  return false;
}

/** Return the 1-based depth of `folderId` (root = 1), guarded against cycles. */
export function getFolderDepth(
  folderById: ReadonlyMap<number, Folder>,
  folderId: number,
): number {
  let depth = 0;
  const visited = new Set<number>();
  let curr: number | null | undefined = folderId;
  while (curr != null && !visited.has(curr) && folderById.has(curr)) {
    visited.add(curr);
    depth += 1;
    curr = folderById.get(curr)?.parentId ?? null;
  }
  return depth;
}

/** Return the height of the subtree rooted at `folderId` (leaf = 1),
 *  guarded against cycles. */
export function getSubtreeHeight(
  childrenByParent: ReadonlyMap<number, readonly Folder[]>,
  folderId: number,
): number {
  let maxHeight = 1;
  const visited = new Set<number>();
  const stack: Array<{ id: number; height: number }> = [
    { id: folderId, height: 1 },
  ];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || visited.has(item.id)) continue;
    visited.add(item.id);
    if (item.height > maxHeight) maxHeight = item.height;
    const kids = childrenByParent.get(item.id);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid.id)) {
          stack.push({ id: kid.id, height: item.height + 1 });
        }
      }
    }
  }
  return maxHeight;
}

/** Frontend guard for moving `folderId` under `targetParentId` (`null` = root).
 *  Prevents no-op moves, self-parenting, cycles, and exceeding
 *  `MAX_FOLDER_DEPTH`. */
export function canMoveFolder(
  folders: readonly Folder[],
  folderId: number,
  targetParentId: number | null,
): boolean {
  const tree = buildFolderTree(folders);
  const source = tree.folderById.get(folderId);
  if (!source) return false;
  const currentParent = source.parentId ?? null;
  if (currentParent === targetParentId) return false;
  if (targetParentId == null) return true;
  if (!tree.folderById.has(targetParentId)) return false;
  if (isFolderDescendant(tree.folderById, targetParentId, folderId)) {
    return false;
  }
  const targetDepth = getFolderDepth(tree.folderById, targetParentId);
  const subtreeHeight = getSubtreeHeight(tree.childrenByParent, folderId);
  return targetDepth + subtreeHeight <= MAX_FOLDER_DEPTH;
}

/** Flatten folders in DFS pre-order with their depth and full hierarchical
 *  `"Parent / Child"` path label for dropdown selectors and move menus.
 *  Uses an explicit stack with cycle protection and clamps reported depth to
 *  `MAX_FOLDER_DEPTH - 1`. */
export function flattenFoldersWithPath(
  folders: readonly Folder[],
): FlatFolderOption[] {
  const tree = buildFolderTree(folders);
  const out: FlatFolderOption[] = [];
  const visited = new Set<number>();
  const stack: Array<{ folder: Folder; depth: number; prefix: string }> = [];

  for (let i = tree.roots.length - 1; i >= 0; i--) {
    stack.push({ folder: tree.roots[i], depth: 0, prefix: "" });
  }

  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || visited.has(item.folder.id)) continue;
    visited.add(item.folder.id);
    const pathLabel = item.prefix
      ? `${item.prefix} / ${item.folder.name}`
      : item.folder.name;
    const clampedDepth = Math.min(item.depth, MAX_FOLDER_DEPTH - 1);
    out.push({ folder: item.folder, depth: clampedDepth, pathLabel });
    const kids = tree.childrenByParent.get(item.folder.id);
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) {
        if (!visited.has(kids[i].id)) {
          stack.push({
            folder: kids[i],
            depth: Math.min(item.depth + 1, MAX_FOLDER_DEPTH - 1),
            prefix: pathLabel,
          });
        }
      }
    }
  }
  return out;
}

/** Fallback unread total for a folder when `folder.unreadCount` is omitted
 *  (e.g. in legacy fixtures). Sums direct feeds across the folder and all
 *  descendants without double-counting. */
export function computeSubtreeUnread(
  folderId: number,
  tree: FolderTree,
  feedsByFolder: ReadonlyMap<number, readonly Feed[]>,
): number {
  let total = 0;
  const visited = new Set<number>();
  const stack = [folderId];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr == null || visited.has(curr)) continue;
    visited.add(curr);
    const directFeeds = feedsByFolder.get(curr);
    if (directFeeds) {
      for (const f of directFeeds) total += f.unreadCount;
    }
    const kids = tree.childrenByParent.get(curr);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid.id)) stack.push(kid.id);
      }
    }
  }
  return total;
}

/** Whether a folder (or any of its descendants) has visible feeds or unread
 *  items — used in sidebar "unread only" mode so ancestor folders stay visible
 *  when a nested child has unread articles or the active feed. */
export function folderHasVisibleContent(
  folderId: number,
  tree: FolderTree,
  feedsByFolder: ReadonlyMap<number, readonly Feed[]>,
  activeFolderId: number | null,
): boolean {
  const visited = new Set<number>();
  const stack = [folderId];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr == null || visited.has(curr)) continue;
    visited.add(curr);
    if (curr === activeFolderId) return true;
    const f = tree.folderById.get(curr);
    if ((f?.unreadCount ?? 0) > 0) return true;
    if ((feedsByFolder.get(curr)?.length ?? 0) > 0) return true;
    const kids = tree.childrenByParent.get(curr);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid.id)) stack.push(kid.id);
      }
    }
  }
  return false;
}
