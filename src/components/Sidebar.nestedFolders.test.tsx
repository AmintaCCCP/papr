// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import type { Feed, Folder, SavedView, Tag, Topic } from "../types";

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
    listTags: mocks.listTags,
    listTopics: mocks.listTopics,
    listSavedViews: mocks.listSavedViews,
    listPinnedSavedViewCounts: vi.fn(async () => []),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
  };
});

import { useUi } from "../store";
import EditFeedDialog from "./EditFeedDialog";
import Sidebar from "./Sidebar";

describe("Nested folders UI & interactions", () => {
  beforeEach(async () => {
    localStorage.clear();
    mocks.createFolder.mockClear();
    mocks.moveFolder.mockClear();
    mocks.moveFeed.mockClear();
    mocks.listTags.mockResolvedValue([]);
    mocks.listTopics.mockResolvedValue([]);
    mocks.listSavedViews.mockResolvedValue([]);
    useUi.setState({ query: { kind: "unread" } });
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
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(toggleBtn.getAttribute("aria-controls")).toBe(
      "sb-folder-children-1",
    );
    expect(document.getElementById("sb-folder-children-1")).toBeTruthy();
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(queryByText("Backend")).toBeNull();
      expect(queryByText("This Week in Rust")).toBeNull();
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(toggleBtn.getAttribute("aria-controls")).toBeNull();
    expect(document.getElementById("sb-folder-children-1")).toBeNull();
    expect(
      JSON.parse(localStorage.getItem("collapsedFolders") || "{}"),
    ).toEqual({ "1": true });

    // Re-expand root folder -> restores nested children
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(getByText("Backend")).toBeTruthy();
      expect(getByText("This Week in Rust")).toBeTruthy();
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(toggleBtn.getAttribute("aria-controls")).toBe(
      "sb-folder-children-1",
    );
    expect(document.getElementById("sb-folder-children-1")).toBeTruthy();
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

  it("renders sibling native buttons for folder toggle and name with folder-named aria-label and aria-controls", async () => {
    const { container, getByText } = renderSidebar();
    await waitFor(() => expect(getByText("Engineering")).toBeTruthy());

    const folderRow = container.querySelector<HTMLDivElement>(
      '[data-folder-id="1"] > .sb-folder',
    );
    const toggleBtn = folderRow?.querySelector<HTMLButtonElement>(
      ":scope > button.sb-folder-toggle",
    );
    const nameBtn = folderRow?.querySelector<HTMLButtonElement>(
      ":scope > button.sb-folder-name",
    );
    if (!folderRow || !toggleBtn || !nameBtn) {
      throw new Error("Expected folder row with sibling native buttons");
    }

    // Container must not be an interactive role="button"
    expect(folderRow.getAttribute("role")).toBeNull();
    expect(folderRow.getAttribute("tabindex")).toBeNull();
    expect(toggleBtn.tagName).toBe("BUTTON");
    expect(nameBtn.tagName).toBe("BUTTON");
    expect(toggleBtn.contains(nameBtn)).toBe(false);
    expect(nameBtn.contains(toggleBtn)).toBe(false);

    // Toggle button exposes folder name, aria-expanded, and aria-controls
    expect(toggleBtn.getAttribute("aria-label")).toContain("Engineering");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    const controlsId = toggleBtn.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(container.querySelector(`#${controlsId}`)).not.toBeNull();

    // Activating toggle with keyboard/click collapses without selecting the folder
    toggleBtn.focus();
    fireEvent.keyDown(toggleBtn, { key: "Enter" });
    fireEvent.click(toggleBtn);
    await waitFor(() =>
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false"),
    );
    expect(toggleBtn.getAttribute("aria-label")).toContain("Engineering");
    expect(useUi.getState().query).toEqual({ kind: "unread" });

    // Re-expand via Space + click
    fireEvent.keyDown(toggleBtn, { key: " " });
    fireEvent.click(toggleBtn);
    await waitFor(() =>
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(useUi.getState().query).toEqual({ kind: "unread" });

    // Clicking folder name button selects the folder and sets aria-current="page"
    fireEvent.click(nameBtn);
    await waitFor(() =>
      expect(nameBtn.getAttribute("aria-current")).toBe("page"),
    );
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
  });

  it("offers valid moveToFolder options in folderMenu, filters invalid targets, and auto-expands collapsed targets", async () => {
    const { container, getByText, queryByText } = renderSidebar();
    await waitFor(() => expect(getByText("Engineering")).toBeTruthy());

    // Collapse Design (4) first to verify auto-expansion on move
    const designToggle = container.querySelector<HTMLButtonElement>(
      '[data-folder-id="4"] > .sb-folder > .sb-folder-toggle',
    );
    if (!designToggle) throw new Error("Expected Design toggle");
    fireEvent.click(designToggle);
    await waitFor(() =>
      expect(designToggle.getAttribute("aria-expanded")).toBe("false"),
    );

    // Open context menu for Backend (2, parentId=1, child=Rust(3))
    const backendHeader = container.querySelector(
      '[data-folder-id="2"] > .sb-folder',
    );
    if (!backendHeader) throw new Error("Expected Backend header");
    fireEvent.contextMenu(backendHeader);

    // Valid target: Design (4) -> depth 0 + subtreeHeight 2 <= MAX_FOLDER_DEPTH (3)
    const moveToDesign = await waitFor(() =>
      getByText(i18n.t("sidebar.moveToFolder", { folder: "Design" })),
    );
    // Excluded: self (Engineering / Backend), current parent (Engineering), descendant (Engineering / Backend / Rust),
    // and Design / Rust (depth 1 + subtreeHeight 2 = 3? wait: Design/Rust is depth 1, Backend height is 2 -> 1+2=3 <= 3 or >3 depending on 0-index)
    expect(
      queryByText(i18n.t("sidebar.moveToFolder", { folder: "Engineering" })),
    ).toBeNull();
    expect(
      queryByText(
        i18n.t("sidebar.moveToFolder", { folder: "Engineering / Backend" }),
      ),
    ).toBeNull();
    expect(
      queryByText(
        i18n.t("sidebar.moveToFolder", {
          folder: "Engineering / Backend / Rust",
        }),
      ),
    ).toBeNull();

    fireEvent.click(moveToDesign);

    await waitFor(() => {
      expect(mocks.moveFolder).toHaveBeenCalledWith(2, 4);
    });
    await waitFor(() => {
      expect(designToggle.getAttribute("aria-expanded")).toBe("true");
    });
  });

  it("opens context menus via Shift+F10 and ContextMenu keys across topics, feeds, saved views, folders, and tags and restores focus on Escape", async () => {
    mocks.listTopics.mockResolvedValue([
      {
        id: 10,
        name: "AI Research",
        description: "",
        color: "indigo",
        seedTags: [],
        mutedTags: [],
        threshold: 1,
        pinned: false,
        position: 0,
        articleCount: 2,
        unreadCount: 2,
        milestoneCount: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    mocks.listSavedViews.mockResolvedValue([
      {
        id: 20,
        name: "Must Read",
        queryText: "state:unread",
        searchMode: "hybrid",
        sortOrder: 0,
        icon: "sparkle",
        pinned: true,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    mocks.listTags.mockResolvedValue([
      {
        id: 30,
        name: "Deep Dive",
        color: "#10b981",
        position: 0,
        articleCount: 4,
      },
    ]);

    const { container, getByText, queryByRole } = renderSidebar();
    await waitFor(() => {
      expect(getByText("AI Research")).toBeTruthy();
      expect(getByText("Must Read")).toBeTruthy();
      expect(getByText("Loose Feed")).toBeTruthy();
      expect(getByText("Engineering")).toBeTruthy();
      expect(getByText("Deep Dive")).toBeTruthy();
    });

    const cases: Array<{
      name: string;
      el: HTMLElement;
      keyInit: KeyboardEventInit;
      expectedMenuItem: string;
    }> = [
      {
        name: "topic",
        el: getByText("AI Research").closest(".sb-item") as HTMLElement,
        keyInit: { key: "F10", shiftKey: true },
        expectedMenuItem: i18n.t("topics.deleteTopic"),
      },
      {
        name: "feed",
        el: getByText("Loose Feed").closest(".sb-item") as HTMLElement,
        keyInit: { key: "ContextMenu" },
        expectedMenuItem: i18n.t("sidebar.copyFeedUrl"),
      },
      {
        name: "savedView",
        el: getByText("Must Read").closest(".sb-item") as HTMLElement,
        keyInit: { key: "F10", shiftKey: true },
        expectedMenuItem: i18n.t("savedViews.editAction"),
      },
      {
        name: "folder",
        el: container.querySelector<HTMLButtonElement>(
          '[data-folder-id="1"] > .sb-folder > button.sb-folder-name',
        ) as HTMLElement,
        keyInit: { key: "ContextMenu" },
        expectedMenuItem: i18n.t("sidebar.newSubfolder"),
      },
      {
        name: "tag",
        el: getByText("Deep Dive").closest(".sb-item") as HTMLElement,
        keyInit: { key: "F10", shiftKey: true },
        expectedMenuItem: i18n.t("sidebar.renameMenu"),
      },
    ];

    for (const c of cases) {
      // IME composition must be ignored
      c.el.focus();
      fireEvent.keyDown(c.el, { ...c.keyInit, isComposing: true });
      expect(queryByRole("menu")).toBeNull();

      // Trigger context menu from keyboard
      fireEvent.keyDown(c.el, c.keyInit);
      const menu = await waitFor(() => {
        const m = queryByRole("menu");
        if (!m) throw new Error(`Expected menu for ${c.name}`);
        return m;
      });
      expect(menu.textContent).toContain(c.expectedMenuItem);

      // Escape closes menu and restores focus to trigger element
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(queryByRole("menu")).toBeNull());
      expect(document.activeElement).toBe(c.el);
    }
  });

  it("handles full-row folder clicks, child feed round-trips, non-list view returns, collapse/expand clicks, and rapid re-clicks reliably", async () => {
    mocks.listTopics.mockResolvedValue([
      {
        id: 77,
        name: "AI Research",
        description: "",
        color: "indigo",
        seedTags: [],
        mutedTags: [],
        threshold: 0.5,
        pinned: true,
        position: 0,
        articleCount: 4,
        unreadCount: 2,
        milestoneCount: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const { container, getByText } = renderSidebar();
    await waitFor(() => expect(getByText("Engineering")).toBeTruthy());

    const engRow = container.querySelector<HTMLDivElement>(
      '[data-folder-id="1"] > .sb-folder',
    );
    const engToggle = engRow?.querySelector<HTMLButtonElement>(
      ":scope > button.sb-folder-toggle",
    );
    const engName = engRow?.querySelector<HTMLButtonElement>(
      ":scope > button.sb-folder-name",
    );
    const designRow = container.querySelector<HTMLDivElement>(
      '[data-folder-id="4"] > .sb-folder',
    );
    const designName = designRow?.querySelector<HTMLButtonElement>(
      ":scope > button.sb-folder-name",
    );
    if (!engRow || !engToggle || !engName || !designRow || !designName) {
      throw new Error("Expected Engineering and Design folder controls");
    }

    // 1. Clicking the folder row container itself (outside the toggle) selects the folder
    fireEvent.click(engRow);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
    expect(engRow.classList.contains("active")).toBe(true);

    // 2. Folder A -> child feed -> Folder A
    const childFeed = getByText("This Week in Rust").closest(".sb-item");
    if (!childFeed) throw new Error("Expected child feed row");
    fireEvent.click(childFeed);
    expect(useUi.getState().query).toEqual({ kind: "feed", value: 101 });
    expect(engRow.classList.contains("active")).toBe(false);

    fireEvent.click(engName);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
    expect(engRow.classList.contains("active")).toBe(true);

    // 3. Switch to AI Briefing -> directly click back to previously selected Folder A
    fireEvent.click(getByText(i18n.t("briefing.title")));
    expect(useUi.getState().briefingOpen).toBe(true);
    expect(engRow.classList.contains("active")).toBe(false);

    fireEvent.click(engName);
    expect(useUi.getState().briefingOpen).toBe(false);
    expect(useUi.getState().highlightsOpen).toBe(false);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
    expect(engRow.classList.contains("active")).toBe(true);

    // 4. Switch to Highlights -> directly click back to previously selected Folder A
    fireEvent.click(getByText(i18n.t("smart.highlights")));
    expect(useUi.getState().highlightsOpen).toBe(true);
    expect(engRow.classList.contains("active")).toBe(false);

    fireEvent.click(engRow);
    expect(useUi.getState().highlightsOpen).toBe(false);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
    expect(engRow.classList.contains("active")).toBe(true);

    // 5. Switch to Topic -> directly click back to Folder A
    await waitFor(() => expect(getByText("AI Research")).toBeTruthy());
    fireEvent.click(getByText("AI Research"));
    expect(useUi.getState().query).toEqual({ kind: "topic", value: 77 });
    expect(engRow.classList.contains("active")).toBe(false);

    fireEvent.click(engName);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
    expect(engRow.classList.contains("active")).toBe(true);

    // 6. Collapse folder -> clicking unread count badge or folder name selects it without re-expanding
    fireEvent.click(designName);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 4 });

    fireEvent.click(engToggle);
    await waitFor(() =>
      expect(engToggle.getAttribute("aria-expanded")).toBe("false"),
    );
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 4 });

    const countBadge = engRow.querySelector<HTMLElement>(".sb-count");
    if (countBadge) {
      fireEvent.click(countBadge);
    } else {
      fireEvent.click(engName);
    }
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });
    expect(engToggle.getAttribute("aria-expanded")).toBe("false");

    // Expand again and immediately click folder name
    fireEvent.click(engToggle);
    await waitFor(() =>
      expect(engToggle.getAttribute("aria-expanded")).toBe("true"),
    );
    fireEvent.click(engName);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 1 });

    // 7. Rapid switching between folders and repeated clicks on the same folder
    fireEvent.click(designName);
    fireEvent.click(engName);
    fireEvent.click(designName);
    fireEvent.click(designName);
    expect(useUi.getState().query).toEqual({ kind: "folder", value: 4 });
    expect(designRow.classList.contains("active")).toBe(true);
    expect(engRow.classList.contains("active")).toBe(false);
  });
});
