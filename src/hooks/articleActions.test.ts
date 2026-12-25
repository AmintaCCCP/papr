// @vitest-environment jsdom
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ArticleDetail,
  ArticleSummary,
  Feed,
  Folder,
  SmartCounts,
} from "../types";
import { TOPIC_RECONCILE_DELAY_MS, useArticleActions } from "./articleActions";

const apiMocks = vi.hoisted(() => ({
  markRead: vi.fn(),
  markStarred: vi.fn(),
  markReadLater: vi.fn(),
}));

vi.mock("../api", () => ({
  markRead: (...args: unknown[]) => apiMocks.markRead(...args),
  markStarred: (...args: unknown[]) => apiMocks.markStarred(...args),
  markReadLater: (...args: unknown[]) => apiMocks.markReadLater(...args),
  setSetting: vi.fn().mockResolvedValue(undefined),
  refreshTray: vi.fn().mockResolvedValue(undefined),
}));

function makeArticle(
  id: number,
  overrides: Partial<ArticleSummary> = {},
): ArticleSummary {
  return {
    id,
    feedId: 10,
    feedTitle: "Feed 10",
    sourceType: "rss",
    title: `Article ${id}`,
    author: null,
    snippet: null,
    imageUrl: null,
    url: `https://example.com/${id}`,
    publishedAt: "2026-01-01T00:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
    ...overrides,
  };
}

function makeDetail(
  id: number,
  overrides: Partial<ArticleDetail> = {},
): ArticleDetail {
  return {
    ...makeArticle(id),
    contentHtml: "<p>Body</p>",
    extractedHtml: null,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    mergedSources: [],
    ...overrides,
  };
}

function makeFeed(
  id: number,
  folderId: number | null,
  unreadCount: number,
): Feed {
  return {
    id,
    feedUrl: `https://example.com/feed-${id}.xml`,
    siteUrl: "https://example.com",
    title: `Feed ${id}`,
    description: null,
    faviconUrl: null,
    folderId,
    sourceType: "rss",
    lastFetchedAt: null,
    fetchError: null,
    unreadCount,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null,
  };
}

