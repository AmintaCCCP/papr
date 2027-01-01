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
import ArticleList from "./ArticleList";

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(key: string) => Promise<string | null>>(async () => null),
  listFeeds: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn(async () => [] as ArticleSummary[]),
  articleIndex: vi.fn(async () => null),
  markAllRead: vi.fn(async () => [] as number[]),
  markDirectionRead: vi.fn(async () => [] as number[]),
  markArticlesRead: vi.fn(async () => 0),
  markArticlesReadIds: vi.fn(async () => [] as number[]),
  markArticlesStarred: vi.fn(async () => 0),
  markArticlesReadLater: vi.fn(async () => 0),
  setSetting: vi.fn(async () => {}),
  triageGetCounts: vi.fn(async () => ({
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
    articleIndex: h.articleIndex,
    markAllRead: h.markAllRead,
    markDirectionRead: h.markDirectionRead,
    markArticlesRead: h.markArticlesRead,
    markArticlesReadIds: h.markArticlesReadIds,
    markArticlesStarred: h.markArticlesStarred,
    markArticlesReadLater: h.markArticlesReadLater,
    setSetting: h.setSetting,
    triageGetCounts: h.triageGetCounts,
  };
});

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

function makeArticle(
  id: number,
  overrides: Partial<ArticleSummary> = {},
): ArticleSummary {
  return {
    id,
    feedId: 1,
    feedTitle: "Example Feed",
    sourceType: "rss",
    title: `Article ${id}`,
    url: `https://example.com/${id}`,
    author: "Author",
    snippet: `Snippet ${id}`,
    publishedAt: "2026-06-01T00:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    imageUrl: null,
    articleKind: "standard",
    mergedSourceCount: 0,
    triage: null,
    ...overrides,
  };
}

// jsdom has zero layout dimensions; stub scroll container height so the
// virtualizer renders our test rows.
const origGetBoundingClientRect = Element.prototype.getBoundingClientRect;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  Element.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 380,
      bottom: 600,
      width: 380,
      height: 600,
      toJSON: () => {},
    }) as DOMRect;
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    value: 600,
  });

  h.getSetting.mockReset().mockResolvedValue(null);
  h.listFeeds.mockReset().mockResolvedValue([]);
  h.listTopics.mockReset().mockResolvedValue([]);
  h.listArticles
    .mockReset()
    .mockResolvedValue([makeArticle(1), makeArticle(2), makeArticle(3)]);
  h.markAllRead.mockReset().mockResolvedValue([1, 2, 3]);
  h.markDirectionRead.mockReset().mockResolvedValue([1, 2]);
  h.markArticlesRead.mockReset().mockResolvedValue(2);
  h.markArticlesReadIds.mockReset().mockResolvedValue([1, 2]);
  h.markArticlesStarred.mockReset().mockResolvedValue(2);
  h.markArticlesReadLater.mockReset().mockResolvedValue(2);

  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    triageFilter: "all",
    topicViewMode: "list",
    listAnchor: 0,
    selectedArticleId: null,
    multiSelectMode: false,
    selectedArticleIds: new Set<number>(),
    selectionAnchorId: null,
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
  });
});

