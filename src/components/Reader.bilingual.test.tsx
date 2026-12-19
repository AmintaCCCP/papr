// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUi } from "../store";
import { useTranslationJobs } from "../translation";
import type { ArticleDetail } from "../types";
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
  const baseArticle: ArticleDetail = {
    id: 10,
    feedId: 1,
    feedTitle: "Editorial Feed",
    sourceType: "rss",
    title: "Designing Calm Interfaces",
    author: "Jane Doe",
    url: "https://example.com/calm",
    contentHtml:
      "<p>First paragraph of English prose.</p><pre><code>const x = 1;</code></pre><p>Second paragraph of English prose.</p>",
    extractedHtml: null,
    imageUrl: null,
    publishedAt: "2026-04-01T10:00:00Z",
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml:
      "<p>第一段中文散文。</p><pre><code>const x = 1;</code></pre><p>第二段中文散文。</p>",
    translatedLang: "zh",
    translatedTitle: "设计克制的界面",
    translatedBlocks: [
      { key: "b0", html: "<p>第一段中文散文。</p>" },
      { key: "b1", html: "<p>第二段中文散文。</p>" },
    ],
    enclosures: [],
    tags: [],
    articleKind: "standard",
    mergedSources: [],
  };
  const feed = {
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
    openMode: null,
  };
  return {
    article: baseArticle as ArticleDetail,
    baseArticle,
    feed,
    aiTranslate: vi.fn(async () => {}),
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
    getRuleActions: vi.fn(async () => []),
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

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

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

describe("Reader bilingual mode and three-state toggle", () => {
  beforeEach(() => {
    h.article = { ...h.baseArticle };
    h.aiTranslate.mockClear();
    useTranslationJobs.setState({ jobs: {} });
    useUi.getState().setPref({ translationDisplayMode: "bilingual" });
    useUi.setState({ selectedArticleId: h.article.id, aiOpen: false });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders stacked bilingual header, interleaved blocks, and switches between Original, Bilingual, and Translation", async () => {
    const { container } = renderReader();

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });

    const buttons = Array.from(container.querySelectorAll(".tr-seg button"));
    expect(buttons).toHaveLength(3);
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");

    // Click Bilingual button to enter block-aligned bilingual mode.
    fireEvent.click(buttons[1]);
    expect(buttons[1].getAttribute("aria-pressed")).toBe("true");
    expect(useUi.getState().prefs.translationDisplayMode).toBe("bilingual");

    // Stacked bilingual header: translated title on top, quieter original below.
    expect(container.querySelector("h1.article-title")?.textContent).toBe(
      "设计克制的界面",
    );
    expect(container.querySelector(".article-title-orig")?.textContent).toBe(
      "Designing Calm Interfaces",
    );

    // Interleaved body renders translated blocks directly after source blocks while keeping code intact.
    const trNodes = Array.from(
      container.querySelectorAll(".papr-bilingual-tr"),
    );
    expect(trNodes.map((n) => n.getAttribute("data-bilingual-key"))).toEqual([
      "b0",
      "b1",
    ]);
    expect(container.querySelector("pre code")?.textContent).toBe(
      "const x = 1;",
    );

    // Switch to Translation-only mode: no stacked original title or bilingual wrappers.
    fireEvent.click(buttons[2]);
    expect(buttons[2].getAttribute("aria-pressed")).toBe("true");
    expect(useUi.getState().prefs.translationDisplayMode).toBe("translation");
    expect(container.querySelector(".article-title-orig")).toBeNull();
    expect(container.querySelector(".papr-bilingual-tr")).toBeNull();
    expect(container.querySelector(".article-body")?.textContent).toContain(
      "第一段中文散文。",
    );
    expect(container.querySelector(".article-body")?.textContent).not.toContain(
      "First paragraph of English prose.",
    );

    // Switch back to Original mode: shows original title and English prose.
    fireEvent.click(buttons[0]);
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("h1.article-title")?.textContent).toBe(
      "Designing Calm Interfaces",
    );
    expect(container.querySelector(".article-body")?.textContent).toContain(
      "First paragraph of English prose.",
    );
    expect(container.querySelector(".article-body")?.textContent).not.toContain(
      "第一段中文散文。",
    );
  });

  it("handles legacy cached articles without block pairs and triggers forced re-translation", async () => {
    h.article = {
      ...h.baseArticle,
      id: 11,
      translatedBlocks: [],
    };
    useUi.setState({ selectedArticleId: 11, aiOpen: false });

    const { container } = renderReader();

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });
    const buttons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(buttons[1]);

    await waitFor(() => {
      expect(container.querySelector(".tr-retranslate")).not.toBeNull();
    });

    // Legacy fallback still shows the translated HTML cleanly without crashing.
    expect(container.querySelector(".article-body")?.textContent).toContain(
      "第一段中文散文。",
    );

    // Clicking the one-click re-translate button forces a block-aligned re-translation.
    fireEvent.click(container.querySelector(".tr-retranslate")!);
    await waitFor(() => {
      expect(h.aiTranslate).toHaveBeenCalledWith(
        11,
        "zh",
        "llm",
        expect.any(Function),
        false,
        true,
      );
    });
  });

  it("interleaves translated tweet card bodies inside .x-tweet-body", async () => {
    h.article = {
      ...h.baseArticle,
      id: 12,
      contentHtml:
        '<div class="x-tweet"><div class="x-tweet-head"><span class="x-author"><strong>Jack</strong><span class="x-handle">@jack</span></span></div><div class="x-tweet-body">Hello from X</div></div>',
      translatedHtml:
        '<div class="x-tweet"><div class="x-tweet-head"><span class="x-author"><strong>Jack</strong><span class="x-handle">@jack</span></span></div><div class="x-tweet-body">来自 X 的问候</div></div>',
      translatedBlocks: [{ key: "t0", html: "来自 X 的问候" }],
    };
    useUi.setState({ selectedArticleId: 12, aiOpen: false });

    const { container } = renderReader();

    await waitFor(() => {
      expect(container.querySelector(".tr-seg")).not.toBeNull();
    });
    const buttons = Array.from(container.querySelectorAll(".tr-seg button"));
    fireEvent.click(buttons[1]);

    await waitFor(() => {
      expect(
        container.querySelector(".papr-bilingual-tweet-tr"),
      ).not.toBeNull();
    });
    expect(container.querySelector(".x-author")?.textContent).toBe("Jack@jack");
    expect(container.querySelector(".x-tweet-body")?.textContent).toContain(
      "Hello from X",
    );
    expect(
      container.querySelector(".papr-bilingual-tweet-tr")?.textContent,
    ).toBe("来自 X 的问候");
  });
});
