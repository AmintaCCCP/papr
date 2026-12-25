// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PANEL_BOUNDS, useUi } from "../store";
import { mockAnimationFrames } from "../test/rafMock";
import { toast as toastApi, useToasts } from "../toast";
import type { ArticleSummary, Feed, Folder } from "../types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setBackgroundColor: vi.fn(async () => {}),
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    setBackgroundColor: vi.fn(async () => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));
vi.mock("../updater", () => ({
  checkForUpdates: vi.fn(async () => {}),
}));

const virtualizerSpy = vi.hoisted(() =>
  vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: Math.min(count, 10) }, (_, i) => ({
        key: i,
        index: i,
        start: i * 98,
      })),
    getTotalSize: () => count * 98,
    measureElement: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  })),
);

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: virtualizerSpy,
}));

const FOLDERS: Folder[] = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  name: `Folder ${i + 1}`,
  position: i,
  unreadCount: 10,
}));

const FEEDS: Feed[] = Array.from({ length: 300 }, (_, i) => ({
  id: i + 1,
  title: `Feed ${i + 1}`,
  feedUrl: `https://example.com/feed-${i + 1}.xml`,
  siteUrl: `https://example.com/${i + 1}`,
  description: null,
  faviconUrl: null,
  folderId: (i % 30) + 1,
  unreadCount: 1,
  lastFetchedAt: null,
  fetchError: null,
  sourceType: "rss",
  refreshIntervalMin: null,
  autoTranslate: false,
  openMode: null,
}));

const ARTICLES: ArticleSummary[] = Array.from({ length: 5 }, (_, i) => ({
  id: i + 1,
  feedId: 1,
  feedTitle: "Feed 1",
  sourceType: "rss",
  title: `Article ${i + 1}`,
  author: null,
  snippet: `Snippet ${i + 1}`,
  imageUrl: null,
  url: `https://example.com/a/${i + 1}`,
  publishedAt: "2026-01-10T00:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
  triage: null,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    listFeeds: vi.fn(async () => FEEDS),
    listFolders: vi.fn(async () => FOLDERS),
    listTags: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    smartCounts: vi.fn(async () => ({
      all: 300,
      unread: 300,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
    })),
    listArticles: vi.fn(async () => ARTICLES),
    articleIndex: vi.fn(async () => null),
    triageCounts: vi.fn(async () => ({
      high: 0,
      low: 0,
      untriaged: 5,
      failed: 0,
    })),
    budgetStatus: vi.fn(async () => null),
    getArticle: vi.fn(async () => null),
    aiListSessions: vi.fn(async () => []),
  };
});

import App from "../App";
import ResizeHandle from "./ResizeHandle";

// Walk from the active `localStorage` instance up its prototype chain to find
// the object that actually owns `setItem`. This works across:
// - jsdom `Storage` (a Proxy whose `setItem` lives on jsdom's `Storage.prototype`)
// - Node's built-in `Storage` (whose prototype differs from jsdom's `Storage.prototype`)
// - the plain-object fallback shim installed by `src/test/setup.ts` (own method)
function spyOnLocalStorageSetItem() {
  let target: object | null = localStorage;
  while (target) {
    const desc = Object.getOwnPropertyDescriptor(target, "setItem");
    if (
      desc &&
      (typeof desc.value === "function" || typeof desc.get === "function")
    ) {
      return vi.spyOn(target as Storage, "setItem");
    }
    target = Object.getPrototypeOf(target);
  }
  return vi.spyOn(localStorage, "setItem");
}

