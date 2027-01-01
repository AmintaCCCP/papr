// Trilingual copy for the Topic Timeline redesigned filter bar, source
// distribution chart, and batch mark-as-read controls. Kept isolated from
// shared locale JSON files to avoid cross-PR merge conflicts.

export type TimelineFilterLang = "zh" | "en" | "ja";

export interface TopicTimelineFilterCopy {
  filterBarAria: string;
  statusGroupAria: string;
  statusAll: string;
  statusUnread: string;
  statusMilestone: string;
  daysShort14: string;
  daysShort30: string;
  periodGroupAria: string;
  filterTriggerLabel: string;
  filterTriggerActiveAria: (count: number) => string;
  filterPopoverTitle: string;
  dateSectionLabel: string;
  highRelevanceLabel: string;
  highRelevanceTitle: string;
  sourceDistToggle: string;
  sourceDistBarAria: string;
  sourceOther: string;
  sourceTooltip: (name: string, count: number, ratio: number) => string;
  activeFilterPrefix: string;
  activeCount: (count: number) => string;
  resetFilters: string;
  resetPopoverFilters: string;
  removeFilterAria: (label: string) => string;
  markFilteredRead: (count: number) => string;
  markingFilteredRead: string;
  confirmMarkReadPrompt: (count: number) => string;
  confirmMarkReadYes: string;
  confirmMarkReadCancel: string;
  markedReadToast: (count: number) => string;
  dayUnreadCount: (count: number) => string;
  dayAllRead: string;
  milestoneBadge: string;
  filteredEmptyTitle: string;
  clearFiltersBtn: string;
  topicMetaArticles: (count: number) => string;
  topicMetaUnread: (count: number) => string;
}

