import { invoke } from "@tauri-apps/api/core";

export type AutoTagMode = "off" | "rules_only" | "local_embedding" | "hybrid";

export type AutoTagSourceScope = "existing_only" | "existing_and_builtin";

export type TagMatchLayer = "l1_rules" | "l2_embedding";

export type TagConflictKind = "exact_name" | "alias_match" | "builtin_synonym";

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

export interface ManagedTagItem {
  id: number;
  name: string;
  color: string;
  position: number;
  articleCount: number;
  aliases: string[];
}

export interface TagConflict {
  kind: TagConflictKind;
  conflictingTagId: number;
  conflictingTagName: string;
  matchedTerm: string;
}

export interface TagDuplicateCluster {
  suggestedTargetId: number;
  suggestedTargetName: string;
  memberTagIds: number[];
  memberTagNames: string[];
  reason: string;
}

export interface ManagedTagsSnapshot {
  tags: ManagedTagItem[];
  duplicateClusters: TagDuplicateCluster[];
}

export interface MergeTagsResult {
  target: ManagedTagItem;
  mergedCount: number;
  migratedArticles: number;
  addedAliases: string[];
}

export const TAG_COLOR_KEYS = [
  "clay",
  "amber",
  "pine",
  "teal",
  "indigo",
  "violet",
  "rose",
  "slate",
] as const;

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

// Built-in synonym clusters used by the browser preview fallback to mirror
// Rust's canonical synonym conflict & duplicate cluster detection.
const PREVIEW_SYNONYM_CLUSTERS: string[][] = [
  ["ai", "人工智能", "llm", "大模型", "大语言模型", "机器学习", "深度学习"],
  ["web", "frontend", "front-end", "前端", "web前端", "前端开发"],
  ["engineering", "工程实践", "架构设计", "后端开发", "software engineering"],
  ["security", "网络安全", "信息安全", "cybersecurity", "infosec"],
  ["open source", "开源", "开源项目", "opensource"],
];

