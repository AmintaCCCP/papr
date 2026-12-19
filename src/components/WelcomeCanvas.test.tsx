// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { useUi } from "../store";
import type { ArticleSummary, DiscoveryResult, Feed } from "../types";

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

const SAMPLE_DIRECTORY: DiscoveryResult[] = [
  {
    title: "Hacker News",
    feedUrl: "https://news.ycombinator.com/rss",
    siteUrl: "https://news.ycombinator.com",
    category: "Tech",
    description: "Front-page links from the Hacker News community.",
    fromDirectory: true,
  },
  {
    title: "Quanta Magazine",
    feedUrl: "https://api.quantamagazine.org/feed/",
    siteUrl: "https://www.quantamagazine.org",
    category: "Science",
    description: "Illuminating mathematics and basic science.",
    fromDirectory: true,
  },
  {
    title: "Smashing Magazine",
    feedUrl: "https://www.smashingmagazine.com/feed/",
    siteUrl: "https://www.smashingmagazine.com",
    category: "Design",
    description: "Web design and development articles.",
    fromDirectory: true,
  },
  {
    title: "The Rust Blog",
    feedUrl: "https://blog.rust-lang.org/feed.xml",
    siteUrl: "https://blog.rust-lang.org",
    category: "Programming",
    description: "Official news from the Rust programming language.",
    fromDirectory: true,
  },
  {
    title: "Kottke.org",
    feedUrl: "https://feeds.kottke.org/main",
    siteUrl: "https://kottke.org",
    category: "Culture",
    description: "Jason Kottke's long-running blog of fine hypertext.",
    fromDirectory: true,
  },
  {
    title: "Ars Technica",
    feedUrl: "https://feeds.arstechnica.com/arstechnica/index",
    siteUrl: "https://arstechnica.com",
    category: "Tech",
    description: "In-depth technology news and analysis.",
    fromDirectory: true,
  },
];

const SAMPLE_FEED: Feed = {
  id: 1,
  title: "Quanta Magazine",
  feedUrl: "https://api.quantamagazine.org/feed/",
  siteUrl: "https://www.quantamagazine.org",
  description: "Illuminating mathematics and basic science.",
  faviconUrl: null,
  folderId: null,
  sourceType: "rss",
  unreadCount: 4,
  lastFetchedAt: null,
  fetchError: null,
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
};

const apiMock = vi.hoisted(() => ({
  searchFeedDirectory: vi.fn(async () => [] as DiscoveryResult[]),
  addFeed: vi.fn(async () => ({}) as Feed),
  importOpml: vi.fn(async () => 3),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    searchFeedDirectory: apiMock.searchFeedDirectory,
    addFeed: apiMock.addFeed,
    importOpml: apiMock.importOpml,
  };
});

import Reader from "./Reader";
import WelcomeCanvas from "./WelcomeCanvas";

