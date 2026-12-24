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
    expect(onClose).toHaveBeenCalled();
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
    expect(onClose).toHaveBeenCalled();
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
