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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";
import { useUi } from "../store";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }

  const makeArticle = (overrides: Record<string, unknown> = {}) => ({
    id: 101,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss" as const,
    title: "Longform Essay",
    author: "Ada",
    url: "https://example.com/longform",
    contentHtml:
      "<h2>First Section</h2><p>Opening prose.</p><h3>Deep Dive</h3><p>More prose.</p><h2>Closing Notes</h2><p>Final prose.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-12-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml:
      "<h2>第一节</h2><p>开篇正文。</p><h3>深入分析</h3><p>更多正文。</p><h2>结语</h2><p>结尾正文。</p>",
    translatedLang: "zh",
    translatedTitle: "长篇随笔",
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    ...overrides,
  });

  return {
    articles: new Map<number, ReturnType<typeof makeArticle>>(),
    makeArticle,
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async (id: number) => h.articles.get(id)),
    listFeeds: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async (key: string) => {
      if (key === "translate_target_lang") return "zh";
      if (key === "translate_engine") return "llm";
      return null;
    }),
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

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <Reader onToast={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.articles.clear();
  h.articles.set(101, h.makeArticle());
  h.articles.set(
    102,
    h.makeArticle({
      id: 102,
      title: "Second Article",
      contentHtml: "<h2>Only One Heading</h2><p>Short note.</p>",
      translatedHtml: null,
      translatedLang: null,
      translatedTitle: null,
    }),
  );
  useUi.setState({
    selectedArticleId: 101,
    readerView: "reader",
    modalOpen: false,
    menuOpen: false,
    prefs: {
      ...useUi.getState().prefs,
      reduceMotion: false,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Reader scroll progress and back-to-top", () => {
  it("computes clamped progress bar ratios and toggles back-to-top past 400px", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Longform Essay")).toBeTruthy();
    });

    const progressbar = screen.getByRole("progressbar", {
      name: "Reading progress",
    });
    expect(progressbar.getAttribute("aria-valuenow")).toBe("0");
    expect(screen.queryByRole("button", { name: "Back to top" })).toBeNull();

    const scroller = container.querySelector(".reader-scroll") as HTMLElement;
    expect(scroller).toBeTruthy();

    // Short article: scrollHeight <= clientHeight stays at 0% and hides back-to-top.
    setScrollMetrics(scroller, {
      scrollHeight: 600,
      clientHeight: 600,
      scrollTop: 500,
    });
    fireEvent.scroll(scroller);
    expect(progressbar.getAttribute("aria-valuenow")).toBe("0");
    expect(screen.queryByRole("button", { name: "Back to top" })).toBeNull();

    // Scroll to 300px of 1000px scrollable range -> 30%, back-to-top still hidden.
    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 300,
    });
    fireEvent.scroll(scroller);
    expect(progressbar.getAttribute("aria-valuenow")).toBe("30");
    expect(screen.queryByRole("button", { name: "Back to top" })).toBeNull();

    // Scroll to 500px -> 50%, back-to-top appears.
    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 500,
    });
    fireEvent.scroll(scroller);
    expect(progressbar.getAttribute("aria-valuenow")).toBe("50");
    const backBtn = screen.getByRole("button", { name: "Back to top" });
    expect(backBtn).toBeTruthy();

    // Clicking back-to-top scrolls to 0 with smooth behavior when reduceMotion is false.
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy;
    fireEvent.click(backBtn);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });

    // Overshoot clamps to 100%, and reduceMotion switches to instant scroll.
    act(() => {
      useUi.setState({
        prefs: { ...useUi.getState().prefs, reduceMotion: true },
      });
    });
    setScrollMetrics(scroller, {
      scrollHeight: 1600,
      clientHeight: 600,
      scrollTop: 1200,
    });
    fireEvent.scroll(scroller);
    expect(progressbar.getAttribute("aria-valuenow")).toBe("100");
    fireEvent.click(screen.getByRole("button", { name: "Back to top" }));
    expect(scrollToSpy).toHaveBeenLastCalledWith({
      top: 0,
      behavior: "instant",
    });
  });
});

