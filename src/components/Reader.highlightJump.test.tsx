// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail, Highlight } from "../types";
import Reader from "./Reader";

const h = vi.hoisted(() => {
  const baseArticle: ArticleDetail = {
    id: 10,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss",
    title: "Highlight Jump Test Article",
    author: "Jane Doe",
    url: "https://example.com/article",
    contentHtml: "<p>Feed snippet intro paragraph.</p>",
    extractedHtml:
      "<p>Full extracted article with a deeply buried extracted passage.</p>",
    imageUrl: null,
    publishedAt: "2026-04-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: "<p>这是已经缓存的中文译文段落。</p>",
    translatedLang: "zh",
    translatedTitle: "高亮跳转测试文章",
    translatedBlocks: [{ key: "b0", html: "<p>这是双语模式下的译文块。</p>" }],
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
  };
  const baseFeed = {
    id: 1,
    feedUrl: "https://example.com/feed.xml",
    siteUrl: null,
    title: "Editorial Feed",
    description: null,
    faviconUrl: null,
    folderId: null,
    sourceType: "rss" as const,
    lastFetchedAt: null,
    fetchError: null,
    unreadCount: 1,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null as "reader" | "extracted" | "web" | null,
  };
  return {
    article: baseArticle as ArticleDetail,
    baseArticle,
    feed: { ...baseFeed },
    baseFeed,
    ruleActions: [] as string[],
    highlights: [] as Highlight[],
    aiTranslate: vi.fn(async () => {}),
    extractFulltext: vi.fn(async () => ""),
    openPageView: vi.fn(async () => {}),
    closePageView: vi.fn(async () => {}),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => [h.feed]),
    getSetting: vi.fn((key: string) => {
      if (key === "translate_target_lang") return Promise.resolve("zh");
      if (key === "translate_engine") return Promise.resolve("llm");
      return Promise.resolve(null);
    }),
    getRuleActions: vi.fn(async () => h.ruleActions),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => h.highlights),
    getRelatedArticles: vi.fn(async () => []),
    aiTranslate: h.aiTranslate,
    extractFulltext: h.extractFulltext,
    openPageView: h.openPageView,
    closePageView: h.closePageView,
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function renderReader(onToast = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={qc}>
      <Reader onToast={onToast} />
    </QueryClientProvider>,
  );
  return { ...result, onToast };
}

