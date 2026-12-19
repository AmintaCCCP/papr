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
import "./i18n";
import i18n from "./i18n";
import { useUi } from "./store";
import type { AiBriefing, ArticleDetail, ArticleSummary, Feed } from "./types";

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
  openUrl: vi.fn(async () => {}),
}));

const SAMPLE_FEED: Feed = {
  id: 1,
  title: "Editorial Feed",
  feedUrl: "https://example.com/feed.xml",
  siteUrl: "https://example.com",
  description: "Sample feed",
  faviconUrl: null,
  folderId: null,
  sourceType: "rss",
  unreadCount: 1,
  lastFetchedAt: null,
  fetchError: null,
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
};

const SAMPLE_SUMMARY: ArticleSummary = {
  id: 42,
  feedId: 1,
  feedTitle: "Editorial Feed",
  sourceType: "rss",
  title: "Accessible Desktop Reading",
  author: "Ada",
  url: "https://example.com/accessible-reading",
  snippet: "A concise preview of the article.",
  imageUrl: null,
  publishedAt: "2026-12-01T10:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: null,
};

const makeArticleDetail = (
  overrides: Partial<ArticleDetail> = {},
): ArticleDetail => ({
  id: 42,
  feedId: 1,
  feedTitle: "Editorial Feed",
  sourceType: "rss",
  title: "Accessible Desktop Reading",
  author: "Ada",
  url: "https://example.com/accessible-reading",
  contentHtml: "<p>Article body paragraph.</p>",
  extractedHtml: null,
  imageUrl: null,
  publishedAt: "2026-12-01T10:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  aiSummary: null,
  translatedHtml: null,
  translatedLang: null,
  translatedTitle: null,
  enclosures: [],
  tags: [],
  articleKind: "standard",
  mergedSources: [],
  ...overrides,
});

const SAMPLE_BRIEFING: AiBriefing = {
  id: 7,
  title: "Morning Briefing",
  scopeLabel: "All Articles",
  days: 1,
  articleCount: 4,
  content: "## Top Stories\n\nSummary text.",
  createdAt: "2026-12-19 08:00:00",
};

const apiMock = vi.hoisted(() => ({
  listFeeds: vi.fn<() => Promise<Feed[]>>(async () => []),
  listFolders: vi.fn(async () => []),
  smartCounts: vi.fn(async () => ({
    all: 1,
    unread: 1,
    starred: 0,
    readLater: 0,
    aiDedup: 0,
  })),
  listTags: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn<() => Promise<ArticleSummary[]>>(async () => []),
  getArticle: vi.fn<() => Promise<ArticleDetail>>(async () => {
    throw new Error("not mocked");
  }),
  listHighlights: vi.fn(async () => []),
  getRuleActions: vi.fn(async () => []),
  getRelatedArticles: vi.fn(async () => []),
  listIntegrations: vi.fn(async () => []),
  triageCounts: vi.fn(async () => ({
    all: 1,
    pick: 0,
    untriaged: 1,
    low: 0,
  })),
  getSetting: vi.fn(async () => null),
  setSetting: vi.fn(async () => {}),
  aiBudgetStatus: vi.fn(async () => null),
  aiListTasks: vi.fn(async () => []),
  aiListBriefings: vi.fn<() => Promise<AiBriefing[]>>(async () => []),
  aiGenerateBriefing: vi.fn(),
  aiDeleteBriefing: vi.fn(async () => {}),
  aiChatAbort: vi.fn(async () => {}),
  semanticStatus: vi.fn(async () => ({
    enabled: false,
    indexed: 0,
    total: 0,
    modelReady: false,
  })),
  refreshAll: vi.fn(async () => {}),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    ...apiMock,
  };
});

import App from "./App";
import AIBriefingView from "./components/AIBriefingView";
import Reader from "./components/Reader";

function assertValidHeadingOutline(root: HTMLElement) {
  const headings = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"));
  const h1s = headings.filter((el) => el.tagName === "H1");
  expect(h1s).toHaveLength(1);

  let prevLevel = 0;
  for (const h of headings) {
    const level = Number(h.tagName[1]);
    if (prevLevel > 0) {
      expect(level).toBeLessThanOrEqual(prevLevel + 1);
    }
    prevLevel = level;
  }
}

