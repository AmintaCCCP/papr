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
import ArticleList from "./ArticleList";
import Reader from "./Reader";

// The AI-dedup navigation loop, executed against the real Reader + ArticleList
// components: a merged digest cites its source articles with `papr://article/<id>`
// links; clicking one must hop in-app (never the external browser), push the
// reading position onto the reader back stack, and return via the sticky back
// bar with the scroll restore booked exactly once — all while the list's
// "unread only" filter stays untouched (the cited original is read by then, so
// the list's auto-toggle must NOT fire).

const h = vi.hoisted(() => {
  // The AI-merged digest: no source URL, hidden ai_dedup virtual source, a
  // body citation link to the original article, one merged source.
  const mergedArticle = {
    id: 101,
    feedId: 9001,
    feedTitle: "AI Merged",
    sourceType: "ai_dedup" as const,
    title: "Merged: Big Launch",
    author: null,
    url: null,
    contentHtml:
      '<p>Opening paragraph.</p><p>Cited: <a href="papr://article/202">[1]</a></p>',
    extractedHtml: null,
    imageUrl: null,
    publishedAt: null,
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "ai_merged" as const,
    mergedSources: [
      {
        position: 1,
        articleId: 202,
        title: "Original: Big Launch",
        feedTitle: "The Source",
        url: "https://example.com/202",
        publishedAt: null,
      },
    ],
  };

  // The cited original (already read — the merge marked it).
  const originalArticle = {
    id: 202,
    feedId: 1,
    feedTitle: "The Source",
    sourceType: "rss" as const,
    title: "Original: Big Launch",
    author: null,
    url: "https://example.com/202",
    contentHtml: "<p>original body</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: null,
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard" as const,
    mergedSources: [],
  };

  // ArticleList rows for the unread-only guard scenario — none carries the
  // selected id 999, so the locate effect would want to drop the filter.
  const listRow = (id: number) => ({
    id,
    feedId: 1,
    feedTitle: "The Source",
    sourceType: "rss" as const,
    title: `Article ${id}`,
    author: null,
    snippet: null,
    imageUrl: null,
    url: null,
    publishedAt: null,
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard" as const,
    mergedSourceCount: 0,
  });

  return {
    mergedArticle,
    originalArticle,
    listRow,
    getArticle: vi.fn(),
    openUrl: vi.fn(async () => {}),
    dedupUndoMerge: vi.fn(async () => ({
      removedMergedCount: 1,
      restoredArticleIds: [202],
    })),
    dedupDeleteDigest: vi.fn(async () => 1),
    listArticles: vi.fn(),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: h.getArticle,
    listFeeds: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    extractFulltext: vi.fn(),
    markRead: vi.fn(async () => {}),
    dedupUndoMerge: h.dedupUndoMerge,
    dedupDeleteDigest: h.dedupDeleteDigest,
    listArticles: h.listArticles,
    articleIndex: vi.fn(async () => null),
    markAllRead: vi.fn(async () => [] as number[]),
    setSetting: vi.fn(async () => {}),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: h.openUrl }));

// jsdom gaps the reader's render path touches.
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

// The pristine store action — tests swap `toggleUnreadOnly` for a spy, and the
// module-level store survives between tests, so it must be restored here.
const realToggleUnreadOnly = useUi.getState().toggleUnreadOnly;

const renderWithQc = (ui: React.ReactElement) => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

