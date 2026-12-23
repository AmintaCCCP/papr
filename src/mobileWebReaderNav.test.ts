// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

interface MockMergedSource {
  position: number;
  articleId: number | null;
  title: string;
  feedTitle: string;
  url: string | null;
  publishedAt: string | null;
}

interface MockArticle {
  id: number;
  feedId: number;
  feedTitle: string;
  title: string;
  url: string;
  summary: string;
  contentHtml: string;
  aiSummary?: string | null;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  publishedAt: string;
  fetchedAt: string;
  articleKind?: "standard" | "ai_merged";
  mergedSources?: MockMergedSource[];
}

interface MockBriefing {
  id: number;
  title: string;
  scopeLabel: string;
  articleCount: number;
  content: string;
  createdAt: string;
}

interface MockServer {
  lang: "zh" | "en" | "ja";
  articles: MockArticle[];
  briefings: MockBriefing[];
  failArticleIds: Set<number>;
  delayedArticleIds: Map<number, Array<() => void>>;
}

function makeStandardArticle(
  id: number,
  title: string,
  contentHtml = `<p>Body for ${title}</p>`,
): MockArticle {
  return {
    id,
    feedId: 10,
    feedTitle: `Feed ${id}`,
    title,
    url: `https://example.com/article/${id}`,
    summary: `Summary ${id}`,
    contentHtml,
    aiSummary: null,
    isRead: true,
    isStarred: false,
    readLater: false,
    publishedAt: "2026-12-19T12:00:00Z",
    fetchedAt: "2026-12-19T12:00:00Z",
    articleKind: "standard",
    mergedSources: [],
  };
}

function createServer(lang: "zh" | "en" | "ja" = "en"): MockServer {
  const mergedDigest: MockArticle = {
    id: 1,
    feedId: 10,
    feedTitle: "AI Digest",
    title: "Merged: Major Framework Release",
    url: "https://example.com/merged/1",
    summary: "Combined digest summary",
    aiSummary: "Key takeaway from all three reports.",
    contentHtml: `<p>Details from <a href="papr://article/2" data-ai-position="1">source 1</a>, <a href="papr://article/999" data-ai-position="2">deleted with snapshot</a>, and <a href="papr://article/998" data-ai-position="3">deleted without snapshot</a>.</p>`,
    isRead: true,
    isStarred: false,
    readLater: false,
    publishedAt: "2026-12-19T12:00:00Z",
    fetchedAt: "2026-12-19T12:00:00Z",
    articleKind: "ai_merged",
    mergedSources: [
      {
        position: 1,
        articleId: 2,
        title: "Original Launch Announcement",
        feedTitle: "Official Blog",
        url: "https://official.example.com/launch",
        publishedAt: "2026-12-19T10:00:00Z",
      },
      {
        position: 2,
        articleId: null,
        title: "Archived Coverage With Snapshot",
        feedTitle: "Tech Weekly",
        url: "https://weekly.example.com/coverage",
        publishedAt: "2026-12-19T11:00:00Z",
      },
      {
        position: 3,
        articleId: null,
        title: "Purged Source Without URL",
        feedTitle: "Old Wire",
        url: null,
        publishedAt: "2026-12-19T11:30:00Z",
      },
    ],
  };

  const sourceArticle = makeStandardArticle(
    2,
    "Original Launch Announcement",
    `<p>See also <a href="papr://article/3">deep dive benchmark</a>.</p>`,
  );
  const chainedArticle = makeStandardArticle(
    3,
    "Deep Dive Benchmark",
    `<p>Benchmark details.</p>`,
  );
  const adjacentArticle = makeStandardArticle(
    4,
    "Next List Article",
    `<p>Next article body.</p>`,
  );

  return {
    lang,
    articles: [mergedDigest, sourceArticle, chainedArticle, adjacentArticle],
    briefings: [
      {
        id: 100,
        title: "Morning Tech Briefing",
        scopeLabel: "All articles",
        articleCount: 4,
        content:
          "Top story: [Original Launch](papr://article/2) and [Digest](papr://article/1).",
        createdAt: "2026-12-19T08:00:00Z",
      },
    ],
    failArticleIds: new Set<number>(),
    delayedArticleIds: new Map<number, Array<() => void>>(),
  };
}

