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
import { useDedupJob } from "../dedup";
import i18n from "../i18n";
import { useUi } from "../store";
import type { ArticleSummary } from "../types";
import ArticleList from "./ArticleList";

// The dedup banner's prev/next stepper: after a run, the open article is one of
// the run's merged digests and the two buttons walk them in creation order.

const h = vi.hoisted(() => ({
  getSetting: vi.fn(async () => null),
  listFeeds: vi.fn(async () => []),
  listArticles: vi.fn(async () => [] as ArticleSummary[]),
  articleIndex: vi.fn(async () => null),
  markAllRead: vi.fn(async () => [] as number[]),
  setSetting: vi.fn(async () => {}),
  dedupCleanupDigests: vi.fn(async () => ({
    removedCount: 2,
    removedArticleIds: [11, 12],
  })),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listArticles: h.listArticles,
    articleIndex: h.articleIndex,
    markAllRead: h.markAllRead,
    setSetting: h.setSetting,
    dedupCleanupDigests: h.dedupCleanupDigests,
  };
});

const makeArticle = (id: number): ArticleSummary => ({
  id,
  feedId: 1,
  feedTitle: "Feed",
  sourceType: "rss",
  title: `Digest ${id}`,
  author: null,
  snippet: null,
  imageUrl: null,
  url: null,
  publishedAt: null,
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "ai_merged",
  mergedSourceCount: 2,
});

const MERGED = [11, 12, 13];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.listArticles.mockResolvedValue(MERGED.map(makeArticle));
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: 12,
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
  });
  useDedupJob.setState({
    phase: "done",
    runId: "run-1",
    clusterCount: 3,
    mergedSourceCount: 6,
    failedCount: 0,
    cancelled: false,
    firstMergedArticleId: 11,
    mergedArticleIds: MERGED,
  });
});

afterEach(() => {
  cleanup();
  useDedupJob.getState().dismissBanner();
});

const renderBar = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
};

describe("ArticleList dedup banner prev/next", () => {
  it("steps through the run's merged digests from the open article", async () => {
    const { getByText } = renderBar();
    const next = await waitFor(() => getByText(i18n.t("dedup.next")));
    const prev = getByText(i18n.t("dedup.prev"));

    // Open article is index 1 of [11, 12, 13].
    expect((prev as HTMLButtonElement).disabled).toBe(false);
    expect((next as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(next);
    expect(useUi.getState().selectedArticleId).toBe(13);
    await waitFor(() =>
      expect(
        (getByText(i18n.t("dedup.next")) as HTMLButtonElement).disabled,
      ).toBe(true),
    );

    fireEvent.click(getByText(i18n.t("dedup.prev")));
    expect(useUi.getState().selectedArticleId).toBe(12);
  });

  it("disables prev at the first digest and next from an unrelated article starts at the top", async () => {
    act(() => useUi.setState({ selectedArticleId: 11 }));
    const { getByText } = renderBar();
    const prev = await waitFor(() => getByText(i18n.t("dedup.prev")));
    expect((prev as HTMLButtonElement).disabled).toBe(true);

    // Not one of the run's digests → next opens the first.
    act(() => useUi.setState({ selectedArticleId: 999 }));
    fireEvent.click(getByText(i18n.t("dedup.next")));
    expect(useUi.getState().selectedArticleId).toBe(11);
  });

  it("shows Clean read in aiDedup view toolbar and prunes deleted digests after confirmation", async () => {
    h.dedupCleanupDigests.mockClear().mockResolvedValue({
      removedCount: 2,
      removedArticleIds: [11, 12],
    });
    act(() =>
      useUi.setState({
        query: { kind: "aiDedup" },
        queryLabel: "AI Merged",
        selectedArticleId: 12,
      }),
    );

    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole } = render(
      <QueryClientProvider client={qc}>
        <ArticleList onToast={onToast} />
      </QueryClientProvider>,
    );

    const cleanBtn = await waitFor(() =>
      getByRole("button", { name: i18n.t("dedup.cleanReadBtn") }),
    );
    fireEvent.click(cleanBtn);

    const dialog = getByRole("alertdialog");
    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === i18n.t("dedup.cleanReadBtn"),
    );
    expect(confirmBtn).toBeTruthy();
    fireEvent.click(confirmBtn!);

    await waitFor(() => {
      expect(h.dedupCleanupDigests).toHaveBeenCalledWith("read");
      expect(useUi.getState().selectedArticleId).toBeNull();
      expect(useDedupJob.getState().mergedArticleIds).toEqual([13]);
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("dedup.cleanupDoneToast", { count: 2 }),
      );
    });
  });
});
