export interface TranslationControlCopy {
  statusGroupAria: string;
  translating: (done: number, total: number) => string;
  stopping: string;
  cancel: string;
  cancelAria: string;
  paused: (done: number, total: number) => string;
  resume: (remaining: number) => string;
  resumeAria: (remaining: number) => string;
  retranslate: string;
  retranslateBilingual: string;
  retranslateAria: string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, TranslationControlCopy> = {
  zh: {
    statusGroupAria: "翻译进度与控制",
    translating: (done, total) =>
      total > 0 ? `翻译中 ${done}/${total}` : "翻译中…",
    stopping: "正在停止…",
    cancel: "取消",
    cancelAria: "取消翻译",
    paused: (done, total) => (total > 0 ? `已暂停 ${done}/${total}` : "已暂停"),
    resume: (remaining) =>
      remaining > 0 ? `续译（余 ${remaining} 段）` : "续译",
    resumeAria: (remaining) =>
      remaining > 0 ? `继续翻译剩余 ${remaining} 段` : "继续翻译",
    retranslate: "重译",
    retranslateBilingual: "重新双语翻译",
    retranslateAria: "重新翻译全文",
  },
  en: {
    statusGroupAria: "Translation progress and controls",
    translating: (done, total) =>
      total > 0 ? `Translating ${done}/${total}` : "Translating…",
    stopping: "Stopping…",
    cancel: "Cancel",
    cancelAria: "Cancel translation",
    paused: (done, total) => (total > 0 ? `Paused ${done}/${total}` : "Paused"),
    resume: (remaining) =>
      remaining > 0 ? `Resume (${remaining} left)` : "Resume",
    resumeAria: (remaining) =>
      remaining > 0
        ? `Resume translation (${remaining} remaining)`
        : "Resume translation",
    retranslate: "Retranslate",
    retranslateBilingual: "Retranslate bilingual",
    retranslateAria: "Retranslate full article",
  },
  ja: {
    statusGroupAria: "翻訳の進捗と操作",
    translating: (done, total) =>
      total > 0 ? `翻訳中 ${done}/${total}` : "翻訳中…",
    stopping: "停止中…",
    cancel: "キャンセル",
    cancelAria: "翻訳をキャンセル",
    paused: (done, total) =>
      total > 0 ? `一時停止 ${done}/${total}` : "一時停止",
    resume: (remaining) =>
      remaining > 0 ? `続きを翻訳（残り ${remaining} 件）` : "続きを翻訳",
    resumeAria: (remaining) =>
      remaining > 0 ? `残り ${remaining} 件の翻訳を再開` : "翻訳を再開",
    retranslate: "再翻訳",
    retranslateBilingual: "対訳を再翻訳",
    retranslateAria: "全文を再翻訳",
  },
};

export function getTranslationControlCopy(
  language?: string,
): TranslationControlCopy {
  return DICT[resolveLang(language)];
}
