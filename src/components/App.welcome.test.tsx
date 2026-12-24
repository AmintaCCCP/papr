// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useUi } from "../store";
import type { DiscoveryResult, Feed } from "../types";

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

  it("recovers WelcomeCanvas directory load errors via inline retry button", async () => {
    apiMock.listFeeds.mockResolvedValue([]);
    apiMock.searchFeedDirectory.mockRejectedValueOnce(
      new Error("network down"),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { getByRole, findByText } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    const errText = await findByText(/Couldn't load the directory/);
    expect(errText.closest('[role="alert"]')).toBeTruthy();

    let resolveRetry!: (entries: DiscoveryResult[]) => void;
    apiMock.searchFeedDirectory.mockImplementationOnce(
      () =>
        new Promise<DiscoveryResult[]>((resolve) => {
          resolveRetry = resolve;
        }),
    );

    const retryBtn = getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    expect(await findByText("Loading the directory…")).toBeTruthy();

    resolveRetry(DIR_ENTRIES);
    expect(await findByText("Quanta Magazine")).toBeTruthy();
  });

  it("isolates concurrent curated feed subscription pending states in WelcomeCanvas", async () => {
    const secondEntry: DiscoveryResult = {
      title: "The Rust Blog",
      feedUrl: "https://blog.rust-lang.org/feed.xml",
      siteUrl: "https://blog.rust-lang.org",
      category: "Programming",
      description: "Empowering everyone to build reliable software.",
      fromDirectory: true,
    };
    apiMock.listFeeds.mockResolvedValue([]);
    apiMock.searchFeedDirectory.mockResolvedValue([
      DIR_ENTRIES[0],
      secondEntry,
    ]);

    let resolveFirst!: (feed: Feed) => void;
    let rejectSecond!: (err: Error) => void;
    apiMock.addFeed
      .mockImplementationOnce(
        () =>
          new Promise<Feed>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Feed>((_resolve, reject) => {
            rejectSecond = reject;
          }),
      );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { findAllByRole } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    const buttons = await findAllByRole("button", { name: "Subscribe" });
    expect(buttons.length).toBe(2);

    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);

    await waitFor(() => {
      expect(buttons[0].hasAttribute("disabled")).toBe(true);
      expect(buttons[0].textContent).toBe("Adding…");
      expect(buttons[1].hasAttribute("disabled")).toBe(true);
      expect(buttons[1].textContent).toBe("Adding…");
    });

    // Rejecting the second feed clears only the second button; the first remains pending.
    rejectSecond(new Error("boom"));
    await waitFor(() => {
      expect(buttons[1].hasAttribute("disabled")).toBe(false);
      expect(buttons[1].textContent).toBe("Subscribe");
      expect(buttons[0].hasAttribute("disabled")).toBe(true);
      expect(buttons[0].textContent).toBe("Adding…");
    });

    resolveFirst(FEED_QUANTA);
    await waitFor(() => {
      expect(buttons[0].hasAttribute("disabled")).toBe(false);
    });
  });

  it("shows Sidebar feeds error alert with retry and suppresses cold-start empty hints for topics and tags", async () => {
    apiMock.listFeeds.mockRejectedValueOnce(new Error("db busy"));
    let resolveTopics!: (topics: []) => void;
    let resolveTags!: (tags: []) => void;
    apiMock.listTopics.mockImplementationOnce(
      () =>
        new Promise<[]>((resolve) => {
          resolveTopics = resolve;
        }),
    );
    apiMock.listTags.mockImplementationOnce(
      () =>
        new Promise<[]>((resolve) => {
          resolveTags = resolve;
        }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container, getByRole, queryByText, findByText } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    // Feeds error appears in sidebar without switching to WelcomeCanvas
    const errEl = await findByText("Couldn't load — try again.");
    expect(errEl.getAttribute("role")).toBe("alert");
    expect(container.querySelector(".welcome-canvas")).toBeNull();
    expect(queryByText("No feeds subscribed yet.")).toBeNull();

    // While topics & tags queries are still loading, empty hints must not flash
    expect(queryByText(/\+ Create a topic/)).toBeNull();
    expect(
      queryByText("Tag articles while reading to group them here."),
    ).toBeNull();

    // Retry feeds load
    apiMock.listFeeds.mockResolvedValue([FEED_QUANTA]);
    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(await findByText("Quanta Magazine")).toBeTruthy();

    // Once topics & tags resolve empty, their empty states appear
    resolveTopics([]);
    resolveTags([]);
    await waitFor(() => {
      expect(container.querySelector(".sb-topic-empty")).toBeTruthy();
      expect(
        queryByText("Tag articles while reading to group them here."),
      ).toBeTruthy();
    });
  });

  it("provides a quick Show all button in Sidebar when sidebarUnreadOnly hides all read feeds", async () => {
    const readFeed: Feed = { ...FEED_QUANTA, unreadCount: 0 };
    apiMock.listFeeds.mockResolvedValue([readFeed]);
    apiMock.listTopics.mockResolvedValue([]);
    apiMock.listTags.mockResolvedValue([]);

    useUi.setState((s) => ({
      prefs: { ...s.prefs, sidebarUnreadOnly: true },
    }));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { findByText, getByRole, queryByText } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    expect(await findByText("No unread feeds — all caught up.")).toBeTruthy();
    expect(queryByText("Quanta Magazine")).toBeNull();

    fireEvent.click(getByRole("button", { name: "Show all" }));

    expect(await findByText("Quanta Magazine")).toBeTruthy();
    expect(useUi.getState().prefs.sidebarUnreadOnly).toBe(false);
  });
});
