// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import { getKnowledgeCopy } from "../lib/commandPaletteKnowledge";
import {
  getFeedErrorDiagnostic,
  getFeedHealthDiagnosticsCopy,
} from "../lib/feedHealthDiagnostics";
import { getSidebarFilterCopy } from "../lib/sidebarFilterI18n";
import {
  getTopicMutedTagsCopy,
  pickMutedTagSuggestions,
} from "../lib/topicMutedTagsI18n";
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
    previewSavedView: vi.fn(async () => ({
      totalCount: 3,
      sample: [],
      validation: { valid: true, error: null, suggestion: null },
    })),
    createSavedView: vi.fn(() => new Promise<SavedView>(() => {})),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
  };
});

import * as api from "../api";
import { useUi } from "../store";
import SavedViewDialog from "./SavedViewDialog";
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

    const openFeedsMenu = () => {
      const menuBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="sb-feeds-menu-btn"]',
      )!;
      if (menuBtn.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(menuBtn);
      }
    };

    openFeedsMenu();
    const toggleBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="sb-quick-filter-toggle"]',
    )!;
    expect(toggleBtn.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggleBtn);
    const input = container.querySelector<HTMLInputElement>(
      ".sb-quick-filter-input",
    )!;
    expect(input).toBeTruthy();
    expect(document.activeElement).toBe(input);
    openFeedsMenu();
    expect(
      document
        .querySelector('[data-testid="sb-quick-filter-toggle"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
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
      container.querySelector('[data-testid="sb-feeds-menu-btn"]')!,
    );
    fireEvent.click(
      document.querySelector('[data-testid="sb-quick-filter-toggle"]')!,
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

    // Escape clears query and collapses filter bar, restoring original collapsed folder state and focus
    fireEvent.change(input, { target: { value: "rust" } });
    expect(queryByText("This Week in Rust")).toBeTruthy();
    input.focus();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(container.querySelector(".sb-quick-filter-input")).toBeNull();
    expect(queryByText("This Week in Rust")).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="sb-feeds-menu-btn"]'),
    );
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
      container.querySelector('[data-testid="sb-feeds-menu-btn"]')!,
    );
    fireEvent.click(
      document.querySelector('[data-testid="sb-quick-filter-toggle"]')!,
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

    const openFeedsMenu = () => {
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="sb-feeds-menu-btn"]',
      )!;
      if (btn.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(btn);
      }
    };

    openFeedsMenu();
    let foldAllBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="sb-toggle-all-folders"]',
    )!;
    expect(foldAllBtn).toBeTruthy();
    expect(foldAllBtn.textContent).toContain("Collapse all folders");

    // Click to collapse all folders
    fireEvent.click(foldAllBtn);
    await waitFor(() => {
      expect(queryByText("This Week in Rust")).toBeNull();
      expect(queryByText("Figma Editorial")).toBeNull();
    });
    openFeedsMenu();
    foldAllBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="sb-toggle-all-folders"]',
    )!;
    expect(foldAllBtn.textContent).toContain("Expand all folders");
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({ 1: true, 2: true });

    // Click again to expand all folders
    fireEvent.click(foldAllBtn);
    await waitFor(() => {
      expect(queryByText("This Week in Rust")).toBeTruthy();
      expect(queryByText("Figma Editorial")).toBeTruthy();
    });
    openFeedsMenu();
    foldAllBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="sb-toggle-all-folders"]',
    )!;
    expect(foldAllBtn.textContent).toContain("Collapse all folders");
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({});

    // When no folders exist, the fold-all button is hidden
    cleanup();
    mocks.listFolders.mockResolvedValue([]);
    mocks.listFeeds.mockResolvedValue([FEEDS[3]]);
    const second = renderSidebar();
    await second.findByText("Independent Dispatch");
    fireEvent.click(
      second.container.querySelector('[data-testid="sb-feeds-menu-btn"]')!,
    );
    expect(
      document.querySelector('[data-testid="sb-toggle-all-folders"]'),
    ).toBeNull();
  });

  it("locks fold controls during active feed filter without mutating persisted collapsedFolders and restores state on clear", async () => {
    localStorage.setItem("collapsedFolders", JSON.stringify({ 1: true }));

    const { container, findByText, queryByText } = renderSidebar();
    await findByText("Independent Dispatch");
    expect(queryByText("This Week in Rust")).toBeNull();

    // Activate quick filter
    fireEvent.click(
      container.querySelector('[data-testid="sb-feeds-menu-btn"]')!,
    );
    fireEvent.click(
      document.querySelector('[data-testid="sb-quick-filter-toggle"]')!,
    );
    const input = container.querySelector<HTMLInputElement>(
      ".sb-quick-filter-input",
    )!;
    fireEvent.change(input, { target: { value: "rust" } });

    expect(queryByText("This Week in Rust")).toBeTruthy();

    fireEvent.click(
      container.querySelector('[data-testid="sb-feeds-menu-btn"]')!,
    );
    const foldAllBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="sb-toggle-all-folders"]',
    )!;
    const folderToggleBtn =
      container.querySelector<HTMLButtonElement>(".sb-folder-toggle")!;

    expect(foldAllBtn.disabled).toBe(true);
    expect(folderToggleBtn.disabled).toBe(true);
    expect(foldAllBtn.getAttribute("title")).toBe(
      "Folders auto-expand while filtering",
    );
    expect(folderToggleBtn.getAttribute("title")).toBe(
      "Folders auto-expand while filtering",
    );

    // Clicking disabled buttons must not overwrite localStorage
    fireEvent.click(foldAllBtn);
    fireEvent.click(folderToggleBtn);
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({ 1: true });

    // Clearing filter restores Engineering to collapsed state
    fireEvent.change(input, { target: { value: "" } });
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="sb-toggle-all-folders"]',
      )!.disabled,
    ).toBe(false);
    expect(queryByText("This Week in Rust")).toBeNull();
  });

  it("provides Japanese localization for sidebar filter, knowledge palette, feed health diagnostics, topic muted tags, and SavedViewDialog", async () => {
    for (const locale of ["ja", "ja-JP"]) {
      const filterCopy = getSidebarFilterCopy(locale);
      expect(filterCopy.filterPlaceholder).toContain("絞り込み");
      expect(filterCopy.filterAutoExpandHint).toContain("展開");

      const knowledgeCopy = getKnowledgeCopy(locale);
      expect(knowledgeCopy.categories.all).toBe("すべて");
      expect(knowledgeCopy.groups.briefing).toContain("ブリーフィング");

      const diag = getFeedErrorDiagnostic("not_found", locale);
      expect(diag.label).toContain("リンク切れ");
      expect(getFeedHealthDiagnosticsCopy(locale).showRawError).toContain(
        "エラー",
      );

      const mutedCopy = getTopicMutedTagsCopy(locale);
      expect(mutedCopy.label).toBe("除外タグ");
      const suggestions = pickMutedTagSuggestions([], [], [], locale);
      expect(suggestions.some((s) => s.tagDisplay === "広告")).toBe(true);
    }

    await i18n.changeLanguage("ja");
    const onClose = vi.fn();
    const { container } = render(
      <SavedViewDialog
        initialName="Test View"
        initialQuery="state:unread"
        onSaved={vi.fn()}
        onClose={onClose}
      />,
    );
    expect(container.querySelector(".sv-templates-label")?.textContent).toBe(
      "テンプレート",
    );
    expect(container.textContent).toContain("今日の AI 必読");
    expect(container.textContent).toContain("基本条件");
  });

  it("blocks backdrop click, Escape, and top close button while SavedViewDialog is saving", async () => {
    let resolveSave!: (v: SavedView) => void;
    vi.spyOn(api, "createSavedView").mockImplementation(
      () =>
        new Promise<SavedView>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const { container } = render(
      <SavedViewDialog
        initialName="Daily Must Reads"
        initialQuery="state:unread"
        onSaved={onSaved}
        onClose={onClose}
      />,
    );

    // Wait for debounced preview validation to enable the Save button
    const submitBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await waitFor(() => expect(submitBtn.disabled).toBe(false));

    fireEvent.submit(container.querySelector("form")!);
    const topCloseBtn = container.querySelector<HTMLButtonElement>(
      ".sv-header .icon-btn",
    )!;
    await waitFor(() => expect(topCloseBtn.disabled).toBe(true));

    // Backdrop click, Escape key, and header close click must all be ignored while saving
    const backdrop =
      container.querySelector<HTMLElement>(".settings-backdrop")!;
    fireEvent.mouseDown(backdrop);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(topCloseBtn);
    expect(onClose).not.toHaveBeenCalled();

    // Resolving save completes and closes the dialog
    resolveSave({
      id: 1,
      name: "Daily Must Reads",
      icon: "sparkle",
      queryText: "state:unread",
      searchMode: "dsl",
      pinned: true,
      sortOrder: 0,
      createdAt: "2026-12-28T00:00:00Z",
      updatedAt: "2026-12-28T00:00:00Z",
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
