import type { Feed, Folder } from "../types";
import type { FolderTree } from "./folderTree";

export interface SidebarFilterCopy {
  toggleFilterTooltip: string;
  filterPlaceholder: string;
  filterAriaLabel: string;
  clearFilterAriaLabel: string;
  collapseAllTooltip: string;
  expandAllTooltip: string;
  filterAutoExpandHint: string;
  matchCount: (count: number) => string;
  noMatches: string;
  clearFilterAction: string;
}

type FilterLocale = "zh" | "ja" | "en";

function resolveFilterLocale(lang: string): FilterLocale {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

export function getSidebarFilterCopy(lang: string): SidebarFilterCopy {
  const locale = resolveFilterLocale(lang);
  if (locale === "zh") {
    return {
      toggleFilterTooltip: "快速筛选订阅源",
      filterPlaceholder: "筛选订阅源或分组…",
      filterAriaLabel: "快速筛选订阅源",
      clearFilterAriaLabel: "清空订阅源筛选",
      collapseAllTooltip: "全部折叠分组",
      expandAllTooltip: "全部展开分组",
      filterAutoExpandHint: "筛选期间分组已自动展开",
      matchCount: (count) => `匹配 ${count} 个订阅源`,
      noMatches: "未找到匹配的订阅源",
      clearFilterAction: "清空筛选",
    };
  }
  if (locale === "ja") {
    return {
      toggleFilterTooltip: "フィードを絞り込み",
      filterPlaceholder: "フィードやフォルダを絞り込み…",
      filterAriaLabel: "フィードを絞り込み",
      clearFilterAriaLabel: "フィードの絞り込みをクリア",
      collapseAllTooltip: "すべてのフォルダを折りたたむ",
      expandAllTooltip: "すべてのフォルダを展開",
      filterAutoExpandHint: "絞り込み中はフォルダが自動で展開されます",
      matchCount: (count) => `${count} 件のフィードが一致`,
      noMatches: "一致するフィードが見つかりません",
      clearFilterAction: "絞り込みをクリア",
    };
  }
  return {
    toggleFilterTooltip: "Quick filter feeds",
    filterPlaceholder: "Filter feeds or folders…",
    filterAriaLabel: "Quick filter feeds",
    clearFilterAriaLabel: "Clear feed filter",
    collapseAllTooltip: "Collapse all folders",
    expandAllTooltip: "Expand all folders",
    filterAutoExpandHint: "Folders auto-expand while filtering",
    matchCount: (count) =>
      count === 1 ? "1 matching feed" : `${count} matching feeds`,
    noMatches: "No matching feeds found",
    clearFilterAction: "Clear filter",
  };
}

export interface SidebarFilterResult {
  active: boolean;
  filteredFeeds: Feed[];
  visibleFolderIds: Set<number>;
  matchedFeedCount: number;
}

function feedMatchesQuery(feed: Feed, normalizedQuery: string): boolean {
  if (feed.title.toLowerCase().includes(normalizedQuery)) return true;
  if (feed.feedUrl.toLowerCase().includes(normalizedQuery)) return true;
  if (feed.siteUrl?.toLowerCase().includes(normalizedQuery)) return true;
  return false;
}

/**
 * Case-insensitive real-time filter across nested folders and feeds.
 * - If a folder's name matches, all feeds inside that folder (and its
 *   descendant folders) from `baseFeeds` are retained.
 * - Otherwise, feeds matching by title, feedUrl, or siteUrl are retained,
 *   along with all ancestor folders leading to them.
 */
export function filterSidebarFoldersAndFeeds(
  folders: readonly Folder[],
  folderTree: FolderTree,
  baseFeeds: readonly Feed[],
  rawQuery: string,
): SidebarFilterResult {
  const normalizedQuery = rawQuery.trim().toLowerCase();
  if (!normalizedQuery) {
    return {
      active: false,
      filteredFeeds: [...baseFeeds],
      visibleFolderIds: new Set(folders.map((f) => f.id)),
      matchedFeedCount: baseFeeds.length,
    };
  }

  // Folders whose own name matches (and all their descendants inherit the match).
  const matchedFolderSubtree = new Set<number>();
  const markSubtree = (folderId: number) => {
    if (matchedFolderSubtree.has(folderId)) return;
    matchedFolderSubtree.add(folderId);
    const children = folderTree.childrenByParent.get(folderId) ?? [];
    for (const child of children) {
      markSubtree(child.id);
    }
  };

  for (const folder of folders) {
    if (folder.name.toLowerCase().includes(normalizedQuery)) {
      markSubtree(folder.id);
    }
  }

  const filteredFeeds: Feed[] = [];
  const visibleFolderIds = new Set<number>();

  const markAncestors = (folderId: number | null | undefined) => {
    let cur = folderId;
    const seen = new Set<number>();
    while (cur != null && !seen.has(cur)) {
      seen.add(cur);
      visibleFolderIds.add(cur);
      cur = folderTree.folderById.get(cur)?.parentId ?? null;
    }
  };

  for (const folderId of matchedFolderSubtree) {
    markAncestors(folderId);
  }

  for (const feed of baseFeeds) {
    const inMatchedFolder =
      feed.folderId != null && matchedFolderSubtree.has(feed.folderId);
    if (inMatchedFolder || feedMatchesQuery(feed, normalizedQuery)) {
      filteredFeeds.push(feed);
      if (feed.folderId != null) {
        markAncestors(feed.folderId);
      }
    }
  }

  return {
    active: true,
    filteredFeeds,
    visibleFolderIds,
    matchedFeedCount: filteredFeeds.length,
  };
}
