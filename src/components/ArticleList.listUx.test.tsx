// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOPIC_RECONCILE_DELAY_MS } from "../hooks/articleActions";
import i18n from "../i18n";
import { useUi } from "../store";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import { useToasts } from "../toast";
import type { ArticleSummary, SmartCounts } from "../types";
import ArticleList, {
  HOVER_MARK_READ_DELAY_MS,
  SCROLL_MARK_READ_DEBOUNCE_MS,
} from "./ArticleList";

vi.mock("./TopicDetailList", () => ({
  default: () => <div data-testid="topic-detail-mock">Topic Detail</div>,
}));

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(key: string) => Promise<string | null>>(async () => null),
  listFeeds: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn(async (): Promise<ArticleSummary[]> => []),
  articleIndex: vi.fn(async () => null),
  markRead: vi.fn(async (_id: number, _read: boolean) => {}),
  markArticlesReadIds: vi.fn(
    async (ids: number[], _read: boolean): Promise<number[]> => ids,
  ),
  setSetting: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listTopics: h.listTopics,
    listArticles: h.listArticles,
    articleIndex: h.articleIndex,
    markRead: h.markRead,
    markArticlesReadIds: h.markArticlesReadIds,
    setSetting: h.setSetting,
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({
    count,
    estimateSize,
  }: {
    count: number;
    estimateSize: () => number;
  }) => {
    const size = estimateSize();
    const items = Array.from({ length: count }, (_, i) => ({
      key: i,
      index: i,
      start: i * size,
      end: (i + 1) * size,
      size,
    }));
    return {
      getVirtualItems: () => items,
      getVirtualItemForOffset: (offset: number) =>
        items.find((item) => offset >= item.start && offset < item.end) ??
        items[0],
      measurementsCache: items,
      getOffsetForIndex: (index: number) =>
        items[index] ? ([items[index].start, "start"] as const) : undefined,
      getTotalSize: () => count * size,
      measureElement: () => {},
      scrollToIndex: () => {},
      scrollToOffset: () => {},
    };
  },
}));

function makeArticle(
  id: number,
  overrides: Partial<ArticleSummary> = {},
): ArticleSummary {
  return {
    id,
    feedId: 10,
    feedTitle: "Engineering Blog",
    sourceType: "rss",
    title: `Article Title ${id}`,
    author: null,
    snippet: `Summary snippet for article ${id}`,
    imageUrl: null,
    url: `https://example.com/posts/${id}`,
    publishedAt: "2026-12-25T10:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
    ...overrides,
  };
}

const SAMPLE_ARTICLES: ArticleSummary[] = [
  makeArticle(1, { isRead: false }),
  makeArticle(2, { isRead: false }),
  makeArticle(3, { isRead: true }),
  makeArticle(4, { isRead: false }),
  makeArticle(5, { isRead: false }),
];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  useToasts.setState({ toasts: [] });
  h.getSetting.mockReset().mockResolvedValue(null);
  h.listFeeds.mockReset().mockResolvedValue([]);
  h.listTopics.mockReset().mockResolvedValue([]);
  h.listArticles.mockReset().mockResolvedValue(SAMPLE_ARTICLES);
  h.markRead.mockReset().mockResolvedValue(undefined);
  h.markArticlesReadIds
    .mockReset()
    .mockImplementation(async (ids: number[]) => ids);
  useUi.setState((s) => ({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: null,
    multiSelectMode: false,
    selectedArticleIds: new Set(),
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
    prefs: {
      ...s.prefs,
      hideListSummary: false,
      markReadOnListScroll: false,
      markReadOnHover: false,
    },
  }));
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await flushVirtualizerTimers();
});

function renderList(
  onToast: (msg: string) => void = () => {},
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <ArticleList onToast={onToast} />
      </QueryClientProvider>,
    ),
  };
}

function mustFind<T extends Element>(el: T | null, label: string): T {
  if (!el) throw new Error(`Expected element not found: ${label}`);
  return el;
}

