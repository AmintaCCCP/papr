import * as api from "../api";
import type { AiBriefing, HighlightWithArticle, Tag, Topic } from "../types";

export type KnowledgeCategory =
  "all" | "article" | "highlight" | "topic" | "tag" | "briefing";

export const KNOWLEDGE_CATEGORIES: readonly KnowledgeCategory[] = [
  "all",
  "article",
  "highlight",
  "topic",
  "tag",
  "briefing",
] as const;

export type KnowledgeSourceKey = "highlights" | "topics" | "tags" | "briefings";

export interface KnowledgeCopy {
  filterGroupLabel: string;
  categories: Record<KnowledgeCategory, string>;
  groups: {
    highlight: string;
    topic: string;
    tag: string;
    briefing: string;
  };
  sources: Record<KnowledgeSourceKey, string>;
  partialErrorPrefix: string;
  retry: string;
  articleCount: (count: number) => string;
  unreadCount: (unread: number, total: number) => string;
}

const COPY_ZH: KnowledgeCopy = {
  filterGroupLabel: "按知识库分类筛选",
  categories: {
    all: "全部",
    article: "文章",
    highlight: "高亮",
    topic: "主题",
    tag: "标签",
    briefing: "简报",
  },
  groups: {
    highlight: "高亮与批注",
    topic: "主题",
    tag: "标签",
    briefing: "AI 简报",
  },
  sources: {
    highlights: "高亮批注",
    topics: "主题",
    tags: "标签",
    briefings: "AI 简报",
  },
  partialErrorPrefix: "部分知识源加载失败：",
  retry: "重试",
  articleCount: (count) => `${count} 篇`,
  unreadCount: (unread, total) =>
    unread > 0 ? `${unread} 未读 · ${total} 篇` : `${total} 篇`,
};

const COPY_JA: KnowledgeCopy = {
  filterGroupLabel: "ナレッジ種別で絞り込み",
  categories: {
    all: "すべて",
    article: "記事",
    highlight: "ハイライト",
    topic: "トピック",
    tag: "タグ",
    briefing: "ブリーフィング",
  },
  groups: {
    highlight: "ハイライトとメモ",
    topic: "トピック",
    tag: "タグ",
    briefing: "AI ブリーフィング",
  },
  sources: {
    highlights: "ハイライト",
    topics: "トピック",
    tags: "タグ",
    briefings: "AI ブリーフィング",
  },
  partialErrorPrefix: "一部の読み込みに失敗しました：",
  retry: "再試行",
  articleCount: (count) => `${count} 件`,
  unreadCount: (unread, total) =>
    unread > 0 ? `未読 ${unread} · 全 ${total} 件` : `${total} 件`,
};

const COPY_EN: KnowledgeCopy = {
  filterGroupLabel: "Filter by knowledge category",
  categories: {
    all: "All",
    article: "Articles",
    highlight: "Highlights",
    topic: "Topics",
    tag: "Tags",
    briefing: "Briefings",
  },
  groups: {
    highlight: "Highlights & Notes",
    topic: "Topics",
    tag: "Tags",
    briefing: "AI Briefings",
  },
  sources: {
    highlights: "Highlights",
    topics: "Topics",
    tags: "Tags",
    briefings: "AI Briefings",
  },
  partialErrorPrefix: "Failed to load: ",
  retry: "Retry",
  articleCount: (count) => `${count} ${count === 1 ? "article" : "articles"}`,
  unreadCount: (unread, total) =>
    unread > 0 ? `${unread} unread · ${total}` : `${total} articles`,
};

export function getKnowledgeCopy(language?: string): KnowledgeCopy {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return COPY_ZH;
  if (normalized.startsWith("ja")) return COPY_JA;
  return COPY_EN;
}

async function callOptionalList<T>(
  getter: () => (() => Promise<T[]>) | undefined,
): Promise<T[]> {
  let fn: (() => Promise<T[]>) | undefined;
  try {
    fn = getter();
  } catch {
    return [];
  }
  if (typeof fn !== "function") return [];
  const res = await fn();
  return Array.isArray(res) ? res : [];
}

export function safeListAllHighlights(): Promise<HighlightWithArticle[]> {
  return callOptionalList(() => api.listAllHighlights);
}

export function safeListTopics(): Promise<Topic[]> {
  return callOptionalList(() => api.listTopics);
}

export function safeListTags(): Promise<Tag[]> {
  return callOptionalList(() => api.listTags);
}

export function safeAiListBriefings(): Promise<AiBriefing[]> {
  return callOptionalList(() => api.aiListBriefings);
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function formatHighlightLabel(hl: HighlightWithArticle): string {
  const note = hl.note.trim();
  const quote = hl.quote.trim();
  if (note && quote) {
    return truncateText(`${note} — “${quote}”`, 96);
  }
  return truncateText(note || quote || hl.articleTitle, 96);
}

export function filterHighlights(
  list: readonly HighlightWithArticle[],
  queryLower: string,
  limit: number,
): HighlightWithArticle[] {
  const matched = queryLower
    ? list.filter(
        (hl) =>
          hl.quote.toLowerCase().includes(queryLower) ||
          hl.note.toLowerCase().includes(queryLower) ||
          hl.articleTitle.toLowerCase().includes(queryLower) ||
          hl.feedTitle.toLowerCase().includes(queryLower),
      )
    : list;
  return matched.slice(0, limit);
}

export function filterTopics(
  list: readonly Topic[],
  queryLower: string,
  limit: number,
): Topic[] {
  const matched = queryLower
    ? list.filter(
        (topic) =>
          topic.name.toLowerCase().includes(queryLower) ||
          topic.description.toLowerCase().includes(queryLower) ||
          topic.seedTags.some((tag) => tag.toLowerCase().includes(queryLower)),
      )
    : list;
  return matched.slice(0, limit);
}

export function filterTags(
  list: readonly Tag[],
  queryLower: string,
  limit: number,
): Tag[] {
  const matched = queryLower
    ? list.filter((tag) => tag.name.toLowerCase().includes(queryLower))
    : list;
  return matched.slice(0, limit);
}

export function filterBriefingsForPalette(
  list: readonly AiBriefing[],
  queryLower: string,
  limit: number,
): AiBriefing[] {
  const matched = queryLower
    ? list.filter(
        (b) =>
          b.title.toLowerCase().includes(queryLower) ||
          b.scopeLabel.toLowerCase().includes(queryLower) ||
          b.content.toLowerCase().includes(queryLower),
      )
    : list;
  return matched.slice(0, limit);
}