const COPY: Record<TimelineFilterLang, TopicTimelineFilterCopy> = {
  zh: {
    filterBarAria: "筛选与来源分布",
    statusGroupAria: "文章状态筛选",
    statusAll: "全部",
    statusUnread: "未读",
    statusMilestone: "里程碑",
    daysShort14: "14天",
    daysShort30: "30天",
    periodGroupAria: "时间范围",
    filterTriggerLabel: "筛选",
    filterTriggerActiveAria: (count) => `筛选（已启用 ${count} 项）`,
    filterPopoverTitle: "筛选",
    dateSectionLabel: "日期",
    highRelevanceLabel: "仅高相关 (≥ 0.8)",
    highRelevanceTitle: "仅显示匹配度 ≥ 0.8 的高置信度文章",
    sourceDistToggle: "来源分布",
    sourceDistBarAria: "来源贡献分布条",
    sourceOther: "其他",
    sourceTooltip: (name, count, ratio) => `${name} · ${count} 篇 (${ratio}%)`,
    activeFilterPrefix: "已筛选：",
    activeCount: (count) => `${count} 篇`,
    resetFilters: "清除",
    resetPopoverFilters: "清除筛选",
    removeFilterAria: (label) => `移除筛选：${label}`,
    markFilteredRead: (count) => `标为已读 (${count})`,
    markingFilteredRead: "标记中…",
    confirmMarkReadPrompt: (count) => `确认标为已读 (${count})？`,
    confirmMarkReadYes: "确认",
    confirmMarkReadCancel: "取消",
    markedReadToast: (count) => `已将 ${count} 篇筛选文章标为已读`,
    dayUnreadCount: (count) => `${count} 篇未读`,
    dayAllRead: "已全部读完",
    milestoneBadge: "里程碑",
    filteredEmptyTitle: "当前筛选条件下暂无匹配文章",
    clearFiltersBtn: "清除筛选条件",
    topicMetaArticles: (count) => `${count} 篇`,
    topicMetaUnread: (count) => `${count} 未读`,
  },
  en: {
    filterBarAria: "Filters and source distribution",
    statusGroupAria: "Article status filter",
    statusAll: "All",
    statusUnread: "Unread",
    statusMilestone: "Milestones",
    daysShort14: "14d",
    daysShort30: "30d",
    periodGroupAria: "Time range",
    filterTriggerLabel: "Filter",
    filterTriggerActiveAria: (count) => `Filter (${count} active)`,
    filterPopoverTitle: "Filter",
    dateSectionLabel: "Date",
    highRelevanceLabel: "High relevance (≥ 0.8)",
    highRelevanceTitle: "Show only high-confidence matches (≥ 0.8)",
    sourceDistToggle: "Sources",
    sourceDistBarAria: "Source contribution distribution",
    sourceOther: "Other",
    sourceTooltip: (name, count, ratio) =>
      `${name} · ${count} articles (${ratio}%)`,
    activeFilterPrefix: "Filtered: ",
    activeCount: (count) => `${count} items`,
    resetFilters: "Clear",
    resetPopoverFilters: "Clear filters",
    removeFilterAria: (label) => `Remove filter: ${label}`,
    markFilteredRead: (count) => `Mark read (${count})`,
    markingFilteredRead: "Marking…",
    confirmMarkReadPrompt: (count) => `Mark ${count} read?`,
    confirmMarkReadYes: "Confirm",
    confirmMarkReadCancel: "Cancel",
    markedReadToast: (count) => `Marked ${count} filtered articles as read`,
    dayUnreadCount: (count) => `${count} unread`,
    dayAllRead: "All read",
    milestoneBadge: "Milestone",
    filteredEmptyTitle: "No articles match the current filters",
    clearFiltersBtn: "Clear filters",
    topicMetaArticles: (count) => `${count} articles`,
    topicMetaUnread: (count) => `${count} unread`,
  },
  ja: {
    filterBarAria: "フィルターと配信元分布",
    statusGroupAria: "記事ステータスフィルター",
    statusAll: "すべて",
    statusUnread: "未読",
    statusMilestone: "マイルストーン",
    daysShort14: "14日",
    daysShort30: "30日",
    periodGroupAria: "表示期間",
    filterTriggerLabel: "絞り込み",
    filterTriggerActiveAria: (count) => `絞り込み（${count} 件適用中）`,
    filterPopoverTitle: "絞り込み",
    dateSectionLabel: "日付",
    highRelevanceLabel: "高関連のみ (≥ 0.8)",
    highRelevanceTitle: "一致度 0.8 以上の記事のみ表示",
    sourceDistToggle: "配信元分布",
    sourceDistBarAria: "配信元の割合バー",
    sourceOther: "その他",
    sourceTooltip: (name, count, ratio) => `${name} · ${count} 件 (${ratio}%)`,
    activeFilterPrefix: "絞り込み：",
    activeCount: (count) => `${count} 件`,
    resetFilters: "クリア",
    resetPopoverFilters: "フィルターを解除",
    removeFilterAria: (label) => `フィルターを解除：${label}`,
    markFilteredRead: (count) => `既読にする (${count})`,
    markingFilteredRead: "処理中…",
    confirmMarkReadPrompt: (count) => `${count} 件を既読にしますか？`,
    confirmMarkReadYes: "既読にする",
    confirmMarkReadCancel: "キャンセル",
    markedReadToast: (count) => `絞り込んだ ${count} 件を既読にしました`,
    dayUnreadCount: (count) => `未読 ${count} 件`,
    dayAllRead: "既読済み",
    milestoneBadge: "マイルストーン",
    filteredEmptyTitle: "現在の条件に一致する記事はありません",
    clearFiltersBtn: "フィルターを解除",
    topicMetaArticles: (count) => `${count} 件`,
    topicMetaUnread: (count) => `未読 ${count}`,
  },
};

function resolveTimelineFilterLang(lang?: string): TimelineFilterLang {
  const lower = (lang ?? "en").toLowerCase();
  if (lower.startsWith("zh")) return "zh";
  if (lower.startsWith("ja")) return "ja";
  return "en";
}

export function getTopicTimelineFilterCopy(
  lang?: string,
): TopicTimelineFilterCopy {
  return COPY[resolveTimelineFilterLang(lang)];
}
