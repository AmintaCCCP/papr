// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import APP_JS from "../src-tauri/mobile-web/app.js?raw";
import INDEX_HTML from "../src-tauri/mobile-web/index.html?raw";

interface MockArticle {
  id: number;
  feedId: number;
  feedTitle: string;
  title: string;
  url: string;
  summary: string;
  imageUrl?: string;
  isRead: boolean;
  isStarred: boolean;
  readLater: boolean;
  publishedAt: string;
  fetchedAt: string;
}

interface MockServerState {
  revision: number;
  folders: Array<{
    id: number;
    name: string;
    position: number;
    unreadCount: number;
  }>;
  feeds: Array<{
    id: number;
    title: string;
    folderId: number | null;
    unreadCount: number;
  }>;
  articles: MockArticle[];
  counts: {
    unread: number;
    starred: number;
    readLater: number;
    aiDedup: number;
    highlights: number;
  };
  requests: Array<{
    url: string;
    method: string;
    ifNoneMatch: string | null;
    status: number;
  }>;
  bootstrapDelayMs: number;
  pendingBootstrapResolvers: Array<() => void>;
}

function makeArticles(count: number, startId = 1): MockArticle[] {
  const out: MockArticle[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = startId + i;
    out.push({
      id,
      feedId: 10,
      feedTitle: "Tech Feed",
      title: `Article ${id}`,
      url: `https://example.com/articles/${id}`,
      summary: `Summary for article ${id}`,
      imageUrl: `https://cdn.example.com/thumb-${id}.jpg`,
      isRead: false,
      isStarred: false,
      readLater: false,
      publishedAt: "2026-12-19T12:00:00Z",
      fetchedAt: "2026-12-19T12:00:00Z",
    });
  }
  return out;
}

function createMockServer(articleCount = 3): MockServerState {
  return {
    revision: 1,
    folders: [
      { id: 1, name: "Engineering", position: 0, unreadCount: articleCount },
    ],
    feeds: [
      { id: 10, title: "Tech Feed", folderId: 1, unreadCount: articleCount },
      { id: 11, title: "Indie Blog", folderId: null, unreadCount: 0 },
    ],
    articles: makeArticles(articleCount),
    counts: {
      unread: articleCount,
      starred: 0,
      readLater: 0,
      aiDedup: 0,
      highlights: 0,
    },
    requests: [],
    bootstrapDelayMs: 0,
    pendingBootstrapResolvers: [],
  };
}

