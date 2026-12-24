// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useUi } from "../store";
import type { ArticleSummary, Feed } from "../types";

const h = vi.hoisted(() => ({
  openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
  articles: [] as ArticleSummary[],
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setBackgroundColor: vi.fn(async () => {}) }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setBackgroundColor: vi.fn(async () => {}) }),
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

const FEED: Feed = {
  id: 1,
  title: "Example Feed",
  feedUrl: "https://example.com/feed.xml",
  siteUrl: "https://example.com",
  description: null,
  faviconUrl: null,
  folderId: null,
  sourceType: "rss",
  unreadCount: 2,
  lastFetchedAt: null,
  fetchError: null,
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
};

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: vi.fn(async () => [FEED]),
    listFolders: vi.fn(async () => []),
    smartCounts: vi.fn(async () => ({
      all: 2,
      unread: 2,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    listArticles: vi.fn(async () => h.articles),
    getArticle: vi.fn(async (id: number) => {
      const a = h.articles.find((item) => item.id === id) ?? h.articles[0];
      return {
        ...a,
        contentHtml: "<p>Body</p>",
        extractedHtml: null,
        aiSummary: null,
        translatedHtml: null,
        enclosures: [],
        tags: [],
        mergedSources: [],
      };
    }),
    getRuleActions: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    triageCounts: vi.fn(async () => ({
      all: 2,
      pick: 0,
      untriaged: 2,
      low: 0,
    })),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    aiBudgetStatus: vi.fn(async () => null),
    aiListTasks: vi.fn(async () => []),
    semanticStatus: vi.fn(async () => ({
      enabled: false,
      indexed: 0,
      total: 0,
      modelReady: false,
    })),
    refreshAll: vi.fn(async () => {}),
  };
});

import App from "../App";

function makeSummary(id: number, url: string): ArticleSummary {
  return {
    id,
    feedId: 1,
    feedTitle: "Example Feed",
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
  h.articles = [
    makeSummary(1, "file:///tmp/papr-scheme-canary"),
    makeSummary(2, "https://example.com/safe"),
  ];
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: 1,
    modalOpen: false,
    menuOpen: false,
    readerBackStack: [],
  });
});

afterEach(() => {
  cleanup();
});

describe("App keyboard shortcut URL scheme allowlist", () => {
  it("does not call openUrl on 'o' for disallowed schemes, but opens https URLs", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    await findByText("Article 1");

    fireEvent.keyDown(window, { key: "o" });
    expect(h.openUrl).not.toHaveBeenCalled();

    useUi.setState({ selectedArticleId: 2 });
    fireEvent.keyDown(window, { key: "o" });
    expect(h.openUrl).toHaveBeenCalledWith("https://example.com/safe");
  });
});
