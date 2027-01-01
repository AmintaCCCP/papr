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
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { i18nReady } from "../i18n";
import { usePlayer } from "../player";
import { useUi } from "../store";
import type { ArticleDetail } from "../types";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  article: {
    id: 301,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss" as const,
    title: "Reader Subscription Isolation Essay",
    author: "Ada",
    url: "https://example.com/reader-sub-perf",
    contentHtml:
      "<p>First sentence for reading aloud. Second sentence follows right after. Third sentence closes the paragraph.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
  } as ArticleDetail,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
    listIntegrations: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    topicListForArticle: vi.fn(async () => []),
    openPageView: vi.fn(async () => undefined),
    closePageView: vi.fn(async () => undefined),
    setPageViewBounds: vi.fn(async () => undefined),
    setPageViewVisible: vi.fn(async () => undefined),
    fetchImage: vi.fn(async (): Promise<number[]> => [137, 80, 78, 71]),
  };
});

type ResizeObserverCallbackEntry = {
  cb: ResizeObserverCallback;
  target: Element | null;
};
const resizeObservers: ResizeObserverCallbackEntry[] = [];

class TrackedResizeObserver {
  private entry: ResizeObserverCallbackEntry;
  constructor(cb: ResizeObserverCallback) {
    this.entry = { cb, target: null };
    resizeObservers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.target = target;
  }
  unobserve() {}
  disconnect() {
    this.entry.target = null;
  }
}

type IntersectionObserverEntryStub = {
  cb: IntersectionObserverCallback;
  target: Element | null;
};
const intersectionObservers: IntersectionObserverEntryStub[] = [];

class TrackedIntersectionObserver {
  private entry: IntersectionObserverEntryStub;
  constructor(cb: IntersectionObserverCallback) {
    this.entry = { cb, target: null };
    intersectionObservers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.target = target;
  }
  unobserve() {}
  disconnect() {
    this.entry.target = null;
  }
}

const origResizeObserver = globalThis.ResizeObserver;
const origIntersectionObserver = globalThis.IntersectionObserver;

function makeReaderArticle(
  overrides: Partial<ArticleDetail> = {},
): ArticleDetail {
  return {
    id: 301,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss",
    title: "Reader Subscription Isolation Essay",
    author: "Ada",
    url: "https://example.com/reader-sub-perf",
    contentHtml:
      "<p>First sentence for reading aloud. Second sentence follows right after. Third sentence closes the paragraph.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    ...overrides,
  };
}

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let commits = 0;
  const onRender = () => {
    commits += 1;
  };
  const result = render(
    <QueryClientProvider client={qc}>
      <Profiler id="Reader" onRender={onRender}>
        <Reader onToast={() => {}} />
      </Profiler>
    </QueryClientProvider>,
  );
  return {
    ...result,
    getCommits: () => commits,
    resetCommits: () => {
      commits = 0;
    },
  };
}

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage("en");
  resizeObservers.length = 0;
  intersectionObservers.length = 0;
  globalThis.ResizeObserver =
    TrackedResizeObserver as unknown as typeof ResizeObserver;
  globalThis.IntersectionObserver =
    TrackedIntersectionObserver as unknown as typeof IntersectionObserver;

  h.article = makeReaderArticle();
  useUi.setState({
    selectedArticleId: 301,
    readerView: "reader",
    modalOpen: false,
    menuOpen: false,
  });
  usePlayer.setState({
    track: null,
    playing: false,
    sentenceIndex: 0,
    autoScroll: true,
  });
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = origResizeObserver;
  globalThis.IntersectionObserver = origIntersectionObserver;
  vi.restoreAllMocks();
});

