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
import { useUi } from "../store";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail, TranslateEvent } from "../types";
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

  const longParagraph =
    "Distributed systems rely on careful memoization and caching to keep the user interface responsive during streaming updates and background synchronization. ".repeat(
      12,
    );

  const makeArticle = (
    overrides: Partial<ArticleDetail> = {},
  ): ArticleDetail => ({
    id: 101,
    feedId: 1,
    feedTitle: "Performance Feed",
    sourceType: "rss",
    title: "Long-Form Engineering Notes",
    author: "Ada",
    url: "https://sspai.com/post/101",
    contentHtml: `<p>${longParagraph}</p><p>${longParagraph}</p>`,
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
  });

  const articles = new Map<number, ArticleDetail>();
  const feed = {
    id: 1,
    feedUrl: "https://example.com/feed.xml",
    siteUrl: null,
    title: "Performance Feed",
    description: null,
    faviconUrl: null,
    folderId: null,
    sourceType: "rss" as const,
    lastFetchedAt: null,
    fetchError: null,
    unreadCount: 0,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null,
  };

  let translateEmit: ((e: TranslateEvent) => void) | null = null;
  let resolveTranslate: (() => void) | null = null;

  return {
    longParagraph,
    makeArticle,
    articles,
    feed,
    getTranslateEmit: () => translateEmit,
    finishTranslate: () => {
      resolveTranslate?.();
      resolveTranslate = null;
    },
    resetTranslate: () => {
      translateEmit = null;
      resolveTranslate = null;
    },
    aiTranslate: vi.fn(
      (
        _articleId: number,
        _lang: string,
        _engine: string,
        onEvent: (e: TranslateEvent) => void,
      ) =>
        new Promise<void>((resolve) => {
          translateEmit = onEvent;
          resolveTranslate = resolve;
        }),
    ),
    extractFulltext: vi.fn(async () => ({})),
    fetchImage: vi.fn(
      async (_url: string, _referer?: string | null): Promise<Uint8Array> =>
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    ),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async (id: number) => {
      const found = h.articles.get(id);
      if (!found) throw new Error(`missing article ${id}`);
      return found;
    }),
    listFeeds: vi.fn(async () => [h.feed]),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRuleActions: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    getSetting: vi.fn(async (key: string) => {
      if (key === "translate_target_lang") return "en";
      if (key === "translate_engine") return "llm";
      return null;
    }),
    setSetting: h.setSetting,
    refreshTray: h.refreshTray,
    listIntegrations: vi.fn(async () => []),
    listTopics: vi.fn(async () => []),
    fetchImage: (url: string, referer?: string | null) =>
      h.fetchImage(url, referer),
    aiTranslate: (
      articleId: number,
      lang: string,
      engine: string,
      onEvent: (e: TranslateEvent) => void,
    ) => h.aiTranslate(articleId, lang, engine, onEvent),
    extractFulltext: h.extractFulltext,
  };
});

Element.prototype.scrollIntoView ??= () => {};
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

function renderReader() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    ),
  };
}

