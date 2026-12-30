export interface SelectionLookupCopy {
  toolbarTranslate: string;
  toolbarExplain: string;
  dialogLabel: string;
  modeTabsLabel: string;
  tabTranslate: string;
  tabExplain: string;
  targetLangLabel: string;
  regenerate: string;
  close: string;
  copy: string;
  copied: string;
  saveAsNote: string;
  savingNote: string;
  savedAsNote: string;
  continueInChat: string;
  retry: string;
  loadingTranslate: string;
  loadingExplain: string;
  truncatedNotice: (maxChars: number, originalLength: number) => string;
  errorFallback: string;
  notePrefixTranslate: string;
  notePrefixExplain: string;
}

const COPY_ZH: SelectionLookupCopy = {
  toolbarTranslate: "翻译",
  toolbarExplain: "结合语境解释",
  dialogLabel: "划词翻译与语境解释",
  modeTabsLabel: "查询模式",
  tabTranslate: "翻译",
  tabExplain: "结合语境解释",
  targetLangLabel: "目标语言",
  regenerate: "重新生成",
  close: "关闭",
  copy: "复制",
  copied: "已复制",
  saveAsNote: "存为笔记",
  savingNote: "保存中…",
  savedAsNote: "已存为高亮笔记",
  continueInChat: "在 AI 对话中继续",
  retry: "重试",
  loadingTranslate: "正在翻译选区…",
  loadingExplain: "正在结合文章语境解析…",
  truncatedNotice: (maxChars, originalLength) =>
    `选区较长（共 ${originalLength} 字），已截取前 ${maxChars} 字进行解析。`,
  errorFallback: "请求失败，请检查 AI 设置后重试。",
  notePrefixTranslate: "[翻译]",
  notePrefixExplain: "[语境解释]",
};

const COPY_EN: SelectionLookupCopy = {
  toolbarTranslate: "Translate",
  toolbarExplain: "Explain in context",
  dialogLabel: "Selection translation and context explanation",
  modeTabsLabel: "Lookup mode",
  tabTranslate: "Translate",
  tabExplain: "Explain in context",
  targetLangLabel: "Target language",
  regenerate: "Regenerate",
  close: "Close",
  copy: "Copy",
  copied: "Copied",
  saveAsNote: "Save as note",
  savingNote: "Saving…",
  savedAsNote: "Saved to highlight note",
  continueInChat: "Continue in AI Chat",
  retry: "Retry",
  loadingTranslate: "Translating selection…",
  loadingExplain: "Explaining in article context…",
  truncatedNotice: (maxChars, originalLength) =>
    `Selection truncated to the first ${maxChars} of ${originalLength} characters.`,
  errorFallback: "Request failed. Check your AI configuration and try again.",
  notePrefixTranslate: "[Translation]",
  notePrefixExplain: "[Context]",
};

const COPY_JA: SelectionLookupCopy = {
  toolbarTranslate: "翻訳",
  toolbarExplain: "文脈で解説",
  dialogLabel: "選択テキストの翻訳と文脈解説",
  modeTabsLabel: "表示モード",
  tabTranslate: "翻訳",
  tabExplain: "文脈で解説",
  targetLangLabel: "翻訳先言語",
  regenerate: "再生成",
  close: "閉じる",
  copy: "コピー",
  copied: "コピーしました",
  saveAsNote: "ノートに保存",
  savingNote: "保存中…",
  savedAsNote: "ハイライトノートに保存しました",
  continueInChat: "AI チャットで続ける",
  retry: "再試行",
  loadingTranslate: "選択箇所を翻訳しています…",
  loadingExplain: "記事の文脈に沿って解説しています…",
  truncatedNotice: (maxChars, originalLength) =>
    `選択テキストが長いため（全 ${originalLength} 文字）、先頭 ${maxChars} 文字のみを対象にしています。`,
  errorFallback:
    "リクエストに失敗しました。AI 設定を確認して再試行してください。",
  notePrefixTranslate: "[翻訳]",
  notePrefixExplain: "[文脈解説]",
};

export function getSelectionLookupCopy(language?: string): SelectionLookupCopy {
  const norm = (language ?? "en").toLowerCase();
  if (norm.startsWith("zh")) return COPY_ZH;
  if (norm.startsWith("ja")) return COPY_JA;
  return COPY_EN;
}
