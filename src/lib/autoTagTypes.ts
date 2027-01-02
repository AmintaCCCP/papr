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
}

export interface AutoTagBackfillReport {
  processed: number;
  taggedArticles: number;
  addedTags: number;
  skipped: number;
  l1Hits: number;
  l2Hits: number;
  embeddingUsed: boolean;
  clearedTags?: number;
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
  const n = tags.length;
  if (n < 2) return [];

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // O(N) inverted indices for term/alias overlap and built-in synonym clusters.
  const termBuckets = new Map<string, number[]>();
  const synBuckets = new Map<number, number[]>();
  const aliasPairs = new Set<string>();

  for (let i = 0; i < n; i += 1) {
    const terms = new Set(
      [tags[i].name, ...tags[i].aliases].map(normKey).filter(Boolean),
    );
    for (const term of terms) {
      const bucket = termBuckets.get(term);
      if (bucket) {
        bucket.push(i);
      } else {
        termBuckets.set(term, [i]);
      }
      const synIdx = previewClusterFor(term);
      if (synIdx >= 0) {
        const sBucket = synBuckets.get(synIdx);
        if (sBucket) {
          sBucket.push(i);
        } else {
          synBuckets.set(synIdx, [i]);
        }
      }
    }
  }

  for (const indices of termBuckets.values()) {
    if (indices.length < 2) continue;
    const first = indices[0];
    for (let k = 1; k < indices.length; k += 1) {
      union(first, indices[k]);
      aliasPairs.add(
        `${Math.min(first, indices[k])}:${Math.max(first, indices[k])}`,
      );
    }
  }

  for (const indices of synBuckets.values()) {
    if (indices.length < 2) continue;
    const first = indices[0];
    for (let k = 1; k < indices.length; k += 1) {
      union(first, indices[k]);
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    const list = groups.get(root);
    if (list) {
      list.push(i);
    } else {
      groups.set(root, [i]);
    }
  }

  const clusters: TagDuplicateCluster[] = [];
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const members = indices.map((idx) => tags[idx]);
    const target = [...members].sort(
      (a, b) =>
        b.articleCount - a.articleCount ||
        a.position - b.position ||
        a.id - b.id,
    )[0];
    let hasAliasOverlap = false;
    for (let a = 0; a < indices.length && !hasAliasOverlap; a += 1) {
      for (let b = a + 1; b < indices.length; b += 1) {
        const key = `${Math.min(indices[a], indices[b])}:${Math.max(indices[a], indices[b])}`;
        if (aliasPairs.has(key)) {
          hasAliasOverlap = true;
          break;
        }
      }
    }
    clusters.push({
      suggestedTargetId: target.id,
      suggestedTargetName: target.name,
      memberTagIds: members.map((m) => m.id),
      memberTagNames: members.map((m) => m.name),
      reason: hasAliasOverlap ? "alias_overlap" : "synonym_cluster",
    });
  }
  return clusters;
}

function readPreviewTagScale(): number {
  if (typeof window === "undefined") return 0;
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("previewTagScale") ?? params.get("tagScale");
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.min(2000, Math.max(50, parsed));
  } catch {
    return 0;
  }
}

