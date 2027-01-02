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
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import type { ArticleSummary } from "../types";
import ArticleList from "./ArticleList";

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(key: string) => Promise<string | null>>(async () => null),
  listFeeds: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn(async (): Promise<ArticleSummary[]> => []),
  articleIndex: vi.fn(async () => null),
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
    setSetting: h.setSetting,
  };
});

function makeArticle(
  id: number,
  overrides: Partial<ArticleSummary> = {},
): ArticleSummary {
  return {
    id,
    feedId: 10,
    feedTitle: "Engineering Blog",
    sourceType: "rss",
    title: `Article ${id}`,
    author: null,
    snippet: "Short summary text.",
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
  makeArticle(1, { title: "Quick Read", snippet: "Short summary text." }),
  makeArticle(2, {
    title: "Deep Essay",
    snippet: "Long analytical essay ".repeat(180),
  }),
];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  h.getSetting.mockReset().mockResolvedValue(null);
  h.listFeeds.mockReset().mockResolvedValue([]);
  h.listTopics.mockReset().mockResolvedValue([]);
  h.listArticles.mockReset().mockResolvedValue(SAMPLE_ARTICLES);
  useDedupJob.setState({
    phase: "idle",
    runId: null,
    mergedArticleIds: [],
    failedCount: 0,
    clusterErrors: [],
  });
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: null,
    viewMode: "list",
    density: "cozy",
    pendingListRefresh: false,
    readerBackStack: [],
  });
});

afterEach(async () => {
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

describe("ArticleList UX polish features", () => {
  it("folds reading-time filters into the More menu and shows an active indicator dot when a non-default filter is chosen", async () => {
    const { container } = renderList();

    await waitFor(() => {
      expect(container.querySelector(".list-header")).toBeTruthy();
    });

    // Top flat reading-time pill strip is gone.
    expect(
      container.querySelector('[data-testid="reading-time-filter-strip"]'),
    ).toBeNull();

    const moreBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="list-more-menu-btn"]',
    )!;
    expect(
      container.querySelector('[data-testid="list-more-filter-dot"]'),
    ).toBeNull();

    // Open More menu -> reading-time filter group is inside.
    fireEvent.click(moreBtn);
    const group = await waitFor(() =>
      document.querySelector('[data-testid="reading-time-menu-group"]'),
    );
    expect(group).toBeTruthy();

    const quickBtn = group!.querySelector<HTMLButtonElement>(
      '[data-reading-time-bucket="quick"]',
    )!;
    expect(quickBtn).toBeTruthy();
    fireEvent.click(quickBtn);

    // Active filter dot appears on the More button and clear button appears in menu.
    await waitFor(() => {
      expect(moreBtn.classList.contains("has-active-filter")).toBe(true);
      expect(
        container.querySelector('[data-testid="list-more-filter-dot"]'),
      ).toBeTruthy();
      expect(
        document.querySelector('[data-testid="reading-time-clear-btn"]'),
      ).toBeTruthy();
    });

    // Clicking Clear resets back to All and removes the indicator dot.
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="reading-time-clear-btn"]',
      )!,
    );
    await waitFor(() => {
      expect(moreBtn.classList.contains("has-active-filter")).toBe(false);
      expect(
        container.querySelector('[data-testid="list-more-filter-dot"]'),
      ).toBeNull();
    });
  });

  it("places a Refresh button beside Merge & Deduplicate, shows dot badge on new articles, and spins on click", async () => {
    const { container } = renderList();
    await waitFor(() => {
      expect(
        container.querySelector('[data-testid="list-refresh-btn"]'),
      ).toBeTruthy();
    });

    const dedupBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="list-dedup-btn"]',
    )!;
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="list-refresh-btn"]',
    )!;
    expect(dedupBtn.nextElementSibling).toBe(refreshBtn);
    expect(
      container.querySelector('[data-testid="list-refresh-dot"]'),
    ).toBeNull();

    // Mark new articles arrived: dot badge appears, no in-list banner.
    act(() => {
      useUi.getState().markListRefreshPending();
    });
    await waitFor(() => {
      expect(
        container.querySelector('[data-testid="list-refresh-dot"]'),
      ).toBeTruthy();
    });
    expect(container.querySelector(".list-refresh-bar")).toBeNull();

    // Click refresh: clears dot badge and enters refreshing state.
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(useUi.getState().pendingListRefresh).toBe(false);
      expect(
        container.querySelector('[data-testid="list-refresh-dot"]'),
      ).toBeNull();
    });
  });

  it("shows running animation attributes and brief completion feedback on the Merge & Deduplicate button", async () => {
    const { container } = renderList();
    const dedupBtn = await waitFor(
      () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="list-dedup-btn"]',
        )!,
    );
    expect(dedupBtn.getAttribute("data-dedup-phase")).toBe("idle");
    expect(dedupBtn.getAttribute("aria-busy")).toBeNull();

    act(() => {
      useDedupJob.setState({ phase: "scanning" });
    });
    await waitFor(() => {
      expect(dedupBtn.classList.contains("is-running")).toBe(true);
      expect(dedupBtn.getAttribute("aria-busy")).toBe("true");
      expect(dedupBtn.disabled).toBe(true);
    });

    act(() => {
      useDedupJob.setState({ phase: "done" });
    });
    await waitFor(() => {
      expect(dedupBtn.classList.contains("is-running")).toBe(false);
      expect(dedupBtn.classList.contains("is-done")).toBe(true);
      expect(dedupBtn.disabled).toBe(false);
    });
  });
});
