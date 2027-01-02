export type BriefingProfileId =
  "default" | "news_flash" | "tech_deep_dive" | "finance_brief";

export interface BriefingScheduleOverride {
  profile?: BriefingProfileId | null;
  focusInstruction?: string | null;
}

export interface BriefingQuotaConfig {
  maxFeaturedPerFeed: number;
  maxFeaturedPerFolder: number;
  maxTotalFeatured: number;
}

export interface HistorySearchConfig {
  enabled: boolean;
  maxHistoryDocs: number;
  maxHits: number;
  minScore: number;
  maxExcerptChars: number;
  maxTotalChars: number;
}

export interface SamplingConfig {
  coarseSnippetChars: number;
  featuredMaxChars: number;
  deepArticleMaxChars: number;
  headRatioPct: number;
  middleRatioPct: number;
  tailRatioPct: number;
}

export interface BriefingEngineConfig {
  defaultProfile: BriefingProfileId;
  defaultFocusInstruction?: string | null;
  folderProfiles: Record<string, BriefingProfileId>;
  feedProfiles: Record<string, BriefingProfileId>;
  scheduleOverrides: Record<string, BriefingScheduleOverride>;
  autoDetectProfile: boolean;
  quota: BriefingQuotaConfig;
  history: HistorySearchConfig;
  sampling: SamplingConfig;
}

export const MAX_FOCUS_INSTRUCTION_CHARS = 200;

export const BRIEFING_PROFILE_IDS: readonly BriefingProfileId[] = [
  "default",
  "news_flash",
  "tech_deep_dive",
  "finance_brief",
] as const;

export function normalizeProfileId(
  raw: string | null | undefined,
): BriefingProfileId {
  const normalized = (raw ?? "").trim().toLowerCase();
  switch (normalized) {
    case "news_flash":
    case "news-flash":
    case "newsflash":
    case "news":
    case "flash":
      return "news_flash";
    case "tech_deep_dive":
    case "tech-deep-dive":
    case "techdeepdive":
    case "tech":
    case "engineering":
      return "tech_deep_dive";
    case "finance_brief":
    case "finance-brief":
    case "financebrief":
    case "finance":
    case "markets":
      return "finance_brief";
    default:
      return "default";
  }
}

export function sanitizeFocusInstruction(
  raw: string | null | undefined,
): string {
  if (!raw) return "";
  let out = "";
  let prevSpace = true;
  let count = 0;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    const isCtrl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    if (isCtrl) {
      if ((ch === "\n" || ch === "\r" || ch === "\t") && !prevSpace) {
        if (count >= MAX_FOCUS_INSTRUCTION_CHARS) break;
        out += " ";
        prevSpace = true;
        count += 1;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (!prevSpace) {
        if (count >= MAX_FOCUS_INSTRUCTION_CHARS) break;
        out += " ";
        prevSpace = true;
        count += 1;
      }
      continue;
    }
    if (count >= MAX_FOCUS_INSTRUCTION_CHARS) break;
    out += ch;
    prevSpace = false;
    count += 1;
  }
  return out.trim();
}

export function countFocusChars(raw: string): number {
  return Array.from(raw).length;
}

export function defaultBriefingEngineConfig(): BriefingEngineConfig {
  return {
    defaultProfile: "default",
    defaultFocusInstruction: null,
    folderProfiles: {},
    feedProfiles: {},
    scheduleOverrides: {},
    autoDetectProfile: true,
    quota: {
      maxFeaturedPerFeed: 3,
      maxFeaturedPerFolder: 8,
      maxTotalFeatured: 24,
    },
    history: {
      enabled: true,
      maxHistoryDocs: 12,
      maxHits: 3,
      minScore: 1.2,
      maxExcerptChars: 360,
      maxTotalChars: 1200,
    },
    sampling: {
      coarseSnippetChars: 160,
      featuredMaxChars: 900,
      deepArticleMaxChars: 6000,
      headRatioPct: 45,
      middleRatioPct: 30,
      tailRatioPct: 25,
    },
  };
}

export function withUpdatedScheduleOverride(
  config: BriefingEngineConfig,
  scheduleId: number,
  profile: BriefingProfileId | null,
  focusInstruction: string,
): BriefingEngineConfig {
  const key = String(scheduleId);
  const cleanedFocus = sanitizeFocusInstruction(focusInstruction);
  const nextOverrides: Record<string, BriefingScheduleOverride> = {
    ...(config.scheduleOverrides ?? {}),
  };
  if (!profile && !cleanedFocus) {
    delete nextOverrides[key];
  } else {
    nextOverrides[key] = {
      profile: profile ?? null,
      focusInstruction: cleanedFocus || null,
    };
  }
  return {
    ...config,
    scheduleOverrides: nextOverrides,
  };
}