const PREVIEW_SEED_TAGS: ManagedTagItem[] = [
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

function buildLargePreviewTags(count: number): ManagedTagItem[] {
  const curatedDuplicates: Array<{
    name: string;
    color: string;
    articleCount: number;
    aliases: string[];
  }> = [
    {
      name: "AI",
      color: "indigo",
      articleCount: 142,
      aliases: ["LLM", "大模型", "Foundation Models"],
    },
    {
      name: "人工智能",
      color: "amber",
      articleCount: 28,
      aliases: ["AI研究", "生成式AI"],
    },
    {
      name: "Machine Learning",
      color: "violet",
      articleCount: 19,
      aliases: ["机器学习", "Deep Learning"],
    },
    {
      name: "Web",
      color: "teal",
      articleCount: 96,
      aliases: ["Frontend", "前端", "Web前端"],
    },
    {
      name: "前端开发",
      color: "pine",
      articleCount: 22,
      aliases: ["CSS", "Browser"],
    },
    {
      name: "Engineering",
      color: "pine",
      articleCount: 88,
      aliases: ["架构设计", "工程实践"],
    },
    {
      name: "Software Engineering",
      color: "slate",
      articleCount: 14,
      aliases: ["System Design"],
    },
    {
      name: "Security",
      color: "rose",
      articleCount: 64,
      aliases: ["网络安全", "漏洞", "AppSec"],
    },
    {
      name: "信息安全",
      color: "clay",
      articleCount: 11,
      aliases: ["Cybersecurity", "Zero Trust"],
    },
    {
      name: "Open Source",
      color: "teal",
      articleCount: 73,
      aliases: ["开源", "OSS"],
    },
    { name: "开源项目", color: "amber", articleCount: 17, aliases: ["FOSS"] },
    {
      name: "Kubernetes",
      color: "indigo",
      articleCount: 54,
      aliases: ["K8s", "Container Orchestration"],
    },
    {
      name: "K8s Cluster",
      color: "slate",
      articleCount: 9,
      aliases: ["K8s", "Helm"],
    },
    {
      name: "Rust",
      color: "clay",
      articleCount: 81,
      aliases: ["Rustlang", "Cargo"],
    },
    {
      name: "Rust Lang",
      color: "amber",
      articleCount: 12,
      aliases: ["Rustlang", "Tokio"],
    },
    {
      name: "SQLite",
      color: "pine",
      articleCount: 47,
      aliases: ["Embedded DB", "FTS5"],
    },
    {
      name: "SQLite Engine",
      color: "teal",
      articleCount: 5,
      aliases: ["Embedded DB"],
    },
    {
      name: "Design Systems",
      color: "violet",
      articleCount: 39,
      aliases: ["Design Tokens", "UI Kit"],
    },
    {
      name: "UI Tokens",
      color: "rose",
      articleCount: 4,
      aliases: ["Design Tokens"],
    },
    {
      name: "TypeScript",
      color: "indigo",
      articleCount: 67,
      aliases: ["TS", "Typed JS"],
    },
    { name: "TS Compiler", color: "slate", articleCount: 8, aliases: ["TS"] },
    {
      name: "PostgreSQL",
      color: "pine",
      articleCount: 51,
      aliases: ["Postgres", "PGVector"],
    },
    {
      name: "Postgres Ops",
      color: "teal",
      articleCount: 6,
      aliases: ["Postgres"],
    },
    {
      name: "WebAssembly",
      color: "violet",
      articleCount: 33,
      aliases: ["WASM", "WASI"],
    },
    {
      name: "WASM Runtime",
      color: "amber",
      articleCount: 3,
      aliases: ["WASM"],
    },
    {
      name: "Observability",
      color: "clay",
      articleCount: 29,
      aliases: ["OpenTelemetry", "OTel"],
    },
    {
      name: "Telemetry",
      color: "rose",
      articleCount: 2,
      aliases: ["OpenTelemetry"],
    },
  ];

  const domains = [
    "Systems",
    "Compilers",
    "Networking",
    "Storage",
    "Distributed",
    "Typography",
    "Accessibility",
    "Performance",
    "Cryptography",
    "Robotics",
    "Bioinformatics",
    "Climate",
    "Economics",
    "Hardware",
    "Graphics",
    "Audio",
    "LocalFirst",
    "Privacy",
    "Testing",
    "DevTools",
    "Algorithms",
    "Databases",
    "Cloud",
    "Edge",
    "Mobile",
    "Desktop",
    "Linux",
    "Kernel",
    "Reading",
    "Science",
  ];
  const facets = [
    "Notes",
    "Deep Dive",
    "Benchmarks",
    "Patterns",
    "Internals",
    "Tooling",
    "Standards",
    "RFCs",
    "Guides",
    "Research",
    "Release",
    "Architecture",
    "Workflow",
    "Practice",
    "Case Study",
    "Protocol",
    "Runtime",
    "Optimization",
    "Debugging",
    "Ecosystem",
    "Specs",
    "Security",
    "Infra",
    "Ops",
    "Migration",
    "Review",
    "Digest",
    "Essays",
    "Weekly",
    "Archive",
    "Drafts",
    "Playbook",
    "SDK",
    "CLI",
  ];

  const out: ManagedTagItem[] = [];
  let id = 1;
  for (const item of curatedDuplicates) {
    if (out.length >= count) break;
    out.push({
      id: id++,
      name: item.name,
      color: item.color,
      position: out.length,
      articleCount: item.articleCount,
      aliases: [...item.aliases],
    });
  }

  let idx = 0;
  while (out.length < count) {
    const domain = domains[idx % domains.length];
    const facet = facets[Math.floor(idx / domains.length) % facets.length];
    const round = Math.floor(idx / (domains.length * facets.length));
    const name =
      round === 0 ? `${domain} ${facet}` : `${domain} ${facet} ${round + 1}`;
    const isUnused = idx % 5 === 0;
    const hasAliases = idx % 3 === 0;
    const articleCount = isUnused ? 0 : ((idx * 17 + 3) % 45) + 1;
    const aliases = hasAliases
      ? [
          `${domain.toLowerCase()}-${facet.toLowerCase().replace(/\s+/g, "-")}`,
          ...(idx % 6 === 0 ? [`${domain} 专题`] : []),
        ]
      : [];
    out.push({
      id: id++,
      name,
      color: TAG_COLOR_KEYS[idx % TAG_COLOR_KEYS.length],
      position: out.length,
      articleCount,
      aliases,
    });
    idx += 1;
  }

  return out;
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

const initialPreviewScale = readPreviewTagScale();
let previewTags: ManagedTagItem[] =
  initialPreviewScale > 0
    ? buildLargePreviewTags(initialPreviewScale)
    : PREVIEW_SEED_TAGS.map((t) => ({ ...t, aliases: [...t.aliases] }));
let previewNextTagId = previewTags.length + 10;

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
      clearedTags: 0,
    };
  }
  return invoke<AutoTagBackfillReport>("run_auto_tag_backfill", { limit });
}