function normKey(raw: string): string {
  return raw.trim().replace(/^#/, "").trim().toLowerCase();
}

export function parseAliasesInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、;\n]+/)) {
    const cleaned = part.trim().replace(/^#/, "").trim();
    const key = normKey(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function previewClusterFor(term: string): number {
  const key = normKey(term);
  return PREVIEW_SYNONYM_CLUSTERS.findIndex((cluster) => cluster.includes(key));
}

function computePreviewClusters(tags: ManagedTagItem[]): TagDuplicateCluster[] {
  const clusters: TagDuplicateCluster[] = [];
  const used = new Set<number>();

  for (let i = 0; i < tags.length; i += 1) {
    if (used.has(tags[i].id)) continue;
    const members: ManagedTagItem[] = [tags[i]];
    const termsI = new Set(
      [tags[i].name, ...tags[i].aliases].map(normKey).filter(Boolean),
    );
    const synI = new Set(
      Array.from(termsI)
        .map(previewClusterFor)
        .filter((idx) => idx >= 0),
    );
    let reason = "synonym_cluster";

    for (let j = i + 1; j < tags.length; j += 1) {
      if (used.has(tags[j].id)) continue;
      const termsJ = new Set(
        [tags[j].name, ...tags[j].aliases].map(normKey).filter(Boolean),
      );
      const aliasOverlap = Array.from(termsJ).some((t) => termsI.has(t));
      const synOverlap = Array.from(termsJ).some((t) =>
        synI.has(previewClusterFor(t)),
      );
      if (aliasOverlap || synOverlap) {
        if (aliasOverlap) reason = "alias_overlap";
        members.push(tags[j]);
        used.add(tags[j].id);
      }
    }

    if (members.length >= 2) {
      used.add(tags[i].id);
      const target = [...members].sort(
        (a, b) => b.articleCount - a.articleCount || a.position - b.position,
      )[0];
      clusters.push({
        suggestedTargetId: target.id,
        suggestedTargetName: target.name,
        memberTagIds: members.map((m) => m.id),
        memberTagNames: members.map((m) => m.name),
        reason,
      });
    }
  }
  return clusters;
}

// In-memory browser preview fallback so the settings & tag manager UI remains
// fully interactive when running `pnpm dev` outside the Tauri desktop shell.
let previewSnapshot: AutoTagSettingsSnapshot = {
  settings: { ...DEFAULT_AUTO_TAG_SETTINGS },
  untaggedCount: 42,
  embeddingEngine: "builtin",
  embeddingReady: true,
  embeddingIndexedCount: 128,
  embeddingTotalEligible: 128,
};

let previewNextTagId = 10;
let previewTags: ManagedTagItem[] = [
  {
    id: 1,
    name: "AI",
    color: "indigo",
    position: 0,
    articleCount: 24,
    aliases: ["LLM", "大模型"],
  },
  {
    id: 2,
    name: "人工智能",
    color: "amber",
    position: 1,
    articleCount: 6,
    aliases: ["AI研究"],
  },
  {
    id: 3,
    name: "Web",
    color: "teal",
    position: 2,
    articleCount: 15,
    aliases: ["Frontend", "前端", "Web前端"],
  },
  {
    id: 4,
    name: "Engineering",
    color: "pine",
    position: 3,
    articleCount: 19,
    aliases: ["架构设计", "工程实践"],
  },
  {
    id: 5,
    name: "Security",
    color: "rose",
    position: 4,
    articleCount: 8,
    aliases: ["网络安全", "漏洞"],
  },
];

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
          existingTagId: 1,
          layer: "l1_rules",
          score: 0.94,
          reason: "lexicon_title:llm",
        },
        {
          tagName: "Engineering",
          existingTagId: 4,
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

export async function listManagedTags(): Promise<ManagedTagsSnapshot> {
  if (!isTauriRuntime()) {
    const cloned = previewTags.map((t) => ({ ...t, aliases: [...t.aliases] }));
    return {
      tags: cloned,
      duplicateClusters: computePreviewClusters(cloned),
    };
  }
  return invoke<ManagedTagsSnapshot>("list_managed_tags");
}

export async function checkTagConflicts(
  name: string,
  aliases: string[],
  excludeTagId?: number | null,
): Promise<TagConflict[]> {
  if (!isTauriRuntime()) {
    const nameKey = normKey(name);
    const terms = [name, ...aliases].map((t) => ({
      raw: t.trim(),
      key: normKey(t),
    }));
    const candidateClusters = new Set(
      terms.map((t) => previewClusterFor(t.key)).filter((idx) => idx >= 0),
    );
    const conflicts: TagConflict[] = [];
    for (const tag of previewTags) {
      if (excludeTagId != null && tag.id === excludeTagId) continue;
      const tagKey = normKey(tag.name);
      const tagAliasKeys = new Set(tag.aliases.map(normKey));
      if (nameKey && tagKey === nameKey) {
        conflicts.push({
          kind: "exact_name",
          conflictingTagId: tag.id,
          conflictingTagName: tag.name,
          matchedTerm: name.trim(),
        });
        continue;
      }
      const aliasHit = terms.find(
        (t) => t.key && (t.key === tagKey || tagAliasKeys.has(t.key)),
      );
      if (aliasHit) {
        conflicts.push({
          kind: "alias_match",
          conflictingTagId: tag.id,
          conflictingTagName: tag.name,
          matchedTerm: aliasHit.raw,
        });
        continue;
      }
      const tagClusters = new Set(
        [tag.name, ...tag.aliases]
          .map(previewClusterFor)
          .filter((idx) => idx >= 0),
      );
      const shared = Array.from(candidateClusters).find((c) =>
        tagClusters.has(c),
      );
      if (shared != null) {
        conflicts.push({
          kind: "builtin_synonym",
          conflictingTagId: tag.id,
          conflictingTagName: tag.name,
          matchedTerm: PREVIEW_SYNONYM_CLUSTERS[shared][0].toUpperCase(),
        });
      }
    }
    return conflicts;
  }
  return invoke<TagConflict[]>("check_tag_conflicts", {
    name,
    aliases,
    excludeTagId: excludeTagId ?? null,
  });
}

export async function createManagedTag(
  name: string,
  color: string | null,
  aliases: string[],
): Promise<ManagedTagItem> {
  if (!isTauriRuntime()) {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("emptyTagName");
    if (previewTags.some((t) => normKey(t.name) === normKey(trimmed))) {
      throw new Error("tagNameExists");
    }
    const item: ManagedTagItem = {
      id: previewNextTagId++,
      name: trimmed,
      color:
        color ?? TAG_COLOR_KEYS[previewTags.length % TAG_COLOR_KEYS.length],
      position: previewTags.length,
      articleCount: 0,
      aliases: aliases.filter((a) => normKey(a) !== normKey(trimmed)),
    };
    previewTags = [...previewTags, item];
    return { ...item, aliases: [...item.aliases] };
  }
  return invoke<ManagedTagItem>("create_managed_tag", {
    name,
    color,
    aliases,
  });
}

export async function updateManagedTag(
  id: number,
  name: string,
  color: string | null,
  aliases: string[],
): Promise<ManagedTagItem> {
  if (!isTauriRuntime()) {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("emptyTagName");
    if (
      previewTags.some(
        (t) => t.id !== id && normKey(t.name) === normKey(trimmed),
      )
    ) {
      throw new Error("tagNameExists");
    }
    let updated: ManagedTagItem | null = null;
    previewTags = previewTags.map((t) => {
      if (t.id !== id) return t;
      updated = {
        ...t,
        name: trimmed,
        color: color ?? t.color,
        aliases: aliases.filter((a) => normKey(a) !== normKey(trimmed)),
      };
      return updated;
    });
    if (!updated) throw new Error("tag not found");
    return { ...(updated as ManagedTagItem) };
  }
  return invoke<ManagedTagItem>("update_managed_tag", {
    id,
    name,
    color,
    aliases,
  });
}

export async function deleteManagedTag(id: number): Promise<void> {
  if (!isTauriRuntime()) {
    previewTags = previewTags.filter((t) => t.id !== id);
    return;
  }
  return invoke<void>("delete_managed_tag", { id });
}

export async function mergeManagedTags(
  targetId: number,
  sourceIds: number[],
): Promise<MergeTagsResult> {
  if (!isTauriRuntime()) {
    const target = previewTags.find((t) => t.id === targetId);
    if (!target) throw new Error("tag not found");
    const sources = previewTags.filter(
      (t) => t.id !== targetId && sourceIds.includes(t.id),
    );
    const existingKeys = new Set([target.name, ...target.aliases].map(normKey));
    const addedAliases: string[] = [];
    let migratedArticles = 0;
    for (const src of sources) {
      migratedArticles += src.articleCount;
      for (const term of [src.name, ...src.aliases]) {
        const key = normKey(term);
        if (key && !existingKeys.has(key)) {
          existingKeys.add(key);
          addedAliases.push(term);
        }
      }
    }
    const nextTarget: ManagedTagItem = {
      ...target,
      articleCount: target.articleCount + migratedArticles,
      aliases: [...target.aliases, ...addedAliases],
    };
    const srcIdSet = new Set(sources.map((s) => s.id));
    previewTags = previewTags
      .filter((t) => !srcIdSet.has(t.id))
      .map((t) => (t.id === targetId ? nextTarget : t));
    return {
      target: nextTarget,
      mergedCount: sources.length,
      migratedArticles,
      addedAliases,
    };
  }
  return invoke<MergeTagsResult>("merge_managed_tags", {
    targetId,
    sourceIds,
  });
}
