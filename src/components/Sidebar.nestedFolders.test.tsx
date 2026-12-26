// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import type { Feed, Folder } from "../types";

const NESTED_FOLDERS: Folder[] = [
  { id: 1, name: "Engineering", position: 1, parentId: null, unreadCount: 5 },
  { id: 2, name: "Backend", position: 2, parentId: 1, unreadCount: 3 },
  { id: 3, name: "Rust", position: 3, parentId: 2, unreadCount: 2 },
  { id: 4, name: "Design", position: 4, parentId: null, unreadCount: 1 },
  { id: 5, name: "Rust", position: 5, parentId: 4, unreadCount: 1 },
];

const SAMPLE_FEEDS: Feed[] = [
  {
    id: 101,
    title: "This Week in Rust",
    feedUrl: "https://this-week-in-rust.org/rss.xml",
    siteUrl: "https://this-week-in-rust.org",
    description: null,
    faviconUrl: null,
    folderId: 3,
    unreadCount: 2,
    fetchError: null,
    lastFetchedAt: null,
    refreshIntervalMin: null,
    sourceType: "rss",
    openMode: null,
    autoTranslate: false,
  },
  {
    id: 102,
    title: "Loose Feed",
    feedUrl: "https://loose.example/rss.xml",
    siteUrl: "https://loose.example",
    description: null,
    faviconUrl: null,
    folderId: null,
    unreadCount: 1,
    fetchError: null,
    lastFetchedAt: null,
    refreshIntervalMin: null,
    sourceType: "rss",
    openMode: null,
    autoTranslate: false,
  },
];

