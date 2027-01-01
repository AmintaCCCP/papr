import type { TopicTimelineDay, TopicTimelineItem } from "../types";

export type TimelineStatusFilter = "all" | "unread" | "milestone";
export type TimelineRelevanceFilter = "all" | "high";
/** Either a concrete feedId, the aggregated `"other"` bucket, or `null` (all). */
export type TimelineSourceFilter = number | "other" | null;

export const HIGH_RELEVANCE_THRESHOLD = 0.8;
export const BULK_READ_CONFIRM_THRESHOLD = 15;
export const TOP_SOURCE_LIMIT = 4;

export interface TimelineFilterState {
  focusDate: string | null;
  statusFilter: TimelineStatusFilter;
  relevanceFilter: TimelineRelevanceFilter;
  selectedSource: TimelineSourceFilter;
}

export interface SourceDistributionSegment {
  /** Stable identifier: `feed-${feedId}` or `"other"`. */
  key: string;
  /** Concrete feed ID, or `null` for the aggregated "Other" bucket. */
  feedId: number | null;
  /** Source filter value to select when clicked. */
  filterValue: number | "other";
  /** Display label for concrete feeds; empty string for `isOther` (localized by UI). */
  feedTitle: string;
  isOther: boolean;
  /** Feed IDs covered by this segment (1 for top feeds, >=1 for Other). */
  feedIds: number[];
  count: number;
  /** Integer percentage normalized so all segments sum strictly to 100. */
  ratio: number;
  /** Zero-based palette slot index (0..3 for top feeds, 4 for other). */
  colorSlot: number;
}

export interface FilteredTimelineDay {
  date: string;
  items: TopicTimelineItem[];
  unreadCount: number;
}

export interface TimelineCounts {
  total: number;
  unread: number;
  milestone: number;
  highRelevance: number;
}

export interface TimelineFilterResult {
  days: FilteredTimelineDay[];
  counts: TimelineCounts;
  sourceSegments: SourceDistributionSegment[];
  visibleCount: number;
  visibleUnreadIds: number[];
}

export function hasActiveTimelineFilters(state: TimelineFilterState): boolean {
  return (
    state.focusDate !== null ||
    state.statusFilter !== "all" ||
    state.relevanceFilter !== "all" ||
    state.selectedSource !== null
  );
}

/** Normalize raw counts to integer percentages that sum strictly to 100
 *  using the largest-remainder (Hamilton) method. */
function normalizePercentages(counts: number[]): number[] {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (total <= 0) return counts.map(() => 0);

  const exact = counts.map((n) => (n / total) * 100);
  const floors = exact.map((v) => Math.floor(v));
  const remainder = 100 - floors.reduce((sum, n) => sum + n, 0);

  const order = exact
    .map((v, idx) => ({ idx, frac: v - floors[idx], count: counts[idx] }))
    .sort((a, b) => b.frac - a.frac || b.count - a.count || a.idx - b.idx);

  for (let i = 0; i < remainder && i < order.length; i++) {
    floors[order[i].idx] += 1;
  }
  return floors;
}

/** Aggregate source contribution distribution across the given timeline days:
 *  Top `maxTop` feeds plus an optional aggregated "Other" bucket, with integer
 *  percentages normalized to sum to 100%. */
export function buildSourceDistribution(
  days: readonly TopicTimelineDay[],
  maxTop: number = TOP_SOURCE_LIMIT,
): SourceDistributionSegment[] {
  const byFeed = new Map<
    number,
    { feedId: number; feedTitle: string; count: number }
  >();

  for (const day of days) {
    for (const item of day.items) {
      const { feedId, feedTitle } = item.article;
      const existing = byFeed.get(feedId);
      if (existing) {
        existing.count += 1;
      } else {
        byFeed.set(feedId, { feedId, feedTitle, count: 1 });
      }
    }
  }

  if (byFeed.size === 0) return [];

  const sorted = Array.from(byFeed.values()).sort(
    (a, b) =>
      b.count - a.count ||
      a.feedTitle.localeCompare(b.feedTitle) ||
      a.feedId - b.feedId,
  );

  const top = sorted.slice(0, maxTop);
  const rest = sorted.slice(maxTop);

  const rawSegments: Array<{
    key: string;
    feedId: number | null;
    filterValue: number | "other";
    feedTitle: string;
    isOther: boolean;
    feedIds: number[];
    count: number;
    colorSlot: number;
  }> = top.map((entry, idx) => ({
    key: `feed-${entry.feedId}`,
    feedId: entry.feedId,
    filterValue: entry.feedId,
    feedTitle: entry.feedTitle,
    isOther: false,
    feedIds: [entry.feedId],
    count: entry.count,
    colorSlot: idx,
  }));

  if (rest.length > 0) {
    rawSegments.push({
      key: "other",
      feedId: null,
      filterValue: "other",
      feedTitle: "",
      isOther: true,
      feedIds: rest.map((r) => r.feedId),
      count: rest.reduce((sum, r) => sum + r.count, 0),
      colorSlot: maxTop,
    });
  }

  const ratios = normalizePercentages(rawSegments.map((s) => s.count));
  return rawSegments.map((seg, idx) => ({
    ...seg,
    ratio: ratios[idx],
  }));
}

/** Apply date, status, high-relevance, and source filters to a topic timeline,
 *  automatically pruning empty date groups and extracting deduplicated unread IDs. */
export function filterTopicTimeline(
  days: readonly TopicTimelineDay[],
  state: TimelineFilterState,
): TimelineFilterResult {
  const counts: TimelineCounts = {
    total: 0,
    unread: 0,
    milestone: 0,
    highRelevance: 0,
  };

  for (const day of days) {
    for (const item of day.items) {
      counts.total += 1;
      if (!item.article.isRead) counts.unread += 1;
      if (item.milestone != null) counts.milestone += 1;
      if (item.matchScore >= HIGH_RELEVANCE_THRESHOLD) {
        counts.highRelevance += 1;
      }
    }
  }

  const sourceSegments = buildSourceDistribution(days);
  const otherFeedIdSet = new Set<number>(
    sourceSegments.find((seg) => seg.isOther)?.feedIds ?? [],
  );

  const filteredDays: FilteredTimelineDay[] = [];
  const visibleUnreadIdSet = new Set<number>();
  let visibleCount = 0;

  for (const day of days) {
    if (state.focusDate && day.date !== state.focusDate) continue;

    const matched: TopicTimelineItem[] = [];
    let dayUnread = 0;

    for (const item of day.items) {
      if (state.statusFilter === "unread" && item.article.isRead) continue;
      if (state.statusFilter === "milestone" && item.milestone == null) {
        continue;
      }
      if (
        state.relevanceFilter === "high" &&
        item.matchScore < HIGH_RELEVANCE_THRESHOLD
      ) {
        continue;
      }
      if (state.selectedSource !== null) {
        if (state.selectedSource === "other") {
          if (!otherFeedIdSet.has(item.article.feedId)) continue;
        } else if (item.article.feedId !== state.selectedSource) {
          continue;
        }
      }

      matched.push(item);
      if (!item.article.isRead) {
        dayUnread += 1;
        visibleUnreadIdSet.add(item.article.id);
      }
    }

    if (matched.length > 0) {
      filteredDays.push({
        date: day.date,
        items: matched,
        unreadCount: dayUnread,
      });
      visibleCount += matched.length;
    }
  }

  return {
    days: filteredDays,
    counts,
    sourceSegments,
    visibleCount,
    visibleUnreadIds: Array.from(visibleUnreadIdSet),
  };
}