export async function retagExistingArticles(
  limit = 500,
  clearLegacyTags = false,
): Promise<AutoTagBackfillReport> {
  if (!isTauriRuntime()) {
    const processed = Math.min(
      Math.max(previewSnapshot.embeddingTotalEligible, 60),
      limit,
    );
    const clearedTags = clearLegacyTags
      ? Math.round(processed * 1.8)
      : Math.round(processed * 0.9);
    const taggedArticles = Math.max(0, Math.round(processed * 0.38));
    const embeddingUsed =
      previewSnapshot.embeddingReady &&
      previewSnapshot.settings.mode !== "rules_only" &&
      previewSnapshot.settings.mode !== "off";
    const l2Hits = embeddingUsed ? Math.round(taggedArticles * 1.2) : 0;
    const l1Hits = Math.round(taggedArticles * 0.35);
    const addedTags = l1Hits + l2Hits;
    previewSnapshot = {
      ...previewSnapshot,
      untaggedCount: Math.max(0, processed - taggedArticles),
    };
    return {
      processed,
      taggedArticles,
      addedTags,
      skipped: Math.max(0, processed - taggedArticles),
      l1Hits,
      l2Hits,
      embeddingUsed,
      clearedTags,
    };
  }
  return invoke<AutoTagBackfillReport>("retag_existing_articles", {
    limit,
    clearLegacyTags,
  });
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
    if (!updated) throw new Error("tagNotFound");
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
    if (!previewTags.some((t) => t.id === id)) {
      throw new Error("tagNotFound");
    }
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
    if (!target) throw new Error("tagNotFound");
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
