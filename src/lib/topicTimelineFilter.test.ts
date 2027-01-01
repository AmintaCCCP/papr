import { describe, expect, it } from "vitest";
import type {
  ArticleSummary,
  TopicTimelineDay,
  TopicTimelineItem,
} from "../types";
import {
  buildSourceDistribution,
  filterTopicTimeline,
  HIGH_RELEVANCE_THRESHOLD,
  hasActiveTimelineFilters,
  type TimelineFilterState,
} from "./topicTimelineFilter";

function makeArticle(
  id: number,
  overrides: Partial<ArticleSummary> = {},
): ArticleSummary {
  return {
    id,
    feedId: 1,
    feedTitle: "Hacker News",
    sourceType: "rss",
    title: `Article ${id}`,
    author: null,
    snippet: null,
    imageUrl: null,
    url: null,
    publishedAt: "2026-12-31T00:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
    triage: null,
    ...overrides,
  };
}

function makeItem(
  id: number,
  opts: {
    feedId?: number;
    feedTitle?: string;
    isRead?: boolean;
    matchScore?: number;
    milestoneNote?: string | null;
  } = {},
): TopicTimelineItem {
  return {
    article: makeArticle(id, {
      feedId: opts.feedId ?? 1,
      feedTitle: opts.feedTitle ?? "Hacker News",
      isRead: opts.isRead ?? false,
    }),
    matchScore: opts.matchScore ?? 0.9,
    matchSource: "both",
    matchedTag: "LLM",
    milestone:
      opts.milestoneNote !== undefined && opts.milestoneNote !== null
        ? {
            id: id * 10,
            topicId: 1,
            articleId: id,
            note: opts.milestoneNote,
            pinnedAt: "2026-12-31T01:00:00Z",
          }
        : null,
  };
}

const DEFAULT_STATE: TimelineFilterState = {
  focusDate: null,
  statusFilter: "all",
  relevanceFilter: "all",
  selectedSource: null,
};