describe("Reader dedup navigation (citations, back stack, unread-only guard)", () => {
  // No vitest globals → RTL's auto-cleanup never registered; without this a
  // Reader left mounted by one test keeps reacting to the next test's store
  // state (e.g. refetching ["article", <new id>] with a bare mock).
  afterEach(cleanup);

  beforeEach(() => {
    h.getArticle.mockReset();
    h.getArticle.mockImplementation(async () => h.originalArticle);
    h.openUrl.mockClear();
    h.dedupUndoMerge.mockClear();
    h.listArticles.mockReset();
    useUi.setState({
      query: { kind: "all" },
      queryLabel: "All Articles",
      selectedArticleId: null,
      unreadOnly: false,
      readerBackStack: [],
      pendingRestoreScrollTop: null,
      toggleUnreadOnly: realToggleUnreadOnly,
    });
  });

  it("renders the merged banner with an undo control for an ai_merged article", async () => {
    h.getArticle.mockImplementation(async () => h.mergedArticle);
    useUi.setState({ selectedArticleId: 101 });
    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const banner = await waitFor(() => {
      const el = container.querySelector(".reader-merged-banner");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(banner.textContent).toContain(
      i18n.t("dedup.mergedBanner", { count: 1 }),
    );
    const undo = container.querySelector(
      ".reader-merged-undo",
    ) as HTMLButtonElement;
    expect(undo).toBeTruthy();
    expect(undo.textContent).toBe(i18n.t("dedup.undoMerge"));

    // The hidden ai_dedup virtual source is a plain label — no clickable
    // feed-jump button pointing at a sidebar-invisible query.
    expect(container.querySelector("span.article-feed")).toBeTruthy();
    expect(container.querySelector("button.article-feed")).toBeNull();
  });

  it("hops to a cited article in-app (no browser open) and pushes the back stack", async () => {
    h.getArticle.mockImplementation(async (id: number) =>
      id === 202 ? h.originalArticle : h.mergedArticle,
    );
    useUi.setState({ selectedArticleId: 101 });
    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    await waitFor(() =>
      expect(container.querySelector(".article-body")).toBeTruthy(),
    );
    const cite = container.querySelector('a[href="papr://article/202"]');
    expect(cite).toBeTruthy();
    fireEvent.click(cite!);

    await waitFor(() => expect(useUi.getState().selectedArticleId).toBe(202));
    // The citation hop is fully in-app — the system browser must never open.
    expect(h.openUrl).not.toHaveBeenCalled();
    const stack = useUi.getState().readerBackStack;
    expect(stack).toHaveLength(1);
    expect(stack[0].articleId).toBe(101);
    expect(stack[0].isMergedDigest).toBe(true);
    expect(stack[0].title).toBe("Merged: Big Launch");
  });

  it("shows the sticky back bar, and returning clears the stack and books the scroll restore", async () => {
    h.getArticle.mockImplementation(async (id: number) =>
      id === 202 ? h.originalArticle : h.mergedArticle,
    );
    useUi.setState({
      selectedArticleId: 202,
      readerBackStack: [
        {
          articleId: 101,
          title: "Merged: Big Launch",
          scrollTop: 640,
          isMergedDigest: true,
        },
      ],
    });
    const { container } = renderWithQc(<Reader onToast={() => {}} />);

    const bar = await waitFor(() => {
      const el = container.querySelector(".reader-back-bar");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(bar.textContent).toContain(
      i18n.t("dedup.backToMerged", { title: "Merged: Big Launch" }),
    );

    fireEvent.click(container.querySelector(".reader-back-btn")!);
    expect(useUi.getState().selectedArticleId).toBe(101);
    expect(useUi.getState().readerBackStack).toHaveLength(0);
    // The booked restore is consumed exactly once the merged article's detail
    // has loaded (the reader's layout effect). The booking itself ({…, 640})
    // is covered deterministically by the store-contract test below.
    await waitFor(() =>
      expect(useUi.getState().pendingRestoreScrollTop).toBeNull(),
    );
  });

  it("caps the back stack at 10 and books the exact restore on return (store contract)", () => {
    act(() => {
      for (let i = 0; i < 12; i++) {
        useUi.getState().jumpToCitedArticle(1000 + i, {
          articleId: i,
          title: `Article ${i}`,
          scrollTop: i * 10,
          isMergedDigest: i % 2 === 0,
        });
      }
    });
    expect(useUi.getState().readerBackStack).toHaveLength(10);
    // Oldest hops fell off; the top remembers where we came from.
    expect(useUi.getState().readerBackStack[0].articleId).toBe(2);

    act(() => {
      useUi.getState().returnToPreviousArticle();
    });
    expect(useUi.getState().selectedArticleId).toBe(11);
    expect(useUi.getState().readerBackStack).toHaveLength(9);
    expect(useUi.getState().pendingRestoreScrollTop).toEqual({
      articleId: 11,
      scrollTop: 110,
    });

    act(() => {
      useUi.getState().consumeRestoreScrollTop();
    });
    expect(useUi.getState().pendingRestoreScrollTop).toBeNull();

    // Any plain navigation away drops the whole stack (no stale back bar).
    act(() => {
      useUi.getState().select({ kind: "feed", value: 1 }, "The Source");
    });
    expect(useUi.getState().readerBackStack).toHaveLength(0);
    expect(useUi.getState().pendingRestoreScrollTop).toBeNull();
  });

  it("does not drop the unread-only filter while a citation back stack is active", async () => {
    h.listArticles.mockImplementation(async () => [
      h.listRow(1),
      h.listRow(2),
      h.listRow(3),
    ]);

    // Control: the identical situation without a back stack forces the filter
    // off (selected 999 is not in the unread window) — proving the guard below
    // is what holds the filter, not an unrelated short-circuit.
    const toggleSpy = vi.fn();
    useUi.setState({
      unreadOnly: true,
      selectedArticleId: 999,
      toggleUnreadOnly: toggleSpy,
    });
    const control = renderWithQc(<ArticleList onToast={() => {}} />);
    await waitFor(() => expect(toggleSpy).toHaveBeenCalled());
    control.unmount();

    const guardedSpy = vi.fn();
    useUi.setState({
      unreadOnly: true,
      selectedArticleId: 999,
      toggleUnreadOnly: guardedSpy,
      readerBackStack: [
        {
          articleId: 101,
          title: "Merged: Big Launch",
          scrollTop: 640,
          isMergedDigest: true,
        },
      ],
    });
    renderWithQc(<ArticleList onToast={() => {}} />);
    // Several settle windows — the guard must hold across the article fetch
    // and the list data landing, not just the first render pass.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(guardedSpy).not.toHaveBeenCalled();
    expect(useUi.getState().unreadOnly).toBe(true);
  });

  it("confirms and deletes a single AI-merged digest from the reader banner", async () => {
    h.dedupDeleteDigest.mockClear().mockResolvedValue(1);
    h.getArticle.mockImplementation(async (id: number) =>
      id === 101 ? h.mergedArticle : h.originalArticle,
    );
    useUi.setState({ selectedArticleId: 101, readerBackStack: [] });
    const onToast = vi.fn();

    const { getByRole, queryByRole } = renderWithQc(
      <Reader onToast={onToast} />,
    );

    const deleteBtn = await waitFor(() =>
      getByRole("button", { name: i18n.t("dedup.deleteDigest") }),
    );
    fireEvent.click(deleteBtn);

    const dialog = getByRole("alertdialog");
    expect(dialog).toBeTruthy();

    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === i18n.t("dedup.deleteDigest"),
    );
    expect(confirmBtn).toBeTruthy();
    fireEvent.click(confirmBtn!);

    await waitFor(() => {
      expect(h.dedupDeleteDigest).toHaveBeenCalledWith(101);
      expect(useUi.getState().selectedArticleId).toBeNull();
      expect(onToast).toHaveBeenCalledWith(i18n.t("dedup.deletedToast"));
      expect(queryByRole("alertdialog")).toBeNull();
    });
  });
});
