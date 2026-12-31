import type { ArticleSummary } from "../types";

export type DateGroupKey = "today" | "yesterday" | "thisWeek" | "earlier";

export type OlderThresholdDays = 1 | 3 | 7;

export const OLDER_THRESHOLD_DAYS: readonly OlderThresholdDays[] = [
  1, 3, 7,
] as const;

export const DATE_GROUP_HEADER_HEIGHT = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Parse an article's `publishedAt` timestamp (ISO-8601 or SQLite `YYYY-MM-DD HH:MM:SS`). */
export function parsePublishedMs(
  publishedAt: string | null | undefined,
): number | null {
  if (!publishedAt) return null;
  const trimmed = publishedAt.trim();
  if (!trimmed) return null;
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed) && !trimmed.includes("T")
      ? trimmed.replace(" ", "T")
      : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/** Classify an article's publish timestamp into a local-timezone date bucket.
 *  Missing or invalid timestamps fall back to `"earlier"`. */
export function classifyDateGroup(
  publishedAt: string | null | undefined,
  now: Date = new Date(),
): DateGroupKey {
  const ms = parsePublishedMs(publishedAt);
  if (ms == null) return "earlier";

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  if (ms >= startOfToday) return "today";

  const startOfYesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
  ).getTime();
  if (ms >= startOfYesterday) return "yesterday";

  // Local ISO-style week starting on Monday (Mon = 0 .. Sun = 6).
  const dayOffsetFromMonday = (now.getDay() + 6) % 7;
  const startOfWeek = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - dayOffsetFromMonday,
  ).getTime();
  if (ms >= startOfWeek) return "thisWeek";

  return "earlier";
}

export interface ArticleDateGroupHeaderRow {
  kind: "header";
  key: string;
  group: DateGroupKey;
  unreadCount: number;
  totalCount: number;
  firstArticleId: number;
}

export interface ArticleVirtualItemRow {
  kind: "article";
  key: string;
  group: DateGroupKey;
  article: ArticleSummary;
  articleIndex: number;
}

export type ArticleListVirtualRow =
  ArticleDateGroupHeaderRow | ArticleVirtualItemRow;

export interface GroupedArticleRows {
  rows: ArticleListVirtualRow[];
  articleIdToRowIndex: Map<number, number>;
}

/** Convert an ordered article list into a mixed virtual row model with date-group
 *  headers inserted at every contiguous group transition. */
export function buildArticleListRows(
  items: readonly ArticleSummary[],
  now: Date = new Date(),
): GroupedArticleRows {
  const rows: ArticleListVirtualRow[] = [];
  const articleIdToRowIndex = new Map<number, number>();
  let currentHeader: ArticleDateGroupHeaderRow | null = null;
  let sectionIdx = 0;

  for (let i = 0; i < items.length; i++) {
    const article = items[i];
    const group = classifyDateGroup(article.publishedAt, now);
    if (!currentHeader || currentHeader.group !== group) {
      currentHeader = {
        kind: "header",
        key: `group-${sectionIdx}-${group}`,
        group,
        unreadCount: 0,
        totalCount: 0,
        firstArticleId: article.id,
      };
      sectionIdx += 1;
      rows.push(currentHeader);
    }
    currentHeader.totalCount += 1;
    if (!article.isRead) {
      currentHeader.unreadCount += 1;
    }
    articleIdToRowIndex.set(article.id, rows.length);
    rows.push({
      kind: "article",
      key: `art-${article.id}`,
      group,
      article,
      articleIndex: i,
    });
  }

  return { rows, articleIdToRowIndex };
}

/** Find the date-group header corresponding to the row at `topRowIndex`. */
export function findStickyGroupHeader(
  rows: readonly ArticleListVirtualRow[],
  topRowIndex: number,
): ArticleDateGroupHeaderRow | null {
  if (rows.length === 0) return null;
  const clamped = Math.max(0, Math.min(topRowIndex, rows.length - 1));
  for (let i = clamped; i >= 0; i--) {
    const row = rows[i];
    if (row.kind === "header") return row;
  }
  return null;
}

export function getOlderCutoffMs(
  days: OlderThresholdDays,
  nowMs: number = Date.now(),
): number {
  return nowMs - days * MS_PER_DAY;
}

export function isUnreadOlderThan(
  article: Pick<ArticleSummary, "publishedAt" | "isRead">,
  cutoffMs: number,
): boolean {
  if (article.isRead) return false;
  const ms = parsePublishedMs(article.publishedAt);
  if (ms == null) return false;
  return ms < cutoffMs;
}

export interface OlderUnreadCounts {
  1: number;
  3: number;
  7: number;
  all: number;
  truncated: boolean;
}

export type FetchUnreadPage = (
  limit: number,
  offset: number,
) => Promise<ArticleSummary[]>;

export interface PaginationOptions {
  pageSize?: number;
  maxPages?: number;
  nowMs?: number;
  signal?: AbortSignal;
}

/** Paginate through unread articles in the current scope to preview counts for
 *  each age threshold (1d / 3d / 7d) and total unread count. */
export async function countOlderUnreadByThreshold(
  fetchPage: FetchUnreadPage,
  opts: PaginationOptions = {},
): Promise<OlderUnreadCounts> {
  const pageSize = opts.pageSize ?? 200;
  const maxPages = opts.maxPages ?? 15;
  const nowMs = opts.nowMs ?? Date.now();
  const cutoff1 = getOlderCutoffMs(1, nowMs);
  const cutoff3 = getOlderCutoffMs(3, nowMs);
  const cutoff7 = getOlderCutoffMs(7, nowMs);

  const seen = new Set<number>();
  const counts: OlderUnreadCounts = {
    1: 0,
    3: 0,
    7: 0,
    all: 0,
    truncated: false,
  };

  for (let page = 0; page < maxPages; page++) {
    if (opts.signal?.aborted) return counts;
    const rows = await fetchPage(pageSize, page * pageSize);
    if (opts.signal?.aborted) return counts;

    for (const a of rows) {
      if (a.isRead || seen.has(a.id)) continue;
      seen.add(a.id);
      counts.all += 1;
      const ms = parsePublishedMs(a.publishedAt);
      if (ms != null) {
        if (ms < cutoff1) counts[1] += 1;
        if (ms < cutoff3) counts[3] += 1;
        if (ms < cutoff7) counts[7] += 1;
      }
    }

    if (rows.length < pageSize) {
      return counts;
    }
  }

  counts.truncated = true;
  return counts;
}

/** Paginate through unread articles in the current scope and collect IDs whose
 *  `publishedAt` is strictly older than `days` days before `nowMs`. */
export async function collectOlderUnreadIds(
  fetchPage: FetchUnreadPage,
  days: OlderThresholdDays,
  opts: PaginationOptions = {},
): Promise<number[]> {
  const pageSize = opts.pageSize ?? 200;
  const maxPages = opts.maxPages ?? 25;
  const nowMs = opts.nowMs ?? Date.now();
  const cutoffMs = getOlderCutoffMs(days, nowMs);

  const seen = new Set<number>();
  const ids: number[] = [];

  for (let page = 0; page < maxPages; page++) {
    if (opts.signal?.aborted) return ids;
    const rows = await fetchPage(pageSize, page * pageSize);
    if (opts.signal?.aborted) return ids;

    for (const a of rows) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      if (isUnreadOlderThan(a, cutoffMs)) {
        ids.push(a.id);
      }
    }

    if (rows.length < pageSize) {
      break;
    }
  }

  return ids;
}