function installMockFetch(server: MockServerState) {
  const mockFetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      const hdrs = new Headers(init?.headers || {});
      const ifNoneMatch = hdrs.get("If-None-Match");

      if (url === "/api/auth" && method === "POST") {
        server.requests.push({ url, method, ifNoneMatch, status: 200 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "/api/bootstrap" && method === "GET") {
        if (server.bootstrapDelayMs > 0) {
          await new Promise<void>((resolvePromise) => {
            server.pendingBootstrapResolvers.push(resolvePromise);
          });
        }
        const etag = `W/"b-${server.revision}"`;
        if (ifNoneMatch && ifNoneMatch === etag) {
          server.requests.push({ url, method, ifNoneMatch, status: 304 });
          return new Response(null, {
            status: 304,
            headers: { ETag: etag, "Cache-Control": "no-cache" },
          });
        }
        server.requests.push({ url, method, ifNoneMatch, status: 200 });
        return new Response(
          JSON.stringify({
            folders: server.folders,
            feeds: server.feeds,
            counts: server.counts,
            language: "en",
            translateEngine: "llm",
            translateTargetLang: "en",
            integrations: { useAiSummary: false, items: [] },
            readerTypography: {},
            dedupEnabled: false,
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ETag: etag,
              "Cache-Control": "no-cache",
            },
          },
        );
      }

      const articleDetailMatch = url.match(/^\/api\/articles\/(\d+)$/);
      if (articleDetailMatch && method === "GET") {
        const id = Number(articleDetailMatch[1]);
        const article = server.articles.find((a) => a.id === id);
        if (!article) {
          server.requests.push({ url, method, ifNoneMatch, status: 404 });
          return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
          });
        }
        server.requests.push({ url, method, ifNoneMatch, status: 200 });
        return new Response(
          JSON.stringify({
            ...article,
            contentHtml: `<p>${article.summary}</p>`,
            extractedHtml: "",
            author: "",
            aiSummary: "",
            translatedHtml: null,
            translatedTitle: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const articleReadMatch = url.match(/^\/api\/articles\/(\d+)\/read$/);
      if (articleReadMatch && method === "POST") {
        const id = Number(articleReadMatch[1]);
        const body = JSON.parse(String(init?.body || "{}"));
        const article = server.articles.find((a) => a.id === id);
        if (article) article.isRead = Boolean(body.read);
        // The unread view the app is showing no longer returns a read article.
        if (body.read) {
          server.articles = server.articles.filter((a) => a.id !== id);
        }
        server.revision += 1;
        server.counts.unread = server.articles.filter((a) => !a.isRead).length;
        server.requests.push({ url, method, ifNoneMatch, status: 200 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.startsWith("/api/articles") && method === "GET") {
        const parsed = new URL(url, "http://localhost");
        const limit = Number(parsed.searchParams.get("limit") || "40");
        const offset = Number(parsed.searchParams.get("offset") || "0");
        const page = server.articles.slice(offset, offset + limit);
        const etag = `W/"a-${server.revision}-${limit}-${offset}"`;
        server.requests.push({ url, method, ifNoneMatch, status: 200 });
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: etag,
            "Cache-Control": "no-cache",
          },
        });
      }

      server.requests.push({ url, method, ifNoneMatch, status: 404 });
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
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

const cleanups: Array<() => void> = [];

function bootMobileApp(server: MockServerState) {
  // Clean up any previous app instance listeners/timers before mounting a new one.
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

  // Track listeners registered on document/window so each test starts cleanly.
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

  // Execute the IIFE directly inside the jsdom window context.
  const runner = new Function(APP_JS);
  runner();
}

describe("mobile-web revision-gated polling and incremental DOM patching", () => {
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

  it("skips /api/articles on 304 Not Modified and coalesces overlapping sync calls", async () => {
    const server = createMockServer(3);
    bootMobileApp(server);
    await flushMicrotasks();

    // Initial load: /api/auth + /api/bootstrap (200) + /api/articles (200).
    expect(
      server.requests.filter((r) => r.url === "/api/bootstrap"),
    ).toHaveLength(1);
    expect(
      server.requests.filter((r) => r.url.startsWith("/api/articles")),
    ).toHaveLength(1);

    // Clear log and advance 15 seconds for an idle background poll.
    server.requests.length = 0;
    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();

    const idleBootstrap = server.requests.filter(
      (r) => r.url === "/api/bootstrap",
    );
    const idleArticles = server.requests.filter((r) =>
      r.url.startsWith("/api/articles"),
    );
    expect(idleBootstrap).toHaveLength(1);
    expect(idleBootstrap[0].ifNoneMatch).toBe('W/"b-1"');
    expect(idleBootstrap[0].status).toBe(304);
    expect(idleArticles).toHaveLength(0);

    // Pause /api/bootstrap to test overlapping triggers (manual tap + visibilitychange + timer).
    server.requests.length = 0;
    server.bootstrapDelayMs = 1000;
    vi.advanceTimersByTime(10000); // past visibilitychange cooldown

    const syncBtn = document.getElementById("sync-btn") as HTMLButtonElement;
    syncBtn.click();
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();

    // Only ONE /api/bootstrap request should be in flight despite 3 triggers.
    expect(server.pendingBootstrapResolvers).toHaveLength(1);
    server.bootstrapDelayMs = 0;
    server.pendingBootstrapResolvers.shift()?.();
    await flushMicrotasks();

    expect(
      server.requests.filter((r) => r.url === "/api/bootstrap"),
    ).toHaveLength(1);
    expect(
      server.requests.filter((r) => r.url.startsWith("/api/articles")),
    ).toHaveLength(0);
    // Manual sync tap still shows the "Synced" toast even when 304 skipped articles.
    const toast = document.getElementById("toast") as HTMLElement;
    expect(toast.classList.contains("hidden")).toBe(false);
    expect(toast.textContent).toContain("Synced");
  });

  it("enforces visibilitychange cooldown while letting manual sync bypass it", async () => {
    const server = createMockServer(3);
    bootMobileApp(server);
    await flushMicrotasks();
    server.requests.length = 0;

    // Immediate visibilitychange within 5s cooldown must be ignored.
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(server.requests).toHaveLength(0);

    // Manual sync tap bypasses cooldown immediately.
    const syncBtn = document.getElementById("sync-btn") as HTMLButtonElement;
    syncBtn.click();
    await flushMicrotasks();
    expect(
      server.requests.filter((r) => r.url === "/api/bootstrap"),
    ).toHaveLength(1);

    // Another rapid visibilitychange right after manual sync is suppressed by cooldown.
    server.requests.length = 0;
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(server.requests).toHaveLength(0);

    // After 5s cooldown expires, visibilitychange triggers a single poll.
    vi.advanceTimersByTime(5100);
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(
      server.requests.filter((r) => r.url === "/api/bootstrap"),
    ).toHaveLength(1);
  });

  it("preserves .article-card, <img>, and drawer node identity across refreshes while patching changes", async () => {
    const server = createMockServer(3);
    bootMobileApp(server);
    await flushMicrotasks();

    const listEl = document.getElementById("article-list") as HTMLElement;
    const card1Before = listEl.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const img1Before = card1Before.querySelector(
      "img.article-thumb",
    ) as HTMLImageElement;
    const card2Before = listEl.querySelector(
      '.article-card[data-id="2"]',
    ) as HTMLElement;
    const img2Before = card2Before.querySelector(
      "img.article-thumb",
    ) as HTMLImageElement;
    const unreadNavBefore = document.querySelector(
      '#drawer-content .nav-item[data-kind="unread"]',
    ) as HTMLButtonElement;

    expect(card1Before).toBeTruthy();
    expect(img1Before).toBeTruthy();
    expect(card1Before.classList.contains("is-read")).toBe(false);
    expect(card2Before.querySelector(".article-star-badge")).toBeNull();
    expect(unreadNavBefore.querySelector(".nav-count")?.textContent).toBe("3");

    // Simulate desktop write: mark article 1 read, star article 2, insert article 99 at top.
    server.revision += 1;
    server.articles[0].isRead = true;
    server.articles[1].isStarred = true;
    server.articles.unshift({
      id: 99,
      feedId: 10,
      feedTitle: "Tech Feed",
      title: "Breaking Story",
      url: "https://example.com/articles/99",
      summary: "Fresh summary",
      imageUrl: "https://cdn.example.com/thumb-99.jpg",
      isRead: false,
      isStarred: false,
      readLater: true,
      publishedAt: "2026-12-19T12:00:00Z",
      fetchedAt: "2026-12-19T12:00:00Z",
    });
    server.counts.unread = 3;
    server.counts.starred = 1;
    server.feeds[0].unreadCount = 3;

    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();

    const cardsAfter = Array.from(listEl.querySelectorAll(".article-card"));
    expect(cardsAfter.map((el) => el.getAttribute("data-id"))).toEqual([
      "99",
      "1",
      "2",
      "3",
    ]);

    // Existing cards and thumbnails kept exact object identity.
    const card1After = listEl.querySelector(
      '.article-card[data-id="1"]',
    ) as HTMLElement;
    const img1After = card1After.querySelector(
      "img.article-thumb",
    ) as HTMLImageElement;
    const card2After = listEl.querySelector(
      '.article-card[data-id="2"]',
    ) as HTMLElement;
    const img2After = card2After.querySelector(
      "img.article-thumb",
    ) as HTMLImageElement;
    const unreadNavAfter = document.querySelector(
      '#drawer-content .nav-item[data-kind="unread"]',
    ) as HTMLButtonElement;

    expect(card1After).toBe(card1Before);
    expect(img1After).toBe(img1Before);
    expect(card2After).toBe(card2Before);
    expect(img2After).toBe(img2Before);
    expect(unreadNavAfter).toBe(unreadNavBefore);

    // Changed badges and classes updated accurately.
    expect(card1After.classList.contains("is-read")).toBe(true);
    expect(card2After.querySelector(".article-star-badge")).toBeTruthy();
    expect(cardsAfter[0].querySelector(".article-bookmark-badge")).toBeTruthy();
    expect(
      document.querySelector(
        '#drawer-content .nav-item[data-kind="starred"] .nav-count',
      )?.textContent,
    ).toBe("1");
  });

  it("drops idle poll requests to 1 (304) with 200 and 400 loaded articles", async () => {
    for (const targetCount of [200, 400]) {
      const server = createMockServer(targetCount + 20);
      bootMobileApp(server);
      await flushMicrotasks();

      // Paginate using #load-more-btn until targetCount articles are loaded.
      while (
        document.querySelectorAll("#article-list .article-card").length <
        targetCount
      ) {
        const moreBtn = document.getElementById(
          "load-more-btn",
        ) as HTMLButtonElement;
        expect(moreBtn).toBeTruthy();
        moreBtn.click();
        await flushMicrotasks();
      }
      expect(
        document.querySelectorAll("#article-list .article-card").length,
      ).toBe(targetCount);

      // Measure a single idle 15-second poll tick.
      server.requests.length = 0;
      await vi.advanceTimersByTimeAsync(15000);
      await flushMicrotasks();

      expect(server.requests).toHaveLength(1);
      expect(server.requests[0].url).toBe("/api/bootstrap");
      expect(server.requests[0].status).toBe(304);
    }
  });

  it("reloads the list after a local read mutation refreshed bootstrap directly", async () => {
    const server = createMockServer(3);
    bootMobileApp(server);
    await flushMicrotasks();
    expect(
      document.querySelectorAll("#article-list .article-card"),
    ).toHaveLength(3);
    server.requests.length = 0;

    // Opening a card marks it read locally, POSTs /read (bumping the server
    // revision) and then refreshes /api/bootstrap directly. That 200 response
    // advances the stored bootstrap ETag to the post-write revision.
    (
      document.querySelector(
        '#article-list .article-card[data-id="1"]',
      ) as HTMLElement
    ).click();
    await flushMicrotasks();
    expect(server.requests.some((r) => r.url === "/api/articles/1/read")).toBe(
      true,
    );
    expect(server.requests.at(-1)?.url).toBe("/api/bootstrap");
    expect(server.requests.at(-1)?.status).toBe(200);

    // Close the reader and tap manual sync. The bootstrap poll is now 304 (the
    // list was loaded before the read, so it is stale) and must still refetch
    // /api/articles instead of trusting the unchanged query key.
    (document.getElementById("back-btn") as HTMLButtonElement).click();
    server.requests.length = 0;
    (document.getElementById("sync-btn") as HTMLButtonElement).click();
    await flushMicrotasks();

    const listRequests = server.requests.filter((r) =>
      r.url.startsWith("/api/articles?"),
    );
    expect(listRequests).toHaveLength(1);
    expect(
      document.querySelectorAll("#article-list .article-card"),
    ).toHaveLength(2);
    expect(
      document.querySelector('#article-list .article-card[data-id="1"]'),
    ).toBeNull();
  });
});
