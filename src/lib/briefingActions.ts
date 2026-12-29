import type { AiBriefing } from "../types";
import { safeFileStem } from "./exportDocument";

export type BriefingHistoryFilter = "all" | "scheduled" | "manual";

export const BRIEFING_HISTORY_FILTERS: readonly BriefingHistoryFilter[] = [
  "all",
  "scheduled",
  "manual",
] as const;

const ARTICLE_LINK_RE = /papr:\/\/article\/(\d+)/gi;

/** Extract unique positive article IDs referenced via `papr://article/<id>` in appearance order. */
export function extractBriefingArticleIds(markdown: string): number[] {
  if (!markdown) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const match of markdown.matchAll(ARTICLE_LINK_RE)) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** Build a standalone Markdown document with YAML frontmatter for clipboard copy or `.md` export. */
export function buildBriefingExportMarkdown(briefing: AiBriefing): string {
  const lines = [
    "---",
    `title: ${yamlString(briefing.title)}`,
    `created_at: ${yamlString(briefing.createdAt)}`,
    `scope: ${yamlString(briefing.scopeLabel)}`,
    `days: ${briefing.days}`,
    `article_count: ${briefing.articleCount}`,
  ];
  if (briefing.scheduledDate) {
    lines.push(`scheduled_date: ${yamlString(briefing.scheduledDate)}`);
  }
  lines.push("---", "", `# ${briefing.title}`, "", briefing.content.trim(), "");
  return lines.join("\n");
}

/** Build a safe default `.md` filename prefixed with the briefing's date. */
export function buildBriefingExportFilename(briefing: AiBriefing): string {
  const dateSource = briefing.scheduledDate || briefing.createdAt || "";
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(dateSource.trim());
  const stem = safeFileStem(briefing.title, "briefing");
  return dateMatch ? `${dateMatch[1]}-${stem}.md` : `${stem}.md`;
}

/** Filter briefing history by source type (all/scheduled/manual) and case-insensitive keyword. */
export function filterBriefings(
  list: readonly AiBriefing[],
  query: string,
  filter: BriefingHistoryFilter,
): AiBriefing[] {
  const q = query.trim().toLowerCase();
  return list.filter((b) => {
    const isScheduled = Boolean(b.scheduledDate || b.scheduleId);
    if (filter === "scheduled" && !isScheduled) return false;
    if (filter === "manual" && isScheduled) return false;
    if (!q) return true;
    return (
      b.title.toLowerCase().includes(q) ||
      b.scopeLabel.toLowerCase().includes(q) ||
      b.createdAt.toLowerCase().includes(q) ||
      (b.scheduledDate ?? "").toLowerCase().includes(q) ||
      b.content.toLowerCase().includes(q)
    );
  });
}

export interface BriefingActionsCopy {
  searchPlaceholder: string;
  searchLabel: string;
  clearSearch: string;
  filterGroupLabel: string;
  filters: Record<BriefingHistoryFilter, string>;
  noFilteredResults: string;
  resetFilters: string;
  copyMarkdown: string;
  exportMarkdown: string;
  markReadLabel: (count: number) => string;
  markReadDisabledHint: string;
  markingRead: string;
  copiedToast: string;
  copyFailedToast: string;
  exportedToast: string;
  markedReadToast: (count: number) => string;
  alreadyReadToast: string;
}

const COPY_ZH: BriefingActionsCopy = {
  searchPlaceholder: "搜索往期简报…",
  searchLabel: "搜索往期简报",
  clearSearch: "清除搜索",
  filterGroupLabel: "筛选简报来源类型",
  filters: {
    all: "全部",
    scheduled: "定时",
    manual: "手动",
  },
  noFilteredResults: "没有匹配的往期简报",
  resetFilters: "重置筛选",
  copyMarkdown: "复制 Markdown",
  exportMarkdown: "导出 .md",
  markReadLabel: (count) => (count > 0 ? `标为已读 (${count})` : "标为已读"),
  markReadDisabledHint: "本简报未包含可关联的原文链接",
  markingRead: "标记中…",
  copiedToast: "已复制简报 Markdown",
  copyFailedToast: "复制失败，请检查剪贴板权限",
  exportedToast: "已导出简报 Markdown",
  markedReadToast: (count) => `已将 ${count} 篇关联文章标为已读`,
  alreadyReadToast: "相关文章均已读",
};

const COPY_EN: BriefingActionsCopy = {
  searchPlaceholder: "Search briefings…",
  searchLabel: "Search briefing history",
  clearSearch: "Clear search",
  filterGroupLabel: "Filter briefings by source",
  filters: {
    all: "All",
    scheduled: "Scheduled",
    manual: "Manual",
  },
  noFilteredResults: "No matching briefings",
  resetFilters: "Reset filters",
  copyMarkdown: "Copy Markdown",
  exportMarkdown: "Export .md",
  markReadLabel: (count) =>
    count > 0 ? `Mark as read (${count})` : "Mark as read",
  markReadDisabledHint: "No linked articles found in this briefing",
  markingRead: "Marking…",
  copiedToast: "Copied briefing Markdown",
  copyFailedToast: "Failed to copy to clipboard",
  exportedToast: "Exported briefing Markdown",
  markedReadToast: (count) =>
    `Marked ${count} ${count === 1 ? "article" : "articles"} as read`,
  alreadyReadToast: "All referenced articles are already read",
};

const COPY_JA: BriefingActionsCopy = {
  searchPlaceholder: "過去のブリーフィングを検索…",
  searchLabel: "過去のブリーフィングを検索",
  clearSearch: "検索をクリア",
  filterGroupLabel: "ソース種別で絞り込み",
  filters: {
    all: "すべて",
    scheduled: "定期",
    manual: "手動",
  },
  noFilteredResults: "一致するブリーフィングがありません",
  resetFilters: "フィルターをリセット",
  copyMarkdown: "Markdownをコピー",
  exportMarkdown: ".mdをエクスポート",
  markReadLabel: (count) =>
    count > 0 ? `既読にする (${count})` : "既読にする",
  markReadDisabledHint: "このブリーフィングには関連する記事リンクがありません",
  markingRead: "処理中…",
  copiedToast: "ブリーフィングのMarkdownをコピーしました",
  copyFailedToast: "コピーに失敗しました。クリップボード権限を確認してください",
  exportedToast: "ブリーフィングのMarkdownをエクスポートしました",
  markedReadToast: (count) => `${count} 件の関連記事を既読にしました`,
  alreadyReadToast: "関連する記事はすべて既読です",
};

export function getBriefingActionsCopy(language?: string): BriefingActionsCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) return COPY_ZH;
  if (lang.startsWith("ja")) return COPY_JA;
  return COPY_EN;
}