const renderWithQuery = (ui: React.ReactElement) => {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};

describe("Shell landmarks, skip link, and heading outline", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.setState({
      selectedArticleId: null,
      briefingOpen: false,
      aiChatOpen: false,
      focusMode: false,
      query: { kind: "all" },
      queryLabel: "All Articles",
    });
    apiMock.listFeeds.mockReset().mockResolvedValue([SAMPLE_FEED]);
    apiMock.listArticles.mockReset().mockResolvedValue([SAMPLE_SUMMARY]);
    apiMock.getArticle.mockReset().mockResolvedValue(makeArticleDetail());
    apiMock.aiListBriefings.mockReset().mockResolvedValue([]);
    apiMock.aiGenerateBriefing.mockReset();
  });

  afterEach(cleanup);

  it("renders skip link first in .app-shell, exposes native landmarks, and moves focus to #main-content in reading and briefing modes", async () => {
    const { container } = renderWithQuery(<App />);

    await waitFor(() => {
      expect(container.querySelector("main#main-content")).toBeTruthy();
    });

    // Skip link is the first element inside .app-shell
    const appShell = container.querySelector(".app-shell");
    const skipLink = appShell?.firstElementChild as HTMLAnchorElement | null;
    expect(skipLink?.tagName).toBe("A");
    expect(skipLink?.className).toBe("skip-link");
    expect(skipLink?.getAttribute("href")).toBe("#main-content");
    expect(skipLink?.textContent).toBe("Skip to main content");

    // Native landmarks with accessible names
    const nav = container.querySelector("nav.sidebar");
    expect(nav).toBeTruthy();
    expect(nav?.getAttribute("aria-label")).toBe("Sidebar navigation");

    const listSection = container.querySelector("section.list");
    expect(listSection).toBeTruthy();
    expect(listSection?.getAttribute("aria-labelledby")).toBe(
      "article-list-title",
    );
    const listTitle = container.querySelector("#article-list-title");
    expect(listTitle?.tagName).toBe("H2");

    // Exactly one native <main id="main-content" tabIndex={-1}>
    const mains = container.querySelectorAll("main#main-content");
    expect(mains).toHaveLength(1);
    expect(mains[0].getAttribute("tabindex")).toBe("-1");

    // Skip link targets <main id="main-content"> and it can receive programmatic focus
    const targetId = skipLink?.getAttribute("href")?.slice(1);
    const targetMain = targetId ? document.getElementById(targetId) : null;
    expect(targetMain).toBe(mains[0]);
    targetMain?.focus();
    expect(document.activeElement).toBe(mains[0]);

    // Empty reader state has a single <h1>
    expect(container.querySelectorAll("h1")).toHaveLength(1);

    // Switch to AI Briefing mode — still exactly one <main id="main-content">
    act(() => {
      useUi.getState().setBriefingOpen(true);
    });

    await waitFor(() => {
      expect(
        container.querySelector("main.briefing-view#main-content"),
      ).toBeTruthy();
    });

    const briefingMains = container.querySelectorAll("main#main-content");
    expect(briefingMains).toHaveLength(1);
    expect(briefingMains[0].getAttribute("aria-label")).toBe("AI Briefing");

    // Skip link target resolves to briefing <main id="main-content"> and accepts focus
    const briefingTarget = document.getElementById(
      skipLink?.getAttribute("href")?.slice(1) ?? "",
    );
    expect(briefingTarget).toBe(briefingMains[0]);
    briefingTarget?.focus();
    expect(document.activeElement).toBe(briefingMains[0]);
    assertValidHeadingOutline(container);
  });

  it("maintains a single <h1> across Reader states: empty, loading, error, standard article, and X post", async () => {
    // 1. Empty state
    useUi.setState({ selectedArticleId: null });
    const { container, rerender } = renderWithQuery(
      <Reader onToast={() => {}} />,
    );
    expect(container.querySelector("main.reader#main-content")).toBeTruthy();
    assertValidHeadingOutline(container);

    // 2. Loading state
    apiMock.getArticle.mockImplementationOnce(
      () => new Promise<ArticleDetail>(() => {}),
    );
    act(() => {
      useUi.setState({ selectedArticleId: 101 });
    });
    await waitFor(() => {
      expect(container.querySelector(".sk-line")).toBeTruthy();
    });
    assertValidHeadingOutline(container);

    // 3. Error state
    apiMock.getArticle.mockRejectedValueOnce(new Error("network failed"));
    act(() => {
      useUi.setState({ selectedArticleId: 102 });
    });
    await waitFor(() => {
      expect(container.querySelector(".empty-retry")).toBeTruthy();
    });
    assertValidHeadingOutline(container);

    // 4. Standard article open
    apiMock.getArticle.mockResolvedValueOnce(makeArticleDetail({ id: 103 }));
    act(() => {
      useUi.setState({ selectedArticleId: 103 });
    });
    await waitFor(() => {
      expect(container.querySelector("h1.article-title")?.textContent).toBe(
        "Accessible Desktop Reading",
      );
    });
    assertValidHeadingOutline(container);

    // 5. X-post open (visual title hidden, fallback sr-only <h1> rendered)
    apiMock.getArticle.mockResolvedValueOnce(
      makeArticleDetail({
        id: 104,
        sourceType: "x",
        title: "@author: A quick update",
        url: "https://x.com/author/status/123",
      }),
    );
    act(() => {
      useUi.setState({ selectedArticleId: 104 });
    });
    await waitFor(() => {
      expect(container.querySelector("h1.sr-only")?.textContent).toBe(
        "@author: A quick update",
      );
    });
    assertValidHeadingOutline(container);
    // keep rerender referenced cleanly
    expect(rerender).toBeDefined();
  });

  it("maintains a single <h1> and no preceding <h2> across AIBriefingView states: empty, open, loading, error, and streaming", async () => {
    // 1. Loading state
    let resolveBriefings!: (b: AiBriefing[]) => void;
    apiMock.aiListBriefings.mockImplementationOnce(
      () =>
        new Promise<AiBriefing[]>((resolve) => {
          resolveBriefings = resolve;
        }),
    );
    const { container } = renderWithQuery(<AIBriefingView />);
    expect(
      container.querySelector("main.briefing-view#main-content"),
    ).toBeTruthy();
    expect(container.querySelector(".briefing-title-group h2")).toBeNull();
    expect(
      container.querySelector(".briefing-title-group .briefing-title-text"),
    ).toBeTruthy();
    assertValidHeadingOutline(container);

    // 2. Empty state
    act(() => resolveBriefings([]));
    await waitFor(() => {
      expect(container.querySelector("h1.state-view-title")).toBeTruthy();
    });
    assertValidHeadingOutline(container);

    // 3. Streaming state
    apiMock.aiGenerateBriefing.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const generateBtn = container.querySelector(
      "button.s-btn.primary",
    ) as HTMLButtonElement;
    fireEvent.click(generateBtn);
    await waitFor(() => {
      expect(container.querySelector(".ai-loading")).toBeTruthy();
    });
    assertValidHeadingOutline(container);
    cleanup();

    // 4. Open briefing state
    apiMock.aiListBriefings.mockResolvedValueOnce([SAMPLE_BRIEFING]);
    const openView = renderWithQuery(<AIBriefingView />);
    await waitFor(() => {
      expect(
        openView.container.querySelector("h1.article-title")?.textContent,
      ).toBe("Morning Briefing");
    });
    assertValidHeadingOutline(openView.container);
    cleanup();

    // 5. Error state
    apiMock.aiListBriefings.mockRejectedValueOnce(new Error("db error"));
    const errorView = renderWithQuery(<AIBriefingView />);
    await waitFor(() => {
      expect(
        errorView.container.querySelector("h1.state-view-title"),
      ).toBeTruthy();
    });
    assertValidHeadingOutline(errorView.container);
  });
});
