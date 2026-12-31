export interface BriefingSourcePreviewCopy {
  drawerTitle: string;
  drawerLabel: string;
  sourcesBarLabel: (count: number) => string;
  expandSources: string;
  collapseSources: string;
  prevSource: string;
  nextSource: string;
  closeDrawer: string;
  loading: string;
  loadError: string;
  articleDeleted: string;
  retry: string;
  aiSummaryLabel: string;
  excerptLabel: string;
  noSummary: string;
  statusRead: string;
  statusUnread: string;
  statusStarred: string;
  statusReadLater: string;
  star: string;
  unstar: string;
  readLater: string;
  removeReadLater: string;
  markRead: string;
  markUnread: string;
  openFullArticle: string;
  openHighlight: string;
  sourceItemFallback: (index: number) => string;
}

const COPY_ZH: BriefingSourcePreviewCopy = {
  drawerTitle: "来源速览",
  drawerLabel: "原文速览抽屉",
  sourcesBarLabel: (count) => `引用来源 (${count})`,
  expandSources: "展开引用来源",
  collapseSources: "收起引用来源",
  prevSource: "上一篇来源",
  nextSource: "下一篇来源",
  closeDrawer: "关闭速览",
  loading: "正在加载原文摘要…",
  loadError: "无法加载该原文",
  articleDeleted: "原文可能已被删除或取消订阅",
  retry: "重试",
  aiSummaryLabel: "AI 摘要",
  excerptLabel: "正文摘录",
  noSummary: "暂无摘要或正文摘录",
  statusRead: "已读",
  statusUnread: "未读",
  statusStarred: "已星标",
  statusReadLater: "稍后阅读",
  star: "星标",
  unstar: "取消星标",
  readLater: "稍后阅读",
  removeReadLater: "移出稍后",
  markRead: "标为已读",
  markUnread: "标为未读",
  openFullArticle: "进入全文精读",
  openHighlight: "定位高亮全文",
  sourceItemFallback: (index) => `来源 ${index}`,
};

const COPY_EN: BriefingSourcePreviewCopy = {
  drawerTitle: "Source Preview",
  drawerLabel: "Article source preview drawer",
  sourcesBarLabel: (count) => `Cited Sources (${count})`,
  expandSources: "Expand cited sources",
  collapseSources: "Collapse cited sources",
  prevSource: "Previous source",
  nextSource: "Next source",
  closeDrawer: "Close preview",
  loading: "Loading article preview…",
  loadError: "Unable to load this article",
  articleDeleted: "This article may have been deleted or unsubscribed",
  retry: "Retry",
  aiSummaryLabel: "AI Summary",
  excerptLabel: "Article Excerpt",
  noSummary: "No summary or excerpt available",
  statusRead: "Read",
  statusUnread: "Unread",
  statusStarred: "Starred",
  statusReadLater: "Read Later",
  star: "Star",
  unstar: "Unstar",
  readLater: "Read Later",
  removeReadLater: "Remove",
  markRead: "Mark Read",
  markUnread: "Mark Unread",
  openFullArticle: "Read Full Article",
  openHighlight: "Jump to Highlight",
  sourceItemFallback: (index) => `Source ${index}`,
};

const COPY_JA: BriefingSourcePreviewCopy = {
  drawerTitle: "出典プレビュー",
  drawerLabel: "引用元の記事プレビュー",
  sourcesBarLabel: (count) => `引用元 (${count})`,
  expandSources: "引用元を展開",
  collapseSources: "引用元を折りたたむ",
  prevSource: "前の出典",
  nextSource: "次の出典",
  closeDrawer: "プレビューを閉じる",
  loading: "記事を読み込んでいます…",
  loadError: "この記事を読み込めませんでした",
  articleDeleted: "記事が削除されたか、購読解除された可能性があります",
  retry: "再試行",
  aiSummaryLabel: "AI 要約",
  excerptLabel: "本文抜粋",
  noSummary: "要約または本文抜粋がありません",
  statusRead: "既読",
  statusUnread: "未読",
  statusStarred: "スター済み",
  statusReadLater: "あとで読む",
  star: "スター",
  unstar: "スター解除",
  readLater: "あとで読む",
  removeReadLater: "あとで解除",
  markRead: "既読にする",
  markUnread: "未読にする",
  openFullArticle: "全文を読む",
  openHighlight: "ハイライトへ移動",
  sourceItemFallback: (index) => `出典 ${index}`,
};

export function getBriefingSourcePreviewCopy(
  language?: string,
): BriefingSourcePreviewCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) return COPY_ZH;
  if (lang.startsWith("ja")) return COPY_JA;
  return COPY_EN;
}
