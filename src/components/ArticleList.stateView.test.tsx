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
import { useToasts } from "../toast";
import type { ArticleSummary } from "../types";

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
    scrollToIndex: () => {},
    scrollToOffset: () => {},
  }),
}));

import ArticleList from "./ArticleList";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

const makeArticle = (id: number): ArticleSummary => ({
  id,
  feedId: 1,
  feedTitle: "Feed",
  sourceType: "rss",
  title: `Article ${id}`,
  author: null,
  snippet: null,
  imageUrl: null,
  url: null,
  publishedAt: "2026-12-16T00:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: null,
});

const h = vi.hoisted(() => ({
  getSetting: vi.fn(async () => null),
  listFeeds: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn(
    async (
      _q?: unknown,
      _unreadOnly?: boolean,
      _search?: string | null,
      _sortOldest?: boolean,
      _limit?: number,
      _offset?: number,
      _triage?: string,
    ) => [] as ArticleSummary[],
  ),
  markAllRead: vi.fn(async () => 3),
  triageCounts: vi.fn(async () => ({
    allVisible: 0,
    pick: 0,
    untriaged: 0,
    lowReview: 0,
    failed: 0,
  })),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listTopics: h.listTopics,
    listArticles: h.listArticles,
    markAllRead: h.markAllRead,
    triageGetCounts: h.triageCounts,
  };
});

function renderList() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
}

describe("ArticleList StateView, PaginationFooter, and guarded markAll", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.setState({ current: null });
    useUi.setState({
      query: { kind: "all" },
      queryLabel: "All",
      unreadOnly: false,
      sortOldest: false,
      triageFilter: "all",
      topicViewMode: "list",
      selectedArticleId: null,
    });
    h.getSetting.mockReset().mockResolvedValue(null);
    h.listFeeds.mockReset().mockResolvedValue([]);
    h.listTopics.mockReset().mockResolvedValue([]);
    h.listArticles.mockReset().mockResolvedValue([]);
    h.markAllRead.mockReset().mockResolvedValue(3);
  });

  afterEach(async () => {
    cleanup();
    useToasts.setState({ current: null });
    await flushVirtualizerTimers();
  });

  it("shows Reset filters button when unreadOnly or triageFilter hides all articles", async () => {
    useUi.setState({ unreadOnly: true, triageFilter: "pick" });
    h.listArticles.mockImplementation(
      async (_q, unreadOnly, _search, _sortOldest, _limit, _offset, triage) => {
        if (unreadOnly || triage === "pick") return [];
        return [makeArticle(1)];
      },
    );

    const { findByRole } = renderList();
    const resetBtn = await findByRole("button", { name: "Reset filters" });
    fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(useUi.getState().unreadOnly).toBe(false);
      expect(useUi.getState().triageFilter).toBe("all");
    });
  });

  it("guards markAll with confirmation dialog and disables repeat clicks while in flight", async () => {
    let resolveMark!: (n: number) => void;
    h.markAllRead.mockImplementationOnce(
      () =>
        new Promise<number>((res) => {
          resolveMark = res;
        }),
    );

    const { getByRole, findByRole } = renderList();
    const toolbarBtn = getByRole("button", {
      name: i18n.t("articleList.markAllRead"),
    }) as HTMLButtonElement;

    fireEvent.click(toolbarBtn);
    const confirmBtn = await findByRole("button", { name: "Mark all read" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(h.markAllRead).toHaveBeenCalledTimes(1);
      expect(toolbarBtn.disabled).toBe(true);
    });

    // Repeat clicks while in flight are ignored.
    fireEvent.click(toolbarBtn);
    expect(h.markAllRead).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveMark(5);
    });

    await waitFor(() => {
      expect(toolbarBtn.disabled).toBe(false);
    });
  });

  it("renders PaginationFooter loading and retry states outside the virtualized listbox", async () => {
    let pageCalls = 0;
    let rejectSecondPage!: (err: Error) => void;
    const firstPage = Array.from({ length: 60 }, (_, i) => makeArticle(i + 1));

    h.listArticles.mockImplementation(
      async (_q, _unreadOnly, _search, _sortOldest, _limit, offset) => {
        pageCalls += 1;
        if ((offset ?? 0) === 0) return firstPage;
        if (pageCalls === 2) {
          return new Promise<ArticleSummary[]>((_res, rej) => {
            rejectSecondPage = rej;
          });
        }
        return [makeArticle(61)];
      },
    );

    const { container, findByRole } = renderList();
    await waitFor(() => expect(pageCalls).toBeGreaterThanOrEqual(2));

    // Loading footer rendered outside role="listbox"
    const listbox = container.querySelector('[role="listbox"]')!;
    const loadingFooter = container.querySelector(".pagination-footer-loading");
    expect(loadingFooter).toBeTruthy();
    expect(listbox.contains(loadingFooter)).toBe(false);

    await act(async () => {
      rejectSecondPage(new Error("page 2 failed"));
    });

    const retryBtn = await findByRole("button", { name: "Retry" });
    expect(listbox.contains(retryBtn)).toBe(false);
    fireEvent.click(retryBtn);

    await waitFor(() => expect(pageCalls).toBeGreaterThanOrEqual(3));
  });
});
