export interface ReaderFootnoteCopy {
  footnoteTitle: (label: string) => string;
  footnotePreviewAria: (label: string) => string;
  jumpToEnd: string;
  close: string;
  returnToReading: string;
  dismissReturn: string;
  remainingMinutes: (minutes: number) => string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, ReaderFootnoteCopy> = {
  zh: {
    footnoteTitle: (label) => `脚注 ${label}`,
    footnotePreviewAria: (label) => `脚注 ${label} 预览`,
    jumpToEnd: "跳至文末",
    close: "关闭脚注",
    returnToReading: "返回原处",
    dismissReturn: "关闭返回提示",
    remainingMinutes: (minutes) =>
      minutes <= 0 ? "即将读完" : `剩余约 ${minutes} 分钟`,
  },
  en: {
    footnoteTitle: (label) => `Footnote ${label}`,
    footnotePreviewAria: (label) => `Footnote ${label} preview`,
    jumpToEnd: "Jump to footnote",
    close: "Close footnote",
    returnToReading: "Back to reading",
    dismissReturn: "Dismiss return prompt",
    remainingMinutes: (minutes) =>
      minutes <= 0 ? "Almost done" : `~${minutes} min left`,
  },
  ja: {
    footnoteTitle: (label) => `脚注 ${label}`,
    footnotePreviewAria: (label) => `脚注 ${label} プレビュー`,
    jumpToEnd: "文末へ移動",
    close: "脚注を閉じる",
    returnToReading: "元の位置へ戻る",
    dismissReturn: "戻るバーを閉じる",
    remainingMinutes: (minutes) =>
      minutes <= 0 ? "もうすぐ読了" : `残り約 ${minutes} 分`,
  },
};

export function getReaderFootnoteCopy(language?: string): ReaderFootnoteCopy {
  return DICT[resolveLang(language)];
}
