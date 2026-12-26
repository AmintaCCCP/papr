// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as api from "../api";
import i18n from "../i18n";
import { ExplorePanel } from "./ExploreDialog";

type DirectoryEntries = Awaited<ReturnType<typeof api.searchFeedDirectory>>;

const ENTRIES: DirectoryEntries = [
  {
    title: "Daring Fireball",
    feedUrl: "https://daringfireball.net/feeds/main",
    siteUrl: "https://daringfireball.net",
    category: "Tech",
    description: "Apple & web commentary",
    fromDirectory: true,
  },
  {
    title: "The Economist",
    feedUrl: "https://economist.com/rss",
    siteUrl: "https://economist.com",
    category: "News",
    description: "Global affairs",
    fromDirectory: true,
  },
];

const h = vi.hoisted(() => ({
  searchFeedDirectory: vi.fn(async () => ENTRIES),
  listFeeds: vi.fn(
    async (): Promise<Awaited<ReturnType<typeof api.listFeeds>>> => [],
  ),
  addFeed: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    searchFeedDirectory: h.searchFeedDirectory,
    listFeeds: h.listFeeds,
    addFeed: h.addFeed,
  };
});

function renderExplore() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ExplorePanel folderId={null} onToast={() => {}} />
    </QueryClientProvider>,
  );
}

describe("ExplorePanel", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.searchFeedDirectory.mockReset().mockResolvedValue(ENTRIES);
    h.listFeeds.mockReset().mockResolvedValue([]);
    h.addFeed.mockReset();
  });

  afterEach(cleanup);

  it("renders a Retry button on directory.isError and recovers on click", async () => {
    h.searchFeedDirectory
      .mockRejectedValueOnce(new Error("directory offline"))
      .mockResolvedValueOnce(ENTRIES);

    const { findByRole, findByText } = renderExplore();

    const retryBtn = await findByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await findByText("Daring Fireball");
    expect(h.searchFeedDirectory).toHaveBeenCalledTimes(2);
  });

  it("shows a Clear filters button when active search/category matches zero feeds", async () => {
    const { findByText, findByRole, getByLabelText } = renderExplore();
    await findByText("Daring Fireball");

    const input = getByLabelText("Search the feed directory");
    fireEvent.change(input, { target: { value: "zzzz-no-match" } });

    const clearBtn = await findByRole("button", { name: "Clear filters" });
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(findByText("Daring Fireball")).toBeTruthy();
      expect((input as HTMLInputElement).value).toBe("");
    });
  });

  it("uses role=group with aria-pressed for category chips and aligns subscribe button aria-label with visible state", async () => {
    let resolveAdd!: (feed: { title: string }) => void;
    h.addFeed.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdd = resolve;
        }),
    );
    h.listFeeds.mockResolvedValueOnce([
      {
        id: 1,
        title: "The Economist",
        feedUrl: "https://economist.com/rss",
        siteUrl: "https://economist.com",
        description: null,
        faviconUrl: null,
        folderId: null,
        unreadCount: 0,
        fetchError: null,
        lastFetchedAt: null,
        refreshIntervalMin: null,
        sourceType: "rss",
        openMode: null,
        autoTranslate: false,
      },
    ]);

    const { findByText, getByRole } = renderExplore();
    await findByText("Daring Fireball");

    const catGroup = getByRole("group", { name: "Categories" });
    expect(catGroup).toBeTruthy();
    const allBtn = getByRole("button", { name: "All" });
    const techBtn = getByRole("button", { name: "Tech" });
    expect(allBtn.getAttribute("aria-pressed")).toBe("true");
    expect(techBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(techBtn);
    expect(allBtn.getAttribute("aria-pressed")).toBe("false");
    expect(techBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(allBtn);

    // Already-subscribed card starts aria-label with visible "Subscribed"
    const subscribedBtn = getByRole("button", {
      name: "Subscribed — The Economist",
    });
    expect(subscribedBtn.textContent).toContain("Subscribed");

    // Unsubscribed card starts aria-label with visible "Add"
    const addBtn = getByRole("button", { name: "Add — Daring Fireball" });
    expect(addBtn.textContent).toContain("Add");

    // Pending state starts aria-label with visible "Adding…"
    fireEvent.click(addBtn);
    await waitFor(() => {
      expect(addBtn.getAttribute("aria-label")).toBe(
        "Adding… — Daring Fireball",
      );
      expect(addBtn.textContent).toContain("Adding…");
    });

    resolveAdd({ title: "Daring Fireball" });
  });
});
