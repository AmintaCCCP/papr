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
  it("steps through the run's merged digests from the open article using compact icon buttons", async () => {
    const { getByRole, container } = renderBar();
    const next = await waitFor(() =>
      getByRole("button", { name: i18n.t("dedup.next") }),
    );
    const prev = getByRole("button", { name: i18n.t("dedup.prev") });
    const openFirst = getByRole("button", {
      name: i18n.t("dedup.openFirst"),
    });
    const undoRun = getByRole("button", { name: i18n.t("dedup.undoRun") });
    const closeBtn = getByRole("button", { name: i18n.t("common.close") });

    // Every dedup banner action is an icon-only ghost button with title + aria-label.
    for (const [btn, label] of [
      [openFirst, i18n.t("dedup.openFirst")],
      [prev, i18n.t("dedup.prev")],
      [next, i18n.t("dedup.next")],
      [undoRun, i18n.t("dedup.undoRun")],
      [closeBtn, i18n.t("common.close")],
    ] as const) {
      expect(btn.className).toContain("tb-btn");
      expect(btn.getAttribute("aria-label")).toBe(label);
      expect(btn.getAttribute("title")).toBe(label);
      expect(btn.textContent?.trim()).toBe("");
      expect(btn.querySelector("svg")).toBeTruthy();
    }

    const statusText = container.querySelector(".list-dedup-bar-text");
    expect(statusText?.getAttribute("title")).toContain(
      i18n.t("dedup.doneSummary", { sources: 6, clusters: 3 }),
    );

    // Open article is index 1 of [11, 12, 13].
    expect((prev as HTMLButtonElement).disabled).toBe(false);
    expect((next as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(next);
    expect(useUi.getState().selectedArticleId).toBe(13);
    await waitFor(() =>
      expect(
        (
          getByRole("button", {
            name: i18n.t("dedup.next"),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true),
    );

    fireEvent.click(getByRole("button", { name: i18n.t("dedup.prev") }));
    expect(useUi.getState().selectedArticleId).toBe(12);

    fireEvent.click(openFirst);
    expect(useUi.getState().selectedArticleId).toBe(11);

    fireEvent.click(closeBtn);
    expect(useDedupJob.getState().phase).toBe("idle");
  });

  it("disables prev at the first digest and next from an unrelated article starts at the top", async () => {
    act(() => useUi.setState({ selectedArticleId: 11 }));
    const { getByRole } = renderBar();
    const prev = await waitFor(() =>
      getByRole("button", { name: i18n.t("dedup.prev") }),
    );
    expect((prev as HTMLButtonElement).disabled).toBe(true);

    // Not one of the run's digests → next opens the first.
    act(() => useUi.setState({ selectedArticleId: 999 }));
    fireEvent.click(getByRole("button", { name: i18n.t("dedup.next") }));
    expect(useUi.getState().selectedArticleId).toBe(11);
  });

  it("renders a compact icon cancel button with tooltip and aria-label while scanning", async () => {
    act(() =>
      useDedupJob.setState({
        phase: "scanning",
        candidateCount: 18,
      }),
    );
    const { getByRole } = renderBar();
    const cancelBtn = await waitFor(() =>
      getByRole("button", { name: i18n.t("dedup.cancel") }),
    );
    expect(cancelBtn.className).toContain("tb-btn");
    expect(cancelBtn.getAttribute("aria-label")).toBe(i18n.t("dedup.cancel"));
    expect(cancelBtn.getAttribute("title")).toBe(i18n.t("dedup.cancel"));
    expect(cancelBtn.textContent?.trim()).toBe("");
    expect(cancelBtn.querySelector("svg")).toBeTruthy();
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
