import type { TagSuggestion } from "../types";

export interface TopicMutedTagsCopy {
  label: string;
  hint: string;
  placeholder: string;
  inputAriaLabel: string;
  removeAriaLabel: (tag: string) => string;
  quickLabel: string;
  conflictMovedToMuted: (tag: string) => string;
  conflictMovedToSeed: (tag: string) => string;
  excludedCountNote: (count: number) => string;
  activeMutedBadge: (count: number) => string;
}

const DEFAULT_NOISE_ZH = ["周报汇总", "广告", "招聘", "赞助"] as const;
const DEFAULT_NOISE_JA = ["週刊まとめ", "広告", "採用", "スポンサー"] as const;
const DEFAULT_NOISE_EN = [
  "sponsored",
  "hiring",
  "weekly-digest",
  "promotion",
] as const;

const NOISE_KEYWORDS = [
  "sponsor",
  "ad",
  "promo",
  "job",
  "hiring",
  "career",
  "digest",
  "weekly",
  "roundup",
  "newsletter",
  "event",
  "webinar",
  "广告",
  "赞助",
  "招聘",
  "周报",
  "活动",
  "推广",
  "広告",
  "スポンサー",
  "採用",
  "求人",
  "週刊",
  "まとめ",
  "イベント",
  "プロモーション",
];

type TopicMutedLocale = "zh" | "ja" | "en";

function resolveTopicMutedLocale(lang: string): TopicMutedLocale {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

export function normalizeTopicTagToken(raw: string): string {
  return raw.trim().replace(/^#+/, "").trim().toLowerCase();
}

export function normalizeMutedTagsList(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const norm = normalizeTopicTagToken(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function getTopicMutedTagsCopy(lang: string): TopicMutedTagsCopy {
  const locale = resolveTopicMutedLocale(lang);
  if (locale === "zh") {
    return {
      label: "排除标签",
      hint: "包含以下任意标签的文章将不会出现在本主题中。",
      placeholder: "输入排除标签后按回车或逗号添加…",
      inputAriaLabel: "添加排除标签",
      removeAriaLabel: (tag) => `移除排除标签 #${tag}`,
      quickLabel: "快捷屏蔽建议",
      conflictMovedToMuted: (tag) =>
        `已将 #${tag} 从关注标签移至排除标签，避免规则冲突。`,
      conflictMovedToSeed: (tag) =>
        `已将 #${tag} 从排除标签移至关注标签，避免规则冲突。`,
      excludedCountNote: (count) => `已排除 ${count} 篇`,
      activeMutedBadge: (count) => `已启用 ${count} 个排除标签`,
    };
  }
  if (locale === "ja") {
    return {
      label: "除外タグ",
      hint: "以下のタグを含む記事はこのトピックに表示されません。",
      placeholder: "除外するタグを入力して Enter またはカンマで追加…",
      inputAriaLabel: "除外タグを追加",
      removeAriaLabel: (tag) => `除外タグ #${tag} を削除`,
      quickLabel: "クイック除外の候補",
      conflictMovedToMuted: (tag) =>
        `ルール競合を避けるため、#${tag} を注目タグから除外タグへ移動しました。`,
      conflictMovedToSeed: (tag) =>
        `ルール競合を避けるため、#${tag} を除外タグから注目タグへ移動しました。`,
      excludedCountNote: (count) => `${count} 件を除外`,
      activeMutedBadge: (count) => `${count} 件の除外タグが有効`,
    };
  }
  return {
    label: "Excluded tags",
    hint: "Articles with any of these tags will not appear in this topic.",
    placeholder: "Type a tag to exclude and press Enter or comma…",
    inputAriaLabel: "Add excluded tag",
    removeAriaLabel: (tag) => `Remove excluded tag #${tag}`,
    quickLabel: "Quick mute suggestions",
    conflictMovedToMuted: (tag) =>
      `Moved #${tag} from seed tags to excluded tags to avoid a conflict.`,
    conflictMovedToSeed: (tag) =>
      `Moved #${tag} from excluded tags to seed tags to avoid a conflict.`,
    excludedCountNote: (count) => `${count} excluded`,
    activeMutedBadge: (count) =>
      count === 1 ? "1 excluded tag active" : `${count} excluded tags active`,
  };
}

export interface MutedTagSuggestion {
  tagNorm: string;
  tagDisplay: string;
}

/**
 * Pick 2–4 quick mute suggestion chips from workspace noise tags first,
 * falling back to curated bilingual noise candidates. Tags already present
 * in `mutedTags` or `seedTags` are omitted.
 */
export function pickMutedTagSuggestions(
  workspaceTags: readonly TagSuggestion[],
  seedTags: readonly string[],
  mutedTags: readonly string[],
  lang: string,
  limit = 4,
): MutedTagSuggestion[] {
  const excluded = new Set<string>([
    ...seedTags.map((s) => s.toLowerCase()),
    ...mutedTags.map((m) => m.toLowerCase()),
  ]);

  const out: MutedTagSuggestion[] = [];
  const pushUnique = (norm: string, display: string) => {
    const key = norm.toLowerCase();
    if (!key || excluded.has(key)) return;
    excluded.add(key);
    out.push({ tagNorm: key, tagDisplay: display });
  };

  // Prefer workspace tags that match common noise keywords.
  for (const row of workspaceTags) {
    if (out.length >= limit) break;
    const hay = `${row.tagNorm} ${row.tagDisplay}`.toLowerCase();
    if (NOISE_KEYWORDS.some((kw) => hay.includes(kw))) {
      pushUnique(row.tagNorm, row.tagDisplay);
    }
  }

  // Fill remaining slots with curated defaults.
  const locale = resolveTopicMutedLocale(lang);
  const defaults =
    locale === "zh"
      ? DEFAULT_NOISE_ZH
      : locale === "ja"
        ? DEFAULT_NOISE_JA
        : DEFAULT_NOISE_EN;
  for (const label of defaults) {
    if (out.length >= limit) break;
    pushUnique(normalizeTopicTagToken(label), label);
  }

  return out;
}
