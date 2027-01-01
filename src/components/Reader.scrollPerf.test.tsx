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
import "../i18n";
import { useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => ({
  article: {
    id: 201,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss" as const,
    title: "Longform Scroll Perf Essay",
    author: "Ada",
    url: "https://example.com/scroll-perf",
    contentHtml:
      "<h2>First Section</h2><p>Opening prose.</p><h3>Deep Dive</h3><p>More prose.</p><h2>Closing Notes</h2><p>Final prose.</p>",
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
  },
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

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver =
    StubResizeObserver as unknown as typeof ResizeObserver;
}

function setScrollMetrics(
  el: HTMLElement,
  {
    scrollHeight,
    clientHeight,
    scrollTop,
  }: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    value: scrollHeight,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    value: clientHeight,
  });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    writable: true,
    value: scrollTop,
  });
}

async function flushRaf() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

beforeEach(() => {
  useUi.setState({
    selectedArticleId: 201,
    readerView: "reader",
    modalOpen: false,
    menuOpen: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Reader scroll performance", () => {
  it("triggers 0 Reader commits and 0 heading queries during mid-article scroll while outline is closed", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let commits = 0;
    const onRender = () => {
      commits += 1;
    };

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Profiler id="Reader" onRender={onRender}>
          <Reader onToast={() => {}} />
        </Profiler>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Longform Scroll Perf Essay")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Outline" })).toBeTruthy();
    });

    const scroller = container.querySelector(".reader-scroll") as HTMLElement;
    const bodyEl = container.querySelector(".article-body") as HTMLElement;
    const progressBar = screen.getByRole("progressbar", {
      name: "Reading progress",
    });
    const progressFill = container.querySelector(
      ".reader-progress-fill",
    ) as HTMLElement;

    // Wait for all initial Reader queries to settle before measuring commits.
    await waitFor(() => {
      expect(qc.isFetching()).toBe(0);
    });

    // Stub requestAnimationFrame with a deterministic frame queue so we can
    // flush frames explicitly and verify coalescing.
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });
    const flushPendingRafs = () => {
      const pending = Array.from(rafCallbacks.values());
      rafCallbacks.clear();
      act(() => {
        for (const cb of pending) cb(performance.now());
      });
    };

    // Prime `scrolled = true` once (scrollTop = 20 > 8, < 400) so subsequent
    // mid-article scrolling stays within the steady-state band.
    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 20,
    });
    fireEvent.scroll(scroller);
    flushPendingRafs();

    const qsaSpy = vi.spyOn(bodyEl, "querySelectorAll");
    commits = 0;

    // Dispatch 20 rapid scroll events across 20..380px (staying between the
    // 8px toolbar shadow threshold and the 400px back-to-top threshold).
    for (let i = 1; i <= 20; i++) {
      const nextTop = 20 + i * 18; // 38..380
      setScrollMetrics(scroller, {
        scrollHeight: 1600,
        clientHeight: 600,
        scrollTop: nextTop,
      });
      fireEvent.scroll(scroller);
      flushPendingRafs();
    }

    expect(commits).toBe(0);
    expect(qsaSpy).toHaveBeenCalledTimes(0);
    expect(progressBar.getAttribute("aria-valuenow")).toBe("38");
    expect(progressFill.style.transform).toBe("scaleX(0.38)");

    // Multiple scroll events within the same animation frame coalesce to 1 rAF.
    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 250,
    });
    fireEvent.scroll(scroller);
    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 320,
    });
    fireEvent.scroll(scroller);
    expect(rafCallbacks.size).toBe(1);
    flushPendingRafs();
    expect(progressBar.getAttribute("aria-valuenow")).toBe("32");
    expect(commits).toBe(0);
  });

  it("syncs active heading immediately when outline popover opens mid-article", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Outline" })).toBeTruthy();
    });

    const scroller = container.querySelector(".reader-scroll") as HTMLElement;
    const bodyEl = container.querySelector(".article-body") as HTMLElement;
    const headings = Array.from(
      bodyEl.querySelectorAll<HTMLHeadingElement>("h1, h2, h3, h4, h5, h6"),
    );

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 700,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);

    // Position the second heading ("Deep Dive") above threshold (100 + 80 = 180)
    // and the third heading ("Closing Notes") below it.
    const tops = [-120, 140, 420];
    headings.forEach((heading, idx) => {
      vi.spyOn(heading, "getBoundingClientRect").mockReturnValue({
        top: tops[idx],
        bottom: tops[idx] + 24,
        left: 0,
        right: 600,
        width: 600,
        height: 24,
        x: 0,
        y: tops[idx],
        toJSON: () => ({}),
      } as DOMRect);
    });

    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 260,
    });
    fireEvent.scroll(scroller);
    await flushRaf();

    // Open outline mid-article; "Deep Dive" should immediately be active and
    // the popover must be portaled to document.body so toolbar/pane overflow
    // never clips it.
    fireEvent.click(screen.getByRole("button", { name: "Outline" }));
    await waitFor(() => {
      const outlinePopover = document.getElementById("reader-outline-popover");
      expect(outlinePopover).toBeTruthy();
      expect(outlinePopover?.parentElement).toBe(document.body);
      expect(
        screen
          .getByRole("button", { name: "Deep Dive" })
          .getAttribute("aria-current"),
      ).toBe("location");
    });
  });
});
