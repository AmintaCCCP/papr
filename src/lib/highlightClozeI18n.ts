export interface HighlightClozeCopy {
  toggleLabel: string;
  toggleTitle: string;
  hintBtn: string;
  hintAllShown: string;
  clozePrompt: string;
  blankAriaHidden: (index: number, total: number) => string;
  blankAriaHinted: (index: number, total: number, hint: string) => string;
  blankAriaPeeked: (index: number, total: number, answer: string) => string;
}

const COPY_ZH: HighlightClozeCopy = {
  toggleLabel: "挖空复习",
  toggleTitle: "翻面前自动遮罩关键词句以进行主动回忆",
  hintBtn: "提示首字",
  hintAllShown: "已提示全部空白",
  clozePrompt: "点击单个遮罩可偷看，按 H 提示首字，按 Space 揭晓全部",
  blankAriaHidden: (index, total) =>
    `第 ${index} / ${total} 处挖空，点击或按回车偷看答案`,
  blankAriaHinted: (index, total, hint) =>
    `第 ${index} / ${total} 处挖空，首字提示 ${hint}，点击或按回车偷看答案`,
  blankAriaPeeked: (index, total, answer) =>
    `第 ${index} / ${total} 处挖空已揭晓：${answer}`,
};

const COPY_EN: HighlightClozeCopy = {
  toggleLabel: "Cloze Recall",
  toggleTitle: "Mask key terms before flipping for active recall",
  hintBtn: "Hint",
  hintAllShown: "All blanks hinted",
  clozePrompt:
    "Click a blank to peek, press H for a first-character hint, or Space to reveal all",
  blankAriaHidden: (index, total) =>
    `Cloze blank ${index} of ${total}, press Enter or click to peek`,
  blankAriaHinted: (index, total, hint) =>
    `Cloze blank ${index} of ${total}, hint ${hint}, press Enter or click to peek`,
  blankAriaPeeked: (index, total, answer) =>
    `Cloze blank ${index} of ${total} revealed: ${answer}`,
};

const COPY_JA: HighlightClozeCopy = {
  toggleLabel: "穴埋め復習",
  toggleTitle: "解答前にキーワードを隠して能動的に想起します",
  hintBtn: "頭文字ヒント",
  hintAllShown: "すべてのヒントを表示済み",
  clozePrompt: "空欄をクリックして確認、H で頭文字ヒント、Space ですべて表示",
  blankAriaHidden: (index, total) =>
    `穴埋め ${index} / ${total}、クリックまたは Enter で確認`,
  blankAriaHinted: (index, total, hint) =>
    `穴埋め ${index} / ${total}、ヒント ${hint}、クリックまたは Enter で確認`,
  blankAriaPeeked: (index, total, answer) =>
    `穴埋め ${index} / ${total} 表示済み：${answer}`,
};

export function getHighlightClozeCopy(language?: string): HighlightClozeCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) return COPY_ZH;
  if (lang.startsWith("ja")) return COPY_JA;
  return COPY_EN;
}