describe("ArticleList minimal no-summary mode & auto-mark-read UX", () => {
  it("hides article snippets in minimal mode and toggles via the toolbar button", async () => {
    const { container } = renderList();

    await waitFor(() => {
      expect(container.querySelectorAll(".art").length).toBeGreaterThan(0);
    });
    expect(container.querySelectorAll(".art-snippet").length).toBeGreaterThan(
      0,
    );

    fireEvent.click(
      mustFind(
        container.querySelector<HTMLButtonElement>(
          '[data-testid="list-more-menu-btn"]',
        ),
        "list more menu button",
      ),
    );
    const toggleBtn = mustFind(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          ".list-more-menu [role='menuitemcheckbox']",
        ),
      ).find((b) =>
        b.textContent?.includes(i18n.t("articleList.hideSummary")),
      ) ?? null,
      "hideSummary button",
    );
    expect(toggleBtn.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(useUi.getState().prefs.hideListSummary).toBe(true);
      expect(container.querySelectorAll(".art-snippet").length).toBe(0);
      expect(container.querySelector(".art.no-summary")).toBeTruthy();
    });

    const showBtn = mustFind(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          ".list-more-menu [role='menuitemcheckbox']",
        ),
      ).find((b) =>
        b.textContent?.includes(i18n.t("articleList.showSummary")),
      ) ?? null,
      "showSummary button",
    );
    expect(showBtn.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(showBtn);

    await waitFor(() => {
      expect(useUi.getState().prefs.hideListSummary).toBe(false);
      expect(container.querySelectorAll(".art-snippet").length).toBeGreaterThan(
        0,
      );
    });
  });

  it("marks unread articles as read on hover after dwell delay and cancels on mouseLeave", async () => {
    useUi.setState((s) => ({
      prefs: { ...s.prefs, markReadOnHover: true },
    }));
    const { container } = renderList();

    await waitFor(() => {
      expect(container.querySelector("#option-article-1")).toBeTruthy();
    });

    vi.useFakeTimers();

    // Quick sweep across row 1 (leave before delay) must NOT mark read.
    const row1 = mustFind(
      container.querySelector("#option-article-1"),
      "row 1",
    );
    fireEvent.mouseEnter(row1);
    act(() => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS - 100);
    });
    fireEvent.mouseLeave(row1);
    act(() => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS);
    });
    expect(h.markRead).not.toHaveBeenCalled();

    // Already-read row 3 must NOT trigger markRead even after full dwell.
    const row3 = mustFind(
      container.querySelector("#option-article-3"),
      "row 3",
    );
    fireEvent.mouseEnter(row3);
    act(() => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS + 50);
    });
    expect(h.markRead).not.toHaveBeenCalled();

    // Dwelling on unread row 2 marks it read once after the delay.
    const row2 = mustFind(
      container.querySelector("#option-article-2"),
      "row 2",
    );
    fireEvent.mouseEnter(row2);
    await act(async () => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS + 20);
      await Promise.resolve();
    });
    expect(h.markRead).toHaveBeenCalledTimes(1);
    expect(h.markRead).toHaveBeenCalledWith(2, true);
  });

  it("batches unread items scrolled past top on downward scroll without misfiring on initial render, upward scroll, or query switch", async () => {
    useUi.setState((s) => ({
      prefs: { ...s.prefs, markReadOnListScroll: true },
    }));
    const { container } = renderList();

    await waitFor(() => {
      expect(container.querySelectorAll(".art").length).toBeGreaterThan(0);
    });

    vi.useFakeTimers();

    // Initial render alone must never trigger mark-read.
    act(() => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 200);
    });
    expect(h.markArticlesReadIds).not.toHaveBeenCalled();

    const scroller = mustFind(
      container.querySelector<HTMLDivElement>(".list-scroll"),
      ".list-scroll",
    );

    // Cozy row estimate is 98px:
    // row 0 (id 1, unread): [0, 98]
    // row 1 (id 2, unread): [98, 196]
    // row 2 (id 3, read):   [196, 294]
    // Scrolling down to 300px moves rows 0, 1, 2 completely past the top edge.
    // Only unread ids [1, 2] should be queued and sent in a single batch.
    Object.defineProperty(scroller, "scrollTop", {
      value: 300,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(scroller);

    await act(async () => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
      await Promise.resolve();
    });

    expect(h.markArticlesReadIds).toHaveBeenCalledTimes(1);
    expect(h.markArticlesReadIds).toHaveBeenCalledWith([1, 2], true);

    h.markArticlesReadIds.mockClear();

    // Scrolling UP (300 -> 100) must never mark anything.
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    act(() => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
    });
    expect(h.markArticlesReadIds).not.toHaveBeenCalled();

    // Switching query cancels any pending scroll-mark queue and never misfires.
    scroller.scrollTop = 400;
    fireEvent.scroll(scroller);
    act(() => {
      useUi.setState({ query: { kind: "unread" }, queryLabel: "Unread" });
    });
    act(() => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 50);
    });
    expect(h.markArticlesReadIds).not.toHaveBeenCalled();
  });

  it("keeps markReadOnListScroll and scroll hover-dismiss working after returning from a topic view", async () => {
    useUi.setState((s) => ({
      prefs: { ...s.prefs, markReadOnListScroll: true },
    }));
    const { container, getByTestId } = renderList();

    await waitFor(() => {
      expect(container.querySelector(".list-scroll")).toBeTruthy();
    });

    // Enter a topic view so .list-scroll unmounts.
    act(() => {
      useUi.setState({
        query: { kind: "topic", value: 1 },
        queryLabel: "Topic",
      });
    });
    await waitFor(() => {
      expect(getByTestId("topic-detail-mock")).toBeTruthy();
      expect(container.querySelector(".list-scroll")).toBeNull();
    });

    // Return to the regular article list so .list-scroll remounts.
    act(() => {
      useUi.setState({ query: { kind: "all" }, queryLabel: "All" });
    });
    await waitFor(() => {
      expect(container.querySelector("#option-article-1")).toBeTruthy();
    });

    vi.useFakeTimers();

    // Hover a row long enough to open the preview popover.
    const row1 = mustFind(
      container.querySelector("#option-article-1"),
      "row 1",
    );
    fireEvent.mouseEnter(row1);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(document.querySelector(".hover-preview")).toBeTruthy();

    // Scrolling the remounted .list-scroll must both dismiss hover preview and
    // trigger markReadOnListScroll.
    const scroller = mustFind(
      container.querySelector<HTMLDivElement>(".list-scroll"),
      "remounted .list-scroll",
    );
    Object.defineProperty(scroller, "scrollTop", {
      value: 220,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(scroller);

    expect(document.querySelector(".hover-preview")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
      await Promise.resolve();
    });
    expect(h.markArticlesReadIds).toHaveBeenCalledTimes(1);
    expect(h.markArticlesReadIds).toHaveBeenCalledWith([1, 2], true);
  });

  it("ignores programmatic prepend-anchor scroll and cancels pending markReadOnHover when entering multiSelectMode", async () => {
    useUi.setState((s) => ({
      listAnchor: 50,
      prefs: {
        ...s.prefs,
        markReadOnListScroll: true,
        markReadOnHover: true,
      },
    }));

    // Initial anchor page (offset 50) followed by previous page (offset 0).
    let resolvePrevPage: ((rows: ArticleSummary[]) => void) | null = null;
    h.listArticles.mockImplementation(
      async (
        _query?: unknown,
        _unreadOnly?: unknown,
        _search?: unknown,
        _sortOldest?: unknown,
        _limit?: unknown,
        offset?: unknown,
      ) => {
        if (offset === 50) {
          return SAMPLE_ARTICLES;
        }
        return new Promise<ArticleSummary[]>((resolve) => {
          resolvePrevPage = resolve;
        });
      },
    );

    const { container } = renderList();
    await waitFor(() => {
      expect(container.querySelector("#option-article-1")).toBeTruthy();
      expect(resolvePrevPage).not.toBeNull();
    });

    vi.useFakeTimers();

    const scroller = mustFind(
      container.querySelector<HTMLDivElement>(".list-scroll"),
      ".list-scroll",
    );
    Object.defineProperty(scroller, "scrollTop", {
      value: 0,
      writable: true,
      configurable: true,
    });

    // Resolve the prepended page: prepend compensation shifts scrollTop down.
    // A scroll event fired while the prepend anchor is active must NOT mark
    // scrolled-past rows as read.
    await act(async () => {
      resolvePrevPage?.([
        makeArticle(101, { isRead: false }),
        makeArticle(102, { isRead: false }),
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    Object.defineProperty(scroller, "scrollTop", {
      value: 250,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(scroller);

    await act(async () => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 50);
      await Promise.resolve();
    });
    expect(h.markArticlesReadIds).not.toHaveBeenCalled();

    // Entering multiSelectMode mid-hover cancels the pending hover mark-read timer.
    const unreadRow = mustFind(
      container.querySelector("#option-article-101") ??
        container.querySelector("#option-article-1"),
      "unread row",
    );
    fireEvent.mouseEnter(unreadRow);
    act(() => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS - 100);
      useUi.setState({ multiSelectMode: true });
    });
    await act(async () => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS + 100);
      await Promise.resolve();
    });
    expect(h.markRead).not.toHaveBeenCalled();
  });

  it("rolls back isRead and counts with error toast when setManyRead fails, and invalidates saved-view-counts on success", async () => {
    useUi.setState((s) => ({
      prefs: { ...s.prefs, markReadOnListScroll: true },
    }));
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData<SmartCounts>(["counts"], {
      unread: 4,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");

    h.markArticlesReadIds.mockRejectedValueOnce(new Error("db write failed"));

    const { container } = renderList(() => {}, qc);
    await waitFor(() => {
      expect(container.querySelector("#option-article-1")).toBeTruthy();
    });

    vi.useFakeTimers();

    const scroller = mustFind(
      container.querySelector<HTMLDivElement>(".list-scroll"),
      ".list-scroll",
    );
    Object.defineProperty(scroller, "scrollTop", {
      value: 220,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(scroller);

    await act(async () => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.markArticlesReadIds).toHaveBeenCalledWith([1, 2], true);
    expect(
      useToasts
        .getState()
        .toasts.some(
          (t) => t.tone === "error" && t.text.includes("db write failed"),
        ),
    ).toBe(true);
    expect(
      container.querySelector("#option-article-1")?.classList.contains("read"),
    ).toBe(false);
    expect(
      container.querySelector("#option-article-2")?.classList.contains("read"),
    ).toBe(false);
    expect(qc.getQueryData<SmartCounts>(["counts"])?.unread).toBe(4);

    // Retry on success: invalidates ["saved-view-counts"] after trailing delay.
    invalidateSpy.mockClear();
    h.markArticlesReadIds.mockResolvedValueOnce([4, 5]);
    scroller.scrollTop = 500;
    fireEvent.scroll(scroller);

    await act(async () => {
      vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.markArticlesReadIds).toHaveBeenLastCalledWith([4, 5], true);

    await act(async () => {
      vi.advanceTimersByTime(TOPIC_RECONCILE_DELAY_MS + 20);
      await Promise.resolve();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["saved-view-counts"],
    });
  });

  it("maps scrolled-past gallery rows to all articles in that row without marking unscrolled rows", async () => {
    const galleryArticles: ArticleSummary[] = [
      makeArticle(1, { isRead: false }),
      makeArticle(2, { isRead: false }),
      makeArticle(3, { isRead: false }),
      makeArticle(4, { isRead: false }),
      makeArticle(5, { isRead: false }),
      makeArticle(6, { isRead: false }),
    ];
    h.listArticles.mockResolvedValue(galleryArticles);

    // 700px wide list-scroll -> 3 gallery columns (row 0: [1,2,3], row 1: [4,5,6]).
    const origClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return this.classList?.contains("list-scroll") ? 700 : 0;
      },
    });

    try {
      useUi.setState((s) => ({
        viewMode: "gallery",
        prefs: {
          ...s.prefs,
          markReadOnListScroll: true,
        },
      }));

      const { container } = renderList();
      await waitFor(() => {
        expect(container.querySelector(".art-gallery-row")).toBeTruthy();
      });

      vi.useFakeTimers();

      const scroller = mustFind(
        container.querySelector<HTMLDivElement>(".list-scroll"),
        ".list-scroll",
      );
      // Gallery rowEstimate is 236px: scrolling to 240px crosses row 0 (end = 236)
      // while row 1 (end = 472) is still visible.
      Object.defineProperty(scroller, "scrollTop", {
        value: 240,
        writable: true,
        configurable: true,
      });
      fireEvent.scroll(scroller);

      await act(async () => {
        vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(h.markArticlesReadIds).toHaveBeenCalledTimes(1);
      expect(h.markArticlesReadIds).toHaveBeenCalledWith([1, 2, 3], true);

      // Scrolling past row 1 (end = 472) marks articles [4, 5, 6].
      scroller.scrollTop = 480;
      fireEvent.scroll(scroller);

      await act(async () => {
        vi.advanceTimersByTime(SCROLL_MARK_READ_DEBOUNCE_MS + 20);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(h.markArticlesReadIds).toHaveBeenCalledTimes(2);
      expect(h.markArticlesReadIds).toHaveBeenLastCalledWith([4, 5, 6], true);
    } finally {
      if (origClientWidth) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientWidth",
          origClientWidth,
        );
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });
});
