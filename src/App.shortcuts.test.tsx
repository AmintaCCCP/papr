// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { useUi } from "./store";
import type { ArticleSummary } from "./types";

const h = vi.hoisted(() => ({
  markStarred: vi.fn(async (_id: number, _starred: boolean) => {}),
  refreshFeeds: vi.fn(async () => 0),
  handledKeys: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    setBackgroundColor: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setBackgroundColor: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
}));
vi.mock("./lib/updater", () => ({
  checkForUpdates: vi.fn(async () => {}),
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => undefined),
    getSetting: vi.fn(async () => null),
    refreshTray: vi.fn(async () => undefined),
    refreshFeeds: h.refreshFeeds,
    markStarred: h.markStarred,
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        title: "Engineering Blog",
        url: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        folderId: null,
        faviconUrl: null,
        unreadCount: 1,
        errorCount: 0,
        lastError: null,
        sourceType: "rss",
        autoTranslate: false,
      },
    ]),
    listFolders: vi.fn(async () => []),
  };
});

vi.mock("./components/Sidebar", () => ({
  default: () => <aside data-testid="mock-sidebar" />,
}));
vi.mock("./components/ArticleList", () => ({
  default: () => (
    <section data-testid="mock-article-list">
      <input data-testid="mock-input" />
      <button
        type="button"
        data-testid="mock-list-handler"
        onKeyDown={(e: ReactKeyboardEvent) => {
          if (e.key === "ArrowDown" || e.key === "Enter") {
            e.preventDefault();
            h.handledKeys.push(e.key);
          }
        }}
      >
        List row
      </button>
    </section>
  ),
}));
vi.mock("./components/Reader", () => ({
  default: () => <main data-testid="mock-reader" />,
}));
vi.mock("./components/PlayerBar", () => ({
  default: () => null,
}));
vi.mock("./components/BudgetGuardBanner", () => ({
  default: () => null,
}));
vi.mock("./components/SettingsDialog", () => ({
  default: ({ onClose }: { onClose: () => void }) => (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="settings"
      data-testid="mock-settings"
    >
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));
vi.mock("./components/CommandPalette", () => ({
  default: ({ onClose }: { onClose: () => void }) => (
    <div
      className="cp-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="command-palette"
      data-testid="mock-command-palette"
    >
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));

const ARTICLE: ArticleSummary = {
  id: 1,
  feedId: 1,
  feedTitle: "Engineering Blog",
  sourceType: "rss",
  title: "Test Article",
  author: null,
  snippet: null,
  imageUrl: null,
  url: "https://example.com/a",
  publishedAt: "2026-12-25T00:00:00Z",
  isRead: false,
  isStarred: false,
  readLater: false,
  articleKind: "standard",
  mergedSourceCount: 0,
};

function renderApp() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={qc}>
      <App />
    </QueryClientProvider>,
  );
  return { ...result, qc };
}

function seedSelectedArticle(qc: QueryClient) {
  act(() => {
    useUi.setState({
      query: { kind: "all" },
      queryLabel: "All",
      selectedArticleId: 1,
      unreadOnly: false,
      sortOldest: false,
      listAnchor: 0,
      triageFilter: "all",
    });
    qc.setQueryData(["articles", { kind: "all" }, false, false, 0, "all"], {
      pages: [[ARTICLE]],
      pageParams: [0],
    });
  });
}

beforeEach(() => {
  localStorage.clear();
  h.markStarred.mockClear();
  h.refreshFeeds.mockClear();
  h.handledKeys = [];
  useUi.setState({
    query: { kind: "all" },
    selectedArticleId: 1,
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    triageFilter: "all",
    shortcutOverrides: {},
    recordingShortcut: false,
    focusMode: false,
    aiOpen: false,
    aiChatOpen: false,
    briefingOpen: false,
    highlightsOpen: false,
    topicModalCount: 0,
    prefs: { ...useUi.getState().prefs, characterShortcutsMode: "single" },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("App global keyboard shortcuts", () => {
  it("blocks character shortcuts in editable fields and during IME composition while keeping Mod shortcuts live", async () => {
    const { qc } = renderApp();
    seedSelectedArticle(qc);
    const input = screen.getByTestId("mock-input");
    input.focus();

    fireEvent.keyDown(input, { key: "s", code: "KeyS" });
    expect(h.markStarred).not.toHaveBeenCalled();

    fireEvent.keyDown(window, {
      key: "s",
      code: "KeyS",
      isComposing: true,
    });
    fireEvent.keyDown(window, { key: "s", code: "KeyS", keyCode: 229 });
    expect(h.markStarred).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "k", code: "KeyK", ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByTestId("mock-command-palette")).toBeTruthy(),
    );
    fireEvent.keyDown(input, { key: "k", code: "KeyK", ctrlKey: true });
    await waitFor(() =>
      expect(screen.queryByTestId("mock-command-palette")).toBeNull(),
    );

    input.blur();
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    await waitFor(() => expect(h.markStarred).toHaveBeenCalledWith(1, true));
  });

  it("honors off and alt characterShortcutsMode for global shortcuts", async () => {
    const { qc } = renderApp();
    seedSelectedArticle(qc);

    act(() => useUi.getState().setPref({ characterShortcutsMode: "off" }));
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    expect(h.markStarred).not.toHaveBeenCalled();

    act(() => useUi.getState().setPref({ characterShortcutsMode: "alt" }));
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    expect(h.markStarred).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "ß", code: "KeyS", altKey: true });
    await waitFor(() => expect(h.markStarred).toHaveBeenCalledWith(1, true));
  });

  it("guards bare-character remapped global shortcuts in alt mode inside inputs and overlays", async () => {
    const { qc } = renderApp();
    seedSelectedArticle(qc);
    act(() => {
      useUi.getState().setPref({ characterShortcutsMode: "alt" });
      useUi.setState({
        shortcutOverrides: {
          "command-palette": ["X"],
          "open-settings": ["Y"],
          "refresh-all": ["Z"],
          "ai-chat": ["W"],
        },
      });
    });

    const input = screen.getByTestId("mock-input");
    input.focus();
    for (const [key, code] of [
      ["x", "KeyX"],
      ["y", "KeyY"],
      ["z", "KeyZ"],
      ["w", "KeyW"],
    ] as const) {
      const inputEvent = new KeyboardEvent("keydown", {
        key,
        code,
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(inputEvent);
      expect(inputEvent.defaultPrevented).toBe(false);
    }
    expect(screen.queryByTestId("mock-command-palette")).toBeNull();
    expect(screen.queryByTestId("mock-settings")).toBeNull();
    expect(h.refreshFeeds).not.toHaveBeenCalled();
    expect(useUi.getState().aiChatOpen).toBe(false);

    input.blur();
    fireEvent.keyDown(window, { key: "x", code: "KeyX", altKey: true });
    await waitFor(() =>
      expect(screen.getByTestId("mock-command-palette")).toBeTruthy(),
    );

    fireEvent.keyDown(window, { key: "x", code: "KeyX", altKey: true });
    expect(screen.getByTestId("mock-command-palette")).toBeTruthy();

    fireEvent.keyDown(window, { key: "y", code: "KeyY", altKey: true });
    expect(screen.queryByTestId("mock-settings")).toBeNull();
  });

  it.each([
    ["Down", "ArrowDown"],
    ["Enter", "Enter"],
  ] as const)(
    "does not double-fire a shortcut remapped to %s when a component already handled the key",
    async (token, key) => {
      const { qc } = renderApp();
      seedSelectedArticle(qc);
      act(() => useUi.setState({ shortcutOverrides: { star: [token] } }));

      const handler = screen.getByTestId("mock-list-handler");
      handler.focus();
      fireEvent.keyDown(handler, { key, code: key });

      expect(h.handledKeys).toContain(key);
      expect(h.markStarred).not.toHaveBeenCalled();
    },
  );
});
