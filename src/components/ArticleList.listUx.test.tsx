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
import i18n from "../i18n";
import { useUi } from "../store";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import type { ArticleSummary } from "../types";
import ArticleList, {
  HOVER_MARK_READ_DELAY_MS,
  SCROLL_MARK_READ_DEBOUNCE_MS,
} from "./ArticleList";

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
    return {
      getVirtualItems: () =>
        Array.from({ length: count }, (_, i) => ({
          key: i,
          index: i,
          start: i * size,
          end: (i + 1) * size,
          size,
        })),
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

function renderList() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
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

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18n.t("articleList.hideSummary")}"]`,
    );
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn?.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(toggleBtn!);

    await waitFor(() => {
      expect(useUi.getState().prefs.hideListSummary).toBe(true);
      expect(container.querySelectorAll(".art-snippet").length).toBe(0);
      expect(container.querySelector(".art.no-summary")).toBeTruthy();
    });

    const showBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18n.t("articleList.showSummary")}"]`,
    );
    expect(showBtn?.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(showBtn!);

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
    const row1 = container.querySelector("#option-article-1")!;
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
    const row3 = container.querySelector("#option-article-3")!;
    fireEvent.mouseEnter(row3);
    act(() => {
      vi.advanceTimersByTime(HOVER_MARK_READ_DELAY_MS + 50);
    });
    expect(h.markRead).not.toHaveBeenCalled();

    // Dwelling on unread row 2 marks it read once after the delay.
    const row2 = container.querySelector("#option-article-2")!;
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

    const scroller = container.querySelector<HTMLDivElement>(".list-scroll")!;
    expect(scroller).toBeTruthy();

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
});
