/** Dedicated i18n copy for reader & article list UX polish features.
 *  Kept separate from `src/i18n.ts` to maintain clean module isolation. */

export interface ReaderListPolishCopy {
  outline: {
    alwaysShow: string;
    alwaysShowTooltipOn: string;
    alwaysShowTooltipOff: string;
    hideOutline: string;
    showOutline: string;
    emptyHint: string;
    closeDrawer: string;
  };
  listFilter: {
    readingTimeGroup: string;
    clearFilter: string;
    moreWithFilter: (bucketLabel: string) => string;
  };
  listRefresh: {
    refresh: string;
    newArticlesAvailable: string;
    refreshing: string;
  };
  dedup: {
    doneShort: string;
  };
  readerMore: {
    copyArticleUrl: string;
    copyArticleUrlFailed: string;
  };
  lightbox: {
    loadingOriginal: string;
    originalLoaded: string;
  };
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, ReaderListPolishCopy> = {
  zh: {
    outline: {
      alwaysShow: "始终显示",
      alwaysShowTooltipOn: "已开启始终显示大纲（切换文章时保持展开）",
      alwaysShowTooltipOff: "开启后切换文章时大纲将自动保持显示",
      hideOutline: "隐藏大纲",
      showOutline: "显示大纲",
      emptyHint: "当前文章暂无目录",
      closeDrawer: "关闭大纲",
    },
    listFilter: {
      readingTimeGroup: "阅读时长",
      clearFilter: "清除",
      moreWithFilter: (bucketLabel) => `更多选项 · 已筛选：${bucketLabel}`,
    },
    listRefresh: {
      refresh: "刷新文章列表",
      newArticlesAvailable: "有新文章到达，点击刷新",
      refreshing: "正在刷新文章列表…",
    },
    dedup: {
      doneShort: "合并去重已完成",
    },
    readerMore: {
      copyArticleUrl: "复制文章地址",
      copyArticleUrlFailed: "复制文章地址失败",
    },
    lightbox: {
      loadingOriginal: "正在加载原图…",
      originalLoaded: "原图",
    },
  },
  en: {
    outline: {
      alwaysShow: "Always show",
      alwaysShowTooltipOn:
        "Always show outline is on (stays open across articles)",
      alwaysShowTooltipOff: "Keep the outline open when switching articles",
      hideOutline: "Hide outline",
      showOutline: "Show outline",
      emptyHint: "No headings in this article",
      closeDrawer: "Close outline",
    },
    listFilter: {
      readingTimeGroup: "Reading time",
      clearFilter: "Clear",
      moreWithFilter: (bucketLabel) => `More options · Filter: ${bucketLabel}`,
    },
    listRefresh: {
      refresh: "Refresh article list",
      newArticlesAvailable: "New articles available — click to refresh",
      refreshing: "Refreshing article list…",
    },
    dedup: {
      doneShort: "Merge & deduplicate complete",
    },
    readerMore: {
      copyArticleUrl: "Copy article URL",
      copyArticleUrlFailed: "Failed to copy article URL",
    },
    lightbox: {
      loadingOriginal: "Loading original…",
      originalLoaded: "Original",
    },
  },
  ja: {
    outline: {
      alwaysShow: "常に表示",
      alwaysShowTooltipOn: "目次を常に表示（記事を切り替えても維持）",
      alwaysShowTooltipOff: "記事を切り替えても目次を表示し続けます",
      hideOutline: "目次を隠す",
      showOutline: "目次を表示",
      emptyHint: "この記事には見出しがありません",
      closeDrawer: "目次を閉じる",
    },
    listFilter: {
      readingTimeGroup: "読了時間",
      clearFilter: "解除",
      moreWithFilter: (bucketLabel) =>
        `その他のオプション · 絞り込み：${bucketLabel}`,
    },
    listRefresh: {
      refresh: "記事一覧を更新",
      newArticlesAvailable: "新着記事があります（クリックして更新）",
      refreshing: "記事一覧を更新中…",
    },
    dedup: {
      doneShort: "重複整理が完了しました",
    },
    readerMore: {
      copyArticleUrl: "記事URLをコピー",
      copyArticleUrlFailed: "記事URLのコピーに失敗しました",
    },
    lightbox: {
      loadingOriginal: "原画像を読み込み中…",
      originalLoaded: "原画像",
    },
  },
};

export function getReaderListPolishCopy(
  language?: string,
): ReaderListPolishCopy {
  return DICT[resolveLang(language)];
}