describe("Reader subscription performance", () => {
  it("does not re-render Reader when unrelated prefs change", async () => {
    const { container, getCommits, resetCommits } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".article-body")?.textContent).toContain(
        "First sentence for reading aloud.",
      ),
    );

    resetCommits();

    act(() => {
      useUi.getState().setPref({
        showSidebarCounts: !useUi.getState().prefs.showSidebarCounts,
        showCardThumbs: !useUi.getState().prefs.showCardThumbs,
      });
    });

    expect(getCommits()).toBe(0);
  });

  it("does not re-render Reader on TTS sentenceIndex updates while updating CSS Highlight imperatively", async () => {
    const highlightMap = new Map<string, unknown>();
    class MockHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    const origHighlight = (globalThis as Record<string, unknown>).Highlight;
    const origCss = (globalThis as Record<string, unknown>).CSS;
    (globalThis as Record<string, unknown>).Highlight = MockHighlight;
    (globalThis as Record<string, unknown>).CSS = { highlights: highlightMap };

    try {
      const { container, getCommits, resetCommits } = renderReader();
      await waitFor(() =>
        expect(container.querySelector(".article-body")?.textContent).toContain(
          "First sentence for reading aloud.",
        ),
      );

      // 1. Background TTS on another article must not re-render Reader.
      act(() => {
        usePlayer.setState({
          track: {
            kind: "tts",
            articleId: 999,
            title: "Other article",
            feedTitle: "Other Feed",
            sentences: ["Other text."],
            bodyVersion: "other",
          },
          playing: true,
          sentenceIndex: 0,
        });
      });

      resetCommits();
      act(() => {
        usePlayer.setState({ sentenceIndex: 1 });
        usePlayer.setState({ sentenceIndex: 2 });
      });
      expect(getCommits()).toBe(0);

      // 2. Active TTS on the current article advances sentenceIndex imperatively
      // without triggering Reader React re-renders.
      fireEvent.click(screen.getByTestId("reader-more-menu-btn"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Read aloud" }));

      await waitFor(() =>
        expect(highlightMap.has("papr-tts-sentence")).toBe(true),
      );

      resetCommits();
      const firstHl = highlightMap.get("papr-tts-sentence");
      act(() => {
        usePlayer.setState({ sentenceIndex: 1 });
      });
      expect(getCommits()).toBe(0);
      expect(highlightMap.get("papr-tts-sentence")).not.toBe(firstHl);
    } finally {
      if (origHighlight === undefined) {
        delete (globalThis as Record<string, unknown>).Highlight;
      } else {
        (globalThis as Record<string, unknown>).Highlight = origHighlight;
      }
      if (origCss === undefined) {
        delete (globalThis as Record<string, unknown>).CSS;
      } else {
        (globalThis as Record<string, unknown>).CSS = origCss;
      }
    }
  });

  it("skips redundant ytMiniPos commits when YouTube is undocked or docked coordinates are unchanged", async () => {
    h.article = makeReaderArticle({
      id: 302,
      sourceType: "youtube",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      title: "YouTube Perf Check",
      extractedHtml:
        '<div class="yt-transcript"><p>Transcript paragraph one.</p></div>',
    });
    useUi.setState({
      selectedArticleId: 302,
      prefs: { ...useUi.getState().prefs, defaultOpenMode: "extracted" },
    });

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });

    const { container, getCommits, resetCommits } = renderReader();
    await waitFor(() =>
      expect(container.querySelector(".reader-yt-slot")).toBeTruthy(),
    );

    const scroller = container.querySelector(".reader-scroll") as HTMLElement;
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller, "clientWidth", {
      configurable: true,
      value: 760,
    });
    let scrollerRect = {
      top: 40,
      left: 500,
      right: 1260,
      bottom: 780,
      width: 760,
      height: 740,
      x: 500,
      y: 40,
      toJSON: () => ({}),
    };
    vi.spyOn(scroller, "getBoundingClientRect").mockImplementation(
      () => scrollerRect as DOMRect,
    );

    const triggerResize = () => {
      for (const ro of resizeObservers) {
        if (ro.target === scroller) {
          ro.cb([], {} as ResizeObserver);
        }
      }
    };

    // 1. Undocked: ResizeObserver firing must cause 0 commits.
    resetCommits();
    act(() => {
      triggerResize();
      triggerResize();
    });
    expect(getCommits()).toBe(0);

    // 2. Dock the YouTube player by simulating the slot scrolling above viewport.
    act(() => {
      for (const io of intersectionObservers) {
        if (io.target?.classList.contains("reader-yt-slot")) {
          io.cb(
            [
              {
                isIntersecting: false,
                rootBounds: { top: 40 } as DOMRectReadOnly,
                boundingClientRect: { bottom: 10 } as DOMRectReadOnly,
              } as IntersectionObserverEntry,
            ],
            {} as IntersectionObserver,
          );
        }
      }
    });

    await waitFor(() => {
      expect(container.querySelector(".reader-yt-slot.is-docked")).toBeTruthy();
      const player = container.querySelector(
        ".reader-yt-player",
      ) as HTMLElement | null;
      expect(player?.style.right).toBe("40px");
      expect(player?.style.bottom).toBe("40px");
    });

    // Docked with unchanged right/bottom (e.g. dragging left splitter): 0 commits.
    resetCommits();
    act(() => {
      scrollerRect = {
        ...scrollerRect,
        left: 540,
        width: 720,
      };
      triggerResize();
      triggerResize();
    });
    expect(getCommits()).toBe(0);

    // Docked with changed right coordinate: updates position once.
    act(() => {
      scrollerRect = {
        ...scrollerRect,
        right: 1100,
        width: 560,
      };
      triggerResize();
    });
    expect(getCommits()).toBeGreaterThan(0);
    const ytPlayer = container.querySelector(
      ".reader-yt-player",
    ) as HTMLElement;
    expect(ytPlayer.style.right).toBe("200px");
  });
});
