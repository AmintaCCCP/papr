export interface WikiQuoteMoveCopy {
  menuButtonAria: (quoteSnippet: string) => string;
  menuAriaLabel: string;
  groupMoveToDraft: string;
  groupMergeExisting: string;
  searchExistingPlaceholder: string;
  searchExistingAria: string;
  noMatchingPages: string;
  splitToNewDraft: string;
  removeFromPage: string;
  newDraftDefaultTitle: (sourceTitle: string) => string;
  movedToDraftMessage: (targetTitle: string) => string;
  mergedToExistingMessage: (targetTitle: string) => string;
  splitToNewDraftMessage: (targetTitle: string) => string;
  removedQuoteMessage: string;
  viewTargetPage: string;
  undo: string;
  emptyDraftNotice: string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, WikiQuoteMoveCopy> = {
  zh: {
    menuButtonAria: (snippet) => `调度引文：${snippet}`,
    menuAriaLabel: "引文调度操作",
    groupMoveToDraft: "移至本批草稿",
    groupMergeExisting: "并入已有知识库页",
    searchExistingPlaceholder: "搜索已有页面…",
    searchExistingAria: "搜索已有知识库页面",
    noMatchingPages: "无匹配的知识库页面",
    splitToNewDraft: "拆分为新草稿",
    removeFromPage: "移出本页",
    newDraftDefaultTitle: (sourceTitle) =>
      sourceTitle ? `${sourceTitle}（拆分）` : "拆分新草稿",
    movedToDraftMessage: (targetTitle) => `已将 1 条引文移至「${targetTitle}」`,
    mergedToExistingMessage: (targetTitle) =>
      `已将 1 条引文并入已有页「${targetTitle}」`,
    splitToNewDraftMessage: (targetTitle) =>
      `已将 1 条引文拆分为新草稿「${targetTitle}」`,
    removedQuoteMessage: "已将 1 条引文移出本页",
    viewTargetPage: "查看目标页",
    undo: "撤销",
    emptyDraftNotice: "本页已无保留引文，已自动标为弃用",
  },
  en: {
    menuButtonAria: (snippet) => `Quote actions: ${snippet}`,
    menuAriaLabel: "Quote routing actions",
    groupMoveToDraft: "Move to draft in batch",
    groupMergeExisting: "Merge into existing page",
    searchExistingPlaceholder: "Filter existing pages…",
    searchExistingAria: "Filter existing vault pages",
    noMatchingPages: "No matching vault pages",
    splitToNewDraft: "Split into new draft",
    removeFromPage: "Remove from page",
    newDraftDefaultTitle: (sourceTitle) =>
      sourceTitle ? `${sourceTitle} (Split)` : "Split Draft",
    movedToDraftMessage: (targetTitle) => `Moved 1 quote to “${targetTitle}”`,
    mergedToExistingMessage: (targetTitle) =>
      `Merged 1 quote into existing page “${targetTitle}”`,
    splitToNewDraftMessage: (targetTitle) =>
      `Split 1 quote into new draft “${targetTitle}”`,
    removedQuoteMessage: "Removed 1 quote from this page",
    viewTargetPage: "View target page",
    undo: "Undo",
    emptyDraftNotice:
      "No quotes remain on this page; automatically marked as discarded.",
  },
  ja: {
    menuButtonAria: (snippet) => `引用の操作：${snippet}`,
    menuAriaLabel: "引用の振り分けメニュー",
    groupMoveToDraft: "このバッチの別下書きへ移動",
    groupMergeExisting: "既存の知識ベースページへ統合",
    searchExistingPlaceholder: "既存ページを検索…",
    searchExistingAria: "既存の知識ベースページを検索",
    noMatchingPages: "一致するページがありません",
    splitToNewDraft: "新しい下書きに分割",
    removeFromPage: "このページから除外",
    newDraftDefaultTitle: (sourceTitle) =>
      sourceTitle ? `${sourceTitle}（分割）` : "分割した下書き",
    movedToDraftMessage: (targetTitle) =>
      `引用を 1 件「${targetTitle}」へ移動しました`,
    mergedToExistingMessage: (targetTitle) =>
      `引用を 1 件、既存ページ「${targetTitle}」へ統合しました`,
    splitToNewDraftMessage: (targetTitle) =>
      `引用を 1 件、新しい下書き「${targetTitle}」に分割しました`,
    removedQuoteMessage: "引用を 1 件このページから除外しました",
    viewTargetPage: "移動先を表示",
    undo: "元に戻す",
    emptyDraftNotice:
      "このページには引用が残っていないため、自動的に破棄扱いにしました",
  },
};

export function getWikiQuoteMoveCopy(language?: string): WikiQuoteMoveCopy {
  return DICT[resolveLang(language)];
}
