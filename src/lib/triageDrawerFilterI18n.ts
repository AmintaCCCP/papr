export interface TriageDrawerFilterCopy {
  searchPlaceholder: string;
  searchAriaLabel: string;
  clearSearch: string;
  matchCount: (shown: number, total: number) => string;
  loadedOnlyHint: (loaded: number, total: number) => string;
  resetFilter: string;
  batchRescue: (count: number) => string;
  batchRescuing: string;
  batchRescuedToast: (count: number) => string;
  batchRescuePartialError: (succeeded: number, failed: number) => string;
  dismissFiltered: (count: number) => string;
  noMatches: string;
  clearFilters: string;
  feedsLabel: string;
  tagsLabel: string;
  filterByFeed: (feed: string) => string;
  filterByTag: (tag: string) => string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, TriageDrawerFilterCopy> = {
  zh: {
    searchPlaceholder: "筛选标题、来源、理由或标签…",
    searchAriaLabel: "筛选低相关度文章",
    clearSearch: "清空搜索词",
    matchCount: (shown, total) => `匹配 ${shown} / ${total} 篇`,
    loadedOnlyHint: (loaded, total) => `仅筛选已加载的 ${loaded}/${total} 篇`,
    resetFilter: "重置筛选",
    batchRescue: (count) => `批量捞回 (${count})`,
    batchRescuing: "正在捞回…",
    batchRescuedToast: (count) => `已批量捞回 ${count} 篇文章`,
    batchRescuePartialError: (succeeded, failed) =>
      `已捞回 ${succeeded} 篇，${failed} 篇失败并保留在列表中`,
    dismissFiltered: (count) => `仅清理当前筛选 (${count})`,
    noMatches: "当前筛选条件下没有匹配的文章",
    clearFilters: "清空筛选",
    feedsLabel: "来源",
    tagsLabel: "标签",
    filterByFeed: (feed) => `按来源筛选：${feed}`,
    filterByTag: (tag) => `按标签筛选：#${tag}`,
  },
  en: {
    searchPlaceholder: "Filter title, feed, reason, or tag…",
    searchAriaLabel: "Filter low-relevance articles",
    clearSearch: "Clear search",
    matchCount: (shown, total) => `${shown} of ${total} matched`,
    loadedOnlyHint: (loaded, total) => `Filtering ${loaded} of ${total} loaded`,
    resetFilter: "Reset filters",
    batchRescue: (count) => `Rescue filtered (${count})`,
    batchRescuing: "Rescuing…",
    batchRescuedToast: (count) => `Rescued ${count} articles`,
    batchRescuePartialError: (succeeded, failed) =>
      `Rescued ${succeeded}; ${failed} failed and stayed in list`,
    dismissFiltered: (count) => `Mark filtered read (${count})`,
    noMatches: "No articles match the current filters",
    clearFilters: "Clear filters",
    feedsLabel: "Feeds",
    tagsLabel: "Tags",
    filterByFeed: (feed) => `Filter by feed: ${feed}`,
    filterByTag: (tag) => `Filter by tag: #${tag}`,
  },
  ja: {
    searchPlaceholder: "タイトル・フィード・理由・タグで絞り込み…",
    searchAriaLabel: "低関連度記事を絞り込む",
    clearSearch: "検索をクリア",
    matchCount: (shown, total) => `${shown} / ${total} 件一致`,
    loadedOnlyHint: (loaded, total) =>
      `読み込み済み ${loaded}/${total} 件のみ対象`,
    resetFilter: "絞り込みをリセット",
    batchRescue: (count) => `一括救出 (${count})`,
    batchRescuing: "救出中…",
    batchRescuedToast: (count) => `${count} 件の記事を救出しました`,
    batchRescuePartialError: (succeeded, failed) =>
      `${succeeded} 件救出、${failed} 件失敗して一覧に残りました`,
    dismissFiltered: (count) => `絞り込み分のみ既読 (${count})`,
    noMatches: "現在の条件に一致する記事はありません",
    clearFilters: "絞り込みをクリア",
    feedsLabel: "フィード",
    tagsLabel: "タグ",
    filterByFeed: (feed) => `フィードで絞り込み: ${feed}`,
    filterByTag: (tag) => `タグで絞り込み: #${tag}`,
  },
};

export function getTriageDrawerFilterCopy(
  language?: string,
): TriageDrawerFilterCopy {
  return DICT[resolveLang(language)];
}
