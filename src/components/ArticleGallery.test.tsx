// @vitest-environment jsdom
import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import type { ArticleSummary, Feed } from "../types";
import { ArticleGalleryCard, resetRecoveredThumbCache } from "./ArticleList";

function makeArticle(overrides: Partial<ArticleSummary> = {}): ArticleSummary {
  return {
    id: 1,
    feedId: 10,
    sourceType: "rss",
    articleKind: "standard",
    mergedSourceCount: 0,
    title: "Visual Dispatch",
    url: "https://photos.example/post/1",
    author: null,
    publishedAt: "2026-12-26T10:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    imageUrl: "https://cdn.photos.example/cover.png",
    snippet: "A concise photo essay snippet.",
    feedTitle: "Photo Journal",
    triage: null,
    ...overrides,
  };
}

function makeFeed(overrides: Partial<Feed> = {}): Feed {
  return {
    id: 10,
    feedUrl: "https://photos.example/rss",
    siteUrl: "https://photos.example",
    title: "Photo Journal",
    description: null,
    faviconUrl: null,
    folderId: null,
    sourceType: "rss",
    viewMode: "gallery",
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null,
    lastFetchedAt: null,
    lastSuccessAt: null,
    fetchError: null,
    lastErrorClass: null,
    consecutiveFailures: 0,
    nextRetryAt: null,
    autoPausedAt: null,
    unreadCount: 1,
    ...overrides,
  };
}

const noop = () => {};

describe("ArticleGalleryCard", () => {
  afterEach(() => {
    resetRecoveredThumbCache();
    vi.restoreAllMocks();
  });

  it("recovers broken hotlink-protected thumbnails via api.fetchImage and caches them", async () => {
    const fetchSpy = vi
      .spyOn(api, "fetchImage")
      .mockResolvedValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const article = makeArticle();
    const feed = makeFeed();

    const { container } = render(
      <div role="listbox">
        <ArticleGalleryCard
          article={article}
          feed={feed}
          selected={false}
          bulkSelected={false}
          multiSelectMode={false}
          onRowClick={noop}
          onContextMenu={noop}
          onHover={noop}
          onLeaveHover={noop}
        />
      </div>,
    );

    const img = container.querySelector("img.art-gallery-img");
    expect(img).toBeTruthy();
    fireEvent.error(img as Element);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://cdn.photos.example/cover.png",
        "https://photos.example/post/1",
      );
      expect(
        container
          .querySelector("img.art-gallery-img")
          ?.getAttribute("src")
          ?.startsWith("data:"),
      ).toBe(true);
    });
  });

  it("falls back to Editorial Quiet typographic card when both direct load and fetchImage fail", async () => {
    vi.spyOn(api, "fetchImage").mockRejectedValue(new Error("403 Forbidden"));

    const article = makeArticle({
      imageUrl: "https://cdn.photos.example/broken.jpg",
      snippet: "Fallback excerpt text",
    });
    const feed = makeFeed();

    const { container } = render(
      <div role="listbox">
        <ArticleGalleryCard
          article={article}
          feed={feed}
          selected={true}
          bulkSelected={false}
          multiSelectMode={false}
          onRowClick={noop}
          onContextMenu={noop}
          onHover={noop}
          onLeaveHover={noop}
        />
      </div>,
    );

    const img = container.querySelector("img.art-gallery-img");
    expect(img).toBeTruthy();
    fireEvent.error(img as Element);

    await waitFor(() => {
      expect(container.querySelector("img.art-gallery-img")).toBeNull();
      expect(
        container.querySelector(".art-gallery-typo-excerpt")?.textContent,
      ).toBe("Fallback excerpt text");
    });
  });
});
