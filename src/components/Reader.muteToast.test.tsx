// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastHost } from "../App";
import i18n from "../i18n";
import { SETTINGS_OPEN_EVENT } from "../lib/settingsNav";
import { useUi } from "../store";
import { UNDO_MS, useToasts } from "../toast";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  article: {
    id: 10,
    feedId: 1,
    feedTitle: "Example Feed",
    sourceType: "rss" as const,
    title: "Mute Toast Test Article",
    author: "Author",
    url: "https://example.com/article/",
    contentHtml: "<p>Lately feeds are full of AI hype everywhere.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: null,
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard" as const,
    mergedSources: [],
  },
  createRule: vi.fn(async () => 77),
  deleteRule: vi.fn(async () => {}),
  markRuleMatchesRead: vi.fn(async () => [201, 202, 203, 204]),
  markArticlesRead: vi.fn(async () => 4),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        feedUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        title: "Example Feed",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss" as const,
        lastFetchedAt: null,
        fetchError: null,
        unreadCount: 4,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: "feed",
      },
    ]),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    createRule: h.createRule,
    deleteRule: h.deleteRule,
    markRuleMatchesRead: h.markRuleMatchesRead,
    markArticlesRead: h.markArticlesRead,
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function mockSelection(text: string) {
  const fakeRange = {
    cloneRange: () => fakeRange,
    getBoundingClientRect: () => ({
      left: 20,
      top: 20,
      width: 60,
      height: 16,
      right: 80,
      bottom: 36,
      x: 20,
      y: 20,
      toJSON: () => ({}),
    }),
  } as unknown as Range;
  const sel = {
    isCollapsed: false,
    toString: () => text,
    rangeCount: 1,
    getRangeAt: () => fakeRange,
    removeAllRanges: vi.fn(),
  } as unknown as Selection;
  vi.spyOn(window, "getSelection").mockReturnValue(sel);
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  useUi.setState({ selectedArticleId: 10, aiOpen: false, aiChatOpen: false });
  h.createRule.mockClear();
  h.deleteRule.mockClear();
  h.markRuleMatchesRead.mockClear();
  h.markArticlesRead.mockClear();
});

afterEach(() => {
  cleanup();
  useToasts.getState().clear();
  vi.restoreAllMocks();
});

describe("Reader phrase mute undo toast", () => {
  it("shows an undo-priority toast with Undo restoring rule + unread articles and Manage filters opening Settings", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const openEvents: string[] = [];
    const onOpenSettings = (e: Event) => {
      openEvents.push((e as CustomEvent<string>).detail);
    };
    window.addEventListener(SETTINGS_OPEN_EVENT, onOpenSettings);

    try {
      const { findByRole, findByText, getByRole, getByText } = render(
        <QueryClientProvider client={qc}>
          <Reader onToast={() => {}} />
          <ToastHost />
        </QueryClientProvider>,
      );

      const paragraph = await findByText(/AI hype/i);
      mockSelection("AI hype");
      fireEvent.contextMenu(paragraph, { clientX: 40, clientY: 40 });

      fireEvent.click(getByText("Mute this phrase"));
      fireEvent.click(await findByRole("button", { name: "1 week" }));

      await waitFor(() =>
        expect(getByText("Muted “AI hype” · 4 unread hidden")).toBeTruthy(),
      );

      const activeToast = useToasts.getState().toasts[0];
      expect(activeToast.priority).toBe("undo");
      expect(activeToast.duration).toBe(UNDO_MS);

      // Clicking Manage filters opens Settings -> filters.
      fireEvent.click(getByRole("button", { name: "Manage filters" }));
      expect(openEvents).toEqual(["filters"]);

      // Re-mute and test Undo restores the exact affected IDs and deletes the rule.
      fireEvent.contextMenu(paragraph, { clientX: 40, clientY: 40 });
      fireEvent.click(getByText("Mute this phrase"));
      fireEvent.click(getByRole("button", { name: "1 week" }));

      await waitFor(() =>
        expect(getByRole("button", { name: "Undo" })).toBeTruthy(),
      );

      invalidateSpy.mockClear();
      fireEvent.click(getByRole("button", { name: "Undo" }));

      await waitFor(() => expect(h.deleteRule).toHaveBeenCalledWith(77));
      await waitFor(() =>
        expect(h.markArticlesRead).toHaveBeenCalledWith(
          [201, 202, 203, 204],
          false,
        ),
      );

      const invalidatedKeys = invalidateSpy.mock.calls.map(
        (call) => (call[0] as { queryKey?: unknown[] })?.queryKey?.[0],
      );
      expect(invalidatedKeys).toEqual(
        expect.arrayContaining([
          "rules",
          "ruleActions",
          "articles",
          "counts",
          "feeds",
          "folders",
          "topics",
          "topic-articles",
          "article",
          "search",
          "cp-search",
        ]),
      );
      // Restoring unread state must happen before the mute rule is deleted,
      // so a failed restore can be retried without losing the rule.
      expect(h.markArticlesRead.mock.invocationCallOrder[0]).toBeLessThan(
        h.deleteRule.mock.invocationCallOrder[0],
      );
    } finally {
      window.removeEventListener(SETTINGS_OPEN_EVENT, onOpenSettings);
    }
  });
});
