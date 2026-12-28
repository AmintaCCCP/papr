// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { useUi } from "../store";
import type { ArticleSummary, Feed } from "../types";
import ArticleList, {
  ArticleGalleryCard,
  resetRecoveredThumbCache,
} from "./ArticleList";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        key: i,
        index: i,
        start: i * 98,
      })),
    getTotalSize: () => count * 98,
    measureElement: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  }),
}));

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

describe("ArticleList gallery ResizeObserver optimization", () => {
  const origResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    cleanup();
    globalThis.ResizeObserver = origResizeObserver;
    vi.restoreAllMocks();
  });

  function setupArticleListMocks() {
    vi.spyOn(api, "listArticles").mockResolvedValue([
      makeArticle({ id: 1 }),
      makeArticle({ id: 2 }),
      makeArticle({ id: 3 }),
      makeArticle({ id: 4 }),
    ]);
    vi.spyOn(api, "listFeeds").mockResolvedValue([makeFeed()]);
    vi.spyOn(api, "listFolders").mockResolvedValue([]);
    vi.spyOn(api, "listTags").mockResolvedValue([]);
    vi.spyOn(api, "listTopics").mockResolvedValue([]);
    vi.spyOn(api, "listSavedViews").mockResolvedValue([]);
    vi.spyOn(api, "getSetting").mockResolvedValue(null);
    vi.spyOn(api, "setSetting").mockResolvedValue(undefined);
    vi.spyOn(api, "refreshTray").mockResolvedValue(undefined);
  }

  function renderList(viewMode: "list" | "card" | "gallery") {
    useUi.setState({
      query: { kind: "all" },
      viewMode,
      selectedArticleId: null,
      multiSelectMode: false,
      selectedArticleIds: new Set(),
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let commits = 0;
    const result = render(
      <QueryClientProvider client={qc}>
        <Profiler
          id="ArticleList"
          onRender={() => {
            commits += 1;
          }}
        >
          <ArticleList onToast={noop} />
        </Profiler>
      </QueryClientProvider>,
    );
    return {
      ...result,
      getCommits: () => commits,
      resetCommits: () => {
        commits = 0;
      },
    };
  }

  it("does not attach ResizeObserver on the list scroll container in list or card views", async () => {
    setupArticleListMocks();
    const observedTargets: Element[] = [];
    class SpyResizeObserver {
      observe(target: Element) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      SpyResizeObserver as unknown as typeof ResizeObserver;

    const { container, unmount } = renderList("list");
    await waitFor(() =>
      expect(container.querySelector(".list-scroll")).toBeTruthy(),
    );
    const listScroll = container.querySelector(".list-scroll") as Element;
    expect(observedTargets).not.toContain(listScroll);
    unmount();

    observedTargets.length = 0;
    const cardRender = renderList("card");
    await waitFor(() =>
      expect(cardRender.container.querySelector(".list-scroll")).toBeTruthy(),
    );
    const cardScroll = cardRender.container.querySelector(
      ".list-scroll",
    ) as Element;
    expect(observedTargets).not.toContain(cardScroll);
  });

  it("skips re-renders within the same gallery column breakpoint and updates across breakpoints", async () => {
    setupArticleListMocks();
    const observers: Array<{
      cb: ResizeObserverCallback;
      target: Element | null;
    }> = [];
    class TrackedResizeObserver {
      private entry: { cb: ResizeObserverCallback; target: Element | null };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, target: null };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.target = target;
      }
      unobserve() {}
      disconnect() {
        this.entry.target = null;
      }
    }
    globalThis.ResizeObserver =
      TrackedResizeObserver as unknown as typeof ResizeObserver;

    const { container, getCommits, resetCommits } = renderList("list");
    await waitFor(() =>
      expect(container.querySelector(".list-scroll")).toBeTruthy(),
    );
    const scrollEl = container.querySelector(".list-scroll") as HTMLElement;
    let width = 420; // 2 columns (340..560)
    Object.defineProperty(scrollEl, "clientWidth", {
      configurable: true,
      get: () => width,
    });

    // Switch from list to gallery -> synchronously measures width (420px => 2 cols).
    act(() => {
      useUi.setState({ viewMode: "gallery" });
    });

    const fireResize = () => {
      for (const o of observers) {
        if (o.target === scrollEl) {
          o.cb([], {} as ResizeObserver);
        }
      }
    };

    // Wait for gallery observer to attach and initial 2-column measurement to commit.
    await waitFor(() => {
      expect(observers.some((o) => o.target === scrollEl)).toBe(true);
      const row = container.querySelector(
        ".art-gallery-row",
      ) as HTMLElement | null;
      expect(row?.style.gridTemplateColumns).toContain("repeat(2,");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Same 2-column band (340..560): multiple pixel resizes cause 0 re-renders.
    resetCommits();
    act(() => {
      width = 450;
      fireResize();
      width = 500;
      fireResize();
      width = 550;
      fireResize();
    });
    expect(getCommits()).toBe(0);

    // Hidden / zero width is ignored without re-rendering.
    act(() => {
      width = 0;
      fireResize();
    });
    expect(getCommits()).toBe(0);

    // Crossing breakpoint into 3-column band (> 560) triggers an update.
    act(() => {
      width = 620;
      fireResize();
    });
    expect(getCommits()).toBeGreaterThan(0);
  });
});