describe("WelcomeCanvas", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    apiMock.searchFeedDirectory.mockReset();
    apiMock.searchFeedDirectory.mockResolvedValue(SAMPLE_DIRECTORY);
    apiMock.addFeed.mockReset();
    apiMock.addFeed.mockResolvedValue(SAMPLE_FEED);
    apiMock.importOpml.mockReset();
    apiMock.importOpml.mockResolvedValue(3);
  });

  afterEach(cleanup);

  it("renders starter picks, filters by category tab, and subscribes via curated row", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onOpenExplore = vi.fn();
    const onToast = vi.fn();

    const { getByRole, getByText, queryByText } = render(
      <QueryClientProvider client={qc}>
        <WelcomeCanvas onOpenExplore={onOpenExplore} onToast={onToast} />
      </QueryClientProvider>,
    );

    expect(
      getByRole("heading", { name: "Start your reading desk" }),
    ).toBeTruthy();

    await waitFor(() => {
      expect(getByText("Quanta Magazine")).toBeTruthy();
      expect(getByText("The Rust Blog")).toBeTruthy();
    });

    // Switch to Tech category tab
    fireEvent.click(getByRole("tab", { name: "Tech" }));
    await waitFor(() => {
      expect(getByText("Hacker News")).toBeTruthy();
      expect(getByText("Ars Technica")).toBeTruthy();
      expect(queryByText("Quanta Magazine")).toBeNull();
    });

    // Subscribe to first Tech feed
    const subscribeButtons = document.querySelectorAll<HTMLButtonElement>(
      "button.welcome-subscribe",
    );
    expect(subscribeButtons.length).toBe(2);
    fireEvent.click(subscribeButtons[0]);

    await waitFor(() => {
      expect(apiMock.addFeed).toHaveBeenCalledWith(
        "https://news.ycombinator.com/rss",
        null,
      );
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["feeds"] });
      expect(onToast).toHaveBeenCalledWith("Subscribed to Quanta Magazine");
    });

    // Clicking "Browse all" opens ExploreDialog
    fireEvent.click(
      getByRole("button", { name: /Browse all 6 curated feeds/ }),
    );
    expect(onOpenExplore).toHaveBeenCalledTimes(1);
  });

  it("subscribes directly from the inline URL input", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();

    const { getByPlaceholderText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <WelcomeCanvas onOpenExplore={() => {}} onToast={onToast} />
      </QueryClientProvider>,
    );

    const input = getByPlaceholderText("Paste a site or RSS URL…");
    fireEvent.change(input, {
      target: { value: "https://example.com/feed.xml" },
    });
    fireEvent.click(getByRole("button", { name: "Add feed" }));

    await waitFor(() => {
      expect(apiMock.addFeed).toHaveBeenCalledWith(
        "https://example.com/feed.xml",
        null,
      );
      expect(onToast).toHaveBeenCalledWith("Subscribed to Quanta Magazine");
    });
  });

  it("imports an OPML file inline via the shared helper", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onToast = vi.fn();

    const { container } = render(
      <QueryClientProvider client={qc}>
        <WelcomeCanvas onOpenExplore={() => {}} onToast={onToast} />
      </QueryClientProvider>,
    );

    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).toBeTruthy();
    expect(fileInput?.accept).toBe(".opml,.xml");

    const file = new File(["<opml/>"], "feeds.opml", { type: "text/xml" });
    Object.defineProperty(file, "text", {
      value: vi.fn(async () => "<opml/>"),
    });
    if (fileInput) {
      fireEvent.change(fileInput, { target: { files: [file] } });
    }

    await waitFor(() => {
      expect(apiMock.importOpml).toHaveBeenCalledWith("<opml/>");
      expect(invalidateSpy).toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith("Imported 3 feeds from OPML");
    });
  });
});

describe("Reader empty timeline AI actions guard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.setState({
      selectedArticleId: null,
      query: { kind: "all" },
      unreadOnly: false,
      sortOldest: false,
      listAnchor: undefined,
      triageFilter: "all",
      topicDetailItems: null,
    });
  });

  afterEach(cleanup);

  it("hides AI timeline buttons when zero articles are loaded and shows them once articles exist", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { queryByRole, getByRole } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    expect(
      queryByRole("button", { name: "Summarize this timeline" }),
    ).toBeNull();
    expect(
      queryByRole("button", { name: "Sort this timeline by importance" }),
    ).toBeNull();

    const sampleArticle: ArticleSummary = {
      id: 42,
      feedId: 1,
      feedTitle: "Quanta Magazine",
      sourceType: "rss",
      title: "A New Proof",
      url: "https://www.quantamagazine.org/proof",
      author: null,
      snippet: "Snippet",
      imageUrl: null,
      publishedAt: "2024-01-01T00:00:00Z",
      isRead: false,
      isStarred: false,
      readLater: false,
      articleKind: "standard",
      mergedSourceCount: 0,
      triage: null,
    };

    qc.setQueryData(["articles", { kind: "all" }, false, false, null, "all"], {
      pages: [[sampleArticle]],
      pageParams: [0],
    });

    await waitFor(() => {
      expect(
        getByRole("button", { name: "Summarize this timeline" }),
      ).toBeTruthy();
      expect(
        getByRole("button", { name: "Sort this timeline by importance" }),
      ).toBeTruthy();
    });
  });
});