describe("topicTimelineFilter", () => {
  const sampleDays: TopicTimelineDay[] = [
    {
      date: "2026-12-31",
      items: [
        makeItem(1, {
          feedId: 1,
          feedTitle: "Hacker News",
          isRead: false,
          matchScore: 0.96,
          milestoneNote: "Key milestone",
        }),
        makeItem(2, {
          feedId: 1,
          feedTitle: "Hacker News",
          isRead: true,
          matchScore: 0.8,
        }),
        makeItem(3, {
          feedId: 2,
          feedTitle: "Sspai",
          isRead: false,
          matchScore: 0.799,
        }),
      ],
    },
    {
      date: "2026-12-30",
      items: [
        makeItem(4, {
          feedId: 3,
          feedTitle: "The Verge",
          isRead: true,
          matchScore: 0.65,
        }),
        makeItem(5, {
          feedId: 2,
          feedTitle: "Sspai",
          isRead: false,
          matchScore: 0.85,
        }),
      ],
    },
  ];

  it("detects active filters accurately", () => {
    expect(hasActiveTimelineFilters(DEFAULT_STATE)).toBe(false);
    expect(
      hasActiveTimelineFilters({ ...DEFAULT_STATE, focusDate: "2026-12-31" }),
    ).toBe(true);
    expect(
      hasActiveTimelineFilters({ ...DEFAULT_STATE, statusFilter: "unread" }),
    ).toBe(true);
    expect(
      hasActiveTimelineFilters({ ...DEFAULT_STATE, relevanceFilter: "high" }),
    ).toBe(true);
    expect(
      hasActiveTimelineFilters({ ...DEFAULT_STATE, selectedSource: 1 }),
    ).toBe(true);
  });

  it("supports 3-state status filtering (all / unread / milestone)", () => {
    const all = filterTopicTimeline(sampleDays, DEFAULT_STATE);
    expect(all.counts).toEqual({
      total: 5,
      unread: 3,
      milestone: 1,
      highRelevance: 3,
    });
    expect(all.visibleCount).toBe(5);
    expect(all.visibleUnreadIds).toEqual([1, 3, 5]);

    const unread = filterTopicTimeline(sampleDays, {
      ...DEFAULT_STATE,
      statusFilter: "unread",
    });
    expect(unread.visibleCount).toBe(3);
    expect(unread.days.map((d) => d.date)).toEqual([
      "2026-12-31",
      "2026-12-30",
    ]);
    expect(unread.visibleUnreadIds).toEqual([1, 3, 5]);

    const milestone = filterTopicTimeline(sampleDays, {
      ...DEFAULT_STATE,
      statusFilter: "milestone",
    });
    expect(milestone.visibleCount).toBe(1);
    expect(milestone.days).toHaveLength(1);
    expect(milestone.days[0].date).toBe("2026-12-31");
    expect(milestone.days[0].items.map((i) => i.article.id)).toEqual([1]);
    expect(milestone.visibleUnreadIds).toEqual([1]);
  });

  it("enforces high relevance boundary at matchScore >= 0.8", () => {
    expect(HIGH_RELEVANCE_THRESHOLD).toBe(0.8);
    const high = filterTopicTimeline(sampleDays, {
      ...DEFAULT_STATE,
      relevanceFilter: "high",
    });
    const ids = high.days.flatMap((d) => d.items.map((i) => i.article.id));
    // Item 2 has matchScore 0.8 (included), item 3 has 0.799 (excluded)
    expect(ids).toEqual([1, 2, 5]);
    expect(high.visibleUnreadIds).toEqual([1, 5]);
  });

  it("combines focusDate, status, relevance, and source and prunes empty date groups", () => {
    const res = filterTopicTimeline(sampleDays, {
      focusDate: "2026-12-30",
      statusFilter: "unread",
      relevanceFilter: "high",
      selectedSource: 2,
    });
    expect(res.days).toHaveLength(1);
    expect(res.days[0].date).toBe("2026-12-30");
    expect(res.days[0].unreadCount).toBe(1);
    expect(res.visibleUnreadIds).toEqual([5]);

    const empty = filterTopicTimeline(sampleDays, {
      focusDate: "2026-12-30",
      statusFilter: "milestone",
      relevanceFilter: "all",
      selectedSource: null,
    });
    expect(empty.days).toEqual([]);
    expect(empty.visibleCount).toBe(0);
    expect(empty.visibleUnreadIds).toEqual([]);
  });

  it("builds Top 4 + Other source distribution with ratios summing strictly to 100%", () => {
    const manyFeedDays: TopicTimelineDay[] = [
      {
        date: "2026-12-31",
        items: [
          // Feed 1: 7 items
          ...Array.from({ length: 7 }, (_, i) =>
            makeItem(100 + i, { feedId: 1, feedTitle: "Feed A" }),
          ),
          // Feed 2: 5 items
          ...Array.from({ length: 5 }, (_, i) =>
            makeItem(200 + i, { feedId: 2, feedTitle: "Feed B" }),
          ),
          // Feed 3: 3 items
          ...Array.from({ length: 3 }, (_, i) =>
            makeItem(300 + i, { feedId: 3, feedTitle: "Feed C" }),
          ),
          // Feed 4: 2 items
          ...Array.from({ length: 2 }, (_, i) =>
            makeItem(400 + i, { feedId: 4, feedTitle: "Feed D" }),
          ),
          // Feed 5 & Feed 6 -> aggregated into "Other" (3 items total)
          makeItem(501, { feedId: 5, feedTitle: "Feed E", isRead: false }),
          makeItem(502, { feedId: 6, feedTitle: "Feed F", isRead: true }),
          makeItem(503, { feedId: 6, feedTitle: "Feed F", isRead: false }),
        ],
      },
    ];

    const segments = buildSourceDistribution(manyFeedDays);
    expect(segments).toHaveLength(5);
    expect(segments.slice(0, 4).map((s) => s.feedTitle)).toEqual([
      "Feed A",
      "Feed B",
      "Feed C",
      "Feed D",
    ]);
    expect(segments[4].isOther).toBe(true);
    expect(segments[4].filterValue).toBe("other");
    expect(segments[4].count).toBe(3);
    expect(segments[4].feedIds.sort((a, b) => a - b)).toEqual([5, 6]);
    expect(segments.reduce((sum, s) => sum + s.ratio, 0)).toBe(100);

    // Selecting "other" filters to feeds 5 and 6 and extracts only their unread IDs
    const otherFiltered = filterTopicTimeline(manyFeedDays, {
      ...DEFAULT_STATE,
      selectedSource: "other",
    });
    expect(otherFiltered.visibleCount).toBe(3);
    expect(otherFiltered.visibleUnreadIds).toEqual([501, 503]);
  });

  it("handles empty timeline gracefully", () => {
    const res = filterTopicTimeline([], DEFAULT_STATE);
    expect(res.days).toEqual([]);
    expect(res.sourceSegments).toEqual([]);
    expect(res.counts).toEqual({
      total: 0,
      unread: 0,
      milestone: 0,
      highRelevance: 0,
    });
    expect(res.visibleUnreadIds).toEqual([]);
  });
});
