// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import AddFeedDialog from "./AddFeedDialog";

const mockSearchPodcasts = vi.fn();
const mockAddFeed = vi.fn();
const mockListFolders = vi.fn();

vi.mock("../api", () => ({
  listFolders: (...args: unknown[]) => mockListFolders(...args),
  listFeeds: vi.fn().mockResolvedValue([]),
  searchFeedDirectory: vi.fn().mockResolvedValue([]),
  searchPodcasts: (...args: unknown[]) => mockSearchPodcasts(...args),
  addFeed: (...args: unknown[]) => mockAddFeed(...args),
  setSetting: vi.fn().mockResolvedValue(undefined),
  refreshTray: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../hooks/articleActions", () => ({
  useArticleActions: () => ({
    refreshAfterBulk: vi.fn(),
  }),
}));

function renderDialog(props?: { initialTab?: "feed" | "podcasts" }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onClose = vi.fn();
  const onToast = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <AddFeedDialog
        onClose={onClose}
        onToast={onToast}
        initialTab={props?.initialTab}
      />
    </QueryClientProvider>,
  );
  return { onClose, onToast };
}

describe("AddFeedDialog Podcasts tab", () => {
  beforeEach(() => {
    mockListFolders.mockResolvedValue([]);
    mockSearchPodcasts.mockResolvedValue([
      {
        title: "Syntax - Tasty Web Development Treats",
        author: "Wes Bos & Scott Tolinski",
        feedUrl: "https://feed.syntax.fm/rss",
        artworkUrl: "https://example.com/syntax.jpg",
        description: "Technology",
        genre: "Technology",
        trackCount: 820,
      },
    ]);
    mockAddFeed.mockResolvedValue({
      id: 42,
      title: "Syntax - Tasty Web Development Treats",
      feedUrl: "https://feed.syntax.fm/rss",
      sourceType: "podcast",
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("searches podcasts and subscribes on click", async () => {
    const { onClose, onToast } = renderDialog({ initialTab: "podcasts" });

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Syntax" } });

    await waitFor(() => {
      expect(mockSearchPodcasts).toHaveBeenCalledWith(
        "Syntax",
        expect.any(String),
      );
    });

    expect(
      await screen.findByText("Syntax - Tasty Web Development Treats"),
    ).toBeTruthy();
    expect(screen.getByText(/Wes Bos & Scott Tolinski/)).toBeTruthy();

    const addBtn = screen.getByRole("button", {
      name: /Syntax - Tasty Web Development Treats/i,
    });
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(mockAddFeed).toHaveBeenCalledWith(
        "https://feed.syntax.fm/rss",
        null,
      );
    });
    expect(onToast).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("button", {
        name: /Subscribed — Syntax - Tasty Web Development Treats/i,
      }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("subscribes to a Xiaoyuzhou-backed podcast search result via its canonical Apple Podcasts URL", async () => {
    mockSearchPodcasts.mockResolvedValueOnce([
      {
        title: "人民公园说AI",
        author: "JustSayAI",
        feedUrl: "https://podcasts.apple.com/cn/podcast/id1716905432",
        artworkUrl: "https://example.com/renmin.jpg",
        description: "商务 · 科技",
        genre: "商务",
        trackCount: 159,
      },
    ]);
    mockAddFeed.mockResolvedValueOnce({
      id: 99,
      title: "人民公园说AI",
      feedUrl: "https://www.xiaoyuzhoufm.com/podcast/65257ff6e8ce9deaf70a65e9",
      sourceType: "podcast",
    });

    const { onClose, onToast } = renderDialog({ initialTab: "podcasts" });

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "人民公园说AI" } });

    expect(await screen.findByText("人民公园说AI")).toBeTruthy();

    const addBtn = screen.getByRole("button", { name: /人民公园说AI/ });
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(mockAddFeed).toHaveBeenCalledWith(
        "https://podcasts.apple.com/cn/podcast/id1716905432",
        null,
      );
    });
    expect(onToast).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows per-row Adding state with aria-busy and allows subscribing to multiple podcasts continuously", async () => {
    mockSearchPodcasts.mockResolvedValueOnce([
      {
        title: "Syntax",
        author: "Wes & Scott",
        feedUrl: "https://feed.syntax.fm/rss",
        artworkUrl: null,
        description: "Web Dev",
        genre: "Technology",
        trackCount: 800,
      },
      {
        title: "Changelog",
        author: "Adam & Jerod",
        feedUrl: "https://changelog.com/podcast/feed",
        artworkUrl: null,
        description: "Open Source",
        genre: "Technology",
        trackCount: 600,
      },
    ]);

    let resolveFirst!: (val: unknown) => void;
    mockAddFeed.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    mockAddFeed.mockResolvedValueOnce({
      id: 43,
      title: "Changelog",
      feedUrl: "https://changelog.com/podcast/feed",
      sourceType: "podcast",
    });

    const { onClose } = renderDialog({ initialTab: "podcasts" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "dev" } });

    const syntaxBtn = await screen.findByRole("button", { name: /Syntax/i });
    const changelogBtn = screen.getByRole("button", { name: /Changelog/i });

    fireEvent.click(syntaxBtn);
    await waitFor(() => {
      expect(syntaxBtn.getAttribute("aria-busy")).toBe("true");
    });
    expect(syntaxBtn.textContent).toContain("Adding");
    expect(changelogBtn.getAttribute("aria-busy")).toBeNull();
    expect((changelogBtn as HTMLButtonElement).disabled).toBe(true);

    resolveFirst({
      id: 42,
      title: "Syntax",
      feedUrl: "https://feed.syntax.fm/rss",
      sourceType: "podcast",
    });

    await waitFor(() => {
      expect(syntaxBtn.textContent).toContain("Subscribed");
    });
    expect((syntaxBtn as HTMLButtonElement).disabled).toBe(true);
    expect((changelogBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(changelogBtn);
    await waitFor(() => {
      expect(changelogBtn.textContent).toContain("Subscribed");
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders a clear localized error when a podcast feed is inaccessible", async () => {
    mockAddFeed.mockRejectedValueOnce({ code: "podcastFeedNotFound" });

    renderDialog({ initialTab: "podcasts" });

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Syntax" } });

    const addBtn = await screen.findByRole("button", {
      name: /Syntax - Tasty Web Development Treats/i,
    });
    fireEvent.click(addBtn);

    expect(
      await screen.findByText(/Could not access this podcast feed/i),
    ).toBeTruthy();
  });
});
