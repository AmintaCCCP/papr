// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDedupJob } from "../dedup";
import i18n from "../i18n";
import * as rowTranslationMod from "../lib/rowTranslation";
import { listTranslationKey, useListTranslation } from "../listTranslation";
import { useUi } from "../store";
import type {
  ArticleSummary,
  Feed,
  Folder,
  TopicArticlePage,
  TopicArticleRow,
} from "../types";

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

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

const virtualizerSpy = vi.hoisted(() =>
  vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        key: i,
        index: i,
        start: i * 98,
      })),
    getTotalSize: () => count * 98,
    measureElement: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  })),
);

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: virtualizerSpy,
}));

const makeArticle = (id: number): ArticleSummary => ({
  id,
  feedId: 1,
  feedTitle: "Feed 1",
  sourceType: "rss",
  title: `Original Title ${id}`,
  author: null,
  snippet: `Original Snippet ${id}`,
  imageUrl: null,
  url: `https://example.com/${id}`,
  publishedAt: "2026-01-10T00:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: null,
});

const ARTICLES = [1, 2, 3, 4].map(makeArticle);

const TOPIC_PAGE: TopicArticlePage = {
  items: ARTICLES.map(
    (a): TopicArticleRow => ({
      article: a,
      matchScore: 0.9,
      matchSource: "tag",
      matchedTag: "ai",
      evidenceTags: [{ tagNorm: "ai", tagDisplay: "ai", isSeed: true }],
      isMilestone: false,
      inBriefing: true,
    }),
  ),
  stats: {
    total: 4,
    tagMatched: 4,
    vectorOnly: 0,
    weak: 0,
    unread: 4,
    milestones: 0,
    inBriefing: 4,
    notInBriefing: 0,
  },
  totalFiltered: 4,
};

const FOLDERS: Folder[] = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  name: `Folder ${i + 1}`,
  position: i,
  unreadCount: 10,
}));