describe("Reader highlight jump variant probing", () => {
  const scrollIntoView = vi.fn();

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    h.article = { ...h.baseArticle };
    h.feed = { ...h.baseFeed };
    h.ruleActions = [];
    h.highlights = [];
    h.aiTranslate.mockClear();
    h.extractFulltext.mockClear();
    h.openPageView.mockClear();
    h.closePageView.mockClear();
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
    useTranslationJobs.setState({ jobs: {} });
    useUi.getState().setPref({
      defaultOpenMode: "reader",
      translationDisplayMode: "bilingual",
    });
    useUi.setState({
      selectedArticleId: null,
      readerView: "reader",
      pendingHighlightScroll: null,
      aiOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("switches to extracted view, scrolls to mark, and pulses it when highlight lives in extractedHtml", async () => {
    h.highlights = [
      {
        id: 101,
        articleId: 10,
        quote: "deeply buried extracted passage",
        prefix: "Full extracted article with a ",
        suffix: ".",
        textOffset: 30,
        color: "yellow",
        note: "",
        createdAt: "2026-12-19T00:00:00Z",
      },
    ];
    useUi.getState().openHighlight(10, 101);

    const { container, onToast } = renderReader();

    await waitFor(() => {
      const mark = container.querySelector<HTMLElement>(
        'mark[data-hl="101"].hl-mark-pulse',
      );
      expect(mark).toBeTruthy();
      expect(mark?.textContent).toBe("deeply buried extracted passage");
    });

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(useUi.getState().pendingHighlightScroll).toBeNull();
    expect(onToast).not.toHaveBeenCalled();
    expect(h.extractFulltext).not.toHaveBeenCalled();
    expect(h.aiTranslate).not.toHaveBeenCalled();
  });

  it("switches to cached translated view, scrolls to mark, and pulses it", async () => {
    h.highlights = [
      {
        id: 102,
        articleId: 10,
        quote: "已经缓存的中文译文",
        prefix: "这是",
        suffix: "段落。",
        textOffset: 2,
        color: "blue",
        note: "",
        createdAt: "2026-12-19T00:00:00Z",
      },
    ];
    useUi.getState().openHighlight(10, 102);

    const { container, onToast } = renderReader();

    await waitFor(() => {
      const mark = container.querySelector<HTMLElement>(
        'mark[data-hl="102"].hl-mark-pulse',
      );
      expect(mark).toBeTruthy();
      expect(mark?.textContent).toBe("已经缓存的中文译文");
    });

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(useUi.getState().pendingHighlightScroll).toBeNull();
    expect(onToast).not.toHaveBeenCalled();
    expect(h.aiTranslate).not.toHaveBeenCalled();
  });

  it("switches to cached bilingual view, scrolls to mark, and pulses it", async () => {
    h.highlights = [
      {
        id: 103,
        articleId: 10,
        quote: "双语模式下的译文块",
        prefix: "这是",
        suffix: "。",
        textOffset: 30,
        color: "green",
        note: "",
        createdAt: "2026-12-19T00:00:00Z",
      },
    ];
    useUi.getState().openHighlight(10, 103);

    const { container, onToast } = renderReader();

    await waitFor(() => {
      const mark = container.querySelector<HTMLElement>(
        'mark[data-hl="103"].hl-mark-pulse',
      );
      expect(mark).toBeTruthy();
      expect(mark?.textContent).toBe("双语模式下的译文块");
    });

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(useUi.getState().pendingHighlightScroll).toBeNull();
    expect(onToast).not.toHaveBeenCalled();
    expect(h.aiTranslate).not.toHaveBeenCalled();
  });

  it("keeps reader view when jumping to a highlight on a web/open_original article, while preserving normal web openMode", async () => {
    h.feed = { ...h.baseFeed, openMode: "web" };
    h.ruleActions = ["open_original"];
    h.highlights = [
      {
        id: 104,
        articleId: 10,
        quote: "Feed snippet intro",
        prefix: "",
        suffix: " paragraph.",
        textOffset: 0,
        color: "yellow",
        note: "",
        createdAt: "2026-12-19T00:00:00Z",
      },
    ];
    useUi.getState().openHighlight(10, 104);

    const { container } = renderReader();

    await waitFor(() => {
      const mark = container.querySelector<HTMLElement>(
        'mark[data-hl="104"].hl-mark-pulse',
      );
      expect(mark).toBeTruthy();
    });

    expect(useUi.getState().readerView).toBe("reader");
    expect(h.openPageView).not.toHaveBeenCalled();

    cleanup();

    // Normal navigation (pendingHighlightScroll === null) still honors web openMode.
    useUi.setState({
      selectedArticleId: 10,
      readerView: "reader",
      pendingHighlightScroll: null,
    });
    renderReader();

    await waitFor(() => {
      expect(useUi.getState().readerView).toBe("web");
    });
  });

  it("consumes pendingHighlightScroll and shows localized toast when quote is missing from all available variants", async () => {
    h.highlights = [
      {
        id: 105,
        articleId: 10,
        quote: "passage removed after feed update",
        prefix: "",
        suffix: "",
        textOffset: 0,
        color: "pink",
        note: "",
        createdAt: "2026-12-19T00:00:00Z",
      },
    ];
    useUi.getState().openHighlight(10, 105);

    const { onToast } = renderReader();

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(i18n.t("highlights.jumpNotFound"));
    });

    expect(useUi.getState().pendingHighlightScroll).toBeNull();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(h.extractFulltext).not.toHaveBeenCalled();
    expect(h.aiTranslate).not.toHaveBeenCalled();
  });
});
