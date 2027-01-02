import type { ArticleSummary } from "../types";

export type ReadingTimeBucket = "all" | "quick" | "medium" | "deep";

export const READING_TIME_BUCKETS: readonly ReadingTimeBucket[] = [
  "all",
  "quick",
  "medium",
  "deep",
];

/** Returns true when an article should display an estimated text reading time.
 *  Podcast items show audio duration instead, and articles with missing or
 *  non-positive estimates are omitted quietly. */
export function shouldShowArticleReadingTime(
  article: Pick<
    ArticleSummary,
    "sourceType" | "durationSecs" | "readingTimeMins"
  >,
): boolean {
  if (article.sourceType === "podcast") return false;
  if (article.durationSecs != null && article.durationSecs > 0) return false;
  return (
    typeof article.readingTimeMins === "number" &&
    Number.isFinite(article.readingTimeMins) &&
    article.readingTimeMins >= 1
  );
}

/** Check whether an article belongs to the given reading-time filter bucket.
 *  - `all`: matches every article
 *  - `quick`: `<= 5` minutes
 *  - `medium`: `6..=15` minutes
 *  - `deep`: `> 15` minutes */
export function matchesReadingTimeBucket(
  article: Pick<
    ArticleSummary,
    "sourceType" | "durationSecs" | "readingTimeMins"
  >,
  bucket: ReadingTimeBucket,
): boolean {
  if (bucket === "all") return true;
  if (!shouldShowArticleReadingTime(article)) return false;
  const mins = article.readingTimeMins as number;
  switch (bucket) {
    case "quick":
      return mins <= 5;
    case "medium":
      return mins >= 6 && mins <= 15;
    case "deep":
      return mins > 15;
  }
}

/** Pure in-memory filter for the article list toolbar reading-time strip. */
export function filterArticlesByReadingTime<
  T extends Pick<
    ArticleSummary,
    "sourceType" | "durationSecs" | "readingTimeMins"
  >,
>(articles: readonly T[], bucket: ReadingTimeBucket): T[] {
  if (bucket === "all") return articles.slice();
  return articles.filter((article) =>
    matchesReadingTimeBucket(article, bucket),
  );
}

export interface ReadingTimeBucketCounts {
  all: number;
  quick: number;
  medium: number;
  deep: number;
}

/** Count loaded articles per reading-time bucket in a single pass. */
export function countReadingTimeBuckets(
  articles: readonly Pick<
    ArticleSummary,
    "sourceType" | "durationSecs" | "readingTimeMins"
  >[],
): ReadingTimeBucketCounts {
  const counts: ReadingTimeBucketCounts = {
    all: articles.length,
    quick: 0,
    medium: 0,
    deep: 0,
  };
  for (const article of articles) {
    if (!shouldShowArticleReadingTime(article)) continue;
    const mins = article.readingTimeMins as number;
    if (mins <= 5) counts.quick += 1;
    else if (mins <= 15) counts.medium += 1;
    else counts.deep += 1;
  }
  return counts;
}