beforeEach(() => {
  h.articles.clear();
  h.articles.set(101, h.makeArticle());
  h.fetchImage
    .mockReset()
    .mockResolvedValue(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  h.aiTranslate.mockClear();
  h.extractFulltext.mockReset().mockResolvedValue({});
  h.resetTranslate();
  useTranslationJobs.setState({ jobs: {} });
  useUi.setState({
    selectedArticleId: 101,
    readerView: "reader",
    modalOpen: false,
    menuOpen: false,
    aiOpen: false,
    prefs: {
      ...useUi.getState().prefs,
      defaultOpenMode: "extracted",
      markReadOnOpen: false,
      autoSummarize: false,
    },
  });
});

afterEach(() => {
  h.finishTranslate();
  cleanup();
  vi.restoreAllMocks();
});

describe("Reader HTML parsing memoization and image proxy gating/caching", () => {
  it("parses a full-length article once on open and performs zero re-parses across UI re-renders", async () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString");
    renderReader();

    await waitFor(() => {
      expect(screen.getByText("Long-Form Engineering Notes")).toBeTruthy();
    });

    // Wait for all queries (feeds, rule actions, settings) and effects to settle.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    // Previously opening a full-length article in extracted mode parsed
    // contentHtml up to 4 times (readMinutes, extractionPlanned,
    // bodyLeadsWithMedia, proxiedBody) plus once on every subsequent render.
    // Now contentMeta parses once and proxiedBody is pre-gated.
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(h.extractFulltext).not.toHaveBeenCalled();

    parseSpy.mockClear();

    // Trigger several unrelated Reader re-renders (UI overlays, AI panel,
    // density/font toggles) — none may re-parse contentHtml.
    for (let i = 0; i < 6; i++) {
      act(() => {
        useUi.setState({ modalOpen: i % 2 === 0 });
      });
    }
    act(() => {
      useUi.setState({ menuOpen: true });
    });
    act(() => {
      useUi.setState({ menuOpen: false, modalOpen: false });
    });

    expect(parseSpy).toHaveBeenCalledTimes(0);
  });

  it("preserves leadsWithMedia hero suppression and stub auto-extraction gating", async () => {
    h.articles.set(
      102,
      h.makeArticle({
        id: 102,
        title: "Lead Media Short Stub",
        imageUrl: "https://cdn.example.com/hero.jpg",
        contentHtml:
          '<figure><img src="https://cdn.example.com/lead.jpg" alt="lead" /></figure><p>Short &amp; sweet</p>',
      }),
    );
    useUi.setState({ selectedArticleId: 102 });

    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString");
    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Lead Media Short Stub")).toBeTruthy();
    });

    // Short body (< 800 decoded chars) in extracted mode triggers auto-extract.
    await waitFor(() => {
      expect(h.extractFulltext).toHaveBeenCalledWith(102);
    });
    // Hero image is suppressed because the body leads with an <img>.
    expect(container.querySelector(".reader-hero")).toBeNull();
    // Both extractionPlanned and leadsWithMedia shared the single parse.
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("runs zero DOMParser calls and zero image fetches across non-proxied streaming translation batches", async () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString");
    renderReader();

    await waitFor(() => {
      expect(screen.getByText("Long-Form Engineering Notes")).toBeTruthy();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Start a streaming translation job and switch Reader to translation view.
    act(() => {
      useTranslationJobs.getState().translate(101, "en", "llm");
    });
    const translationBtn = await waitFor(() =>
      screen.getByRole("button", { name: /^Translation$/i }),
    );
    fireEvent.click(translationBtn);

    parseSpy.mockClear();
    h.fetchImage.mockClear();

    const emit = h.getTranslateEmit();
    expect(emit).toBeTruthy();

    act(() => {
      emit?.({ type: "start", data: { total: 5 } });
      emit?.({
        type: "title",
        data: { title: "Translated Engineering Notes" },
      });
    });

    for (let batch = 1; batch <= 5; batch++) {
      act(() => {
        emit?.({
          type: "batch",
          data: {
            done: batch,
            html: `<p>Translated batch ${batch}: ${h.longParagraph}</p>`,
          },
        });
      });
    }

    await waitFor(() => {
      expect(screen.getByText(/Translated batch 5:/)).toBeTruthy();
    });

    // Neither rewriteTcoLinkText nor proxiedBody may invoke DOMParser when no
    // t.co or sspai.com URLs appear in the streaming batches.
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(h.fetchImage).toHaveBeenCalledTimes(0);
  });

  it("caches proxied sspai.com image data URLs across streaming batches and clears cache on article switch", async () => {
    const img1 = "https://cdnfile.sspai.com/2026/12/img1.png";
    const img2 = "https://rssfile.sspai.com/2026/12/img2.png";
    const sourceReferer = "https://sspai.com/post/source-digest";

    h.articles.set(
      101,
      h.makeArticle({
        id: 101,
        url: "https://sspai.com/post/101",
        contentHtml: `<p>${h.longParagraph}</p>`,
      }),
    );
    h.articles.set(
      202,
      h.makeArticle({
        id: 202,
        title: "Second SSPai Article",
        url: "https://sspai.com/post/202",
        contentHtml: `<p>${h.longParagraph}</p><img src="${img1}" alt="reused" />`,
      }),
    );

    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Long-Form Engineering Notes")).toBeTruthy();
    });

    act(() => {
      useTranslationJobs.getState().translate(101, "en", "llm");
    });
    const translationBtn = await waitFor(() =>
      screen.getByRole("button", { name: /^Translation$/i }),
    );
    fireEvent.click(translationBtn);

    const emit = h.getTranslateEmit();
    expect(emit).toBeTruthy();

    // Batch 1: introduces img1 (cdnfile.sspai.com).
    act(() => {
      emit?.({ type: "start", data: { total: 4 } });
      emit?.({
        type: "batch",
        data: {
          done: 1,
          html: `<p>Batch 1</p><img src="${img1}" alt="first" />`,
        },
      });
    });

    await waitFor(() => {
      const el = container.querySelector(`img[data-papr-src="${img1}"]`);
      expect(el?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    });
    expect(h.fetchImage).toHaveBeenCalledTimes(1);
    expect(h.fetchImage).toHaveBeenLastCalledWith(
      img1,
      "https://sspai.com/post/101",
    );

    // Batch 2: appends text only — img1 must come from cache with 0 fetches.
    act(() => {
      emit?.({
        type: "batch",
        data: {
          done: 2,
          html: "<p>Batch 2 prose without new images</p>",
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Batch 2 prose without new images")).toBeTruthy();
    });
    expect(h.fetchImage).toHaveBeenCalledTimes(1);
    expect(
      container
        .querySelector(`img[data-papr-src="${img1}"]`)
        ?.getAttribute("src"),
    ).toMatch(/^data:image\/png;base64,/);

    // Batch 3: introduces img2 (rssfile.sspai.com) with custom data-source-url
    // referer — only img2 should be fetched; img1 stays cached.
    act(() => {
      emit?.({
        type: "batch",
        data: {
          done: 3,
          html: `<p>Batch 3</p><img src="${img2}" data-source-url="${sourceReferer}" alt="second" />`,
        },
      });
    });

    await waitFor(() => {
      const el = container.querySelector(`img[data-papr-src="${img2}"]`);
      expect(el?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    });
    expect(h.fetchImage).toHaveBeenCalledTimes(2);
    expect(h.fetchImage).toHaveBeenLastCalledWith(img2, sourceReferer);

    // Batch 4: appends more text — neither img1 nor img2 is refetched.
    act(() => {
      emit?.({
        type: "batch",
        data: {
          done: 4,
          html: "<p>Batch 4 closing remarks</p>",
        },
      });
    });
    await waitFor(() => {
      expect(screen.getByText("Batch 4 closing remarks")).toBeTruthy();
    });
    expect(h.fetchImage).toHaveBeenCalledTimes(2);

    // Switching to another article (id 202) clears the cache ref so img1 is
    // fetched fresh for the new article rather than leaking across articles.
    h.fetchImage.mockClear();
    act(() => {
      useUi.setState({ selectedArticleId: 202 });
    });
    await waitFor(() => {
      expect(screen.getByText("Second SSPai Article")).toBeTruthy();
    });
    await waitFor(() => {
      expect(h.fetchImage).toHaveBeenCalledTimes(1);
    });
    expect(h.fetchImage).toHaveBeenCalledWith(
      img1,
      "https://sspai.com/post/202",
    );
  });

  it("does not fetch for sspai.com text outside <img src> and retries rejected fetches on later updates", async () => {
    const imgUrl = "https://cdnfile.sspai.com/2026/12/flaky.png";
    h.articles.set(
      101,
      h.makeArticle({
        id: 101,
        contentHtml: `<p>Mentioning https://cdnfile.sspai.com/not-an-image.png in plain text. ${h.longParagraph}</p>`,
      }),
    );

    const { container } = renderReader();

    await waitFor(() => {
      expect(screen.getByText("Long-Form Engineering Notes")).toBeTruthy();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    // Plain-text mention of cdnfile.sspai.com must not trigger api.fetchImage.
    expect(h.fetchImage).not.toHaveBeenCalled();

    // Now stream a batch whose image fetch rejects on the first attempt, then
    // succeeds on the next batch — rejected fetches must not be cached.
    h.fetchImage
      .mockRejectedValueOnce(new Error("transient 502"))
      .mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));

    act(() => {
      useTranslationJobs.getState().translate(101, "en", "llm");
    });
    const translationBtn = await waitFor(() =>
      screen.getByRole("button", { name: /^Translation$/i }),
    );
    fireEvent.click(translationBtn);

    const emit = h.getTranslateEmit();
    act(() => {
      emit?.({ type: "start", data: { total: 2 } });
      emit?.({
        type: "batch",
        data: {
          done: 1,
          html: `<p>First try</p><img src="${imgUrl}" alt="flaky" />`,
        },
      });
    });

    await waitFor(() => {
      expect(h.fetchImage).toHaveBeenCalledTimes(1);
    });

    // Second batch arrives: because the first rejection was not cached, the
    // image is retried and recovers with an inlined data: URL.
    act(() => {
      emit?.({
        type: "batch",
        data: {
          done: 2,
          html: "<p>Second try</p>",
        },
      });
    });

    await waitFor(() => {
      const el = container.querySelector(`img[data-papr-src="${imgUrl}"]`);
      expect(el?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    });
    expect(h.fetchImage).toHaveBeenCalledTimes(2);
  });
});
