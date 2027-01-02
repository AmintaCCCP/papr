import { invoke } from "@tauri-apps/api/core";

export type AutoTagMode = "off" | "rules_only" | "local_embedding" | "hybrid";

export type AutoTagSourceScope = "existing_only" | "existing_and_builtin";

export type TagMatchLayer = "l1_rules" | "l2_embedding";

export interface AutoTagSettings {
  enabled: boolean;
  mode: AutoTagMode;
  sourceScope: AutoTagSourceScope;
  maxTagsPerArticle: number;
  similarityThreshold: number;
  autoOnIngest: boolean;
  llmFallbackEnabled: boolean;
  llmDailyLimit: number;
}

export interface AutoTagSettingsSnapshot {
  settings: AutoTagSettings;
  untaggedCount: number;
  embeddingEngine: string;
  embeddingReady: boolean;
  embeddingIndexedCount: number;
  embeddingTotalEligible: number;
}

export interface AutoTagCandidate {
  tagName: string;
  existingTagId: number | null;
  layer: TagMatchLayer;
  score: number;
  reason: string;
}

export interface AutoTagArticleResult {
  articleId: number;
  appliedTags: AutoTagCandidate[];
  existingTags: string[];
  skippedAlreadyTagged: boolean;
}

export interface AutoTagBackfillReport {
  processed: number;
  taggedArticles: number;
  addedTags: number;
  skipped: number;
  l1Hits: number;
  l2Hits: number;
  embeddingUsed: boolean;
}

export const DEFAULT_AUTO_TAG_SETTINGS: AutoTagSettings = {
  enabled: false,
  mode: "local_embedding",
  sourceScope: "existing_and_builtin",
  maxTagsPerArticle: 3,
  similarityThreshold: 0.78,
  autoOnIngest: true,
  llmFallbackEnabled: false,
  llmDailyLimit: 20,
};

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// In-memory browser preview fallback so the settings UI remains interactive
// when running `pnpm dev` outside the Tauri desktop shell.
let previewSnapshot: AutoTagSettingsSnapshot = {
  settings: { ...DEFAULT_AUTO_TAG_SETTINGS },
  untaggedCount: 42,
  embeddingEngine: "builtin",
  embeddingReady: true,
  embeddingIndexedCount: 128,
  embeddingTotalEligible: 128,
};

export async function getAutoTagSettings(): Promise<AutoTagSettingsSnapshot> {
  if (!isTauriRuntime()) {
    return {
      ...previewSnapshot,
      settings: { ...previewSnapshot.settings },
    };
  }
  return invoke<AutoTagSettingsSnapshot>("get_auto_tag_settings");
}

export async function saveAutoTagSettings(
  settings: AutoTagSettings,
): Promise<AutoTagSettingsSnapshot> {
  if (!isTauriRuntime()) {
    previewSnapshot = {
      ...previewSnapshot,
      settings: { ...settings },
    };
    return {
      ...previewSnapshot,
      settings: { ...previewSnapshot.settings },
    };
  }
  return invoke<AutoTagSettingsSnapshot>("save_auto_tag_settings", {
    settings,
  });
}

export async function runAutoTagBackfill(
  limit = 200,
): Promise<AutoTagBackfillReport> {
  if (!isTauriRuntime()) {
    const processed = Math.min(previewSnapshot.untaggedCount, limit);
    const taggedArticles = Math.max(0, Math.round(processed * 0.85));
    const l1Hits = Math.round(taggedArticles * 1.1);
    const embeddingUsed =
      previewSnapshot.embeddingReady &&
      previewSnapshot.settings.mode !== "rules_only" &&
      previewSnapshot.settings.mode !== "off";
    const l2Hits = embeddingUsed ? Math.round(taggedArticles * 0.7) : 0;
    const addedTags = l1Hits + l2Hits;
    previewSnapshot = {
      ...previewSnapshot,
      untaggedCount: Math.max(
        0,
        previewSnapshot.untaggedCount - taggedArticles,
      ),
    };
    return {
      processed,
      taggedArticles,
      addedTags,
      skipped: Math.max(0, processed - taggedArticles),
      l1Hits,
      l2Hits,
      embeddingUsed,
    };
  }
  return invoke<AutoTagBackfillReport>("run_auto_tag_backfill", { limit });
}

export async function previewArticleAutoTags(
  articleId: number,
  settingsOverride?: AutoTagSettings,
): Promise<AutoTagArticleResult> {
  if (!isTauriRuntime()) {
    return {
      articleId,
      appliedTags: [
        {
          tagName: "AI",
          existingTagId: null,
          layer: "l1_rules",
          score: 0.94,
          reason: "lexicon_title:llm",
        },
        {
          tagName: "Engineering",
          existingTagId: null,
          layer: "l2_embedding",
          score: 0.84,
          reason: "cosine:0.840",
        },
      ],
      existingTags: [],
      skippedAlreadyTagged: false,
    };
  }
  return invoke<AutoTagArticleResult>("preview_article_auto_tags", {
    articleId,
    settingsOverride: settingsOverride ?? null,
  });
}
