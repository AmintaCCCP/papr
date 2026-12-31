import { describe, expect, it, vi } from "vitest";
import type { ArticleSummary } from "../types";
import {
  buildArticleListRows,
  classifyDateGroup,
  collectOlderUnreadIds,
  countOlderUnreadByThreshold,
  findStickyGroupHeader,
  getOlderCutoffMs,
  isUnreadOlderThan,
  parsePublishedMs,
} from "./articleListAgeGroup";
import { getArticleListAgeGroupCopy } from "./articleListAgeGroupI18n";

function makeArticle(
  id: number,
  publishedAt: string | null,
  isRead = false,
): ArticleSummary {
  return {
    id,
    feedId: 1,
    feedTitle: "Feed",
    sourceType: "rss",
    title: `Article ${id}`,
    author: null,
    snippet: null,
    imageUrl: null,
    url: `https://example.com/${id}`,
    publishedAt,
    isRead,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
  };
}

describe("articleListAgeGroup", () => {
  it("classifies local midnight and week boundaries accurately and falls back invalid dates to earlier", () => {
    // Wednesday 2026-12-30 14:00 local time (Monday was Dec 28)
    const now = new Date(2026, 11, 30, 14, 0, 0);

    const todayStart = new Date(2026, 11, 30, 0, 0, 0).toISOString();
    const justBeforeMidnight = new Date(2026, 11, 29, 23, 59, 59).toISOString();
    const yesterdayStart = new Date(2026, 11, 29, 0, 0, 0).toISOString();
    const mondayMorning = new Date(2026, 11, 28, 9, 0, 0).toISOString();
    const sundayNightPrevWeek = new Date(
      2026,
      11,
      27,
      23,
      59,
      59,
    ).toISOString();

    expect(classifyDateGroup(todayStart, now)).toBe("today");
    expect(classifyDateGroup(justBeforeMidnight, now)).toBe("yesterday");
    expect(classifyDateGroup(yesterdayStart, now)).toBe("yesterday");
    expect(classifyDateGroup(mondayMorning, now)).toBe("thisWeek");
    expect(classifyDateGroup(sundayNightPrevWeek, now)).toBe("earlier");
    expect(classifyDateGroup(null, now)).toBe("earlier");
    expect(classifyDateGroup("", now)).toBe("earlier");
    expect(classifyDateGroup("not-a-date", now)).toBe("earlier");
  });

  it("handles Monday correctly where thisWeek equals today and yesterday is earlier", () => {
    // Monday 2026-12-28 10:00 local time
    const monday = new Date(2026, 11, 28, 10, 0, 0);
    const sunday = new Date(2026, 11, 27, 15, 0, 0).toISOString();
    const saturday = new Date(2026, 11, 26, 15, 0, 0).toISOString();

    expect(classifyDateGroup(sunday, monday)).toBe("yesterday");
    expect(classifyDateGroup(saturday, monday)).toBe("earlier");
  });

  it("parses SQLite space-separated timestamps", () => {
    expect(parsePublishedMs("2026-12-30 08:30:00")).not.toBeNull();
    expect(parsePublishedMs("   ")).toBeNull();
  });

  it("builds mixed virtual rows with per-section unread counts and sticky header lookup", () => {
    const now = new Date(2026, 11, 30, 15, 0, 0);
    const articles = [
      makeArticle(1, new Date(2026, 11, 30, 12, 0, 0).toISOString(), false),
      makeArticle(2, new Date(2026, 11, 30, 9, 0, 0).toISOString(), true),
      makeArticle(3, new Date(2026, 11, 29, 18, 0, 0).toISOString(), false),
      makeArticle(4, new Date(2026, 11, 28, 10, 0, 0).toISOString(), false),
      makeArticle(5, null, false),
    ];

    const { rows, articleIdToRowIndex } = buildArticleListRows(articles, now);
    expect(
      rows.map((r) => (r.kind === "header" ? `H:${r.group}` : r.article.id)),
    ).toEqual([
      "H:today",
      1,
      2,
      "H:yesterday",
      3,
      "H:thisWeek",
      4,
      "H:earlier",
      5,
    ]);

    expect(articleIdToRowIndex.get(1)).toBe(1);
    expect(articleIdToRowIndex.get(3)).toBe(4);
    expect(articleIdToRowIndex.get(5)).toBe(8);

    const todayHeader = findStickyGroupHeader(rows, 2);
    expect(todayHeader?.group).toBe("today");
    expect(todayHeader?.unreadCount).toBe(1);
    expect(todayHeader?.totalCount).toBe(2);

    const yesterdayHeader = findStickyGroupHeader(rows, 4);
    expect(yesterdayHeader?.group).toBe("yesterday");
    expect(yesterdayHeader?.unreadCount).toBe(1);

    const earlierHeader = findStickyGroupHeader(rows, 8);
    expect(earlierHeader?.group).toBe("earlier");
  });

  it("filters unread articles strictly older than cutoff and ignores read or undated items", () => {
    const nowMs = Date.parse("2026-12-30T12:00:00Z");
    const cutoff1d = getOlderCutoffMs(1, nowMs);

    expect(
      isUnreadOlderThan(
        makeArticle(1, "2026-12-29T11:59:59Z", false),
        cutoff1d,
      ),
    ).toBe(true);
    expect(
      isUnreadOlderThan(
        makeArticle(2, "2026-12-29T12:00:00Z", false),
        cutoff1d,
      ),
    ).toBe(false);
    expect(
      isUnreadOlderThan(makeArticle(3, "2026-12-20T00:00:00Z", true), cutoff1d),
    ).toBe(false);
    expect(isUnreadOlderThan(makeArticle(4, null, false), cutoff1d)).toBe(
      false,
    );
  });

  it("paginates unread counts across thresholds, deduplicates IDs, and honors AbortSignal", async () => {
    const nowMs = Date.parse("2026-12-30T12:00:00Z");
    const page1 = [
      makeArticle(1, "2026-12-30T10:00:00Z"), // < 1d
      makeArticle(2, "2026-12-28T10:00:00Z"), // > 1d, < 3d
    ];
    const page2 = [
      makeArticle(2, "2026-12-28T10:00:00Z"), // duplicate across page boundary
      makeArticle(3, "2026-12-25T10:00:00Z"), // > 3d, < 7d
    ];
    const page3 = [
      makeArticle(4, "2026-12-20T10:00:00Z"), // > 7d
    ];
    const fetchPage = vi.fn(async (_limit: number, offset: number) => {
      if (offset === 0) return page1;
      if (offset === 2) return page2;
      if (offset === 4) return page3;
      return [];
    });

    const counts = await countOlderUnreadByThreshold(fetchPage, {
      pageSize: 2,
      maxPages: 5,
      nowMs,
    });
    expect(counts).toEqual({ 1: 3, 3: 2, 7: 1, all: 4, truncated: false });

    const ids3d = await collectOlderUnreadIds(fetchPage, 3, {
      pageSize: 2,
      maxPages: 5,
      nowMs,
    });
    expect(ids3d).toEqual([3, 4]);

    const controller = new AbortController();
    controller.abort();
    const fetchAborted = vi.fn(async () => page1);
    const abortedCounts = await countOlderUnreadByThreshold(fetchAborted, {
      signal: controller.signal,
    });
    expect(fetchAborted).not.toHaveBeenCalled();
    expect(abortedCounts.all).toBe(0);
  });

  it("provides zh/en/ja localized copy", () => {
    expect(getArticleListAgeGroupCopy("zh-CN").groups.today).toBe("今天");
    expect(getArticleListAgeGroupCopy("en-US").groups.today).toBe("Today");
    expect(getArticleListAgeGroupCopy("ja-JP").groups.today).toBe("今日");
  });
});
