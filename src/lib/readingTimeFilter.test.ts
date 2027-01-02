import { describe, expect, it } from "vitest";
import {
  countReadingTimeBuckets,
  filterArticlesByReadingTime,
  matchesReadingTimeBucket,
  shouldShowArticleReadingTime,
} from "./readingTimeFilter";
import { getReadingTimeCopy } from "./readingTimeI18n";

interface StubArticle {
  id: number;
  sourceType: "rss" | "podcast" | "newsletter";
  durationSecs?: number | null;
  readingTimeMins?: number | null;
}

const SAMPLE: StubArticle[] = [
  { id: 1, sourceType: "rss", readingTimeMins: 1 },
  { id: 2, sourceType: "rss", readingTimeMins: 5 },
  { id: 3, sourceType: "newsletter", readingTimeMins: 6 },
  { id: 4, sourceType: "rss", readingTimeMins: 15 },
  { id: 5, sourceType: "rss", readingTimeMins: 16 },
  { id: 6, sourceType: "podcast", durationSecs: 1800, readingTimeMins: 4 },
  { id: 7, sourceType: "rss", readingTimeMins: null },
  { id: 8, sourceType: "rss", readingTimeMins: 0 },
];

describe("readingTimeFilter", () => {
  it("hides reading time for podcasts, audio-duration items, and empty/zero estimates", () => {
    expect(shouldShowArticleReadingTime(SAMPLE[0])).toBe(true);
    expect(shouldShowArticleReadingTime(SAMPLE[5])).toBe(false);
    expect(shouldShowArticleReadingTime(SAMPLE[6])).toBe(false);
    expect(shouldShowArticleReadingTime(SAMPLE[7])).toBe(false);
    expect(
      shouldShowArticleReadingTime({
        sourceType: "rss",
        durationSecs: 600,
        readingTimeMins: 3,
      }),
    ).toBe(false);
  });

  it("matches exact boundary values for all four buckets", () => {
    expect(matchesReadingTimeBucket(SAMPLE[0], "quick")).toBe(true);
    expect(matchesReadingTimeBucket(SAMPLE[1], "quick")).toBe(true);
    expect(matchesReadingTimeBucket(SAMPLE[2], "quick")).toBe(false);
    expect(matchesReadingTimeBucket(SAMPLE[2], "medium")).toBe(true);
    expect(matchesReadingTimeBucket(SAMPLE[3], "medium")).toBe(true);
    expect(matchesReadingTimeBucket(SAMPLE[4], "medium")).toBe(false);
    expect(matchesReadingTimeBucket(SAMPLE[4], "deep")).toBe(true);
    // Podcasts and null-estimate items only appear under "all".
    expect(matchesReadingTimeBucket(SAMPLE[5], "all")).toBe(true);
    expect(matchesReadingTimeBucket(SAMPLE[5], "quick")).toBe(false);
    expect(matchesReadingTimeBucket(SAMPLE[6], "all")).toBe(true);
    expect(matchesReadingTimeBucket(SAMPLE[6], "quick")).toBe(false);
  });

  it("filters articles and computes accurate per-bucket counts", () => {
    expect(filterArticlesByReadingTime(SAMPLE, "all").map((a) => a.id)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    expect(
      filterArticlesByReadingTime(SAMPLE, "quick").map((a) => a.id),
    ).toEqual([1, 2]);
    expect(
      filterArticlesByReadingTime(SAMPLE, "medium").map((a) => a.id),
    ).toEqual([3, 4]);
    expect(
      filterArticlesByReadingTime(SAMPLE, "deep").map((a) => a.id),
    ).toEqual([5]);

    expect(countReadingTimeBuckets(SAMPLE)).toEqual({
      all: 8,
      quick: 2,
      medium: 2,
      deep: 1,
    });
  });

  it("returns localized labels across zh, en, and ja", () => {
    expect(getReadingTimeCopy("zh-CN").buckets.quick).toBe("5分钟速读");
    expect(getReadingTimeCopy("zh-CN").approxMinutes(4)).toBe("约 4 分钟");
    expect(getReadingTimeCopy("en-US").buckets.deep).toBe("15+ min");
    expect(getReadingTimeCopy("en-US").approxMinutes(3)).toBe("~3 min");
    expect(getReadingTimeCopy("ja-JP").approxMinutes(7)).toBe("約 7 分");
  });
});
