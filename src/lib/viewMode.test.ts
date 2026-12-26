import { describe, expect, it } from "vitest";
import type { Feed } from "../types";
import { computeGalleryColumns, resolveEffectiveViewMode } from "./viewMode";

function makeFeed(overrides: Partial<Feed> = {}): Feed {
  return {
    id: 1,
    title: "Test Feed",
    description: null,
    feedUrl: "https://example.com/feed.xml",
    siteUrl: "https://example.com",
    faviconUrl: null,
    folderId: null,
    lastFetchedAt: null,
    fetchError: null,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null,
    viewMode: null,
    sourceType: "rss",
    unreadCount: 0,
    ...overrides,
  };
}

describe("resolveEffectiveViewMode", () => {
  it("uses the global viewMode for multi-feed queries", () => {
    const feed = makeFeed({ sourceType: "xiaohongshu", viewMode: "gallery" });
    expect(resolveEffectiveViewMode({ kind: "all" }, feed, "list")).toBe(
      "list",
    );
    expect(resolveEffectiveViewMode({ kind: "unread" }, feed, "card")).toBe(
      "card",
    );
    expect(
      resolveEffectiveViewMode({ kind: "folder", value: 2 }, feed, "gallery"),
    ).toBe("gallery");
  });

  it("honors explicit per-feed viewMode override over visual source default and global", () => {
    const xhsAsList = makeFeed({
      sourceType: "xiaohongshu",
      viewMode: "list",
    });
    expect(
      resolveEffectiveViewMode({ kind: "feed", value: 1 }, xhsAsList, "card"),
    ).toBe("list");

    const rssAsGallery = makeFeed({
      sourceType: "rss",
      viewMode: "gallery",
    });
    expect(
      resolveEffectiveViewMode(
        { kind: "feed", value: 1 },
        rssAsGallery,
        "list",
      ),
    ).toBe("gallery");
  });

  it("defaults visual source types to gallery when feed has no explicit override", () => {
    for (const sourceType of ["xiaohongshu", "kuaishou", "x"] as const) {
      const feed = makeFeed({ sourceType, viewMode: null });
      expect(
        resolveEffectiveViewMode({ kind: "feed", value: 1 }, feed, "list"),
      ).toBe("gallery");
    }
  });

  it("falls back to global viewMode for non-visual single feeds without override", () => {
    const rss = makeFeed({ sourceType: "rss", viewMode: null });
    expect(
      resolveEffectiveViewMode({ kind: "feed", value: 1 }, rss, "card"),
    ).toBe("card");
  });
});

describe("computeGalleryColumns", () => {
  it("returns 1 column below 340px, 2 columns between 340-560px, and 3+ above 560px", () => {
    expect(computeGalleryColumns(280)).toBe(1);
    expect(computeGalleryColumns(339)).toBe(1);
    expect(computeGalleryColumns(340)).toBe(2);
    expect(computeGalleryColumns(560)).toBe(2);
    expect(computeGalleryColumns(561)).toBe(3);
    expect(computeGalleryColumns(840)).toBe(4);
  });
});
