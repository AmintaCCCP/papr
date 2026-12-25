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
import type {
  Feed,
  ResolvedStarterPack,
  StarterPackSubscribeResult,
} from "../types";

const PACKS: ResolvedStarterPack[] = [
  {
    id: "en-systems-dev",
    lang: "en",
    title: "Systems & Rust Engineering",
    description: "Deep dives on systems programming and compilers.",
    folderName: "Systems & Rust",
    feeds: [
      {
        title: "The Rust Blog",
        feedUrl: "https://blog.rust-lang.org/feed.xml",
        siteUrl: "https://blog.rust-lang.org",
        category: "Programming",
        description: "Official Rust blog",
        lang: "en",
      },
      {
        title: "Lobsters",
        feedUrl: "https://lobste.rs/rss",
        siteUrl: "https://lobste.rs",
        category: "Programming",
        description: "Computing-focused community",
        lang: "en",
      },
    ],
  },
];

const apiMock = vi.hoisted(() => ({
  searchFeedDirectory: vi.fn(async () => []),
  listStarterPacks: vi.fn(async () => PACKS),
  subscribeStarterPack:
    vi.fn<
      (
        packId: string,
        folderId?: number | null,
      ) => Promise<StarterPackSubscribeResult>
    >(),
  listFeeds: vi.fn<() => Promise<Feed[]>>(async () => []),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, ...apiMock };
});

import { ExplorePanel } from "./ExploreDialog";
import WelcomeCanvas from "./WelcomeCanvas";

function renderWithQuery(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("Curated Starter Packs UI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.listFeeds.mockResolvedValue([]);
    apiMock.subscribeStarterPack.mockResolvedValue({
      packId: "en-systems-dev",
      folderId: 5,
      added: 2,
      skipped: 0,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("subscribes to a starter pack in one click from WelcomeCanvas", async () => {
    const onToast = vi.fn();
    renderWithQuery(
      <WelcomeCanvas onOpenExplore={vi.fn()} onToast={onToast} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Systems & Rust Engineering")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Subscribe Pack" }));

    await waitFor(() => {
      expect(apiMock.subscribeStarterPack).toHaveBeenCalledWith(
        "en-systems-dev",
        null,
      );
    });
    expect(onToast).toHaveBeenCalledWith(
      "Subscribed to Systems & Rust Engineering (2 feeds added)",
    );
  });

  it("disables pack subscribe button in ExplorePanel when all pack feeds are already subscribed", async () => {
    apiMock.listFeeds.mockResolvedValue([
      {
        id: 1,
        title: "The Rust Blog",
        feedUrl: "https://blog.rust-lang.org/feed.xml",
        siteUrl: "https://blog.rust-lang.org",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss",
        unreadCount: 0,
        lastFetchedAt: null,
        fetchError: null,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: null,
      },
      {
        id: 2,
        title: "Lobsters",
        feedUrl: "https://lobste.rs/rss",
        siteUrl: "https://lobste.rs",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss",
        unreadCount: 0,
        lastFetchedAt: null,
        fetchError: null,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: null,
      },
    ]);

    renderWithQuery(
      <ExplorePanel folderId={3} onToast={vi.fn()} autoFocus={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Systems & Rust Engineering")).toBeTruthy();
    });

    const btn = (await screen.findByRole("button", {
      name: "Subscribed",
    })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });
});