function makeFolder(id: number, unreadCount: number): Folder {
  return {
    id,
    name: `Folder ${id}`,
    position: id,
    unreadCount,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let activeQueryClient: QueryClient;

function TestQueryWrapper({ children }: { children: ReactNode }) {
  return createElement(
    QueryClientProvider,
    { client: activeQueryClient },
    children,
  );
}

function makeQueryClient() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  activeQueryClient = qc;
  return qc;
}

describe("useArticleActions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    apiMocks.markRead.mockReset();
    apiMocks.markStarred.mockReset();
    apiMocks.markReadLater.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("applies optimistic patches and count deltas before IPC resolves for setRead, setStarred, and setReadLater", async () => {
    const qc = makeQueryClient();
    const a1 = makeArticle(1, { feedId: 10 });
    qc.setQueryData(["articles", "all"], { pages: [[a1]], pageParams: [0] });
    qc.setQueryData(["article", 1], makeDetail(1, { feedId: 10 }));
    qc.setQueryData(["search", "q"], [a1]);
    qc.setQueryData(["cp-search", "q"], [a1]);
    qc.setQueryData(["topic-articles", 1], {
      pages: [{ items: [{ article: a1 }] }],
      pageParams: [0],
    });
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 5,
      starred: 2,
      readLater: 1,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 3)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 4)]);

    const readGate = deferred();
    const starGate = deferred();
    const laterGate = deferred();
    apiMocks.markRead.mockReturnValue(readGate.promise);
    apiMocks.markStarred.mockReturnValue(starGate.promise);
    apiMocks.markReadLater.mockReturnValue(laterGate.promise);

    const { result } = renderHook(() => useArticleActions(), {
      wrapper: TestQueryWrapper,
    });

    // Fire setRead without awaiting IPC resolution.
    let readPromise!: Promise<void>;
    act(() => {
      readPromise = result.current.setRead(1, true);
    });

    // Cached rows and counts are already updated while IPC is still pending.
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.isRead).toBe(true);
    expect(
      qc.getQueryData<{ pages: ArticleSummary[][] }>(["articles", "all"])
        ?.pages[0][0].isRead,
    ).toBe(true);
    expect(qc.getQueryData<ArticleSummary[]>(["search", "q"])?.[0].isRead).toBe(
      true,
    );
    expect(
      qc.getQueryData<ArticleSummary[]>(["cp-search", "q"])?.[0].isRead,
    ).toBe(true);
    expect(
      qc.getQueryData<{
        pages: Array<{ items: Array<{ article: ArticleSummary }> }>;
      }>(["topic-articles", 1])?.pages[0].items[0].article.isRead,
    ).toBe(true);
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(4);
    expect(qc.getQueryData<Feed[]>(["feeds"])?.[0].unreadCount).toBe(2);
    expect(qc.getQueryData<Folder[]>(["folders"])?.[0].unreadCount).toBe(3);

    // Fire setStarred before IPC resolves.
    let starPromise!: Promise<void>;
    act(() => {
      starPromise = result.current.setStarred(1, true);
    });
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.isStarred).toBe(
      true,
    );
    expect(qc.getQueryData<SmartCounts>(["counts"])?.starred).toBe(3);

    // Fire setReadLater before IPC resolves.
    let laterPromise!: Promise<void>;
    act(() => {
      laterPromise = result.current.setReadLater(1, true);
    });
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.readLater).toBe(
      true,
    );
    expect(qc.getQueryData<SmartCounts>(["counts"])?.readLater).toBe(2);

    readGate.resolve();
    starGate.resolve();
    laterGate.resolve();
    await act(async () => {
      await Promise.all([readPromise, starPromise, laterPromise]);
    });
  });

  it("rolls back article flags and sidebar counts and calls onError when IPC rejects", async () => {
    const qc = makeQueryClient();
    const a1 = makeArticle(1, { feedId: 10 });
    const a2 = makeArticle(2, { feedId: 10 });
    qc.setQueryData(["articles", "all"], {
      pages: [[a1, a2]],
      pageParams: [0],
    });
    qc.setQueryData(["article", 1], makeDetail(1, { feedId: 10 }));
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 10,
      starred: 2,
      readLater: 1,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 6)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 8)]);

    const a1Gate = deferred();
    const a2Gate = deferred();
    apiMocks.markRead
      .mockReturnValueOnce(a1Gate.promise)
      .mockReturnValueOnce(a2Gate.promise);
    apiMocks.markStarred.mockRejectedValueOnce(new Error("star write failed"));
    apiMocks.markReadLater.mockRejectedValueOnce(
      new Error("later write failed"),
    );

    const onError = vi.fn();
    const { result } = renderHook(() => useArticleActions(onError), {
      wrapper: TestQueryWrapper,
    });

    // Concurrent read toggles: a1 will fail, a2 will succeed.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.setRead(1, true);
      p2 = result.current.setRead(2, true);
    });
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(8);
    expect(qc.getQueryData<Feed[]>(["feeds"])?.[0].unreadCount).toBe(4);
    expect(qc.getQueryData<Folder[]>(["folders"])?.[0].unreadCount).toBe(6);

    a1Gate.reject(new Error("sqlite busy"));
    a2Gate.resolve();
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    // a1 is rolled back while a2's delta is preserved.
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.isRead).toBe(false);
    expect(
      qc.getQueryData<{ pages: ArticleSummary[][] }>(["articles", "all"])
        ?.pages[0][1].isRead,
    ).toBe(true);
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(9);
    expect(qc.getQueryData<Feed[]>(["feeds"])?.[0].unreadCount).toBe(5);
    expect(qc.getQueryData<Folder[]>(["folders"])?.[0].unreadCount).toBe(7);
    expect(onError).toHaveBeenCalledTimes(1);

    // Star and read-later failures also roll back cleanly.
    await act(async () => {
      await result.current.setStarred(1, true);
      await result.current.setReadLater(1, true);
    });
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.isStarred).toBe(
      false,
    );
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.readLater).toBe(
      false,
    );
    expect(qc.getQueryData<SmartCounts>(["counts"])?.starred).toBe(2);
    expect(qc.getQueryData<SmartCounts>(["counts"])?.readLater).toBe(1);
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it("clamps decremented counts at zero and preserves zero on rollback", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(
      ["article", 1],
      makeDetail(1, { feedId: 10, isRead: false }),
    );
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 0,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 0)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 0)]);

    apiMocks.markRead.mockRejectedValueOnce(new Error("disk full"));
    const onError = vi.fn();
    const { result } = renderHook(() => useArticleActions(onError), {
      wrapper: TestQueryWrapper,
    });

    await act(async () => {
      await result.current.setRead(1, true);
    });

    // Clamped at 0 optimistically AND stays 0 on rollback (does not bounce to 1).
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(0);
    expect(qc.getQueryData<Feed[]>(["feeds"])?.[0].unreadCount).toBe(0);
    expect(qc.getQueryData<Folder[]>(["folders"])?.[0].unreadCount).toBe(0);
    expect(qc.getQueryData<ArticleDetail>(["article", 1])?.isRead).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("triggers zero feed/folder/topic refetches on setStarred and setReadLater while marking lists stale with refetchType none", async () => {
    const qc = makeQueryClient();
    const a1 = makeArticle(1, { feedId: 10 });
    qc.setQueryData(["articles", "all"], { pages: [[a1]], pageParams: [0] });
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 5,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 5)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 5)]);
    qc.setQueryData(["topics"], []);
    qc.setQueryData(["topic-timeline", 1, 14], []);

    const fetchCounts = vi.fn(async () => ({
      unread: 5,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    }));
    const fetchFeeds = vi.fn(async () => [makeFeed(10, 100, 5)]);
    const fetchFolders = vi.fn(async () => [makeFolder(100, 5)]);
    const fetchTopics = vi.fn(async () => []);
    const fetchTimeline = vi.fn(async () => []);
    const fetchArticles = vi.fn(async () => ({
      pages: [[a1]],
      pageParams: [0],
    }));

    apiMocks.markStarred.mockResolvedValue(undefined);
    apiMocks.markReadLater.mockResolvedValue(undefined);

    const { result } = renderHook(
      () => {
        useQuery({ queryKey: ["counts"], queryFn: fetchCounts });
        useQuery({ queryKey: ["feeds"], queryFn: fetchFeeds });
        useQuery({ queryKey: ["folders"], queryFn: fetchFolders });
        useQuery({ queryKey: ["topics"], queryFn: fetchTopics });
        useQuery({
          queryKey: ["topic-timeline", 1, 14],
          queryFn: fetchTimeline,
        });
        useQuery({ queryKey: ["articles", "all"], queryFn: fetchArticles });
        return useArticleActions();
      },
      { wrapper: TestQueryWrapper },
    );

    fetchCounts.mockClear();
    fetchFeeds.mockClear();
    fetchFolders.mockClear();
    fetchTopics.mockClear();
    fetchTimeline.mockClear();
    fetchArticles.mockClear();

    await act(async () => {
      await result.current.setStarred(1, true);
      await result.current.setReadLater(1, true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOPIC_RECONCILE_DELAY_MS * 2);
    });

    expect(fetchCounts).not.toHaveBeenCalled();
    expect(fetchFeeds).not.toHaveBeenCalled();
    expect(fetchFolders).not.toHaveBeenCalled();
    expect(fetchTopics).not.toHaveBeenCalled();
    expect(fetchTimeline).not.toHaveBeenCalled();
    expect(fetchArticles).not.toHaveBeenCalled();
    // Open list is marked stale (`refetchType: "none"`) without active refetch.
    expect(qc.getQueryState(["articles", "all"])?.isInvalidated).toBe(true);
  });

  it("coalesces a 20-article setRead triage burst to 0 sidebar refetches and at most 1 trailing topic/timeline refetch", async () => {
    const qc = makeQueryClient();
    const articles = Array.from({ length: 20 }, (_, i) =>
      makeArticle(i + 1, { feedId: 10 }),
    );
    qc.setQueryData(["articles", "all"], {
      pages: [articles],
      pageParams: [0],
    });
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 20,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 20)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 20)]);
    qc.setQueryData(["topics"], []);
    qc.setQueryData(["topic-timeline", 1, 14], []);

    const fetchCounts = vi.fn(async () => ({
      unread: 0,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    }));
    const fetchFeeds = vi.fn(async () => [makeFeed(10, 100, 0)]);
    const fetchFolders = vi.fn(async () => [makeFolder(100, 0)]);
    const fetchTopics = vi.fn(async () => []);
    const fetchTimeline = vi.fn(async () => []);

    apiMocks.markRead.mockResolvedValue(undefined);

    const { result } = renderHook(
      () => {
        useQuery({ queryKey: ["counts"], queryFn: fetchCounts });
        useQuery({ queryKey: ["feeds"], queryFn: fetchFeeds });
        useQuery({ queryKey: ["folders"], queryFn: fetchFolders });
        useQuery({ queryKey: ["topics"], queryFn: fetchTopics });
        useQuery({
          queryKey: ["topic-timeline", 1, 14],
          queryFn: fetchTimeline,
        });
        return useArticleActions();
      },
      { wrapper: TestQueryWrapper },
    );

    fetchCounts.mockClear();
    fetchFeeds.mockClear();
    fetchFolders.mockClear();
    fetchTopics.mockClear();
    fetchTimeline.mockClear();

    // Step through 20 unread articles 100ms apart (2 seconds total burst).
    for (let i = 1; i <= 20; i++) {
      await act(async () => {
        await result.current.setRead(i, true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
    }

    // All counts reached 0 optimistically with zero sidebar/topic refetches mid-burst.
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(0);
    expect(qc.getQueryData<Feed[]>(["feeds"])?.[0].unreadCount).toBe(0);
    expect(qc.getQueryData<Folder[]>(["folders"])?.[0].unreadCount).toBe(0);
    expect(fetchTopics).toHaveBeenCalledTimes(0);
    expect(fetchTimeline).toHaveBeenCalledTimes(0);

    // After the trailing idle window settles, topics and timeline reconcile once.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOPIC_RECONCILE_DELAY_MS);
    });

    expect(fetchCounts).toHaveBeenCalledTimes(0);
    expect(fetchFeeds).toHaveBeenCalledTimes(0);
    expect(fetchFolders).toHaveBeenCalledTimes(0);
    expect(fetchTopics).toHaveBeenCalledTimes(1);
    expect(fetchTimeline).toHaveBeenCalledTimes(1);
  });

  it("falls back to debounced folder invalidation for hidden ai_dedup virtual feeds", async () => {
    const qc = makeQueryClient();
    const dedupArticle = makeArticle(99, {
      feedId: 999, // virtual ai_dedup feed absent from ["feeds"]
      sourceType: "ai_dedup",
      articleKind: "ai_merged",
    });
    qc.setQueryData(["articles", "all"], {
      pages: [[dedupArticle]],
      pageParams: [0],
    });
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 5,
      starred: 0,
      readLater: 0,
      aiDedup: 1,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 4)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 5)]);

    const fetchFolders = vi.fn(async () => [makeFolder(100, 4)]);
    const fetchFeeds = vi.fn(async () => [makeFeed(10, 100, 4)]);
    apiMocks.markRead.mockResolvedValue(undefined);

    const { result } = renderHook(
      () => {
        useQuery({ queryKey: ["feeds"], queryFn: fetchFeeds });
        useQuery({ queryKey: ["folders"], queryFn: fetchFolders });
        return useArticleActions();
      },
      { wrapper: TestQueryWrapper },
    );

    fetchFolders.mockClear();
    fetchFeeds.mockClear();

    await act(async () => {
      await result.current.setRead(99, true);
    });

    // Global unread count updated optimistically; folders not yet refetched.
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(4);
    expect(fetchFolders).toHaveBeenCalledTimes(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOPIC_RECONCILE_DELAY_MS);
    });

    expect(fetchFolders).toHaveBeenCalledTimes(1);
    expect(fetchFeeds).toHaveBeenCalledTimes(0);
  });

  it("cancels pending trailing topic invalidations when refreshAfterBulk runs", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(["article", 1], makeDetail(1, { feedId: 10 }));
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 2,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 2)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 2)]);
    qc.setQueryData(["topics"], []);

    const fetchTopics = vi.fn(async () => []);
    apiMocks.markRead.mockResolvedValue(undefined);

    const { result } = renderHook(
      () => {
        useQuery({ queryKey: ["topics"], queryFn: fetchTopics });
        return useArticleActions();
      },
      { wrapper: TestQueryWrapper },
    );
    fetchTopics.mockClear();

    await act(async () => {
      await result.current.setRead(1, true);
    });
    // Bulk refresh immediately invalidates topics and cancels the trailing timer.
    act(() => {
      result.current.refreshAfterBulk();
    });
    expect(fetchTopics).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOPIC_RECONCILE_DELAY_MS * 2);
    });
    // No duplicate refetch from the cancelled trailing timer.
    expect(fetchTopics).toHaveBeenCalledTimes(1);
  });

  it("invalidates saved-view-counts and cp-search-dsl on article mutations and bulk refresh", async () => {
    const qc = makeQueryClient();
    qc.setQueryData(["article", 1], makeDetail(1, { feedId: 10 }));
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 2,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    });
    qc.setQueryData<Feed[]>(["feeds"], [makeFeed(10, 100, 2)]);
    qc.setQueryData<Folder[]>(["folders"], [makeFolder(100, 2)]);
    qc.setQueryData(["cp-search-dsl", "state:unread"], []);

    const fetchSavedViewCounts = vi.fn(async () => []);
    apiMocks.markRead.mockResolvedValue(undefined);
    apiMocks.markStarred.mockResolvedValue(undefined);

    const { result } = renderHook(
      () => {
        useQuery({
          queryKey: ["saved-view-counts"],
          queryFn: fetchSavedViewCounts,
        });
        return useArticleActions();
      },
      { wrapper: TestQueryWrapper },
    );
    fetchSavedViewCounts.mockClear();

    await act(async () => {
      await result.current.setRead(1, true);
    });
    expect(
      qc.getQueryState(["cp-search-dsl", "state:unread"])?.isInvalidated,
    ).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOPIC_RECONCILE_DELAY_MS);
    });
    expect(fetchSavedViewCounts).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.setStarred(1, true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOPIC_RECONCILE_DELAY_MS);
    });
    expect(fetchSavedViewCounts).toHaveBeenCalledTimes(2);

    act(() => {
      result.current.refreshAfterBulk();
    });
    expect(fetchSavedViewCounts).toHaveBeenCalledTimes(3);
  });
});
