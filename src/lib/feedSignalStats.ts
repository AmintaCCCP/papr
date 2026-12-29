import type { FeedHealthItem } from "../types";

export interface FeedSignalRow {
  feed: FeedHealthItem;
  recentReadCount: number;
  /** 0..1 reading ratio (recent window first, falling back to overall totals when recentArticleCount === 0). */
  readRate: number;
  /** Whether `readRate` was computed from the recent window or fell back to all-time totals. */
  rateSource: "recent" | "all_time";
  /** Read count used for ranking tie-breakers (recent when available, else total read). */
  effectiveReadCount: number;
  /** True when the feed already refreshes at most once per day (>= 1440 min). */
  isAlreadyDaily: boolean;
}

export interface FeedSignalRankings {
  highNoise: FeedSignalRow[];
  highValue: FeedSignalRow[];
}

export const DAILY_REFRESH_INTERVAL_MIN = 1440;
const HIGH_NOISE_MIN_RECENT = 3;
const HIGH_NOISE_MAX_READ_RATE = 0.2;
const HIGH_VALUE_MIN_TOTAL = 3;
const HIGH_VALUE_MIN_READ_RATE = 0.6;

export function computeFeedSignalRow(feed: FeedHealthItem): FeedSignalRow {
  const recentTotal = Math.max(0, feed.recentArticleCount);
  const recentUnread = Math.min(
    recentTotal,
    Math.max(0, feed.recentUnreadCount),
  );
  const recentReadCount = Math.max(0, recentTotal - recentUnread);

  let readRate = 0;
  let rateSource: "recent" | "all_time" = "recent";
  let effectiveReadCount = recentReadCount;
  if (recentTotal > 0) {
    readRate = recentReadCount / recentTotal;
  } else if (feed.totalArticles > 0) {
    const totalRead = Math.max(
      0,
      feed.totalArticles - Math.max(0, feed.unreadCount),
    );
    readRate = totalRead / feed.totalArticles;
    rateSource = "all_time";
    effectiveReadCount = totalRead;
  }

  const isAlreadyDaily =
    feed.refreshIntervalMin === DAILY_REFRESH_INTERVAL_MIN ||
    feed.effectiveIntervalMin >= DAILY_REFRESH_INTERVAL_MIN;

  return {
    feed,
    recentReadCount,
    readRate,
    rateSource,
    effectiveReadCount,
    isAlreadyDaily,
  };
}

/** Build the dual Feed Signal rankings ("High-Noise Low-Read" and "High-Value Deep-Read")
 *  from `FeedHealthItem[]`.
 *  `keepNoiseIds` optionally preserves feeds that the user paused during the current
 *  dialog session so their row updates in place to "Resume" instead of vanishing. */
export function buildFeedSignalRankings(
  items: FeedHealthItem[],
  limit = 8,
  keepNoiseIds?: ReadonlySet<number>,
): FeedSignalRankings {
  const rows = items.map(computeFeedSignalRow);

  const highNoise = rows
    .filter((row) => {
      const { feed, readRate } = row;
      const keptInSession = keepNoiseIds?.has(feed.id) ?? false;
      if (feed.isPaused && !keptInSession) return false;
      if (keptInSession) return true;
      const flaggedHighNoise = feed.categories.includes("high_noise");
      const lowReadVolume =
        feed.recentArticleCount >= HIGH_NOISE_MIN_RECENT &&
        readRate < HIGH_NOISE_MAX_READ_RATE;
      return flaggedHighNoise || lowReadVolume;
    })
    .sort((a, b) => {
      if (b.feed.recentUnreadCount !== a.feed.recentUnreadCount) {
        return b.feed.recentUnreadCount - a.feed.recentUnreadCount;
      }
      if (a.readRate !== b.readRate) {
        return a.readRate - b.readRate;
      }
      if (b.feed.recentArticleCount !== a.feed.recentArticleCount) {
        return b.feed.recentArticleCount - a.feed.recentArticleCount;
      }
      return a.feed.title.localeCompare(b.feed.title);
    })
    .slice(0, limit);

  const highValue = rows
    .filter((row) => {
      const { feed, readRate } = row;
      const hasEnoughVolume =
        feed.recentArticleCount > 0 ||
        feed.totalArticles >= HIGH_VALUE_MIN_TOTAL;
      return hasEnoughVolume && readRate >= HIGH_VALUE_MIN_READ_RATE;
    })
    .sort((a, b) => {
      if (b.readRate !== a.readRate) {
        return b.readRate - a.readRate;
      }
      if (b.effectiveReadCount !== a.effectiveReadCount) {
        return b.effectiveReadCount - a.effectiveReadCount;
      }
      return a.feed.title.localeCompare(b.feed.title);
    })
    .slice(0, limit);

  return { highNoise, highValue };
}
