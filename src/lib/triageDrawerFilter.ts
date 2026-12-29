import type { ArticleSummary } from "../types";

export interface TriageDrawerFilterState {
  query: string;
  feedId: number | null;
  tag: string | null;
}

export const EMPTY_TRIAGE_FILTER: TriageDrawerFilterState = {
  query: "",
  feedId: null,
  tag: null,
};

export interface TriageFacetCount<K> {
  key: K;
  label: string;
  count: number;
}

export interface TriageDrawerFacets {
  feeds: TriageFacetCount<number>[];
  tags: TriageFacetCount<string>[];
}

export function hasActiveTriageFilter(
  filter: TriageDrawerFilterState,
): boolean {
  return (
    filter.query.trim().length > 0 ||
    filter.feedId !== null ||
    filter.tag !== null
  );
}

/**
 * Filter low-relevance triage rows by keyword (case-insensitive across title,
 * feed title, AI reason, and AI tags), feedId, and AI tag as an intersection.
 */
export function filterTriageRows(
  rows: ArticleSummary[],
  filter: TriageDrawerFilterState,
): ArticleSummary[] {
  const needle = filter.query.trim().toLowerCase();
  const hasNeedle = needle.length > 0;
  const hasFeed = filter.feedId !== null;
  const hasTag = filter.tag !== null;

  if (!hasNeedle && !hasFeed && !hasTag) {
    return rows;
  }

  return rows.filter((article) => {
    if (hasFeed && article.feedId !== filter.feedId) {
      return false;
    }
    const tags = article.triage?.aiTags ?? [];
    if (hasTag && !tags.includes(filter.tag as string)) {
      return false;
    }
    if (hasNeedle) {
      const haystack = [
        article.title,
        article.feedTitle,
        article.triage?.reason ?? "",
        ...tags,
      ]
        .join("\n")
        .toLowerCase();
      if (!haystack.includes(needle)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Compute feed and AI-tag facet counts sorted by descending frequency,
 * breaking ties alphabetically by label.
 */
export function computeTriageFacets(
  rows: ArticleSummary[],
): TriageDrawerFacets {
  const feedMap = new Map<number, { label: string; count: number }>();
  const tagMap = new Map<string, number>();

  for (const row of rows) {
    const existingFeed = feedMap.get(row.feedId);
    if (existingFeed) {
      existingFeed.count += 1;
    } else {
      feedMap.set(row.feedId, { label: row.feedTitle, count: 1 });
    }

    const tags = row.triage?.aiTags ?? [];
    for (const tag of tags) {
      const trimmed = tag.trim();
      if (!trimmed) continue;
      tagMap.set(trimmed, (tagMap.get(trimmed) ?? 0) + 1);
    }
  }

  const feeds: TriageFacetCount<number>[] = Array.from(feedMap.entries())
    .map(([key, value]) => ({ key, label: value.label, count: value.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const tags: TriageFacetCount<string>[] = Array.from(tagMap.entries())
    .map(([key, count]) => ({ key, label: key, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return { feeds, tags };
}

/**
 * Execute an async worker across items with bounded concurrency while
 * preserving input order in the settled result array.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[idx]);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  });

  await Promise.all(runners);
  return results;
}