describe("ResizeHandle direct CSS variable drag", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty("--col-sidebar");
    document.documentElement.style.removeProperty("--col-list");
    document.documentElement.style.removeProperty("--col-ai-chat");
    useUi.setState({
      sidebarWidth: 248,
      listWidth: 388,
      aiChatWidth: 360,
      aiChatOpen: true,
      focusMode: false,
      briefingOpen: false,
      query: { kind: "all" },
      queryLabel: "All",
      selectedArticleId: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useToasts.getState().clear();
  });

  it("updates CSS var via rAF during pointermove and commits once on pointerup", () => {
    const raf = mockAnimationFrames();

    let currentWidth = 248;
    const onCommit = vi.fn((w: number) => {
      currentWidth = w;
    });

    const { getByRole } = render(
      <ResizeHandle
        cssVar="--col-sidebar"
        getWidth={() => currentWidth}
        side="right"
        min={PANEL_BOUNDS.sidebar.min}
        max={PANEL_BOUNDS.sidebar.max}
        onCommit={onCommit}
        label="Resize sidebar"
      />,
    );

    const sep = getByRole("separator", { name: "Resize sidebar" });
    fireEvent.pointerDown(sep, { button: 0, clientX: 248 });
    expect(document.body.style.cursor).toBe("col-resize");

    for (let i = 1; i <= 60; i++) {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 248 + i }));
    }

    // Only one rAF scheduled for the burst and zero commits during move.
    expect(raf.pendingCount).toBe(1);
    expect(onCommit).toHaveBeenCalledTimes(0);

    // Flushing the rAF updates the CSS variable directly.
    raf.flush(16);
    expect(
      document.documentElement.style.getPropertyValue("--col-sidebar"),
    ).toBe("308px");
    expect(onCommit).toHaveBeenCalledTimes(0);

    // One more move before pointerup schedules a second rAF which pointerup cancels.
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 320 }));
    expect(raf.pendingCount).toBe(1);

    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 320 }));
    expect(raf.cafSpy).toHaveBeenCalledWith(2);
    expect(raf.pendingCount).toBe(0);
    expect(
      document.documentElement.style.getPropertyValue("--col-sidebar"),
    ).toBe("320px");
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(320);
    expect(document.body.style.cursor).toBe("");
  });

  it("commits clamped widths immediately on keyboard arrow keys (16px and 48px with Shift)", () => {
    const { getByRole } = render(
      <ResizeHandle
        cssVar="--col-sidebar"
        getWidth={() => useUi.getState().sidebarWidth}
        side="right"
        min={PANEL_BOUNDS.sidebar.min}
        max={PANEL_BOUNDS.sidebar.max}
        onCommit={(w) => useUi.getState().setPanel({ sidebarWidth: w })}
        label="Resize sidebar"
      />,
    );

    const setItemSpy = spyOnLocalStorageSetItem();
    setItemSpy.mockClear();

    const sep = getByRole("separator", { name: "Resize sidebar" });
    fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(useUi.getState().sidebarWidth).toBe(264);
    expect(setItemSpy).toHaveBeenCalledWith("sidebarWidth", "264");

    fireEvent.keyDown(sep, { key: "ArrowRight", shiftKey: true });
    expect(useUi.getState().sidebarWidth).toBe(312);
    expect(setItemSpy).toHaveBeenCalledWith("sidebarWidth", "312");

    // Clamps at lower bound.
    useUi.setState({ sidebarWidth: PANEL_BOUNDS.sidebar.min + 4 });
    fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(useUi.getState().sidebarWidth).toBe(PANEL_BOUNDS.sidebar.min);
  });

  it("cleans up pending animation frame and body styles if unmounted mid-drag", () => {
    const raf = mockAnimationFrames();
    const onCommit = vi.fn();

    const { getByRole, unmount } = render(
      <ResizeHandle
        cssVar="--col-list"
        getWidth={() => 388}
        side="right"
        min={PANEL_BOUNDS.list.min}
        max={PANEL_BOUNDS.list.max}
        onCommit={onCommit}
        label="Resize list"
      />,
    );

    fireEvent.pointerDown(getByRole("separator"), { button: 0, clientX: 388 });
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 420 }));
    expect(document.body.style.cursor).toBe("col-resize");
    expect(raf.pendingCount).toBe(1);

    unmount();
    expect(raf.cafSpy).toHaveBeenCalledWith(1);
    expect(raf.pendingCount).toBe(0);
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("drags all three App handles 60 times with zero localStorage writes during move, one on pointerup, and zero React commits", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let appCommits = 0;

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Profiler
          id="App"
          onRender={() => {
            appCommits++;
          }}
        >
          <App />
        </Profiler>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".resize-handle").length).toBe(3);
      expect(container.querySelector(".sb-item")).toBeTruthy();
    });

    // AIChatPanel handle renders first in DOM (inside <aside>), followed by sidebar & list slots.
    const handles = Array.from(
      container.querySelectorAll<HTMLElement>(".resize-handle"),
    );
    expect(handles).toHaveLength(3);

    const setItemSpy = spyOnLocalStorageSetItem();

    for (const handle of handles) {
      setItemSpy.mockClear();
      appCommits = 0;

      act(() => {
        fireEvent.pointerDown(handle, { button: 0, clientX: 300 });
      });
      for (let i = 1; i <= 60; i++) {
        act(() => {
          window.dispatchEvent(
            new MouseEvent("pointermove", { clientX: 300 + (i % 40) }),
          );
        });
      }

      expect(setItemSpy).toHaveBeenCalledTimes(0);
      expect(appCommits).toBe(0);

      act(() => {
        window.dispatchEvent(new MouseEvent("pointerup", { clientX: 330 }));
      });

      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(appCommits).toBe(0);
    }

    // AIChatPanel uses --col-ai-chat CSS variable rather than an inline width style.
    const aiChat = container.querySelector<HTMLElement>(".ai-chat--docked");
    expect(aiChat).toBeTruthy();
    expect(aiChat?.style.width).toBe("");
  });

  it("shows and dismisses toasts without re-rendering workspace panes", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container, findByText, queryByText } = render(
      <QueryClientProvider client={qc}>
        <App />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".sb-item")).toBeTruthy();
      expect(container.querySelector(".art-title")).toBeTruthy();
    });
    // Wait one tick for initial React Query promises to finish settling.
    await act(async () => {
      await Promise.resolve();
    });

    const sidebarEl = container.querySelector(".sidebar");
    const listEl = container.querySelector(".list");
    const listRendersBefore = virtualizerSpy.mock.calls.length;

    act(() => {
      toastApi.show("Saved!");
      toastApi.error("Sync failed");
    });
    expect(await findByText("Saved!")).toBeTruthy();
    expect(await findByText("Sync failed")).toBeTruthy();
    expect(virtualizerSpy.mock.calls.length).toBe(listRendersBefore);

    act(() => {
      for (const item of useToasts.getState().toasts) {
        useToasts.getState().dismiss(item.id);
      }
    });
    expect(queryByText("Saved!")).toBeNull();
    expect(queryByText("Sync failed")).toBeNull();
    expect(virtualizerSpy.mock.calls.length).toBe(listRendersBefore);
    expect(container.querySelector(".sidebar")).toBe(sidebarEl);
    expect(container.querySelector(".list")).toBe(listEl);
  });
});
