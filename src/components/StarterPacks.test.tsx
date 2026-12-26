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

import { useToasts } from "../toast";
import { ExplorePanel } from "./ExploreDialog";
import { StarterPacksGrid } from "./StarterPacksGrid";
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
    useToasts.getState().clear();
    apiMock.listFeeds.mockResolvedValue([]);
    apiMock.subscribeStarterPack.mockResolvedValue({
      packId: "en-systems-dev",
      folderId: 5,
      added: 2,
      skipped: 0,
    });
  });

  afterEach(() => {
    useToasts.getState().clear();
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

  it("shows skipped count in toast copy when some feeds are already subscribed", async () => {
    apiMock.subscribeStarterPack.mockResolvedValue({
      packId: "en-systems-dev",
      folderId: 5,
      added: 1,
      skipped: 1,
    });
    const onToast = vi.fn();

    renderWithQuery(
      <StarterPacksGrid
        packs={PACKS}
        folderId={null}
        onToast={onToast}
        headingLevel="h3"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subscribe Pack" }));

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        "Subscribed to Systems & Rust Engineering (1 added, 1 already subscribed)",
      );
    });
  });

  it("reports an error toast when subscribing fails", async () => {
    apiMock.subscribeStarterPack.mockRejectedValue(new Error("network down"));
    const onToast = vi.fn();

    renderWithQuery(
      <StarterPacksGrid
        packs={PACKS}
        folderId={null}
        onToast={onToast}
        headingLevel="h3"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subscribe Pack" }));

    await waitFor(() => {
      const toasts = useToasts.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0]?.tone).toBe("error");
      expect(toasts[0]?.text).toContain("network down");
    });
    expect(onToast).not.toHaveBeenCalled();
  });

  it("disables sibling pack buttons while a subscribe mutation is pending", async () => {
    let resolveSubscribe!: (value: StarterPackSubscribeResult) => void;
    apiMock.subscribeStarterPack.mockReturnValue(
      new Promise((resolve) => {
        resolveSubscribe = resolve;
      }),
    );
    const secondPack: ResolvedStarterPack = {
      ...PACKS[0],
      id: "en-web-dev",
      title: "Web Platform",
      folderName: "Web",
    };

    renderWithQuery(
      <StarterPacksGrid
        packs={[PACKS[0], secondPack]}
        folderId={null}
        onToast={vi.fn()}
        headingLevel="h3"
      />,
    );

    const buttons = screen.getAllByRole("button", {
      name: "Subscribe Pack",
    }) as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Subscribing…" })).toBeTruthy();
    });
    const pendingBtn = screen.getByRole("button", {
      name: "Subscribing…",
    }) as HTMLButtonElement;
    const siblingBtn = screen.getByRole("button", {
      name: "Subscribe Pack",
    }) as HTMLButtonElement;
    expect(pendingBtn.disabled).toBe(true);
    expect(siblingBtn.disabled).toBe(true);

    resolveSubscribe({
      packId: "en-systems-dev",
      folderId: 5,
      added: 2,
      skipped: 0,
    });

    await waitFor(() => {
      const restored = screen.getAllByRole("button", {
        name: "Subscribe Pack",
      }) as HTMLButtonElement[];
      expect(restored).toHaveLength(2);
      expect(restored[0].disabled).toBe(false);
      expect(restored[1].disabled).toBe(false);
    });
  });
});
