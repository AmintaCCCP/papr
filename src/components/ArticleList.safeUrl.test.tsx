// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import type { ArticleSummary } from "../types";
import ArticleList from "./ArticleList";

const h = vi.hoisted(() => ({
  articles: [] as ArticleSummary[],
  openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (url: string) => h.openUrl(url),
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
    scrollToIndex: () => {},
    scrollToOffset: () => {},
  }),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    listFeeds: vi.fn(async () => []),
    listArticles: vi.fn(async () => h.articles),
    articleIndex: vi.fn(async () => null),
  };
});

function makeArticle(id: number, url: string | null): ArticleSummary {
  return {
    id,
    feedId: 1,
    feedTitle: "Feed",
    sourceType: "rss",
    title: `Article ${id}`,
    author: null,
    snippet: "Summary",
    imageUrl: null,
    url,
    publishedAt: "2026-01-01T00:00:00Z",
    isRead: false,
    isStarred: false,
    readLater: false,
    articleKind: "standard",
    mergedSourceCount: 0,
    durationSecs: null,
    triage: null,
  };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.openUrl.mockReset().mockResolvedValue(undefined);
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: null,
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
  });
});

afterEach(async () => {
  cleanup();
  await flushVirtualizerTimers();
});

const renderList = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
};

describe("ArticleList URL scheme allowlist", () => {
  it("omits Open in Browser and never calls openUrl for disallowed schemes", async () => {
    h.articles = [makeArticle(1, "file:///tmp/papr-scheme-canary")];
    const { findByRole, findByText, queryByRole } = renderList();

    const row = await findByText("Article 1");
    fireEvent.contextMenu(row);

    await findByRole("menu");
    const openInBrowser = queryByRole("menuitem", {
      name: new RegExp(i18n.t("articleList.menuOpenInBrowser")),
    });
    expect(openInBrowser).toBeNull();
    expect(h.openUrl).not.toHaveBeenCalled();
  });

  it("opens valid https article URLs from the context menu", async () => {
    h.articles = [makeArticle(2, "https://example.com/post")];
    const { findByRole, findByText } = renderList();

    const row = await findByText("Article 2");
    fireEvent.contextMenu(row);

    const openInBrowser = await findByRole("menuitem", {
      name: new RegExp(i18n.t("articleList.menuOpenInBrowser")),
    });
    fireEvent.click(openInBrowser);
    expect(h.openUrl).toHaveBeenCalledWith("https://example.com/post");
  });
});