afterEach(async () => {
  Element.prototype.getBoundingClientRect = origGetBoundingClientRect;
  cleanup();
  useToasts.getState().clear();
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

describe("ArticleList multi-select, directional mark-read, and Undo", () => {
  it("supports toolbar Select toggle, Shift+click range selection, floating bulk bar actions, and Escape exit", async () => {
    const { getByRole, findByText, queryByRole } = renderList();
    const row1 = await findByText("Article 1");
    const row3 = await findByText("Article 3");

    // Enter select mode via the consolidated More menu.
    fireEvent.click(
      document.querySelector('[data-testid="list-more-menu-btn"]')!,
    );
    const selectBtn = getByRole("menuitemcheckbox", {
      name: i18n.t("articleList.selectMode"),
    });
    fireEvent.click(selectBtn);
    expect(useUi.getState().multiSelectMode).toBe(true);

    // Click row 1, then Shift+click row 3 to select range 1..3.
    fireEvent.click(row1);
    expect(Array.from(useUi.getState().selectedArticleIds)).toEqual([1]);

    fireEvent.click(row3, { shiftKey: true });
    expect(
      Array.from(useUi.getState().selectedArticleIds).sort((a, b) => a - b),
    ).toEqual([1, 2, 3]);

    // Floating bulk action bar appears with selected count.
    const bulkBar = getByRole("toolbar", {
      name: i18n.t("articleList.bulkSelectedCount", { count: 3 }),
    });
    expect(bulkBar).toBeTruthy();

    // Batch star selected articles.
    const starBtn = getByRole("button", {
      name: i18n.t("articleList.bulkStar"),
    });
    fireEvent.click(starBtn);
    await waitFor(() => {
      expect(h.markArticlesStarred).toHaveBeenCalledWith([1, 2, 3], true);
      expect(useUi.getState().selectedArticleIds.size).toBe(0);
      expect(useUi.getState().multiSelectMode).toBe(false);
    });
    expect(queryByRole("toolbar")).toBeNull();

    // Cmd/Ctrl+click enters multi-select and Escape exits cleanly.
    fireEvent.click(row1, { metaKey: true });
    expect(useUi.getState().multiSelectMode).toBe(true);
    expect(Array.from(useUi.getState().selectedArticleIds)).toEqual([1]);

    const listbox = getByRole("listbox");
    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(useUi.getState().multiSelectMode).toBe(false);
    expect(useUi.getState().selectedArticleIds.size).toBe(0);
  });

  it("clears multi-select state when switching feeds, views, or filters", () => {
    act(() => {
      useUi.getState().toggleArticleSelection(1);
      useUi.getState().toggleArticleSelection(2);
    });
    expect(useUi.getState().selectedArticleIds.size).toBe(2);

    act(() => {
      useUi.getState().select({ kind: "feed", value: 42 }, "Feed 42");
    });
    expect(useUi.getState().multiSelectMode).toBe(false);
    expect(useUi.getState().selectedArticleIds.size).toBe(0);
    expect(useUi.getState().selectionAnchorId).toBeNull();

    act(() => {
      useUi.getState().toggleArticleSelection(5);
      useUi.getState().toggleSort();
    });
    expect(useUi.getState().selectedArticleIds.size).toBe(0);
  });

  it("exposes Mark Above/Below as Read in row context menu and surfaces an Undo toast", async () => {
    const { findByText, findByRole } = renderList();
    const row2 = await findByText("Article 2");

    fireEvent.contextMenu(row2);
    const markBelowItem = await findByRole("menuitem", {
      name: i18n.t("articleList.menuMarkBelowRead"),
    });
    fireEvent.click(markBelowItem);

    await waitFor(() => {
      expect(h.markDirectionRead).toHaveBeenCalledWith(
        { kind: "all" },
        false,
        false,
        "all",
        2,
        "below",
      );
    });

    // Priority "undo" toast appears and clicking its action restores exact changed IDs.
    await waitFor(() => {
      const undoToast = useToasts
        .getState()
        .toasts.find((t) => t.priority === "undo");
      expect(undoToast).toBeTruthy();
      expect(undoToast?.action?.label).toBe(i18n.t("common.undo"));
      undoToast?.action?.run();
    });

    await waitFor(() => {
      expect(h.markArticlesRead).toHaveBeenCalledWith([1, 2], false);
    });
  });

  it("surfaces an Undo toast after global markAllRead and restores exact IDs", async () => {
    const { getByRole, findByRole } = renderList();
    const toolbarBtn = getByRole("button", {
      name: i18n.t("articleList.markAllRead"),
    });
    fireEvent.click(toolbarBtn);
    const confirmBtn = await findByRole("button", { name: "Mark all read" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(h.markAllRead).toHaveBeenCalledTimes(1);
      const undoToast = useToasts
        .getState()
        .toasts.find((t) => t.priority === "undo");
      expect(undoToast).toBeTruthy();
      undoToast?.action?.run();
    });

    await waitFor(() => {
      expect(h.markArticlesRead).toHaveBeenCalledWith([1, 2, 3], false);
    });
  });

  it("renders bulk action bar in empty multiSelectMode with disabled mutations and docks it before TriageDrawer", async () => {
    h.triageGetCounts.mockResolvedValue({
      allVisible: 3,
      pick: 1,
      untriaged: 0,
      lowReview: 2,
      failed: 0,
    });
    const { container, findByText, getByRole, queryByRole } = renderList();
    await findByText("Article 1");

    // Enter multi-select mode with zero rows selected.
    fireEvent.click(
      container.querySelector('[data-testid="list-more-menu-btn"]')!,
    );
    const selectBtn = getByRole("menuitemcheckbox", {
      name: i18n.t("articleList.selectMode"),
    });
    fireEvent.click(selectBtn);

    const bulkBar = getByRole("toolbar", {
      name: i18n.t("articleList.bulkSelectedCount", { count: 0 }),
    });
    expect(bulkBar).toBeTruthy();

    // Four bulk mutation buttons are disabled when selection is empty.
    for (const key of [
      "articleList.bulkMarkRead",
      "articleList.bulkMarkUnread",
      "articleList.bulkStar",
      "articleList.bulkReadLater",
    ] as const) {
      const btn = getByRole("button", {
        name: i18n.t(key),
      }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    }

    // Select All Loaded and Clear stay enabled.
    const selectAllBtn = getByRole("button", {
      name: i18n.t("articleList.bulkSelectAllLoaded"),
    }) as HTMLButtonElement;
    const clearBtn = getByRole("button", {
      name: i18n.t("articleList.bulkClearSelection"),
    }) as HTMLButtonElement;
    expect(selectAllBtn.disabled).toBe(false);
    expect(clearBtn.disabled).toBe(false);

    // When TriageDrawer is mounted (lowReview > 0), .bulk-action-bar appears
    // before .triage-drawer in DOM order so both stack in flow without overlap.
    await waitFor(() => {
      const drawer = container.querySelector(".triage-drawer");
      expect(drawer).toBeTruthy();
      expect(
        bulkBar.compareDocumentPosition(drawer as Node) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    // Clear exits empty multi-select mode cleanly.
    fireEvent.click(clearBtn);
    expect(useUi.getState().multiSelectMode).toBe(false);
    expect(queryByRole("toolbar")).toBeNull();
  });
});