const FEEDS: Feed[] = Array.from({ length: 300 }, (_, i) => ({
  id: i + 1,
  title: `Feed ${i + 1}`,
  feedUrl: `https://example.com/feed-${i + 1}.xml`,
  siteUrl: `https://example.com/${i + 1}`,
  description: null,
  faviconUrl: null,
  folderId: (i % 30) + 1,
  unreadCount: 1,
  lastFetchedAt: null,
  fetchError: null,
  sourceType: "rss",
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: vi.fn(async (key: string) => {
      if (key === "list_translate_mode") return "auto";
      if (key === "translate_target_lang") return "zh";
      if (key === "translate_engine") return "llm";
      return null;
    }),
    setSetting: vi.fn(async () => {}),
    listFeeds: vi.fn(async () => FEEDS),
    listFolders: vi.fn(async () => FOLDERS),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    smartCounts: vi.fn(async () => ({
      all: 300,
      unread: 300,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listArticles: vi.fn(async () => ARTICLES),
    articleIndex: vi.fn(async () => null),
    triageCounts: vi.fn(async () => ({
      high: 0,
      low: 0,
      untriaged: 4,
      failed: 0,
    })),
    topicListArticles: vi.fn(async () => TOPIC_PAGE),
  };
});

import ArticleList from "./ArticleList";
import Sidebar from "./Sidebar";
import TopicDetailList from "./TopicDetailList";

describe("Isolated Zustand subscriptions and Sidebar equality", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.setState({
      query: { kind: "all" },
      queryLabel: "All",
      unreadOnly: false,
      sortOldest: false,
      listAnchor: 0,
      selectedArticleId: null,
      viewMode: "list",
      density: "cozy",
      briefingOpen: false,
      readerBackStack: [],
    });
    useDedupJob.getState().dismissBanner();
    useListTranslation.setState({ jobs: {} });
    virtualizerSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useDedupJob.getState().dismissBanner();
    useListTranslation.setState({ jobs: {} });
  });

  it("does not re-render ArticleList body on streaming dedup progress events", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container, findByText } = render(
      <QueryClientProvider client={qc}>
        <ArticleList onToast={() => {}} />
      </QueryClientProvider>,
    );

    await findByText("Original Title 1");

    // Transition idle -> scanning (one render to flip dedupRunning false -> true).
    act(() => {
      useDedupJob.setState({
        phase: "scanning",
        runId: "run-1",
        candidateCount: 12,
      });
    });

    const rendersBeforeProgress = virtualizerSpy.mock.calls.length;

    // Emit 20 scanning / clustersFound / clusterStarted / clusterMerged updates.
    for (let i = 1; i <= 20; i++) {
      act(() => {
        useDedupJob.setState((s) => ({
          phase: i === 1 ? "scanning" : "merging",
          candidateCount: 12 + i,
          clusterCount: 20,
          doneClusters: i - 1,
          mergedSourceCount: i * 2,
          currentTopic: `Topic ${i}`,
          firstMergedArticleId: s.firstMergedArticleId ?? 100 + i,
          mergedArticleIds: [...s.mergedArticleIds, 100 + i],
        }));
      });
    }

    // ArticleList itself must NOT have re-rendered during the 20 progress ticks.
    expect(virtualizerSpy.mock.calls.length).toBe(rendersBeforeProgress);
    // DedupStatusBar itself updated live.
    expect(
      container.querySelector(".list-dedup-bar-text")?.textContent,
    ).toContain("Topic 20");
  });

  it("re-renders only the matching row in ArticleList on single-article translation updates", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText } = render(
      <QueryClientProvider client={qc}>
        <ArticleList onToast={() => {}} />
      </QueryClientProvider>,
    );

    await findByText("Original Title 1");

    const resolveSpy = vi.spyOn(rowTranslationMod, "resolveRowTranslation");
    resolveSpy.mockClear();
    const listRendersBefore = virtualizerSpy.mock.calls.length;

    const key = listTranslationKey(2, "zh", "llm");
    for (let i = 1; i <= 20; i++) {
      act(() => {
        useListTranslation.setState((s) => ({
          jobs: {
            ...s.jobs,
            [key]: {
              status: "done",
              articleId: 2,
              lang: "zh",
              engine: "llm",
              sourceTitle: "Original Title 2",
              sourceSnippet: "Original Snippet 2",
              title: `Translated Title 2 #${i}`,
              snippet: `Translated Snippet 2 #${i}`,
            },
          },
        }));
      });
    }

    // Parent ArticleList must not re-render.
    expect(virtualizerSpy.mock.calls.length).toBe(listRendersBefore);
    // Only article 2's row should have re-rendered.
    const renderedTitles = new Set(
      resolveSpy.mock.calls.map((c) => c[0].title),
    );
    expect(Array.from(renderedTitles)).toEqual(["Original Title 2"]);
    expect(await findByText("Translated Title 2 #20")).toBeTruthy();
  });

  it("re-renders only the matching row in TopicDetailList on single-article translation updates", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { findByText } = render(
      <QueryClientProvider client={qc}>
        <TopicDetailList topicId={7} />
      </QueryClientProvider>,
    );

    await findByText("Original Title 1");

    const resolveSpy = vi.spyOn(rowTranslationMod, "resolveRowTranslation");
    resolveSpy.mockClear();
    const listRendersBefore = virtualizerSpy.mock.calls.length;

    const key = listTranslationKey(3, "zh", "llm");
    act(() => {
      useListTranslation.setState((s) => ({
        jobs: {
          ...s.jobs,
          [key]: {
            status: "done",
            articleId: 3,
            lang: "zh",
            engine: "llm",
            sourceTitle: "Original Title 3",
            sourceSnippet: "Original Snippet 3",
            title: "Topic Translated 3",
            snippet: null,
          },
        },
      }));
    });

    // Parent TopicDetailList must not re-render.
    expect(virtualizerSpy.mock.calls.length).toBe(listRendersBefore);
    // Only article 3's row should have re-rendered.
    const renderedTitles = new Set(
      resolveSpy.mock.calls.map((c) => c[0].title),
    );
    expect(Array.from(renderedTitles)).toEqual(["Original Title 3"]);
    expect(await findByText("Topic Translated 3")).toBeTruthy();
  });

  it("renders Sidebar with 30 folders and 300 feeds without JSON.stringify in sameQuery", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={() => {}}
          onExplore={() => {}}
          onOpenSettings={() => {}}
          onSearchClick={() => {}}
          onEditFeed={() => {}}
          onRefresh={() => {}}
          refreshing={false}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".sb-item").length).toBeGreaterThan(
        300,
      );
    });

    const stringifySpy = vi.spyOn(JSON, "stringify");
    stringifySpy.mockClear();

    // Switching active query triggers Sidebar re-render; sameQuery must not call JSON.stringify.
    // Note: the scroll-into-view effect calls JSON.stringify once on `query`,
    // whereas previously sameQuery called it 600+ times per render.
    act(() => {
      useUi.setState({ query: { kind: "feed", value: 42 } });
    });

    const queryStringifyCalls = stringifySpy.mock.calls.filter(
      ([arg]) =>
        arg != null &&
        typeof arg === "object" &&
        !Array.isArray(arg) &&
        "kind" in arg,
    );
    // At most 1 call (from the scroll effect key), never O(feeds) from sameQuery.
    expect(queryStringifyCalls.length).toBeLessThanOrEqual(1);
    expect(
      container.querySelector(".sb-item.active .sb-label")?.textContent,
    ).toBe("Feed 42");
  });
});