const mocks = vi.hoisted(() => ({
  createFolder: vi.fn(async (_name: string, _parentId?: number | null) => 99),
  moveFolder: vi.fn(async (_id: number, _parentId: number | null) => {}),
  moveFeed: vi.fn(async (_id: number, _folderId: number | null) => {}),
  listFolders: vi.fn(async () => NESTED_FOLDERS),
  listFeeds: vi.fn(async () => SAMPLE_FEEDS),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: mocks.listFeeds,
    listFolders: mocks.listFolders,
    createFolder: mocks.createFolder,
    moveFolder: mocks.moveFolder,
    moveFeed: mocks.moveFeed,
    smartCounts: vi.fn(async () => ({
      all: 6,
      unread: 6,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    listSavedViews: vi.fn(async () => []),
    listPinnedSavedViewCounts: vi.fn(async () => []),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
  };
});

import EditFeedDialog from "./EditFeedDialog";
import Sidebar from "./Sidebar";

describe("Nested folders UI & interactions", () => {
  beforeEach(async () => {
    localStorage.clear();
    mocks.createFolder.mockClear();
    mocks.moveFolder.mockClear();
    mocks.moveFeed.mockClear();
    await i18n.changeLanguage("en");
  });

  afterEach(cleanup);

  function renderSidebar(onToast = vi.fn()) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return {
      onToast,
      ...render(
        <QueryClientProvider client={qc}>
          <Sidebar
            onAddFeed={() => {}}
            onOpenSettings={() => {}}
            onSearchClick={() => {}}
            onEditFeed={() => {}}
            onRefresh={() => {}}
            refreshing={false}
            onToast={onToast}
          />
        </QueryClientProvider>,
      ),
    };
  }

  it("renders multi-level folder tree and collapses/expands with localStorage persistence", async () => {
    const { container, getByText, queryByText } = renderSidebar();

    await waitFor(() => {
      expect(getByText("Engineering")).toBeTruthy();
      expect(getByText("Backend")).toBeTruthy();
      expect(getByText("This Week in Rust")).toBeTruthy();
    });

    const rootNode = container.querySelector('[data-folder-id="1"]');
    const childNode = container.querySelector('[data-folder-id="2"]');
    const leafNode = container.querySelector('[data-folder-id="3"]');
    expect(rootNode?.getAttribute("data-folder-depth")).toBe("0");
    expect(childNode?.getAttribute("data-folder-depth")).toBe("1");
    expect(leafNode?.getAttribute("data-folder-depth")).toBe("2");

    // Collapse root folder "Engineering" -> hides Backend and nested feed
    const toggleBtn = rootNode?.querySelector<HTMLButtonElement>(
      ":scope > .sb-folder > .sb-folder-toggle",
    );
    if (!toggleBtn) throw new Error("Expected toggle button on root folder");
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(queryByText("Backend")).toBeNull();
      expect(queryByText("This Week in Rust")).toBeNull();
    });
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({ "1": true });

    // Re-expand root folder -> restores nested children
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(getByText("Backend")).toBeTruthy();
      expect(getByText("This Week in Rust")).toBeTruthy();
    });
  });

  it("supports creating a subfolder and moving a child folder to top level from context menu", async () => {
    const { container, getByText, queryByText } = renderSidebar();
    await waitFor(() => expect(getByText("Engineering")).toBeTruthy());

    // Top-level folder should NOT show "Move to top level"
    const rootHeader = container.querySelector(
      '[data-folder-id="1"] > .sb-folder',
    );
    if (!rootHeader) throw new Error("Expected root folder header");
    fireEvent.contextMenu(rootHeader);

    await waitFor(() =>
      expect(getByText(i18n.t("sidebar.newSubfolder"))).toBeTruthy(),
    );
    expect(queryByText(i18n.t("sidebar.moveFolderToRoot"))).toBeNull();

    // Child folder "Backend" SHOULD show "Move to top level"
    const childHeader = container.querySelector(
      '[data-folder-id="2"] > .sb-folder',
    );
    if (!childHeader) throw new Error("Expected child folder header");
    fireEvent.contextMenu(childHeader);

    const moveToRootBtn = await waitFor(() =>
      getByText(i18n.t("sidebar.moveFolderToRoot")),
    );
    fireEvent.click(moveToRootBtn);

    await waitFor(() => {
      expect(mocks.moveFolder).toHaveBeenCalledWith(2, null);
    });
  });

  it("blocks cyclic folder drag-and-drop, clears stale drop highlight, and allows valid drops", async () => {
    const { container, getByText } = renderSidebar();
    await waitFor(() => expect(getByText("Engineering")).toBeTruthy());

    const rootHeader = container.querySelector(
      '[data-folder-id="1"] > .sb-folder',
    );
    const leafWrapper = container.querySelector('[data-folder-id="3"]');
    const designWrapper = container.querySelector('[data-folder-id="4"]');
    if (!rootHeader || !leafWrapper || !designWrapper) {
      throw new Error("Expected folder elements");
    }

    const setData = vi.fn();
    // Hover valid target first (sets outline), then hover cyclic target (must clear outline)
    fireEvent.dragStart(rootHeader, { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", "folder:1");
    fireEvent.dragOver(designWrapper);
    expect((designWrapper as HTMLElement).style.outline).toContain("solid");
    fireEvent.dragOver(leafWrapper);
    expect((designWrapper as HTMLElement).style.outline).toBe("");
    fireEvent.drop(leafWrapper);
    fireEvent.dragEnd(rootHeader);
    expect(mocks.moveFolder).not.toHaveBeenCalled();

    // Valid drag: Engineering (1) -> sibling Design (4)
    fireEvent.dragStart(rootHeader);
    fireEvent.dragOver(designWrapper);
    fireEvent.drop(designWrapper);
    fireEvent.dragEnd(rootHeader);

    await waitFor(() => {
      expect(mocks.moveFolder).toHaveBeenCalledWith(1, 4);
    });

    // Valid feed drag: Loose Feed (102) -> nested Rust (3)
    const feedSetData = vi.fn();
    const looseRow = getByText("Loose Feed").closest(".sb-item");
    if (!looseRow) throw new Error("Expected loose feed row");
    fireEvent.dragStart(looseRow, { dataTransfer: { setData: feedSetData } });
    expect(feedSetData).toHaveBeenCalledWith("text/plain", "feed:102");
    fireEvent.dragOver(leafWrapper);
    fireEvent.drop(leafWrapper);
    fireEvent.dragEnd(looseRow);

    await waitFor(() => {
      expect(mocks.moveFeed).toHaveBeenCalledWith(102, 3);
    });
  });

  it("submits newSubfolder prompt and auto-expands collapsed parent folder", async () => {
    const { container, getByText, getByPlaceholderText, getByRole } =
      renderSidebar();
    await waitFor(() => expect(getByText("Engineering")).toBeTruthy());

    // Collapse Engineering (1) first
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-folder-id="1"] > .sb-folder > .sb-folder-toggle',
    );
    if (!toggleBtn) throw new Error("Expected toggle button");
    fireEvent.click(toggleBtn);
    await waitFor(() =>
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false"),
    );

    const rootHeader = container.querySelector(
      '[data-folder-id="1"] > .sb-folder',
    );
    if (!rootHeader) throw new Error("Expected root header");
    fireEvent.contextMenu(rootHeader);
    const newSubBtn = await waitFor(() =>
      getByText(i18n.t("sidebar.newSubfolder")),
    );
    fireEvent.click(newSubBtn);

    const input = await waitFor(() =>
      getByPlaceholderText(i18n.t("sidebar.folderNamePlaceholder")),
    );
    fireEvent.change(input, { target: { value: "Frontend" } });
    fireEvent.click(getByRole("button", { name: i18n.t("common.confirm") }));

    await waitFor(() => {
      expect(mocks.createFolder).toHaveBeenCalledWith("Frontend", 1);
    });
    await waitFor(() => {
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    });
  });

  it("displays hierarchical Parent / Child paths in EditFeedDialog and saves folder changes", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog
          feed={SAMPLE_FEEDS[0]}
          onToast={() => {}}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const select = await waitFor(
      () => getByLabelText(i18n.t("editFeed.folderLabel")) as HTMLSelectElement,
    );
    const optionTexts = Array.from(select.options).map((o) => o.textContent);
    expect(optionTexts).toContain("Engineering / Backend / Rust");
    expect(optionTexts).toContain("Design / Rust");

    fireEvent.change(select, { target: { value: "5" } });
    fireEvent.click(getByRole("button", { name: i18n.t("common.save") }));

    await waitFor(() => {
      expect(mocks.moveFeed).toHaveBeenCalledWith(101, 5);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["folders"] });
    expect(onClose).toHaveBeenCalled();
  });
});
