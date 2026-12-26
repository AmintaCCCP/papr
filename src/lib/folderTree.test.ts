import { describe, expect, it } from "vitest";
import type { Feed, Folder } from "../types";
import {
  buildFolderTree,
  canMoveFolder,
  computeSubtreeUnread,
  flattenFoldersWithPath,
  getAncestorFolderIds,
  isFolderDescendant,
} from "./folderTree";

const FOLDERS: Folder[] = [
  { id: 1, name: "Engineering", position: 1, parentId: null, unreadCount: 5 },
  { id: 2, name: "Backend", position: 2, parentId: 1, unreadCount: 3 },
  { id: 3, name: "Rust", position: 3, parentId: 2, unreadCount: 2 },
  { id: 4, name: "Design", position: 4, parentId: null, unreadCount: 1 },
  { id: 5, name: "Rust", position: 5, parentId: 4, unreadCount: 1 },
];

describe("folderTree helpers", () => {
  it("builds a multi-level tree and promotes orphaned parentIds to roots", () => {
    const withOrphan: Folder[] = [
      ...FOLDERS,
      { id: 99, name: "Orphan", position: 6, parentId: 999, unreadCount: 0 },
    ];
    const tree = buildFolderTree(withOrphan);
    expect(tree.roots.map((f) => f.id)).toEqual([1, 4, 99]);
    expect(tree.childrenByParent.get(1)?.map((f) => f.id)).toEqual([2]);
    expect(tree.childrenByParent.get(2)?.map((f) => f.id)).toEqual([3]);
    expect(tree.childrenByParent.get(4)?.map((f) => f.id)).toEqual([5]);
  });

  it("recovers gracefully if persisted data contains a disconnected cycle", () => {
    const cyclic: Folder[] = [
      { id: 10, name: "A", position: 1, parentId: 11 },
      { id: 11, name: "B", position: 2, parentId: 10 },
    ];
    const tree = buildFolderTree(cyclic);
    expect(tree.roots.length).toBeGreaterThan(0);
    const flat = flattenFoldersWithPath(cyclic);
    expect(flat.map((o) => o.folder.id).sort()).toEqual([10, 11]);
  });

  it("rejects self, direct child, deep descendant, and no-op moves in canMoveFolder", () => {
    const tree = buildFolderTree(FOLDERS);
    expect(isFolderDescendant(tree.folderById, 3, 1)).toBe(true);
    expect(isFolderDescendant(tree.folderById, 1, 3)).toBe(false);

    // Cycle & no-op guards
    expect(canMoveFolder(FOLDERS, 1, 1)).toBe(false);
    expect(canMoveFolder(FOLDERS, 1, 2)).toBe(false);
    expect(canMoveFolder(FOLDERS, 1, 3)).toBe(false);
    expect(canMoveFolder(FOLDERS, 2, 1)).toBe(false); // already under 1
    expect(canMoveFolder(FOLDERS, 1, null)).toBe(false); // already root

    // Valid moves
    expect(canMoveFolder(FOLDERS, 2, 4)).toBe(true);
    expect(canMoveFolder(FOLDERS, 3, 1)).toBe(true);
    expect(canMoveFolder(FOLDERS, 3, null)).toBe(true);
    expect(canMoveFolder(FOLDERS, 4, 2)).toBe(true);
  });

  it("collects ancestor IDs from leaf to root", () => {
    const tree = buildFolderTree(FOLDERS);
    expect(getAncestorFolderIds(tree.folderById, 3)).toEqual([3, 2, 1]);
    expect(getAncestorFolderIds(tree.folderById, 1)).toEqual([1]);
  });

  it("flattens nested folders with disambiguated Parent / Child path labels", () => {
    const flat = flattenFoldersWithPath(FOLDERS);
    expect(
      flat.map((o) => ({ id: o.folder.id, depth: o.depth, path: o.pathLabel })),
    ).toEqual([
      { id: 1, depth: 0, path: "Engineering" },
      { id: 2, depth: 1, path: "Engineering / Backend" },
      { id: 3, depth: 2, path: "Engineering / Backend / Rust" },
      { id: 4, depth: 0, path: "Design" },
      { id: 5, depth: 1, path: "Design / Rust" },
    ]);
  });

  it("aggregates subtree unread counts without double-counting", () => {
    const tree = buildFolderTree(FOLDERS);
    const mkFeed = (
      id: number,
      folderId: number,
      unreadCount: number,
    ): Feed => ({
      id,
      feedUrl: `https://${id}.example/rss`,
      siteUrl: null,
      title: `Feed ${id}`,
      description: null,
      faviconUrl: null,
      folderId,
      sourceType: "rss",
      lastFetchedAt: null,
      fetchError: null,
      unreadCount,
      refreshIntervalMin: null,
      autoTranslate: false,
      openMode: null,
    });
    const feedsByFolder = new Map<number, Feed[]>([
      [1, [mkFeed(10, 1, 2)]],
      [2, [mkFeed(20, 2, 1)]],
      [3, [mkFeed(30, 3, 4)]],
    ]);
    expect(computeSubtreeUnread(3, tree, feedsByFolder)).toBe(4);
    expect(computeSubtreeUnread(2, tree, feedsByFolder)).toBe(5);
    expect(computeSubtreeUnread(1, tree, feedsByFolder)).toBe(7);
  });
});
