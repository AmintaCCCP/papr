// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUi } from "../store";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail, TranslateEvent } from "../types";
import Reader from "./Reader";

// The review scenario, executed against the real Reader component: the user
// saved ja/google while the UI runs in zh. The translate-settings query is
// held back until the article, feeds and rule actions have all settled, and
// the assertion is on the *production* call seam — the translation job store
// invoking api.aiTranslate — not on a test double.

const h = vi.hoisted(() => {
  const makeArticle = (
    id: number,
    title: string,
    body: string,
    overrides: Partial<ArticleDetail> = {},
  ): ArticleDetail => ({
    id,
    feedId: 1,
    feedTitle: "Example Feed",
    sourceType: "rss" as const,
    title,
    author: null,
    url: `https://example.com/a${id}`,
    contentHtml: body,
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
    translatedBlocks: [],
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
    ...overrides,
  });

  const article = makeArticle(1, "An Article", "<p>hello world</p>");
  const feed = {
    id: 1,
    feedUrl: "https://example.com/feed.xml",
    siteUrl: null,
    title: "Example Feed",
    description: null,
    faviconUrl: null,
    folderId: null,
    sourceType: "rss" as const,
    lastFetchedAt: null,
    fetchError: null,
    unreadCount: 1,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null,
  };
  return {
    makeArticle,
    article,
    articles: new Map<number, ArticleDetail>([[1, article]]),
    feed,
    immediateLang: null as string | null,
    aiTranslateImpl: null as
      | null
      | ((
          articleId: number,
          lang: string,
          engine: string,
          onEvent: (e: TranslateEvent) => void,
          bypass?: boolean,
          force?: boolean,
        ) => Promise<void>),
    aiTranslate: vi.fn(
      (
        articleId: number,
        lang: string,
        engine: string,
        onEvent: (e: TranslateEvent) => void,
        bypass?: boolean,
        force?: boolean,
      ) =>
        h.aiTranslateImpl
          ? h.aiTranslateImpl(articleId, lang, engine, onEvent, bypass, force)
          : Promise.resolve(),
    ),
    getRuleActions: vi.fn(async (_id: number) => ["translate"]),
    // The gate the scenario hinges on: the saved target-language setting,
    // resolved manually after the rest of the page has settled.
    langGate: { resolve: undefined as undefined | ((lang: string) => void) },
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async (id: number) => h.articles.get(id) ?? h.article),
    listFeeds: vi.fn(async () => [h.feed]),
    getSetting: vi.fn((key: string) => {
      if (key === "translate_target_lang") {
        if (h.immediateLang != null) {
          return Promise.resolve(h.immediateLang);
        }
        return new Promise<string>((resolve) => {
          h.langGate.resolve = resolve;
        });
      }
      if (key === "translate_engine") return Promise.resolve("google");
      // `integrations` and everything else: empty.
      return Promise.resolve(null);
    }),
    getRuleActions: h.getRuleActions,
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
    aiTranslate: h.aiTranslate,
    extractFulltext: vi.fn(),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

// jsdom gaps the reader's render path touches.
Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

describe("Reader auto-translate (delayed settings, real job store)", () => {
  beforeEach(() => {
    h.articles.clear();
    h.articles.set(1, h.article);
    h.feed.autoTranslate = false;
    h.immediateLang = null;
    h.aiTranslateImpl = null;
    h.aiTranslate.mockClear();
    h.getRuleActions.mockClear();
    h.getRuleActions.mockImplementation(async () => ["translate"]);
    h.langGate.resolve = undefined;
    useTranslationJobs.setState({ jobs: {} });
    useUi.getState().setPref({ translationDisplayMode: "bilingual" });
    useUi.setState({ selectedArticleId: 1, aiOpen: false });
  });

  afterEach(() => {
    cleanup();
  });

  it("starts no job while the settings are pending, then calls aiTranslate with the saved ja/google", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    // Article, feeds and the rule action ("translate") have all resolved by
    // now; only the target-language setting is still in flight. Let every
    // immediate query and effect settle — nothing may start.
    await waitFor(() => expect(h.getRuleActions).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(h.aiTranslate).not.toHaveBeenCalled();

    // The settings resolve to the saved configuration: the production call
    // seam (job store → api.aiTranslate) fires exactly once with the saved
    // values — never the zh/llm fallbacks.
    await act(async () => {
      h.langGate.resolve!("ja");
    });
    await waitFor(() => expect(h.aiTranslate).toHaveBeenCalledTimes(1));
    expect(h.aiTranslate).toHaveBeenCalledWith(
      1,
      "ja",
      "google",
      expect.any(Function),
      // The one-shot budget bypass is unarmed here, so it passes `false`.
      false,
    );
  });

  it("surfaces no fallback-language job across settle windows while the settings stay pending", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(h.getRuleActions).toHaveBeenCalled());
    // Several settle windows pass — the pending setting keeps the gate shut.
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    }
    expect(h.aiTranslate).not.toHaveBeenCalled();
  });
});

