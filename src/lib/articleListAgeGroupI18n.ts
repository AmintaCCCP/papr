import type { DateGroupKey, OlderThresholdDays } from "./articleListAgeGroup";

export interface ArticleListAgeGroupCopy {
  menuTriggerLabel: string;
  menuLabel: string;
  olderOption: (days: OlderThresholdDays) => string;
  markAllRead: string;
  loadingCounts: string;
  markedOlderToast: (count: number) => string;
  nothingOlderToast: string;
  groups: Record<DateGroupKey, string>;
  unreadInGroup: (count: number) => string;
}

const COPY_ZH: ArticleListAgeGroupCopy = {
  menuTriggerLabel: "按时间清理未读选项",
  menuLabel: "按时间批量标为已读",
  olderOption: (days) => `清理 ${days} 天前`,
  markAllRead: "全部标为已读",
  loadingCounts: "统计中…",
  markedOlderToast: (count) => `已标记 ${count} 篇文章为已读`,
  nothingOlderToast: "该时间范围内没有未读文章",
  groups: {
    today: "今天",
    yesterday: "昨天",
    thisWeek: "本周",
    earlier: "更早",
  },
  unreadInGroup: (count) => `${count} 篇未读`,
};

const COPY_EN: ArticleListAgeGroupCopy = {
  menuTriggerLabel: "Mark older articles as read options",
  menuLabel: "Mark older as read",
  olderOption: (days) =>
    days === 1 ? "Older than 1 day" : `Older than ${days} days`,
  markAllRead: "Mark all as read",
  loadingCounts: "Counting…",
  markedOlderToast: (count) =>
    `Marked ${count} ${count === 1 ? "article" : "articles"} as read`,
  nothingOlderToast: "No unread articles in that range",
  groups: {
    today: "Today",
    yesterday: "Yesterday",
    thisWeek: "This Week",
    earlier: "Earlier",
  },
  unreadInGroup: (count) => `${count} unread`,
};

const COPY_JA: ArticleListAgeGroupCopy = {
  menuTriggerLabel: "期間指定で既読にするオプション",
  menuLabel: "期間指定で一括既読",
  olderOption: (days) => `${days}日以前を既読にする`,
  markAllRead: "すべて既読にする",
  loadingCounts: "集計中…",
  markedOlderToast: (count) => `${count} 件の記事を既読にしました`,
  nothingOlderToast: "該当する未読記事はありません",
  groups: {
    today: "今日",
    yesterday: "昨日",
    thisWeek: "今週",
    earlier: "それ以前",
  },
  unreadInGroup: (count) => `未読 ${count} 件`,
};

export function getArticleListAgeGroupCopy(
  language?: string,
): ArticleListAgeGroupCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) return COPY_ZH;
  if (lang.startsWith("ja")) return COPY_JA;
  return COPY_EN;
}
