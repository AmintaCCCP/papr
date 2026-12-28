// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import type { Feed, Folder, SavedView, Tag, Topic } from "../types";

const FOLDERS: Folder[] = [
  { id: 1, name: "Engineering", position: 1, parentId: null, unreadCount: 3 },
  { id: 2, name: "Design", position: 2, parentId: null, unreadCount: 0 },
];

const FEEDS: Feed[] = [
  {
    id: 101,
    title: "This Week in Rust",
    feedUrl: "https://this-week-in-rust.org/rss.xml",
    siteUrl: "https://this-week-in-rust.org",
    description: null,
    faviconUrl: null,
    folderId: 1,
    unreadCount: 3,
    fetchError: null,
    lastFetchedAt: null,
    refreshIntervalMin: null,
    sourceType: "rss",
    openMode: null,
    autoTranslate: false,
  },
  {
    id: 102,
    title: "TypeScript Notes",
    feedUrl: "https://tsnotes.dev/feed.xml",
    siteUrl: "https://tsnotes.dev",
    description: null,
    faviconUrl: null,
    folderId: 1,
    unreadCount: 0,
    fetchError: null,
    lastFetchedAt: null,
    refreshIntervalMin: null,
    sourceType: "rss",
    openMode: null,
    autoTranslate: false,
  },
  {
    id: 103,
    title: "Figma Editorial",
    feedUrl: "https://figma.example/rss.xml",
    siteUrl: "https://figma.example",
    description: null,
    faviconUrl: null,
    folderId: 2,
    unreadCount: 0,
    fetchError: null,
    lastFetchedAt: null,
    refreshIntervalMin: null,
    sourceType: "rss",
    openMode: null,
    autoTranslate: false,
  },
  {
    id: 104,
    title: "Independent Dispatch",
    feedUrl: "https://dispatch.example/atom.xml",
    siteUrl: "https://dispatch.example",
    description: null,
    faviconUrl: null,
    folderId: null,
    unreadCount: 2,
    fetchError: null,
    lastFetchedAt: null,
    refreshIntervalMin: null,
    sourceType: "rss",
    openMode: null,
    autoTranslate: false,
  },
];

