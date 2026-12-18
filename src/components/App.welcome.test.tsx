// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useUi } from "../store";
import type { DiscoveryResult, Feed } from "../types";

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

const FEED_QUANTA: Feed = {
  id: 1,
  title: "Quanta Magazine",
  feedUrl: "https://api.quantamagazine.org/feed/",
  siteUrl: "https://www.quantamagazine.org",
  description: "Illuminating mathematics and basic science.",
  faviconUrl: null,
  folderId: null,
  sourceType: "rss",
  unreadCount: 3,
  lastFetchedAt: null,
  fetchError: null,
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
};

const DIR_ENTRIES: DiscoveryResult[] = [
  {
    title: "Quanta Magazine",
    feedUrl: "https://api.quantamagazine.org/feed/",
    siteUrl: "https://www.quantamagazine.org",
    category: "Science",
    description: "Illuminating mathematics and basic science.",
    fromDirectory: true,
  },
];

const apiMock = vi.hoisted(() => ({
  listFeeds: vi.fn<() => Promise<Feed[]>>(async () => []),
  addFeed: vi.fn<(url: string, folderId: number | null) => Promise<Feed>>(
    async () => FEED_QUANTA,
  ),
  searchFeedDirectory: vi.fn(async () => DIR_ENTRIES),
  listFolders: vi.fn(async () => []),
  smartCounts: vi.fn(async () => ({
    all: 0,
    unread: 0,
    starred: 0,
    readLater: 0,
    aiDedup: 0,
  })),
  listTags: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  listArticles: vi.fn(async () => []),
  triageCounts: vi.fn(async () => ({
    all: 0,
    pick: 0,
    untriaged: 0,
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
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    ...apiMock,
  };
});

import App from "../App";

describe("App zero-feed welcome canvas lifecycle", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.setState({
      selectedArticleId: null,
      briefingOpen: false,
      aiChatOpen: false,
      focusMode: false,
      query: { kind: "all" },
    });
    apiMock.listFeeds.mockReset();
    apiMock.addFeed.mockReset();
    apiMock.addFeed.mockResolvedValue(FEED_QUANTA);
    apiMock.searchFeedDirectory.mockReset();
    apiMock.searchFeedDirectory.mockResolvedValue(DIR_ENTRIES);
  });

  afterEach(cleanup);

  it("suppresses WelcomeCanvas while listFeeds is loading, renders it for zero feeds, and transitions to three-pane layout after subscribing", async () => {
    let resolveInitialFeeds!: (feeds: Feed[]) => void;
    apiMock.listFeeds.mockImplementationOnce(
      () =>
        new Promise<Feed[]>((resolve) => {
          resolveInitialFeeds = resolve;
        }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container, queryByRole, getByRole, queryByText, getByText } =
      render(
        <QueryClientProvider client={qc}>
          <App />
        </QueryClientProvider>,
      );

    // Loading-state suppression: WelcomeCanvas must not flash before listFeeds resolves
    expect(container.querySelector(".welcome-canvas")).toBeNull();
    expect(container.querySelector(".window.welcome-mode")).toBeNull();

    // Resolve initial load with zero feeds
    resolveInitialFeeds([]);

    await waitFor(() => {
      expect(container.querySelector(".welcome-canvas")).toBeTruthy();
      expect(container.querySelector(".window.welcome-mode")).toBeTruthy();
    });

    // No ArticleList checkmark and no Reader AI timeline buttons
    expect(queryByText("No articles here — enjoy the calm")).toBeNull();
    expect(
      queryByRole("button", { name: "Summarize this timeline" }),
    ).toBeNull();

    // Simplified zero-feed Sidebar: Library/Topics hidden, inline Add feed shown
    const sidebarScroll = container.querySelector(".sidebar-scroll");
    expect(sidebarScroll).toBeTruthy();
    expect(sidebarScroll?.textContent).not.toContain("Library");
    expect(sidebarScroll?.textContent).not.toContain("All Articles");
    expect(sidebarScroll?.querySelector("button.sb-add-feed-btn")).toBeTruthy();
    expect(sidebarScroll?.textContent).toContain("No feeds subscribed yet.");

    // Subscribe to the curated feed on WelcomeCanvas; next listFeeds returns it
    apiMock.listFeeds.mockResolvedValue([FEED_QUANTA]);
    await waitFor(() => {
      expect(getByText("Quanta Magazine")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "Subscribe" }));

    // Transitions seamlessly out of welcome-mode into the three-pane workspace
    await waitFor(() => {
      expect(container.querySelector(".welcome-canvas")).toBeNull();
      expect(container.querySelector(".window.welcome-mode")).toBeNull();
      expect(container.querySelector(".list")).toBeTruthy();
      expect(container.querySelector(".reader")).toBeTruthy();
    });
  });
});