describe("Reader article outline", () => {
  it("extracts headings across original and translated bodies without mutating text nodes, jumps on click, and closes on Escape / article switch", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Outline" })).toBeTruthy();
    });

    const bodyEl = container.querySelector(".article-body") as HTMLElement;
    const originalHeadings = Array.from(
      bodyEl.querySelectorAll<HTMLHeadingElement>("h1, h2, h3, h4, h5, h6"),
    );
    expect(originalHeadings.map((el) => el.textContent)).toEqual([
      "First Section",
      "Deep Dive",
      "Closing Notes",
    ]);
    // Heading extraction must not attach ids or mutate text nodes.
    for (const headingEl of originalHeadings) {
      expect(headingEl.getAttribute("id")).toBeNull();
      expect(headingEl.childNodes.length).toBe(1);
    }

    // Open outline popover and verify all headings render.
    const outlineBtn = screen.getByRole("button", { name: "Outline" });
    fireEvent.click(outlineBtn);
    const nav = screen.getByRole("navigation", { name: "Article outline" });
    expect(nav).toBeTruthy();
    expect(screen.getByRole("button", { name: "First Section" })).toBeTruthy();
    const deepDiveBtn = screen.getByRole("button", { name: "Deep Dive" });
    expect(deepDiveBtn.getAttribute("data-depth")).toBe("1");

    // Clicking a heading scrolls to its DOM element and marks it active.
    const scrollIntoViewSpy = vi.fn();
    originalHeadings[1].scrollIntoView = scrollIntoViewSpy;
    fireEvent.click(deepDiveBtn);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });
    expect(deepDiveBtn.getAttribute("aria-current")).toBe("location");

    // Escape closes the popover.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("navigation", { name: "Article outline" }),
    ).toBeNull();

    // Switching to cached translation updates extracted headings to the translated body.
    fireEvent.click(screen.getByRole("button", { name: "Translation" }));
    await waitFor(() => {
      expect(bodyEl.textContent).toContain("深入分析");
    });

    fireEvent.click(screen.getByRole("button", { name: "Outline" }));
    expect(screen.getByRole("button", { name: "第一节" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "深入分析" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "结语" })).toBeTruthy();

    // Switching to an article with fewer than 2 headings closes the popover and hides the toggle.
    act(() => {
      useUi.setState({ selectedArticleId: 102 });
    });
    await waitFor(() => {
      expect(screen.getByText("Second Article")).toBeTruthy();
    });
    expect(
      screen.queryByRole("navigation", { name: "Article outline" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Outline" })).toBeNull();
  });

  it("hides progress bar, outline controls, and back-to-top button in web view", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Outline" })).toBeTruthy();
    });

    const scroller = container.querySelector(".reader-scroll") as HTMLElement;
    setScrollMetrics(scroller, {
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 700,
    });
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole("button", { name: "Outline" }));

    expect(
      screen.getByRole("navigation", { name: "Article outline" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to top" })).toBeTruthy();
    expect(
      screen.getByRole("progressbar", { name: "Reading progress" }),
    ).toBeTruthy();

    act(() => {
      useUi.getState().setReaderView("web");
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("navigation", { name: "Article outline" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Outline" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Back to top" })).toBeNull();
      expect(
        screen.queryByRole("progressbar", { name: "Reading progress" }),
      ).toBeNull();
    });
  });

  it("maintains locale key parity across en, zh, and ja for reader outline and scroll keys", () => {
    const requiredKeys = [
      "tbOutline",
      "outlineLabel",
      "scrollProgress",
      "backToTop",
    ] as const;
    for (const key of requiredKeys) {
      expect(en.reader[key]).toBeTruthy();
      expect(zh.reader[key]).toBeTruthy();
      expect(ja.reader[key]).toBeTruthy();
    }
  });
});
