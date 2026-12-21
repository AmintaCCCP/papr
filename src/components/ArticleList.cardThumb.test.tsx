// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleSummary } from "../types";

const h = vi.hoisted(() => ({
  fetchImage: vi.fn(
    async (_url: string, _pageUrl?: string | null): Promise<Uint8Array> =>
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
  ),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    fetchImage: (url: string, pageUrl?: string | null) =>
      h.fetchImage(url, pageUrl),
  };
});

import { CardThumb, resetRecoveredThumbCache } from "./ArticleList";

function makeArticle(overrides: Partial<ArticleSummary> = {}): ArticleSummary {
  return {
    id: 1,
    feedId: 1,
    feedTitle: "Example",
    sourceType: "rss",
    title: "Test article",
    author: null,
    snippet: null,
    imageUrl: "https://cdn.example.com/thumb.png",
    url: "https://example.com/post/1",
    publishedAt: null,
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
    ...overrides,
  };
}

beforeEach(() => {
  resetRecoveredThumbCache();
  h.fetchImage
    .mockReset()
    .mockResolvedValue(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
});

afterEach(() => {
  cleanup();
});

describe("CardThumb", () => {
  it("recovers a failed thumbnail from the backend disk cache instead of hiding it", async () => {
    const article = makeArticle();
    const { container } = render(<CardThumb article={article} />);
    const img = container.querySelector("img");
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toBe(article.imageUrl);

    // Simulate offline or hotlink error on direct remote load.
    fireEvent.error(img!);

    await waitFor(() => {
      expect(h.fetchImage).toHaveBeenCalledTimes(1);
      expect(h.fetchImage).toHaveBeenCalledWith(article.imageUrl, article.url);
      expect(container.querySelector("img")?.getAttribute("src")).toMatch(
        /^data:image\/png;base64,/,
      );
    });
  });

  it("hides the thumbnail when both direct load and backend cache fallback fail", async () => {
    h.fetchImage.mockRejectedValue(new Error("offline and not cached"));
    const article = makeArticle({
      imageUrl: "https://cdn.example.com/missing.jpg",
    });
    const { container } = render(<CardThumb article={article} />);
    const img = container.querySelector("img");
    expect(img).toBeTruthy();

    fireEvent.error(img!);

    await waitFor(() => {
      expect(h.fetchImage).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".art-thumb")).toBeNull();
    });
  });

  it("reuses the recovered data URL across virtualizer remounts without re-invoking fetchImage", async () => {
    const article = makeArticle({
      imageUrl: "https://cdn.example.com/cached.png",
    });
    const first = render(<CardThumb article={article} />);
    fireEvent.error(first.container.querySelector("img")!);

    await waitFor(() => {
      expect(first.container.querySelector("img")?.getAttribute("src")).toMatch(
        /^data:image\/png;base64,/,
      );
    });
    first.unmount();

    const second = render(<CardThumb article={article} />);
    expect(second.container.querySelector("img")?.getAttribute("src")).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(h.fetchImage).toHaveBeenCalledTimes(1);
  });
});