function installMockFetch(server: MockServer) {
  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();

      if (url === "/api/auth" && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/bootstrap" && method === "GET") {
        return new Response(
          JSON.stringify({
            folders: [],
            feeds: [
              { id: 10, title: "Tech Feed", folderId: null, unreadCount: 0 },
            ],
            counts: {
              unread: 0,
              starred: 0,
              readLater: 0,
              aiDedup: 1,
              highlights: 0,
            },
            language: server.lang,
            translateEngine: "llm",
            translateTargetLang: server.lang,
            integrations: { useAiSummary: false, items: [] },
            readerTypography: {},
            dedupEnabled: true,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (url.startsWith("/api/articles?") && method === "GET") {
        return new Response(JSON.stringify(server.articles), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/briefings" && method === "GET") {
        return new Response(JSON.stringify(server.briefings), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const detailMatch = url.match(/^\/api\/articles\/(\d+)$/);
      if (detailMatch && method === "GET") {
        const id = Number(detailMatch[1]);
        if (server.delayedArticleIds.has(id)) {
          await new Promise<void>((resolve) => {
            server.delayedArticleIds.get(id)?.push(resolve);
          });
        }
        if (server.failArticleIds.has(id)) {
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        const article = server.articles.find((a) => a.id === id);
        if (!article) {
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ...article,
            author: "Editorial",
            extractedHtml: null,
            translatedHtml: null,
            translatedLang: null,
            translatedTitle: null,
            translatedBlocks: [],
            enclosures: [],
            tags: [],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      if (/^\/api\/articles\/\d+\/read$/.test(url) && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    },
  );
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

async function flushMicrotasks(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface MockHistory {
  entries: unknown[];
  index: number;
  pushSpy: ReturnType<typeof vi.fn>;
  replaceSpy: ReturnType<typeof vi.fn>;
  backSpy: ReturnType<typeof vi.fn>;
  goSpy: ReturnType<typeof vi.fn>;
  simulateBrowserBack: () => void;
}

function installMockHistory(): MockHistory {
  const entries: unknown[] = [null];
  let index = 0;

  const dispatchPop = () => {
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: entries[index] }),
    );
  };

  const pushSpy = vi.fn((state: unknown) => {
    entries.splice(index + 1);
    entries.push(state);
    index = entries.length - 1;
  });
  const replaceSpy = vi.fn((state: unknown) => {
    entries[index] = state;
  });
  const goSpy = vi.fn((delta = 0) => {
    const next = Math.max(0, Math.min(entries.length - 1, index + delta));
    if (next !== index) {
      index = next;
      queueMicrotask(dispatchPop);
    }
  });
  const backSpy = vi.fn(() => {
    goSpy(-1);
  });

  Object.defineProperty(window, "history", {
    configurable: true,
    value: {
      get state() {
        return entries[index];
      },
      get length() {
        return entries.length;
      },
      pushState: pushSpy,
      replaceState: replaceSpy,
      back: backSpy,
      go: goSpy,
      forward: () => goSpy(1),
    },
  });

  return {
    entries,
    get index() {
      return index;
    },
    pushSpy,
    replaceSpy,
    backSpy,
    goSpy,
    simulateBrowserBack: () => {
      if (index > 0) {
        index -= 1;
        dispatchPop();
      }
    },
  };
}

const cleanups: Array<() => void> = [];

function bootMobileApp(server: MockServer) {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.clearAllTimers();

  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  document.body.innerHTML = bodyMatch ? bodyMatch[1] : INDEX_HTML;
  for (const s of document.body.querySelectorAll("script")) {
    s.remove();
  }
  localStorage.clear();
  localStorage.setItem("papr_mobile_token", "test-token-12345");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });

  const origDocAdd = document.addEventListener.bind(document);
  const origWinAdd = window.addEventListener.bind(window);
  const docListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
  const winListeners: Array<[string, EventListenerOrEventListenerObject]> = [];
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    docListeners.push([type, listener]);
    return origDocAdd(type, listener, options);
  }) as typeof document.addEventListener;
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    winListeners.push([type, listener]);
    return origWinAdd(type, listener, options);
  }) as typeof window.addEventListener;

  cleanups.push(() => {
    document.addEventListener = origDocAdd;
    window.addEventListener = origWinAdd;
    for (const [type, listener] of docListeners) {
      document.removeEventListener(type, listener);
    }
    for (const [type, listener] of winListeners) {
      window.removeEventListener(type, listener);
    }
  });

  installMockFetch(server);
  const history = installMockHistory();

  const runner = new Function(APP_JS);
  runner();
  return { history };
}

describe("mobile-web reader navigation stack, return pill, and merged banner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders .reader-merged-banner between .reader-byline and .ai-summary-card with localized copy in zh, en, and ja", async () => {
    const expected: Record<"zh" | "en" | "ja", string> = {
      zh: "由 3 篇相似报道综合整理",
      en: "Synthesized from 3 overlapping articles",
      ja: "3 件の関連記事を統合",
    };

    for (const lang of ["zh", "en", "ja"] as const) {
      const server = createServer(lang);
      bootMobileApp(server);
      await flushMicrotasks();

      const card = document.querySelector(
        '.article-card[data-id="1"]',
      ) as HTMLElement;
      expect(card).not.toBeNull();
      card.click();
      await flushMicrotasks();

      const articleEl = document.getElementById("reader-article")!;
      const byline = articleEl.querySelector(".reader-byline");
      const banner = articleEl.querySelector(".reader-merged-banner");
      const summary = articleEl.querySelector(".ai-summary-card");
      expect(byline).not.toBeNull();
      expect(banner).not.toBeNull();
      expect(summary).not.toBeNull();
      expect(byline?.nextElementSibling).toBe(banner);
      expect(banner?.nextElementSibling).toBe(summary);
      expect(banner?.textContent).toContain(expected[lang]);

      const sourceLinks = banner!.querySelectorAll(
        ".reader-merged-source-link",
      );
      expect(sourceLinks).toHaveLength(3);
      expect(sourceLinks[0].getAttribute("href")).toBe("papr://article/2");
      expect(sourceLinks[0].textContent).toContain("Official Blog");
      expect(sourceLinks[0].textContent).toContain(
        "Original Launch Announcement",
      );
      expect(sourceLinks[1].getAttribute("href")).toBe(
        "https://weekly.example.com/coverage",
      );
      expect(sourceLinks[1].getAttribute("target")).toBe("_blank");
      expect(sourceLinks[2].tagName).toBe("BUTTON");
      expect(sourceLinks[2].getAttribute("data-unavailable-source")).toBe(
        "true",
      );
    }
  });

  it("pushes digest onto readerNavStack on citation hop and restores scrollTop via return pill and popstate", async () => {
    const server = createServer("en");
    const { history } = bootMobileApp(server);
    await flushMicrotasks();

    // Open merged digest (id 1) from list
    (
      document.querySelector('.article-card[data-id="1"]') as HTMLElement
    ).click();
    await flushMicrotasks();

    const readerScroll = document.getElementById("reader-scroll")!;
    const returnBar = document.getElementById("reader-return-bar")!;
    const returnPill = document.getElementById("reader-return-pill")!;
    const returnLabel = document.getElementById("reader-return-label")!;

    expect(returnBar.classList.contains("hidden")).toBe(true);
    readerScroll.scrollTop = 340;

    // Click live source link in .reader-merged-banner
    const liveSource = document.querySelector(
      '.reader-merged-source-link[href="papr://article/2"]',
    ) as HTMLElement;
    liveSource.click();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Original Launch Announcement",
    );
    expect(returnBar.classList.contains("hidden")).toBe(false);
    expect(returnLabel.textContent).toBe(
      "Back to Merged: Major Framework Release",
    );
    expect(history.entries[history.index]).toEqual({
      paprReader: 2,
      paprNavDepth: 2,
    });

    // Return via return pill
    returnPill.click();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Merged: Major Framework Release",
    );
    expect(readerScroll.scrollTop).toBe(340);
    expect(returnBar.classList.contains("hidden")).toBe(true);

    // Hop again via inline citation, then return via browser popstate
    readerScroll.scrollTop = 410;
    const inlineCite = document.querySelector(
      '.reader-content a[href="papr://article/2"]',
    ) as HTMLElement;
    inlineCite.click();
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Original Launch Announcement",
    );

    history.simulateBrowserBack();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Merged: Major Framework Release",
    );
    expect(readerScroll.scrollTop).toBe(410);
    expect(returnBar.classList.contains("hidden")).toBe(true);
  });

  it("preserves AI Briefing scroll offset across multi-hop citations and restores each frame in order", async () => {
    const server = createServer("en");
    const { history } = bootMobileApp(server);
    await flushMicrotasks();

    // Open AI Briefing via drawer button
    (document.querySelector('[data-nav="briefing"]') as HTMLElement).click();
    await flushMicrotasks();

    const briefingView = document.getElementById("briefing-view")!;
    const briefingContent = document.getElementById("briefing-content")!;
    const readerView = document.getElementById("reader-view")!;
    const readerScroll = document.getElementById("reader-scroll")!;
    const returnLabel = document.getElementById("reader-return-label")!;

    expect(briefingView.classList.contains("active")).toBe(true);
    briefingContent.scrollTop = 275;

    // Hop 1: Briefing -> Article 2
    const briefingLink = briefingContent.querySelector(
      'a[href="papr://article/2"]',
    ) as HTMLElement;
    briefingLink.click();
    await flushMicrotasks();

    expect(briefingView.classList.contains("active")).toBe(false);
    expect(readerView.classList.contains("active")).toBe(true);
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Original Launch Announcement",
    );
    expect(returnLabel.textContent).toBe("Back to Morning Tech Briefing");

    // Scroll article 2, then Hop 2: Article 2 -> Article 3
    readerScroll.scrollTop = 520;
    (
      document.querySelector(
        '.reader-content a[href="papr://article/3"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Deep Dive Benchmark",
    );
    expect(returnLabel.textContent).toBe(
      "Back to Original Launch Announcement",
    );

    // Step back 1 via #back-btn -> restores Article 2 at scrollTop 520
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Original Launch Announcement",
    );
    expect(readerScroll.scrollTop).toBe(520);
    expect(returnLabel.textContent).toBe("Back to Morning Tech Briefing");

    // Step back 2 via browser popstate -> restores AI Briefing at scrollTop 275
    history.simulateBrowserBack();
    await flushMicrotasks();

    expect(readerView.classList.contains("active")).toBe(false);
    expect(briefingView.classList.contains("active")).toBe(true);
    expect(briefingContent.scrollTop).toBe(275);
    expect(
      document
        .getElementById("reader-return-bar")!
        .classList.contains("hidden"),
    ).toBe(true);
  });

  it("clears readerNavStack on prev/next article navigation and plain list open", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    (
      document.querySelector('.article-card[data-id="1"]') as HTMLElement
    ).click();
    await flushMicrotasks();

    (
      document.querySelector(
        '.reader-content a[href="papr://article/2"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();

    const returnBar = document.getElementById("reader-return-bar")!;
    expect(returnBar.classList.contains("hidden")).toBe(false);

    // Tap next article button (#reader-next-btn)
    const nextBtn = document.getElementById(
      "reader-next-btn",
    ) as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    nextBtn.click();
    await flushMicrotasks();

    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Deep Dive Benchmark",
    );
    expect(returnBar.classList.contains("hidden")).toBe(true);
  });

  it("degrades deleted merged sources to snapshot URL or localized toast and keeps return pill on load error", async () => {
    const server = createServer("en");
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    bootMobileApp(server);
    await flushMicrotasks();

    (
      document.querySelector('.article-card[data-id="1"]') as HTMLElement
    ).click();
    await flushMicrotasks();

    // Deleted inline citation with snapshot URL -> opens snapshot in new tab
    (
      document.querySelector(
        '.reader-content a[href="papr://article/999"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();
    expect(openSpy).toHaveBeenCalledWith(
      "https://weekly.example.com/coverage",
      "_blank",
      "noopener,noreferrer",
    );
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Merged: Major Framework Release",
    );

    // Deleted inline citation without snapshot URL -> shows localized toast
    (
      document.querySelector(
        '.reader-content a[href="papr://article/998"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();
    expect(document.getElementById("toast")?.textContent).toContain(
      "Original article was purged or unsubscribed",
    );

    // Unavailable banner button -> shows localized toast
    document.getElementById("toast")?.classList.add("hidden");
    (
      document.querySelector("[data-unavailable-source]") as HTMLElement
    ).click();
    await flushMicrotasks();
    expect(document.getElementById("toast")?.textContent).toContain(
      "Original article was purged or unsubscribed",
    );

    // Live source that fails to load (404) -> return pill still visible & works
    server.failArticleIds.add(2);
    const readerScroll = document.getElementById("reader-scroll")!;
    readerScroll.scrollTop = 180;
    (
      document.querySelector(
        '.reader-merged-source-link[href="papr://article/2"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();

    expect(
      document
        .getElementById("reader-return-bar")!
        .classList.contains("hidden"),
    ).toBe(false);
    expect(document.getElementById("reader-return-label")!.textContent).toBe(
      "Back to Merged: Major Framework Release",
    );
    expect(document.getElementById("reader-article")?.textContent).toContain(
      "Couldn't load article",
    );

    document.getElementById("reader-return-pill")!.click();
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Merged: Major Framework Release",
    );
    expect(readerScroll.scrollTop).toBe(180);
  });

  it("caps readerNavStack at 10 frames and protects against in-flight fetch races via openSeq", async () => {
    const server = createServer("en");
    // Build a chain of 12 articles: 10 -> 11 -> ... -> 22
    for (let id = 10; id <= 22; id += 1) {
      server.articles.push(
        makeStandardArticle(
          id,
          `Chain Article ${id}`,
          id < 22
            ? `<p><a href="papr://article/${id + 1}">Next hop ${id + 1}</a></p>`
            : `<p>End of chain</p>`,
        ),
      );
    }

    bootMobileApp(server);
    await flushMicrotasks();

    // Open start of chain (id 10)
    (
      document.querySelector('.article-card[data-id="10"]') as HTMLElement
    ).click();
    await flushMicrotasks();

    // Hop 12 times (10 -> 11 -> ... -> 22)
    for (let nextId = 11; nextId <= 22; nextId += 1) {
      (
        document.querySelector(
          `.reader-content a[href="papr://article/${nextId}"]`,
        ) as HTMLElement
      ).click();
      await flushMicrotasks();
    }
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Chain Article 22",
    );

    // Step back 10 times -> reaches Chain Article 12, stack is now empty
    for (let expectedId = 21; expectedId >= 12; expectedId -= 1) {
      document.getElementById("reader-return-pill")!.click();
      await flushMicrotasks();
      expect(document.querySelector(".reader-title")?.textContent).toBe(
        `Chain Article ${expectedId}`,
      );
    }
    expect(
      document
        .getElementById("reader-return-bar")!
        .classList.contains("hidden"),
    ).toBe(true);

    // Verify openSeq race protection: delay article 13, hop to 13, immediately back to 12
    server.delayedArticleIds.set(13, []);
    (
      document.querySelector(
        '.reader-content a[href="papr://article/13"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks(5);
    // Immediately tap Back while article 13 is still in-flight
    document.getElementById("back-btn")!.click();
    await flushMicrotasks();
    // Resolve the stale article 13 fetch after we already stepped back
    for (const resolve of server.delayedArticleIds.get(13) || []) {
      resolve();
    }
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Chain Article 12",
    );
  });

  it("restores the forward citation target and keeps the back frame after browser back/forward", async () => {
    const server = createServer("en");
    const { history } = bootMobileApp(server);
    await flushMicrotasks();

    (
      document.querySelector('.article-card[data-id="1"]') as HTMLElement
    ).click();
    await flushMicrotasks();

    const readerScroll = document.getElementById("reader-scroll")!;
    readerScroll.scrollTop = 260;
    (
      document.querySelector(
        '.reader-merged-source-link[href="papr://article/2"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Original Launch Announcement",
    );

    history.simulateBrowserBack();
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Merged: Major Framework Release",
    );
    expect(
      document
        .getElementById("reader-return-bar")!
        .classList.contains("hidden"),
    ).toBe(true);

    window.history.forward();
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Original Launch Announcement",
    );
    const returnBar = document.getElementById("reader-return-bar")!;
    expect(returnBar.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("reader-return-label")!.textContent).toBe(
      "Back to Merged: Major Framework Release",
    );

    document.getElementById("reader-return-pill")!.click();
    await flushMicrotasks();
    expect(document.querySelector(".reader-title")?.textContent).toBe(
      "Merged: Major Framework Release",
    );
    expect(readerScroll.scrollTop).toBe(260);
    expect(returnBar.classList.contains("hidden")).toBe(true);
  });

  it("updates toolbar buttons in place without rebuilding reader DOM on read, star, translate, and summarize toggles", async () => {
    const server = createServer("en");
    bootMobileApp(server);
    await flushMicrotasks();

    let resolveTranslate: ((res: Response) => void) | null = null;
    let resolveSummarize: ((res: Response) => void) | null = null;
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url === "/api/articles/3/highlights" && method === "GET") {
          return new Response(
            JSON.stringify([
              {
                id: 501,
                articleId: 3,
                quote: "Benchmark details.",
                prefix: "",
                suffix: "",
                textOffset: 0,
                color: "yellow",
                note: "",
                createdAt: "2026-12-19T12:00:00Z",
              },
            ]),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url === "/api/articles/3/starred" && method === "POST") {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url === "/api/articles/3/translate" && method === "POST") {
          return await new Promise<Response>((resolve) => {
            resolveTranslate = resolve;
          });
        }
        if (url === "/api/articles/3/summarize" && method === "POST") {
          return await new Promise<Response>((resolve) => {
            resolveSummarize = resolve;
          });
        }
        return origFetch(input, init);
      }),
    );

    (
      document.querySelector('.article-card[data-id="3"]') as HTMLElement
    ).click();
    await flushMicrotasks();

    const initialTitle = document.querySelector(".reader-title");
    const initialContent = document.querySelector(".reader-content");
    const initialMark = document.querySelector("mark.papr-hl");
    expect(initialTitle).toBeTruthy();
    expect(initialContent).toBeTruthy();
    expect(initialMark).toBeTruthy();

    // 1. Toggle read state -> button updates in place, reader DOM untouched.
    const readBtn = document.getElementById(
      "reader-read-btn",
    ) as HTMLButtonElement;
    expect(readBtn.classList.contains("is-active")).toBe(false);
    readBtn.click();
    expect(readBtn.classList.contains("is-active")).toBe(true);
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);
    await flushMicrotasks();
    expect(document.querySelector(".reader-content")).toBe(initialContent);

    // 2. Toggle star state -> button updates in place, reader DOM untouched.
    const starBtn = document.getElementById("btn-star") as HTMLButtonElement;
    expect(starBtn.classList.contains("is-starred")).toBe(false);
    starBtn.click();
    expect(starBtn.classList.contains("is-starred")).toBe(true);
    expect(starBtn.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);
    await flushMicrotasks();
    expect(document.querySelector(".reader-content")).toBe(initialContent);

    // 3. Translate pending -> loading state updates in place; error restores button without rebuilding DOM.
    const trBtn = document.getElementById("btn-translate") as HTMLButtonElement;
    trBtn.click();
    expect(trBtn.disabled).toBe(true);
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);
    resolveTranslate!(
      new Response(JSON.stringify({ error: "Upstream error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await flushMicrotasks();
    expect(trBtn.disabled).toBe(false);
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);

    // 4. Summarize pending -> loading state updates in place; error restores button without rebuilding DOM.
    const sumBtn = document.getElementById(
      "btn-summarize",
    ) as HTMLButtonElement;
    sumBtn.click();
    expect(sumBtn.disabled).toBe(true);
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);
    resolveSummarize!(
      new Response(JSON.stringify({ error: "Summary failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await flushMicrotasks();
    expect(sumBtn.disabled).toBe(false);
    expect(document.querySelector(".reader-title")).toBe(initialTitle);
    expect(document.querySelector(".reader-content")).toBe(initialContent);
    expect(document.querySelector("mark.papr-hl")).toBe(initialMark);

    // 5. Summarize success -> DOES re-render reader to display the new AI summary card.
    sumBtn.click();
    resolveSummarize!(
      new Response(JSON.stringify({ summary: "Key benchmark takeaway." }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await flushMicrotasks();
    expect(document.querySelector(".ai-summary-card")?.textContent).toContain(
      "Key benchmark takeaway.",
    );
  });
});