const mocks = vi.hoisted(() => ({
  listFolders: vi.fn(async (): Promise<Folder[]> => FOLDERS),
  listFeeds: vi.fn(async (): Promise<Feed[]> => FEEDS),
  listTags: vi.fn(async (): Promise<Tag[]> => []),
  listTopics: vi.fn(async (): Promise<Topic[]> => []),
  listSavedViews: vi.fn(async (): Promise<SavedView[]> => []),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: mocks.listFeeds,
    listFolders: mocks.listFolders,
    smartCounts: vi.fn(async () => ({
      all: 5,
      unread: 5,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listTags: mocks.listTags,
    listTopics: mocks.listTopics,
    listSavedViews: mocks.listSavedViews,
    listPinnedSavedViewCounts: vi.fn(async () => []),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
  };
});

import { useUi } from "../store";
import Sidebar from "./Sidebar";

function renderSidebar() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <Sidebar
        onAddFeed={() => {}}
        onOpenSettings={() => {}}
        onSearchClick={() => {}}
        onEditFeed={() => {}}
        onRefresh={() => {}}
        refreshing={false}
        onToast={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe("Sidebar quick filter and collapse/expand all folders", () => {
  beforeEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage("en");
    mocks.listFolders.mockResolvedValue(FOLDERS);
    mocks.listFeeds.mockResolvedValue(FEEDS);
    useUi.setState({
      query: { kind: "all" },
      briefingOpen: false,
      highlightsOpen: false,
      prefs: {
        ...useUi.getState().prefs,
        sidebarUnreadOnly: false,
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("hides the quick filter input by default and expands + focuses it on click", async () => {
    const { container, findByText } = renderSidebar();
    await findByText("This Week in Rust");

    // Default state: no filter input rendered
    expect(container.querySelector(".sb-quick-filter-input")).toBeNull();

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sb-quick-filter-toggle"]',
    )!;
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(toggleBtn);
    const input = container.querySelector<HTMLInputElement>(
      ".sb-quick-filter-input",
    )!;
    expect(input).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("filters feeds case-insensitively by title, URL, and folder name, temporarily expands collapsed folders, and restores on Escape", async () => {
    // Pre-collapse Engineering folder
    localStorage.setItem("collapsedFolders", JSON.stringify({ 1: true }));

    const { container, findByText, queryByText } = renderSidebar();
    await findByText("Independent Dispatch");

    // Engineering is collapsed initially -> child feed is hidden
    expect(queryByText("This Week in Rust")).toBeNull();

    // Open quick filter and type a feed title keyword
    fireEvent.click(
      container.querySelector('[data-testid="sb-quick-filter-toggle"]')!,
    );
    const input = container.querySelector<HTMLInputElement>(
      ".sb-quick-filter-input",
    )!;
    fireEvent.change(input, { target: { value: "rust" } });

    // Matching feed inside collapsed folder is temporarily expanded & shown
    expect(queryByText("This Week in Rust")).toBeTruthy();
    expect(queryByText("TypeScript Notes")).toBeNull();
    expect(queryByText("Independent Dispatch")).toBeNull();
    expect(
      container.querySelector(".sb-quick-filter-meta")?.textContent,
    ).toContain("1 matching feed");

    // Match by URL
    fireEvent.change(input, { target: { value: "tsnotes.dev" } });
    expect(queryByText("TypeScript Notes")).toBeTruthy();
    expect(queryByText("This Week in Rust")).toBeNull();

    // Match by folder name -> retains all feeds in that folder
    fireEvent.change(input, { target: { value: "ENGINEERING" } });
    expect(queryByText("This Week in Rust")).toBeTruthy();
    expect(queryByText("TypeScript Notes")).toBeTruthy();
    expect(queryByText("Figma Editorial")).toBeNull();

    // No matches -> gentle empty state with clear button
    fireEvent.change(input, { target: { value: "zzzz-no-match" } });
    expect(
      container.querySelector(".sb-quick-filter-empty")?.textContent,
    ).toContain("No matching feeds found");
    fireEvent.click(container.querySelector(".sb-quick-filter-empty-btn")!);
    expect(input.value).toBe("");

    // Escape clears query and collapses filter bar, restoring original collapsed folder state
    fireEvent.change(input, { target: { value: "rust" } });
    expect(queryByText("This Week in Rust")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(container.querySelector(".sb-quick-filter-input")).toBeNull();
    expect(queryByText("This Week in Rust")).toBeNull();
  });

  it("intersects quick filter with unread-only mode", async () => {
    useUi.setState({
      prefs: {
        ...useUi.getState().prefs,
        sidebarUnreadOnly: true,
      },
    });

    const { container, findByText, queryByText } = renderSidebar();
    await findByText("This Week in Rust");

    fireEvent.click(
      container.querySelector('[data-testid="sb-quick-filter-toggle"]')!,
    );
    const input = container.querySelector<HTMLInputElement>(
      ".sb-quick-filter-input",
    )!;

    // Matching Engineering folder while unreadOnly is active only shows unread feed
    fireEvent.change(input, { target: { value: "engineering" } });
    expect(queryByText("This Week in Rust")).toBeTruthy();
    expect(queryByText("TypeScript Notes")).toBeNull();
  });

  it("collapses and expands all folders in one click with localStorage persistence, and hides button when no folders exist", async () => {
    const { container, findByText, queryByText } = renderSidebar();
    await findByText("This Week in Rust");

    const foldAllBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sb-toggle-all-folders"]',
    )!;
    expect(foldAllBtn).toBeTruthy();
    expect(foldAllBtn.getAttribute("aria-label")).toBe("Collapse all folders");

    // Click to collapse all folders
    fireEvent.click(foldAllBtn);
    await waitFor(() => {
      expect(queryByText("This Week in Rust")).toBeNull();
      expect(queryByText("Figma Editorial")).toBeNull();
    });
    expect(foldAllBtn.getAttribute("aria-label")).toBe("Expand all folders");
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({ 1: true, 2: true });

    // Click again to expand all folders
    fireEvent.click(foldAllBtn);
    await waitFor(() => {
      expect(queryByText("This Week in Rust")).toBeTruthy();
      expect(queryByText("Figma Editorial")).toBeTruthy();
    });
    expect(foldAllBtn.getAttribute("aria-label")).toBe("Collapse all folders");
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({});

    // When no folders exist, the fold-all button is hidden
    cleanup();
    mocks.listFolders.mockResolvedValue([]);
    mocks.listFeeds.mockResolvedValue([FEEDS[3]]);
    const second = renderSidebar();
    await second.findByText("Independent Dispatch");
    expect(
      second.container.querySelector('[data-testid="sb-toggle-all-folders"]'),
    ).toBeNull();
  });
});
