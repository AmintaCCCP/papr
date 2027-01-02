export interface ReaderFindCopy {
  toolbarButton: string;
  barAriaLabel: string;
  inputPlaceholder: string;
  inputAriaLabel: string;
  caseSensitiveLabel: string;
  prevMatch: string;
  nextMatch: string;
  closeFind: string;
  matchStatus: (current: number, total: number) => string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, ReaderFindCopy> = {
  zh: {
    toolbarButton: "在文中查找",
    barAriaLabel: "正文内查找",
    inputPlaceholder: "在文中查找…",
    inputAriaLabel: "在当前文章中查找关键词",
    caseSensitiveLabel: "区分大小写",
    prevMatch: "上一处匹配",
    nextMatch: "下一处匹配",
    closeFind: "关闭查找",
    matchStatus: (current, total) =>
      total === 0 ? "无匹配结果" : `第 ${current} 处，共 ${total} 处匹配`,
  },
  en: {
    toolbarButton: "Find in article",
    barAriaLabel: "Find in article",
    inputPlaceholder: "Find in article…",
    inputAriaLabel: "Search text in current article",
    caseSensitiveLabel: "Match case",
    prevMatch: "Previous match",
    nextMatch: "Next match",
    closeFind: "Close find bar",
    matchStatus: (current, total) =>
      total === 0 ? "No matches" : `Match ${current} of ${total}`,
  },
  ja: {
    toolbarButton: "記事内を検索",
    barAriaLabel: "記事内検索",
    inputPlaceholder: "記事内を検索…",
    inputAriaLabel: "現在の記事内のテキストを検索",
    caseSensitiveLabel: "大文字と小文字を区別",
    prevMatch: "前の候補",
    nextMatch: "次の候補",
    closeFind: "検索バーを閉じる",
    matchStatus: (current, total) =>
      total === 0 ? "一致なし" : `${total} 件中 ${current} 件目`,
  },
};

export function getReaderFindCopy(language?: string): ReaderFindCopy {
  return DICT[resolveLang(language)];
}
