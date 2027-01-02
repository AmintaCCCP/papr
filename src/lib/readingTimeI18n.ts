import type { ReadingTimeBucket } from "./readingTimeFilter";

export interface ReadingTimeCopy {
  stripAriaLabel: string;
  buckets: Record<ReadingTimeBucket, string>;
  approxMinutes: (minutes: number) => string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, ReadingTimeCopy> = {
  zh: {
    stripAriaLabel: "按预估阅读时长筛选",
    buckets: {
      all: "全部",
      quick: "5分钟速读",
      medium: "5-15分钟",
      deep: "15分钟+深读",
    },
    approxMinutes: (minutes) => `约 ${Math.max(1, Math.round(minutes))} 分钟`,
  },
  en: {
    stripAriaLabel: "Filter by estimated reading time",
    buckets: {
      all: "All",
      quick: "≤5 min",
      medium: "5–15 min",
      deep: "15+ min",
    },
    approxMinutes: (minutes) => `~${Math.max(1, Math.round(minutes))} min`,
  },
  ja: {
    stripAriaLabel: "推定読了時間で絞り込み",
    buckets: {
      all: "すべて",
      quick: "5分速読",
      medium: "5〜15分",
      deep: "15分+熟読",
    },
    approxMinutes: (minutes) => `約 ${Math.max(1, Math.round(minutes))} 分`,
  },
};

export function getReadingTimeCopy(language?: string): ReadingTimeCopy {
  return DICT[resolveLang(language)];
}