describe("Reader auto-translate switching and completion stability", () => {
  type DeferredJob = {
    articleId: number;
    emit: (e: TranslateEvent) => void;
    resolve: () => void;
    reject: (err: unknown) => void;
  };
  let deferredJobs: Map<number, DeferredJob>;

  beforeEach(() => {
    deferredJobs = new Map();
    h.articles.clear();
    h.feed.autoTranslate = true;
    h.immediateLang = "zh";
    h.getRuleActions.mockClear();
    h.getRuleActions.mockImplementation(async () => []);
    h.aiTranslate.mockClear();
    h.aiTranslateImpl = (articleId, _lang, _engine, onEvent) =>
      new Promise<void>((resolve, reject) => {
        deferredJobs.set(articleId, {
          articleId,
          emit: onEvent,
          resolve,
          reject,
        });
      });
    useTranslationJobs.setState({ jobs: {} });
    useUi.getState().setPref({ translationDisplayMode: "bilingual" });
    useUi.setState({ selectedArticleId: 1, aiOpen: false });
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps translated/bilingual mode after switching articles and completing even when invoke resolves before Channel done", async () => {
    h.articles.set(
      1,
      h.makeArticle(1, "Article One", "<p>Original paragraph one.</p>", {
        translatedHtml: "<p>第一篇译文。</p>",
        translatedLang: "zh",
        translatedTitle: "文章一",
        translatedBlocks: [{ key: "b0", html: "<p>第一篇译文。</p>" }],
      }),
    );
    h.articles.set(
      2,
      h.makeArticle(2, "Article Two", "<p>Original paragraph two.</p>"),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    // Article 1 opens with cached translation surfaced in bilingual mode.
    await waitFor(() => {
      const buttons = container.querySelectorAll(".tr-seg button");
      expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
    });

    // Switch to Article 2 (untranslated) with auto-translate enabled.
    act(() => {
      useUi.setState({ selectedArticleId: 2 });
    });

    await waitFor(() => {
      expect(deferredJobs.has(2)).toBe(true);
    });
    const job2 = deferredJobs.get(2)!;

    // Stream title + batch while bilingual mode is active.
    act(() => {
      job2.emit({ type: "start", data: { total: 1 } });
      job2.emit({ type: "title", data: { title: "文章二" } });
      job2.emit({
        type: "batch",
        data: {
          done: 1,
          html: "<p>第二篇译文。</p>",
          blocks: [{ key: "b0", html: "<p>第二篇译文。</p>" }],
        },
      });
    });

    await waitFor(() => {
      expect(container.querySelector(".article-body")?.textContent).toContain(
        "第二篇译文。",
      );
    });

    // Simulate backend persisting translation and Tauri invoke resolving BEFORE
    // the queued Channel `done` callback runs.
    h.articles.set(
      2,
      h.makeArticle(2, "Article Two", "<p>Original paragraph two.</p>", {
        translatedHtml: "<p>第二篇译文。</p>",
        translatedLang: "zh",
        translatedTitle: "文章二",
        translatedBlocks: [{ key: "b0", html: "<p>第二篇译文。</p>" }],
      }),
    );

    await act(async () => {
      job2.resolve();
      await new Promise((r) => setTimeout(r, 20));
    });

    // Must NOT have bounced back to Original while waiting for Channel `done`.
    expect(
      container
        .querySelectorAll(".tr-seg button")[1]
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Channel `done` arrives and triggers article cache invalidation + refetch.
    await act(async () => {
      job2.emit({
        type: "done",
        data: {
          html: "<p>第二篇译文。</p>",
          blocks: [{ key: "b0", html: "<p>第二篇译文。</p>" }],
        },
      });
      await new Promise((r) => setTimeout(r, 30));
    });

    // After job completion + article query refetch, reader stays in bilingual
    // mode with both translated title and body intact.
    await waitFor(() => {
      const buttons = container.querySelectorAll(".tr-seg button");
      expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(buttons[0]?.getAttribute("aria-pressed")).toBe("false");
    });
    expect(container.querySelector("h1.article-title")?.textContent).toBe(
      "文章二",
    );
    expect(container.querySelector(".article-body")?.textContent).toContain(
      "第二篇译文。",
    );
  });

  it("isolates rapid A -> B switching so A completing/failing never disrupts B, and returning to A reuses its finished job", async () => {
    h.articles.set(1, h.makeArticle(1, "Article A", "<p>Source A</p>"));
    h.articles.set(2, h.makeArticle(2, "Article B", "<p>Source B</p>"));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(deferredJobs.has(1)).toBe(true));
    const jobA = deferredJobs.get(1)!;

    // Quickly switch from A to B while A is still translating.
    act(() => {
      useUi.setState({ selectedArticleId: 2 });
    });
    await waitFor(() => expect(deferredJobs.has(2)).toBe(true));
    const jobB = deferredJobs.get(2)!;

    // A finishes in the background while user is reading B.
    act(() => {
      jobA.emit({ type: "title", data: { title: "标题 A" } });
      jobA.emit({
        type: "done",
        data: {
          html: "<p>译文 A</p>",
          blocks: [{ key: "b0", html: "<p>译文 A</p>" }],
        },
      });
      jobA.resolve();
    });

    // B streams and finishes cleanly — unaffected by A.
    act(() => {
      jobB.emit({ type: "title", data: { title: "标题 B" } });
      jobB.emit({
        type: "done",
        data: {
          html: "<p>译文 B</p>",
          blocks: [{ key: "b0", html: "<p>译文 B</p>" }],
        },
      });
      jobB.resolve();
    });

    await waitFor(() => {
      const buttons = container.querySelectorAll(".tr-seg button");
      expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector(".article-body")?.textContent).toContain(
        "译文 B",
      );
    });

    // Switch back to A before A's React Query cache has refetched: Reader
    // should surface A's completed in-memory job without restarting aiTranslate.
    const callsBeforeReturn = h.aiTranslate.mock.calls.length;
    act(() => {
      useUi.setState({ selectedArticleId: 1 });
    });

    await waitFor(() => {
      const buttons = container.querySelectorAll(".tr-seg button");
      expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector(".article-body")?.textContent).toContain(
        "译文 A",
      );
    });
    expect(h.aiTranslate.mock.calls.length).toBe(callsBeforeReturn);
  });

  it("respects manual switch to Original and does not force back to translated mode on completion", async () => {
    h.articles.set(
      1,
      h.makeArticle(1, "Manual Original", "<p>English source text.</p>"),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(deferredJobs.has(1)).toBe(true));
    const job1 = deferredJobs.get(1)!;

    act(() => {
      job1.emit({
        type: "batch",
        data: {
          done: 1,
          html: "<p>中文译文。</p>",
          blocks: [{ key: "b0", html: "<p>中文译文。</p>" }],
        },
      });
    });

    await waitFor(() => {
      const buttons = container.querySelectorAll(".tr-seg button");
      expect(buttons).toHaveLength(3);
      expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
    });

    // User manually switches back to Original while translation is still running.
    const origButton = container.querySelectorAll(".tr-seg button")[0];
    fireEvent.click(origButton);
    expect(origButton.getAttribute("aria-pressed")).toBe("true");

    // Translation finishes and DB cache refreshes.
    h.articles.set(
      1,
      h.makeArticle(1, "Manual Original", "<p>English source text.</p>", {
        translatedHtml: "<p>中文译文。</p>",
        translatedLang: "zh",
        translatedTitle: "手动原文",
        translatedBlocks: [{ key: "b0", html: "<p>中文译文。</p>" }],
      }),
    );

    await act(async () => {
      job1.emit({
        type: "done",
        data: {
          html: "<p>中文译文。</p>",
          blocks: [{ key: "b0", html: "<p>中文译文。</p>" }],
        },
      });
      job1.resolve();
      await new Promise((r) => setTimeout(r, 30));
    });

    // Reader must remain on Original and NOT jump back to translated/bilingual.
    const buttonsAfter = container.querySelectorAll(".tr-seg button");
    expect(buttonsAfter[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".article-body")?.textContent).toContain(
      "English source text.",
    );
    expect(container.querySelector(".article-body")?.textContent).not.toContain(
      "中文译文。",
    );
  });

  it("recovers to translated mode when Channel done lands after the grace window", async () => {
    h.articles.set(
      1,
      h.makeArticle(1, "Article One", "<p>Original English text.</p>"),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Reader onToast={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(deferredJobs.has(1)).toBe(true);
    });
    const job = deferredJobs.get(1);
    expect(job).toBeDefined();
    if (!job) return;

    await act(async () => {
      job.emit({ type: "start", data: { total: 1 } });
      job.emit({
        type: "batch",
        data: {
          done: 1,
          html: "<p>迟到的英文译文。</p>",
          blocks: [{ key: "b0", html: "<p>迟到的英文译文。</p>" }],
        },
      });
    });

    // invoke resolves before Channel `done`; wait past the grace window so the
    // job leaves `translating` without a terminal error.
    await act(async () => {
      job.resolve();
      await new Promise((r) => setTimeout(r, 260));
    });

    await act(async () => {
      h.articles.set(
        1,
        h.makeArticle(1, "Article One", "<p>Original English text.</p>", {
          translatedHtml: "<p>迟到的英文译文。</p>",
          translatedLang: "zh",
          translatedTitle: "文章一",
          translatedBlocks: [{ key: "b0", html: "<p>迟到的英文译文。</p>" }],
        }),
      );
      job.emit({
        type: "done",
        data: {
          html: "<p>迟到的英文译文。</p>",
          blocks: [{ key: "b0", html: "<p>迟到的英文译文。</p>" }],
        },
      });
      await new Promise((r) => setTimeout(r, 40));
    });

    await waitFor(() => {
      expect(container.querySelector(".article-body")?.textContent).toContain(
        "迟到的英文译文。",
      );
      const buttons = container.querySelectorAll(".tr-seg button");
      expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
    });
  });
});
