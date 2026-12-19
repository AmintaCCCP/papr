// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as api from "../api";
import i18n from "../i18n";
import ExploreDialog from "./ExploreDialog";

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
  listFolders: vi.fn(async () => []),
  listFeeds: vi.fn(async () => []),
  addFeed: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    searchFeedDirectory: h.searchFeedDirectory,
    listFolders: h.listFolders,
    listFeeds: h.listFeeds,
    addFeed: h.addFeed,
  };
});

function renderExplore() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ExploreDialog onClose={() => {}} onToast={() => {}} />
    </QueryClientProvider>,
  );
}

describe("ExploreDialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.searchFeedDirectory.mockReset().mockResolvedValue(ENTRIES);
    h.listFolders.mockReset().mockResolvedValue([]);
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
});
